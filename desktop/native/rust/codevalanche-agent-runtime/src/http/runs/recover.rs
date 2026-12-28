//! `POST/GET runs/[runId]/recover`: the interrupted-run row's Continue /
//! Verify / Repeat / Stop (`lib/desktop/codevalancheDesktopInterruptedRunChoice.ts`).
//!
//! The choice is CARRIED, not only recorded: Continue, Repeat and a Verify
//! that asks the agent start a new run in the same conversation through the
//! same start / input / run routes the prompt queue uses ([`RecoveryChoicePorts`]),
//! fenced by the old run's recovery-attempt ledger (`recovery_attempts.rs`).
//! Only once the new run has started working is the interrupted run closed,
//! pointing at it. A new run that has not started within the bound is stopped
//! and the answer is `recovery_choice_did_not_start`, leaving the interrupted
//! run and its choices as they were.
//!
//! One attempt per run at a time, per process: a duplicate choice joins the
//! pending attempt, a different one is refused until it finishes.
//!
//! Only `decision` and the words shown for a new run's prompt are read from
//! the body: a client `handoffRunId` never reaches the owner.
pub(super) mod read;
pub(super) mod choice_contract;

use super::completion::generated_request_id;
use super::recovery_attempts::{self as attempts, AttemptRead, AttemptScope};
use super::service::{encoded, reply, RunsService};
use crate::{
    http::response::AgentResponse,
    kernel::{self, RunStatus, WireProjection},
    projection::{js_string, js_trim, text, truthy},
    runtime::{recovery, NativeRuntime},
    workspace::queue_transport::RouteTransport,
    AgentContext, AgentResult,
};
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

const DECISIONS: [&str; 4] = ["continue", "verify", "repeat", "stop"];
/// `CODEVALANCHE_DESKTOP_INTERRUPTED_RUN_CHOICE_START_BOUND_MS`.
const START_BOUND_MS: u64 = 30_000;
pub const START_BOUND: Duration = Duration::from_millis(START_BOUND_MS);
const INVALID_DECISION: &str = "invalid_recovery_decision";
const START_POLL_INTERVAL: Duration = Duration::from_millis(100);
const DISPLAY_PROMPT_MAX_UNITS: usize = 200;
/// f67: an opening line and at most four answers with their questions
/// (`questions::answer_text`: 4,000 units each side, one line each).
const ANSWER_PROMPT_MAX_UNITS: usize = {
    use codevalanche_agent_control::questions as card;
    super::unwaited_approval::PROMPT_MAX_UNITS + 1
        + card::MAX_QUESTIONS * (card::MAX_PROMPT_UTF16 + 2 + card::MAX_RENDERED_ANSWER_UTF16 + 1)
};
/// Events that show a run has started working, or already ended with its own outcome.
const RUN_STARTED_EVENT_KINDS: [&str; 4] = [
    "tool.started",
    "tool.provider_entered",
    "approval.requested",
    "user_question.requested",
];
const CHOICE_IN_PROGRESS: &str = "interrupted_run_choice_in_progress";
const CHOICE_NOT_OFFERED: &str = "recovery_choice_not_offered";
const CHOICE_DID_NOT_START: &str = "recovery_choice_did_not_start";
const OUTCOME_UNKNOWN: &str = "recovery_outcome_unknown";
const CONTINUE_PROMPT: &str = "Continue where you left off. My earlier instructions still apply.";
const VERIFY_PROMPT: &str = "Check whether your last step finished.";

/// What carrying a choice needs beyond the run owner: the in-process start,
/// input and run routes (under the request's own session), the desktop's
/// abort of a live harness, and the recovered turn's writers.
pub trait RecoveryChoicePorts: Send + Sync {
    /// The `POST /agent/runs` answer for a new run (`startCodevalancheAgentProtocolRun`);
    /// `None` where the client throws.
    fn start(&self, ctx: &codevalanche_projects::ProjectsContext, input: &Value) -> Option<Value>;
    /// The `POST runs/{id}/input` answer (`requestCodevalancheAgentExternalRun`);
    /// `None` where the client throws.
    fn input(&self, ctx: &codevalanche_projects::ProjectsContext, run_id: &str, input: &Value) -> Option<Value>;
    /// `POST runs/{id}/run`, not awaited; `settled` turns true when it returns.
    fn run(&self, ctx: &codevalanche_projects::ProjectsContext, run_id: &str, settled: Arc<AtomicBool>);
    /// `abortCodevalancheDesktopActiveAgentRun` (`recovery_choice_did_not_start`).
    fn abort(&self, run_id: &str);
    /// `hasPersistedRecoveredRunConversation` + `persistRecoveredRunConversation`.
    fn persist_recovered_conversation(&self, ctx: &AgentContext, run_id: &str);
    /// `settleNativeRecoveredRun`: the native obligation of an ended run.
    fn settle_native_recovered(&self, _ctx: &AgentContext, _run_id: &str) {}
    /// `reconcileCodevalancheUnpublishedNativeRuns` before a Verify gives up on a target.
    fn reconcile_unpublished(&self) {}
    fn start_bound(&self) -> Duration {
        START_BOUND
    }
    fn poll_interval(&self) -> Duration {
        START_POLL_INTERVAL
    }
}

/// The production ports: the queue's in-process route transport and this runtime.
pub struct NativeRecoveryChoicePorts {
    pub runtime: Arc<NativeRuntime>,
    pub transport: RouteTransport,
}
impl RecoveryChoicePorts for NativeRecoveryChoicePorts {
    fn start(&self, ctx: &codevalanche_projects::ProjectsContext, input: &Value) -> Option<Value> {
        self.transport.start_answer(ctx, input)
    }
    fn input(&self, ctx: &codevalanche_projects::ProjectsContext, run_id: &str, input: &Value) -> Option<Value> {
        self.transport.input_answer(ctx, run_id, input)
    }
    fn run(&self, ctx: &codevalanche_projects::ProjectsContext, run_id: &str, settled: Arc<AtomicBool>) {
        self.transport.run_detached(ctx, run_id, settled)
    }
    fn abort(&self, run_id: &str) {
        self.runtime.abort_active_run(run_id)
    }
    fn persist_recovered_conversation(&self, ctx: &AgentContext, run_id: &str) {
        self.runtime.persist_recovered_run_conversation(ctx, run_id);
    }
}

struct InFlight {
    decision: String,
    answer: Mutex<Option<AgentResponse>>,
    done: Condvar,
}
fn in_flight() -> &'static Mutex<HashMap<String, Arc<InFlight>>> {
    static CELLS: OnceLock<Mutex<HashMap<String, Arc<InFlight>>>> = OnceLock::new();
    CELLS.get_or_init(Default::default)
}
/// Whether a Continue / Repeat for this run is being carried in this process.
pub(crate) fn choice_in_flight(run_id: &str) -> bool {
    in_flight().lock().map(|m| m.contains_key(run_id)).unwrap_or(false)
}
fn copy(response: &AgentResponse) -> AgentResponse {
    AgentResponse {
        status: response.status,
        headers: response.headers.clone(),
        body: response.body.clone(),
    }
}
fn failure(error: crate::AgentError) -> AgentResponse {
    reply(500, json!({"ok":false,"error":error.message}), false)
}

impl RunsService {
    pub(super) fn recover(
        &self,
        ctx: &AgentContext,
        id: &str,
        body: &Value,
    ) -> AgentResult<AgentResponse> {
        let mut context = ctx.clone();
        context.request_id = if truthy(&body["id"]) {
            js_string(&body["id"])
        } else {
            generated_request_id("req_recover")
        };
        let ctx = &context;
        let Some(decision) = body["decision"].as_str().filter(|d| DECISIONS.contains(d)) else {
            // The agent API's own validation of `recover_run`.
            return answer(
                &[("requestId", json!(ctx.request_id)), ("ok", json!(false)), ("runId", json!(id)), ("error", json!(INVALID_DECISION))],
                None,
            );
        };
        let timestamp = if truthy(&body["timestamp"]) { js_string(&body["timestamp"]) } else { ctx.now.clone() };
        let Some(ports) = self.recovery.as_deref() else {
            return self.recover_in_owner(ctx, id, decision);
        };
        let choice = Choice {
            runtime: &self.runtime,
            ports,
            ctx,
            run_id: id,
            decision: decision.to_owned(),
            timestamp,
            display_prompt: body.get("displayPrompt").cloned().unwrap_or(Value::Null),
            carried_answer: false,
        };
        match decision {
            "stop" => choice.stop(),
            "verify" => choice.verify_uncertain(),
            _ => Ok(choice.guarded()),
        }
    }

    /// A late approval answer carried as a Continue whose words are the answer
    /// (`resumeCodevalancheDesktopConversationAfterUnwaitedApproval`): the new
    /// run's id, or `None` where the choice did not start a run.
    pub(super) fn carry_continue(
        &self,
        ports: &dyn RecoveryChoicePorts,
        ctx: &AgentContext,
        id: &str,
        display_prompt: &str,
        carried_answer: bool,
    ) -> Option<String> {
        let mut context = ctx.clone();
        context.request_id = generated_request_id("req_approval_resume_turn");
        let choice = Choice {
            runtime: &self.runtime,
            ports,
            ctx: &context,
            run_id: id,
            decision: "continue".to_owned(),
            timestamp: ctx.now.clone(),
            display_prompt: json!(display_prompt),
            carried_answer,
        };
        let answer: Value = serde_json::from_slice(&choice.guarded().body).ok()?;
        (answer["ok"] == true).then(|| answer["nextRunId"].as_str().filter(|s| !s.is_empty()).map(str::to_owned))?
    }

    /// Without the route ports the run owner carries the choice itself
    /// (`NativeRuntime::recover`), as before the executor was mounted.
    fn recover_in_owner(&self, ctx: &AgentContext, id: &str, decision: &str) -> AgentResult<AgentResponse> {
        let refuse = |error: &str, state: Option<&WireProjection>| {
            answer(&[("requestId", json!(ctx.request_id)), ("ok", json!(false)), ("runId", json!(id)), ("error", json!(error)), ("state", Value::Null)], state)
        };
        if self.runtime.store.head_sequence(id)? == 0 {
            return refuse("run_not_found", None);
        }
        let prior = self.runtime.state(ctx, id)?;
        let view = prior.logic_view();
        let interrupted = RunStatus::read(view) == Some(RunStatus::Interrupted);
        let handoff = decision == "continue"
            || decision == "repeat"
            || (decision == "verify"
                && interrupted
                && recovery::verify_mode(view, &self.runtime.store.read_run(id)?) == Some("agent"));
        if handoff {
            if let Some(next) = view["recovery"]["handoffRunId"].as_str() {
                if !interrupted {
                    return ok(ctx, id, &prior, Some(next));
                }
            }
            if !interrupted || view["recovery"].is_null() {
                return refuse("run_not_interrupted", Some(&prior));
            }
        }
        match self.runtime.recover(ctx, id, &json!({"decision":decision})) {
            Ok(state) => {
                let next = state.logic_view()["recovery"]["handoffRunId"].as_str().filter(|_| handoff).map(str::to_owned);
                ok(ctx, id, &state, next.as_deref())
            }
            Err(error) => refuse(&error.message, if handoff { Some(&prior) } else { None }),
        }
    }

    /// GET: choices offered by the run owner and whether an earlier choice may have started work
    /// whose outcome is unknown (`readCodevalancheDesktopRecoveryOutcomeUnknown`):
    /// the run's recovery-attempt ledger is corrupt, or holds an attempt that
    /// is neither closed, stopped nor failed. Any failure to tell is a 503.
    pub(super) fn recovery_outcome(
        &self,
        ctx: &AgentContext,
        id: &str,
    ) -> AgentResult<Option<AgentResponse>> {
        let answer = (|| -> AgentResult<(bool, Vec<&'static str>)> {
            if self.runtime.store.head_sequence(id)? == 0 {
                return Ok((false, vec![]));
            }
            let state = self.runtime.state(ctx, id)?;
            let view = state.logic_view();
            if RunStatus::read(view) != Some(RunStatus::Interrupted) {
                return Ok((false, vec![]));
            }
            let events = self.runtime.store.read_run(id)?;
            let mut choices = recovery::choices(view, &events);
            let start = events.iter().find(|e| e["kind"] == "run.started");
            let Some(scope) = attempts::scope_for_run(ctx, id, view, start) else {
                return Ok((false, choices));
            };
            let unknown = match attempts::read(ctx, &scope)? {
                AttemptRead::Missing => false,
                AttemptRead::Corrupt => true,
                AttemptRead::Found(attempt) => {
                    !matches!(text(&attempt["phase"]), "closed" | "stopped" | "failed")
                }
            };
            // Verify also reconciles an unresolved attempt after the record's check was used.
            if unknown && !choices.contains(&"verify") {
                choices.push("verify");
            }
            Ok((unknown, choices))
        })();
        Ok(Some(match answer {
            Ok((unknown, choices)) => read::success(unknown, choices),
            Err(_) => read::unavailable(),
        }))
    }
}

/// The JSON answer with keys in this order; a `state` key marks where the
/// run's exact state goes, and is left out without one.
fn answer(fields: &[(&str, Value)], state: Option<&WireProjection>) -> AgentResult<AgentResponse> {
    let mut envelope = Map::new();
    for (key, value) in fields {
        if *key == "state" && state.is_none() {
            continue;
        }
        envelope.insert((*key).to_owned(), value.clone());
    }
    encoded(read::RECOVERY_OK, Value::Object(envelope), state, &[], false)
}

use serde::Serialize;

// encoded() substitutes the exact state bytes at this slot, including any
// numbers and strings that would be lossy through a JSON round trip.
type StateSlot = ();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryAccepted {
    pub request_id: String,
    pub ok: bool,
    pub run_id: String,
    pub state: StateSlot,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryHandOff {
    #[serde(flatten)]
    pub accepted: RecoveryAccepted,
    pub next_run_id: String,
}

fn ok(ctx: &AgentContext, id: &str, state: &WireProjection, next: Option<&str>) -> AgentResult<AgentResponse> {
    let accepted = RecoveryAccepted {
        request_id: ctx.request_id.to_owned(),
        ok: true,
        run_id: id.into(),
        state: (),
    };
    let envelope = match next {
        Some(next) => json!(RecoveryHandOff { accepted, next_run_id: next.into() }),
        None => json!(accepted),
    };
    encoded(read::RECOVERY_OK, envelope, Some(state), &[], false)
}

fn terminal(state: &Value) -> bool {
    RunStatus::read(state).is_some_and(RunStatus::is_terminal) || state["status"] == "external_diff_decided"
}
fn phase(attempt: &Value) -> &str {
    text(&attempt["phase"])
}
fn stop_requested(attempt: &Value) -> bool {
    !attempt["stopRequestedAt"].is_null()
}

/// An agent API request's answer (`executeCodevalancheAgentApiRequest`).
struct Api {
    request_id: String,
    run_id: String,
    ok: bool,
    state: Option<WireProjection>,
    error: Option<String>,
}
impl Api {
    fn respond(&self) -> AgentResult<AgentResponse> {
        let mut fields = vec![("requestId", json!(self.request_id)), ("ok", json!(self.ok)), ("runId", json!(self.run_id))];
        if let Some(error) = &self.error {
            fields.push(("error", json!(error)));
        }
        fields.push(("state", Value::Null));
        answer(&fields, self.state.as_ref())
    }
}

struct Choice<'a> {
    runtime: &'a Arc<NativeRuntime>,
    ports: &'a dyn RecoveryChoicePorts,
    ctx: &'a AgentContext,
    run_id: &'a str,
    decision: String,
    timestamp: String,
    display_prompt: Value,
    /// f67: the words are the person's answers to the agent's question, kept
    /// whole (several lines, up to the question card's own bound).
    carried_answer: bool,
}
impl Choice<'_> {
    fn now(&self) -> String {
        self.runtime.clock.now()
    }
    fn with(&self, decision: &str) -> Choice<'_> {
        Choice {
            runtime: self.runtime,
            ports: self.ports,
            ctx: self.ctx,
            run_id: self.run_id,
            decision: decision.to_owned(),
            timestamp: self.timestamp.clone(),
            display_prompt: self.display_prompt.clone(),
            carried_answer: self.carried_answer,
        }
    }
    /// The run's events and replayed state; `None` for a run with no journal.
    fn read(&self, id: &str) -> AgentResult<(Vec<Value>, Option<WireProjection>)> {
        let wire = self.runtime.store.read_run_for_wire(id)?;
        if wire.is_empty() {
            return Ok((vec![], None));
        }
        let events = wire.iter().map(kernel::WireEvent::try_value).collect::<AgentResult<Vec<_>>>()?;
        Ok((events, Some(kernel::replay_wire_events(&wire)?)))
    }
    fn state(&self, id: &str) -> AgentResult<Option<WireProjection>> {
        Ok(self.read(id)?.1)
    }
    fn api(&self, request_id: &str, run_id: &str, payload: Value) -> Api {
        let mut ctx = self.ctx.clone();
        ctx.request_id = request_id.to_owned();
        ctx.now = self.now();
        ctx.projects.now = ctx.now.clone();
        let result = self.runtime.api_action(&ctx, run_id, &payload);
        let (ok, state, error) = match result {
            Ok(state) => (true, Some(state), None),
            Err(error) => (false, None, Some(error.message)),
        };
        Api { request_id: request_id.to_owned(), run_id: run_id.to_owned(), ok, state, error }
    }
    fn refuse(&self, error: &str, state: Option<&WireProjection>) -> AgentResult<AgentResponse> {
        answer(
            &[("requestId", json!(self.ctx.request_id)), ("ok", json!(false)), ("runId", json!(self.run_id)), ("error", json!(error)), ("state", Value::Null)],
            state,
        )
    }
    fn uncertain(&self, state: Option<&WireProjection>) -> AgentResult<AgentResponse> {
        self.refuse(OUTCOME_UNKNOWN, state)
    }
    fn carried(&self, state: &WireProjection, next: &str) -> AgentResult<AgentResponse> {
        ok(self.ctx, self.run_id, state, Some(next))
    }

    /// One attempt per run at a time: a duplicate joins, a different choice is refused.
    fn guarded(&self) -> AgentResponse {
        let cell = {
            let Ok(mut running) = in_flight().lock() else {
                return failure(crate::AgentError::new(500, "run_owner_poisoned", "run_owner_poisoned"));
            };
            if let Some(existing) = running.get(self.run_id).cloned() {
                drop(running);
                if existing.decision == self.decision {
                    let mut answer = existing.answer.lock().unwrap_or_else(|p| p.into_inner());
                    while answer.is_none() {
                        answer = existing.done.wait(answer).unwrap_or_else(|p| p.into_inner());
                    }
                    return copy(answer.as_ref().unwrap());
                }
                return reply(
                    200,
                    json!({"requestId":self.ctx.request_id,"runId":self.run_id,"ok":false,"error":CHOICE_IN_PROGRESS,"code":CHOICE_IN_PROGRESS,"activeDecision":existing.decision}),
                    false,
                );
            }
            let cell = Arc::new(InFlight { decision: self.decision.clone(), answer: Mutex::new(None), done: Condvar::new() });
            running.insert(self.run_id.to_owned(), cell.clone());
            cell
        };
        let response = self.carry().unwrap_or_else(failure);
        if let Ok(mut running) = in_flight().lock() {
            if running.get(self.run_id).is_some_and(|c| Arc::ptr_eq(c, &cell)) {
                running.remove(self.run_id);
            }
        }
        *cell.answer.lock().unwrap_or_else(|p| p.into_inner()) = Some(copy(&response));
        cell.done.notify_all();
        response
    }

    fn carry(&self) -> AgentResult<AgentResponse> {
        if matches!(self.decision.as_str(), "continue" | "repeat") {
            return self.hand_off();
        }
        if self.decision == "verify" {
            let (events, state) = self.read(self.run_id)?;
            if state.is_some_and(|s| recovery::verify_mode(s.logic_view(), &events) == Some("agent")) {
                return self.hand_off();
            }
        }
        // Stop, Verify of the run's own record: the API validates it and the run owner carries it.
        self.api(&self.ctx.request_id, self.run_id, json!({"action":"recover_run","decision":self.decision})).respond()
    }

    fn scope(&self, state: &WireProjection, events: &[Value]) -> Option<AttemptScope> {
        let start = events.iter().find(|e| e["kind"] == "run.started");
        attempts::scope_for_run(self.ctx, self.run_id, state.logic_view(), start)
    }
    fn read_attempt(&self, scope: &AttemptScope) -> AgentResult<AttemptRead> {
        attempts::read(self.ctx, scope)
    }
    fn update_attempt(&self, scope: &AttemptScope, change: impl FnOnce(&Value) -> Value) -> AgentResult<Option<Value>> {
        let now = self.now();
        attempts::with_attempt(self.ctx, scope, |access| {
            let AttemptRead::Found(mut attempt) = access.read()? else {
                return Ok(None);
            };
            if let Value::Object(fields) = change(&attempt) {
                for (k, v) in fields {
                    attempt[&k] = v;
                }
            }
            attempt["updatedAt"] = json!(now);
            access.write(&attempt)?;
            Ok(Some(attempt))
        })
    }
    fn mark(&self, scope: &AttemptScope, phase: &str) -> AgentResult<Option<Value>> {
        let now = self.now();
        let terminal = matches!(phase, "closed" | "stopped");
        self.update_attempt(scope, |_| {
            if terminal { json!({"phase":phase,"terminalAt":now}) } else { json!({"phase":phase}) }
        })
    }
    /// The new run admitted for this attempt, read back from its admission key.
    fn admitted_target(&self, scope: &AttemptScope, attempt: &Value, state: &WireProjection) -> AgentResult<Option<String>> {
        let workspace = &state.logic_view()["workspace"];
        if workspace.is_null() {
            return Ok(None);
        }
        let key = attempts::admission_key(text(&attempt["decision"]), &scope.old_run_id, text(&attempt["attemptKey"]));
        let identity = crate::runtime::admission_identity("recovery", &json!({"admissionKey":key,"workspace":workspace}));
        for (id, first) in self.runtime.store.first_events_for_wire()? {
            if first.value["kind"] == "run.started" && first.value["payload"]["admissionRequestId"] == identity.as_str() {
                return Ok(Some(id));
            }
        }
        Ok(None)
    }
    fn has_run_started(&self, id: &str) -> bool {
        self.runtime
            .store
            .read_run(id)
            .unwrap_or_default()
            .iter()
            .any(|e| RUN_STARTED_EVENT_KINDS.contains(&text(&e["kind"])))
    }
    /// Ends an attempt whose new run ended before it did anything, as when the
    /// app closed right after the choice: the choice can be made again.
    fn release_unstarted(&self, scope: &AttemptScope, state: &WireProjection) -> AgentResult<()> {
        let AttemptRead::Found(attempt) = self.read_attempt(scope)? else { return Ok(()) };
        if stop_requested(&attempt) || matches!(phase(&attempt), "failed" | "closed" | "stopped") {
            return Ok(());
        }
        let target = match attempt["targetRunId"].as_str() {
            Some(target) => Some(target.to_owned()),
            None => self.admitted_target(scope, &attempt, state)?,
        };
        let Some(target) = target else { return Ok(()) };
        if self.state(&target)?.is_some_and(|run| terminal(run.logic_view())) && !self.has_run_started(&target) {
            self.mark(scope, "failed")?;
        }
        Ok(())
    }
    fn display_prompt(&self, decision: &str) -> String {
        let fallback = if decision == "verify" { VERIFY_PROMPT } else { CONTINUE_PROMPT };
        let Some(value) = self.display_prompt.as_str() else {
            return fallback.into();
        };
        let text = js_trim(value);
        let (limit, line_breaks) = if self.carried_answer { (ANSWER_PROMPT_MAX_UNITS, true) } else { (DISPLAY_PROMPT_MAX_UNITS, false) };
        if text.is_empty() || text.encode_utf16().count() > limit || text.chars().any(|c| (c <= '\u{1f}' && !(line_breaks && c == '\n')) || c == '\u{7f}') {
            return fallback.into();
        }
        text.into()
    }

    fn close_old_run_for_stop(&self) -> AgentResult<AgentResponse> {
        self.close_old_run_for_stop_api().respond()
    }
    fn close_old_run_for_stop_api(&self) -> Api {
        self.api(&format!("{}:stop", self.ctx.request_id), self.run_id, json!({"action":"recover_run","decision":"stop"}))
    }

    fn verify_uncertain(&self) -> AgentResult<AgentResponse> {
        let (events, state) = self.read(self.run_id)?;
        let Some(state) = state else { return self.refuse("run_not_found", None) };
        let Some(scope) = self.scope(&state, &events) else { return self.carry() };
        self.release_unstarted(&scope, &state)?;
        let attempt = match self.read_attempt(&scope)? {
            AttemptRead::Missing => return self.carry(),
            AttemptRead::Found(a) if matches!(phase(&a), "closed" | "stopped" | "failed") => return self.carry(),
            AttemptRead::Corrupt => return self.uncertain(Some(&state)),
            AttemptRead::Found(a) => a,
        };
        if stop_requested(&attempt) {
            return self.with("stop").stop();
        }
        if phase(&attempt) == "uncertain" && attempt["targetRunId"].is_null() {
            return self.uncertain(Some(&state));
        }
        let mut target = match attempt["targetRunId"].as_str() {
            Some(t) => Some(t.to_owned()),
            None => self.admitted_target(&scope, &attempt, &state)?,
        };
        if target.is_none() {
            self.ports.reconcile_unpublished();
            target = self.admitted_target(&scope, &attempt, &state)?;
        }
        let Some(target) = target else { return self.uncertain(Some(&state)) };
        self.update_attempt(&scope, |_| json!({"targetRunId":target}))?;
        if !self.has_run_started(&target) {
            return self.uncertain(Some(&state));
        }
        let closed = self.with(text(&attempt["decision"])).close_interrupted_run(&target)?;
        if closed.0 {
            self.mark(&scope, "closed")?;
        }
        Ok(closed.1)
    }

    fn stop(&self) -> AgentResult<AgentResponse> {
        let (events, state) = self.read(self.run_id)?;
        let Some(state) = state else { return self.refuse("run_not_found", None) };
        let Some(scope) = self.scope(&state, &events) else { return self.close_old_run_for_stop() };
        let saved = match self.read_attempt(&scope)? {
            AttemptRead::Missing => return self.close_old_run_for_stop(),
            AttemptRead::Corrupt => return self.uncertain(Some(&state)),
            AttemptRead::Found(a) => a,
        };
        let view = state.logic_view();
        let interrupted = RunStatus::read(view) == Some(RunStatus::Interrupted);
        let carried_target = saved["targetRunId"]
            .as_str()
            .or_else(|| view["recovery"]["handoffRunId"].as_str())
            .map(str::to_owned);
        if !interrupted {
            if let Some(carried) = &carried_target {
                if self.state(carried)?.is_some_and(|c| terminal(c.logic_view())) {
                    return self.carried(&state, carried);
                }
            }
        }
        let now = self.now();
        let Some(attempt) = self.update_attempt(&scope, |_| json!({"stopRequestedAt":now}))? else {
            return self.uncertain(Some(&state));
        };
        if phase(&attempt) == "uncertain" && attempt["targetRunId"].is_null() {
            return self.uncertain(Some(&state));
        }
        let target = match carried_target {
            Some(t) => Some(t),
            None => self.admitted_target(&scope, &attempt, &state)?,
        };
        let Some(target) = target else {
            if matches!(phase(&attempt), "intent" | "failed" | "stopped") {
                let closed = self.close_old_run_for_stop_api();
                if closed.ok {
                    self.mark(&scope, "stopped")?;
                }
                return closed.respond();
            }
            return self.uncertain(Some(&state));
        };
        self.ports.abort(&target);
        let _ = self.api(
            &format!("{}:stop-target", text(&attempt["attemptKey"])),
            &target,
            json!({"action":"request_cancel","reason":"user_stopped_after_recovery","autoCancelIfSafe":true}),
        );
        if self.state(&target)?.is_some_and(|t| !terminal(t.logic_view())) {
            return self.uncertain(Some(&state));
        }
        if !interrupted {
            return self.carried(&state, &target);
        }
        let closed = self.close_old_run_for_stop_api();
        if closed.ok {
            let now = self.now();
            self.update_attempt(&scope, |_| json!({"phase":"stopped","terminalAt":now,"targetRunId":target}))?;
        }
        closed.respond()
    }

    fn hand_off(&self) -> AgentResult<AgentResponse> {
        let decision = self.decision.as_str();
        let (events, state) = self.read(self.run_id)?;
        let Some(state) = state else { return self.refuse("run_not_found", None) };
        let view = state.logic_view();
        let interrupted = RunStatus::read(view) == Some(RunStatus::Interrupted);
        if let Some(handed_to) = view["recovery"]["handoffRunId"].as_str() {
            // Already carried. A crash between the decision and the end leaves the
            // run interrupted with the decision recorded: its end is written now.
            if interrupted {
                let recorded = match text(&view["recovery"]["lastDecision"]) {
                    d @ ("repeat" | "verify") => d,
                    _ => "continue",
                };
                return Ok(self.with(recorded).close_interrupted_run(handed_to)?.1);
            }
            return self.carried(&state, handed_to);
        }
        if !interrupted || view["recovery"].is_null() {
            return self.refuse("run_not_interrupted", Some(&state));
        }
        if !recovery::choices(view, &events).contains(&decision) {
            return self.refuse(CHOICE_NOT_OFFERED, Some(&state));
        }
        let shown = self.display_prompt(decision);
        let Some(request) = recovery::recovery_run_request(view, decision, &shown) else {
            return self.refuse(CHOICE_NOT_OFFERED, Some(&state));
        };
        let actor = view["actor"]["id"].as_str().filter(|s| !s.is_empty());
        let (Some(scope), Some(actor)) = (self.scope(&state, &events), actor) else {
            return self.refuse("recovery_scope_unavailable", Some(&state));
        };
        self.release_unstarted(&scope, &state)?;
        let selected = attempts::with_attempt(self.ctx, &scope, |access| {
            let existing = access.read()?;
            match &existing {
                AttemptRead::Corrupt => return Ok(existing),
                AttemptRead::Found(a) if phase(a) != "failed" => return Ok(existing),
                _ => {}
            }
            let prompt = if decision == "repeat" { text(&request["displayPrompt"]).to_owned() } else { shown.clone() };
            let attempt = attempts::create(&scope, actor, decision, &prompt, &self.timestamp)?;
            access.write(&attempt)?;
            Ok(AttemptRead::Found(attempt))
        })?;
        let AttemptRead::Found(mut attempt) = selected else { return self.uncertain(Some(&state)) };
        let current = self.state(self.run_id)?;
        if !current.as_ref().is_some_and(|c| RunStatus::read(c.logic_view()) == Some(RunStatus::Interrupted)) {
            if current.as_ref().is_some_and(|c| c.logic_view()["recovery"]["lastDecision"] == "stop") {
                self.mark(&scope, "stopped")?;
            }
            return self.refuse(CHOICE_DID_NOT_START, current.as_ref());
        }
        if attempt["decision"] != decision {
            return self.refuse(CHOICE_IN_PROGRESS, Some(&state));
        }
        if attempt["actorId"] != actor {
            return self.refuse("recovery_attempt_actor_conflict", Some(&state));
        }
        let caller = self.ctx.projects.owner_id.as_str();
        if !caller.is_empty() && attempt["actorId"] != caller {
            return self.refuse("recovery_attempt_actor_conflict", Some(&state));
        }
        if stop_requested(&attempt) {
            return self.with("stop").stop();
        }
        if phase(&attempt) == "uncertain" && attempt["targetRunId"].is_null() {
            return self.uncertain(Some(&state));
        }
        if phase(&attempt) == "closed" {
            if let Some(target) = attempt["targetRunId"].as_str() {
                if !self.has_run_started(target) {
                    return self.uncertain(Some(&state));
                }
                return Ok(self.close_interrupted_run(target)?.1);
            }
        }
        let mut run_input = json!({
            "workspaceRoot": request["workspaceRoot"],
            "workspaceId": scope.workspace_id,
            "conversationId": request["conversationId"],
            "prompt": request["prompt"],
            "displayPrompt": attempt["displayPrompt"],
            "promptCreatedAt": attempt["requestedAt"],
            "modelChoice": request["modelChoice"],
            "reasoningEffort": request["reasoningEffort"],
            "mode": request["mode"],
            "nativePermission": request["nativePermission"],
            "nativeParameter": request["nativeParameter"],
        });
        // Absent when the run was on Automatic: the new run is started on the same choice.
        for key in ["selectedModelId", "executionContext"] {
            if let Some(value) = request.get(key) {
                run_input[key] = value.clone();
            }
        }
        // A stricter mode the person set while the lost turn worked still holds.
        let picked = crate::actors::parked::process_ledger().and_then(|ledger| ledger.live_permission(self.run_id).ok().flatten())
            .filter(|picked| crate::runtime::restart_resume::no_wider(&run_input["nativePermission"], picked));
        crate::runtime::restart_resume::take_live_level(&mut run_input, picked);
        let mut next = match attempt["targetRunId"].as_str() {
            Some(t) => Some(t.to_owned()),
            None => self.admitted_target(&scope, &attempt, &state)?,
        };
        if next.is_none() {
            // The start names this attempt, so asking again never admits a second run.
            if !matches!(phase(&attempt), "intent" | "admitting") {
                return self.uncertain(Some(&state));
            }
            attempt = self
                .update_attempt(&scope, |current| if stop_requested(current) { json!({}) } else { json!({"phase":"admitting"}) })?
                .unwrap_or(attempt);
            if stop_requested(&attempt) {
                return self.with("stop").stop();
            }
            let mut start_input = run_input.clone();
            start_input["admissionKey"] = json!(attempts::admission_key(decision, self.run_id, text(&attempt["attemptKey"])));
            if let Some(incident_id) = events.first().and_then(|event| {
                crate::runtime::turn_start_trace::incident_id(&event["payload"]["incidentId"])
            }) {
                start_input["incidentId"] = json!(incident_id);
            }
            match self.ports.start(&self.ctx.projects, &start_input) {
                Some(started) if started["ok"] == true && truthy(&started["runId"]) => {
                    next = started["runId"].as_str().map(str::to_owned);
                }
                Some(started) => {
                    if truthy(&started["runId"]) || started["error"] == "start_request_conflict" {
                        self.mark(&scope, "uncertain")?;
                        return self.uncertain(Some(&state));
                    }
                    if let AttemptRead::Found(stopped) = self.read_attempt(&scope)? {
                        if stop_requested(&stopped) {
                            self.mark(&scope, "stopped")?;
                            return self.with("stop").stop();
                        }
                    }
                    self.mark(&scope, "failed")?;
                    return self.refuse(CHOICE_DID_NOT_START, Some(&state));
                }
                None => {
                    next = self.admitted_target(&scope, &attempt, &state)?;
                    if next.is_none() {
                        return self.uncertain(Some(&state));
                    }
                }
            }
        }
        let Some(next) = next else { return self.uncertain(Some(&state)) };
        attempt = self
            .update_attempt(&scope, |current| {
                let phase = match phase(current) {
                    "intent" | "admitting" => "linked",
                    other => other,
                };
                json!({"phase":phase,"targetRunId":next})
            })?
            .unwrap_or(attempt);
        if stop_requested(&attempt) {
            return self.with("stop").stop();
        }
        if phase(&attempt) == "dispatching" {
            if !self.has_run_started(&next) {
                return self.uncertain(Some(&state));
            }
        } else if !matches!(phase(&attempt), "started" | "closed") {
            let mut input = run_input.clone();
            input["runId"] = json!(next);
            input["attachmentBatchId"] = request["attachmentBatchId"].clone();
            input["attachmentIds"] = request["attachmentIds"].clone();
            match self.ports.input(&self.ctx.projects, &next, &input) {
                None => return self.uncertain(Some(&state)),
                Some(requested) if !truthy(&requested["ok"]) => return self.refuse(CHOICE_DID_NOT_START, Some(&state)),
                Some(_) => {}
            }
            attempt = self
                .update_attempt(&scope, |current| if phase(current) == "linked" { json!({"phase":"input_requested"}) } else { json!({}) })?
                .unwrap_or(attempt);
            if stop_requested(&attempt) {
                return self.with("stop").stop();
            }
        }

        // The execution is the `/run` route's, owned independently of this request.
        let settled = Arc::new(AtomicBool::new(false));
        let mut dispatched_here = false;
        if !self.has_run_started(&next) && !matches!(phase(&attempt), "dispatching" | "started") {
            let now = self.now();
            let (claimed, claimed_attempt) = attempts::with_attempt(self.ctx, &scope, |access| {
                let AttemptRead::Found(current) = access.read()? else { return Ok((false, None)) };
                if stop_requested(&current) || phase(&current) != "input_requested" {
                    return Ok((false, Some(current)));
                }
                let mut dispatching = current;
                dispatching["phase"] = json!("dispatching");
                dispatching["updatedAt"] = json!(now);
                access.write(&dispatching)?;
                Ok((true, Some(dispatching)))
            })?;
            attempt = claimed_attempt.unwrap_or(attempt);
            if stop_requested(&attempt) {
                return self.with("stop").stop();
            }
            if claimed {
                dispatched_here = true;
                self.ports.run(&self.ctx.projects, &next, settled.clone());
            }
        }
        if !dispatched_here && phase(&attempt) == "dispatching" && !self.has_run_started(&next) {
            return self.uncertain(Some(&state));
        }
        let started_working = self.has_run_started(&next) || self.wait_for_run_to_start(&next, &settled);
        if !started_working {
            self.stop_run_that_did_not_start(&next);
            let target = self.state(&next)?;
            if !target.is_some_and(|t| RunStatus::read(t.logic_view()) == Some(RunStatus::Cancelled)) {
                return self.uncertain(Some(&state));
            }
            self.mark(&scope, "failed")?;
            return self.refuse(CHOICE_DID_NOT_START, Some(&state));
        }
        attempt = self.mark(&scope, "started")?.unwrap_or(attempt);
        if stop_requested(&attempt) {
            return self.with("stop").stop();
        }
        let (closed, response) = self.close_interrupted_run(&next)?;
        if closed {
            self.mark(&scope, "closed")?;
            attempts::prune(&scope, false, chrono::Utc::now().timestamp_millis())?;
        }
        Ok(response)
    }

    fn wait_for_run_to_start(&self, id: &str, settled: &AtomicBool) -> bool {
        let deadline = Instant::now() + self.ports.start_bound();
        loop {
            if self.has_run_started(id) {
                return true;
            }
            // The execution request came back without the run ever starting: a refusal.
            if settled.load(Ordering::SeqCst) {
                return self.has_run_started(id);
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(self.ports.poll_interval());
        }
    }

    /// A new run started for a choice that did not start working in time:
    /// ended, and its turn written as stopped.
    fn stop_run_that_did_not_start(&self, id: &str) {
        self.ports.abort(id);
        let cancelled = self.api(
            &format!("{}:did-not-start", self.ctx.request_id),
            id,
            json!({"action":"request_cancel","reason":CHOICE_DID_NOT_START,"autoCancelIfSafe":true}),
        );
        if cancelled.ok && cancelled.state.is_some() {
            self.ports.persist_recovered_conversation(self.ctx, id);
        }
    }

    /// The interrupted run records where its choice went and ends; its turn is
    /// written with that end. `true` with the answer when it closed.
    fn close_interrupted_run(&self, next: &str) -> AgentResult<(bool, AgentResponse)> {
        let closed = self.api(
            &format!("{}:handoff", self.ctx.request_id),
            self.run_id,
            json!({"action":"recover_run","decision":self.decision,"handoffRunId":next}),
        );
        let state = self.state(self.run_id)?;
        let settled = state.as_ref().is_some_and(|s| {
            let v = s.logic_view();
            v["degradedEvents"].as_array().is_none_or(|d| d.is_empty())
                && v["recovery"]["handoffRunId"] == next
                && terminal(v)
        });
        if !settled {
            // Node spreads the owner answer, then overrides ok, the failure, state and nextRunId.
            let error = closed.error.clone().unwrap_or_else(|| OUTCOME_UNKNOWN.to_owned());
            let mut fields = vec![("requestId", json!(closed.request_id)), ("ok", json!(false)), ("runId", json!(closed.run_id))];
            if closed.state.is_some() {
                fields.push(("state", Value::Null));
                fields.push(("error", json!(error)));
            } else {
                fields.push(("error", json!(error)));
                fields.push(("state", Value::Null));
            }
            fields.push(("nextRunId", json!(next)));
            return Ok((false, answer(&fields, state.as_ref())?));
        }
        self.ports.persist_recovered_conversation(self.ctx, self.run_id);
        self.ports.settle_native_recovered(self.ctx, self.run_id);
        Ok((true, self.carried(state.as_ref().unwrap(), next)?))
    }
}
