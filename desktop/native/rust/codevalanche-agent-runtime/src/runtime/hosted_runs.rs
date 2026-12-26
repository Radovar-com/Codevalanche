//! FN-7 L7a: an automation's run, started in process the way Node's
//! automation executor starts one (`runCodevalancheDesktopAutomationHostedHarnessRun`,
//! `app/api/codevalanche-desktop/automations/_agentRunExecutor.ts`):
//! `start_run` -> `request_tool(external_agent.run)` -> one quota-held turn
//! (`execute`, which owns the run in the background), with no HTTP round
//! trip. The shell's automation execution owner calls these; nothing here
//! decides policy, binding or the run row.
use super::transitions::{ended, text};
use super::*;
use crate::AgentError;
use std::time::Duration;

/// Which of Node's three requests refused, so the owner can word the row as
/// Node's executor does (`start_refused`, `dispatch_refused`, or a turn error
/// the settled state is projected with).
#[derive(Debug)]
pub enum HostedStartError {
    Start(AgentError),
    Dispatch { run_id: String, error: AgentError },
    Turn { run_id: String, error: AgentError },
}

/// What the automation owner needs to project a run's row.
#[derive(Clone, Debug)]
pub struct HostedRunView<S = Value> {
    /// This process still drives the run's turn.
    pub running: bool,
    /// The run was stopped and its CLI has not ended the turn yet: it may still write files.
    pub stop_unconfirmed: bool,
    pub state: S,
}

/// Durable facts of the one Studio Send associated with this run.
#[derive(Debug)]
pub struct SendDeliveryFacts {
    pub run_id: String,
    pub tool_call_id: String,
    pub scheduled_seq: Option<u64>,
    pub claim_seq: Option<u64>,
    pub delivered_seq: Option<u64>,
    pub terminal_seq: Option<u64>,
}

pub(crate) enum SendDispatch {
    Replay,
    Execute,
}

impl SendDeliveryFacts {
    pub(super) fn read(id: &str, events: &[Value]) -> Self {
        let mut facts = Self {
            run_id: id.to_owned(),
            tool_call_id: format!("external_{id}"),
            scheduled_seq: None,
            claim_seq: None,
            delivered_seq: None,
            terminal_seq: events
                .iter()
                .find(|e| {
                    matches!(
                        e["kind"].as_str(),
                        Some("run.finished" | "run.failed" | "run.cancelled")
                    )
                })
                .and_then(|e| e["seq"].as_u64()),
        };
        for event in events.iter().filter(|e| e["kind"] == "run.checkpointed") {
            let payload = &event["payload"];
            if payload["toolCallId"] != facts.tool_call_id {
                continue;
            }
            match payload["sendDelivery"].as_str() {
                Some("ready") if facts.scheduled_seq.is_none() => {
                    facts.scheduled_seq = event["seq"].as_u64()
                }
                Some("claimed") if facts.claim_seq.is_none() => {
                    facts.claim_seq = event["seq"].as_u64()
                }
                Some("delivered")
                    if facts.claim_seq.is_some()
                        && payload["claimSeq"].as_u64() == facts.claim_seq
                        && facts.delivered_seq.is_none() =>
                {
                    facts.delivered_seq = event["seq"].as_u64()
                }
                _ => {}
            }
        }
        facts
    }
}

impl NativeRuntime {
    pub fn send_delivery_facts(
        &self,
        ctx: &AgentContext,
        id: &str,
    ) -> AgentResult<SendDeliveryFacts> {
        self.state(ctx, id)?;
        Ok(SendDeliveryFacts::read(id, &self.store.read_run(id)?))
    }

    pub fn drive_received_send(
        self: &Arc<Self>,
        ctx: &AgentContext,
        id: &str,
    ) -> AgentResult<SendDeliveryFacts> {
        let command = self
            .received_send(ctx, id)?
            .ok_or_else(|| super::transitions::fail("send_not_received"))?;
        self.drive_admitted_send(ctx, id, &command)?;
        self.send_delivery_facts(ctx, id)
    }

    /// Drive a received command on its original run, under the local scheduler's scope.
    pub(super) fn resume_received_send(
        self: &Arc<Self>,
        scope: &super::restart_resume::ResumeScope<'_>,
        state: &Value,
    ) -> AgentResult<Option<super::restart_resume::ResumeOutcome>> {
        let id = text(&state["runId"]);
        let Some(start) = self
            .store
            .read_window_for_wire(id, 0, 1)?
            .and_then(|w| w.events.into_iter().next())
        else {
            return Ok(None);
        };
        let payload = &start.value["payload"];
        if !payload["sendAdmissionKey"].is_string() {
            return Ok(None);
        }
        let tenant = text(&payload["nativeRunBinding"]["tenantId"]);
        let actor = text(&payload["nativeRunBinding"]["userId"]);
        let workspace = text(&state["workspace"]["id"]);
        let conversation = text(&state["workspace"]["conversationId"]);
        if actor.is_empty()
            || !scope.tenants.iter().any(|allowed| allowed == tenant)
            || (scope.veto)(workspace, conversation)
        {
            return Ok(None);
        }
        if self.run_worker_active(id)
            || SendDeliveryFacts::read(id, &self.store.read_run(id)?)
                .claim_seq
                .is_some()
        {
            return Ok(None);
        }
        let mut projects = scope.base.clone();
        projects.tenant_id = tenant.into();
        projects.owner_id = actor.into();
        projects.now = self.clock.now();
        let ctx = AgentContext {
            now: projects.now.clone(),
            projects,
            request_id: crate::http::runs::completion::generated_request_id("req_resume_send"),
        };
        // Normal queued Send already gets this proof from its route. On
        // restart the Start ACK can predate the queue's started binding.
        if payload.get("studioSendV1").is_some() && !queued_send_is_bound(&ctx, payload, id)? {
            return Ok(None);
        }
        // received_send reauthorizes the stored binding and command. The host
        // must still recover this same reservation before any native effect.
        let dispatch = match self.drive_received_send(&ctx, id) {
            // Admission may have persisted the user's row just before the
            // process lost the acknowledgement. Repair it on this same run.
            Err(error) if error.code == "send_not_received" => self
                .repair_received_send(&ctx, id)
                .and_then(|()| self.drive_received_send(&ctx, id)),
            result => result,
        };
        let outcome = match dispatch {
            Ok(facts) if facts.claim_seq.is_some() => "started".into(),
            Ok(_) => "deferred".into(),
            Err(error) if error.code == "send_not_received" => return Ok(None),
            Err(error) if error.code == "fn3_reservation_not_owned" && payload["studioTextSend"] == true => {
                // Keep the host's denial. Reconcile only the untouched prior
                // Start, even if nobody reopens this conversation to read it.
                // A failed reconcile is traced; the denial is still reported.
                if let Err(failure) = self.reconcile(&ctx, id) {
                    super::run_trace::trace(id, "send_restart_reconcile_failed", json!({"code": failure.code}));
                }
                error.code
            }
            Err(error) => error.code,
        };
        Ok(Some(super::restart_resume::ResumeOutcome {
            workspace_id: workspace.into(),
            conversation_id: conversation.into(),
            outcome,
            run_id: Some(id.into()),
        }))
    }

    pub(crate) fn drive_admitted_send(
        self: &Arc<Self>,
        ctx: &AgentContext,
        id: &str,
        command: &Value,
    ) -> AgentResult<()> {
        match self.prepare_admitted_send(ctx, id, command)? {
            SendDispatch::Replay => Ok(()),
            SendDispatch::Execute => Self::delivery_after_start(self.execute_cycle(ctx, id, None)),
        }
    }

    /// Only Execute needs a new worker. The scheduling
    /// checkpoint and transition locks have been released before it starts.
    pub(crate) fn prepare_admitted_send(
        self: &Arc<Self>, ctx: &AgentContext, id: &str, command: &Value,
    ) -> AgentResult<SendDispatch> {
        // Both callers have authorized the received record. This local peek
        // only selects the replay path; request_tool reauthorizes under the transition.
        let facts = SendDeliveryFacts::read(id, &self.store.read_run(id)?);
        if facts.claim_seq.is_some() || facts.terminal_seq.is_some() {
            return Ok(SendDispatch::Replay);
        }
        {
            let requested = match self.request_tool(ctx, id, command) {
                Ok(state) => state,
                Err(error) if error.code == "run_terminal" => return Ok(SendDispatch::Replay),
                Err(error) => return Err(error),
            };
            // Authorization checks the immutable run ID and workspace against
            // the live registry. Read the changing delivery facts under both gates.
            let scope = self.authorize_state(ctx, requested.logic_view())?;
            let _admission = self.services.host.lock_admission(ctx, &scope)?;
            let transition = self.transition_for_scope(&scope)?;
            let _serial = transition.lock().map_err(|_| super::transitions::fail("run_owner_poisoned"))?;
            let events = self.store.read_run(id)?;
            let facts = SendDeliveryFacts::read(id, &events);
            if facts.claim_seq.is_some() || facts.terminal_seq.is_some() {
                return Ok(SendDispatch::Replay);
            }
            // A restart or a native approval may drive the already requested tool through execute().
            if facts.scheduled_seq.is_none() {
                self.commit(
                    id,
                    "run.checkpointed",
                    &json!({"sendDelivery":"ready","toolCallId":facts.tool_call_id}),
                    &self.clock.now(),
                )?;
            }
        }
        Ok(SendDispatch::Execute)
    }

    // Stop can win between scheduling and execute_cycle. The caller still
    // reads the authorized journal after either outcome, including a replay.
    pub(crate) fn delivery_after_start(started: AgentResult<crate::kernel::WireProjection>) -> AgentResult<()> {
        match started {
            Ok(_) => Ok(()),
            Err(error) if error.code == "run_terminal" => Ok(()),
            Err(error) => Err(error),
        }
    }
}

fn queued_send_is_bound(ctx: &AgentContext, start: &Value, run: &str) -> AgentResult<bool> {
    let workspace = &start["workspace"];
    let Some(binding) = workspace.get("queueClaim") else { return Ok(true) };
    let wid = text(&workspace["id"]);
    let cid = text(&workspace["conversationId"]);
    let manifest = codevalanche_projects::registry::read_manifest(&ctx.projects, wid)?;
    let snapshot = crate::workspace::queue::read(&ctx.projects, &manifest, cid)?;
    // Reclaiming can change the claimant, but must keep the exact accepted
    // row, snapshot digest, and run.
    let claims = snapshot["claims"].as_array().into_iter().flatten();
    Ok(claims.into_iter().filter(|claim| {
        claim["rowId"] == binding["rowId"] && claim["snapshotSha256"] == binding["snapshotSha256"]
    }).any(|claim| {
        let current = json!({"rowId":claim["rowId"],"snapshotSha256":claim["snapshotSha256"],
            "claimId":claim["delivery"]["claimId"],"claimantId":claim["delivery"]["claimantId"]});
        crate::workspace::queue_authority::claim_bound_to_run(&snapshot, &current, run)
    }))
}

impl NativeRuntime {
    /// Admits (or finds again, by `admissionKey` and `serverRunId`) the run,
    /// dispatches its one external-agent tool and starts its turn. Returns the
    /// run id. A replayed admission whose tool was already requested is only
    /// driven again, never dispatched twice; an ended one is left alone.
    pub fn start_hosted_run(
        self: &Arc<Self>,
        ctx: &AgentContext,
        start: &Value,
        tool: &Value,
    ) -> Result<String, HostedStartError> {
        self.start_hosted_with(ctx, start, tool, false)
    }

    /// The idle-only start used by background Coordinator wakes. Admission's
    /// existing gate makes the same-conversation recheck atomic with reserve.
    pub fn start_hosted_run_if_idle(
        self: &Arc<Self>, ctx: &AgentContext, start: &Value, tool: &Value,
    ) -> Result<String, HostedStartError> {
        self.start_hosted_with(ctx, start, tool, true)
    }

    fn start_hosted_with(
        self: &Arc<Self>, ctx: &AgentContext, start: &Value, tool: &Value, require_idle: bool,
    ) -> Result<String, HostedStartError> {
        self.keep_interrupted_words(ctx, start);
        let admission = if require_idle { self.admit_if_idle(ctx, start) } else { self.admit(ctx, start) };
        let run_id = admission.map_err(HostedStartError::Start)?.run_id;
        let state = self
            .state_unchecked(&run_id)
            .map_err(|error| HostedStartError::Dispatch { run_id: run_id.clone(), error })?;
        if ended(state.logic_view()) {
            return Ok(run_id);
        }
        let tool_id = text(&tool["toolCallId"]);
        let dispatched = state.logic_view()["toolCalls"]
            .as_array()
            .is_some_and(|calls| calls.iter().any(|call| call["toolCallId"] == tool_id));
        if !dispatched {
            self.request_tool(ctx, &run_id, tool)
                .map_err(|error| HostedStartError::Dispatch { run_id: run_id.clone(), error })?;
        }
        self.execute(ctx, &run_id)
            .map_err(|error| HostedStartError::Turn { run_id: run_id.clone(), error })?;
        Ok(run_id)
    }

    /// N16 (23 Dec 2026): what the interrupted turns of this conversation had written goes into it
    /// before the next turn starts, as a Send does when it replaces one (`recover`). Each turn
    /// has one reply row, so it is written once. Never holds the start.
    fn keep_interrupted_words(&self, ctx: &AgentContext, start: &Value) {
        let target = &start["workspace"];
        let Ok(cut) = self.store.listed_header_ids(|state| {
            state["workspace"]["conversationId"] == target["conversationId"] && state["workspace"]["id"] == target["id"]
                && crate::kernel::RunStatus::read(state) == Some(crate::kernel::RunStatus::Interrupted)
        }) else { return };
        for id in &cut {
            let Ok(state) = self.state_unchecked(id) else { continue };
            let view = state.logic_view();
            let (Some(answer), Ok(scope)) = (super::recovery::partial_answer(view), self.authorize_state(ctx, view)) else { continue };
            if self.services.conversations.recorded_run_replies(ctx, &scope, &[id]).is_ok_and(|recorded| recorded == [false]) {
                // Not kept now: its row stays missing, and the next start tries again.
                if let Err(error) = self.persist_terminal(ctx, &scope, id, view, Some(answer), true) {
                    eprintln!("agent_interrupted_words_not_kept run={id} code={}", error.code);
                }
            }
        }
    }

    /// The run as the journal holds it, `None` when no run has this id.
    pub fn hosted_run_view(&self, id: &str) -> AgentResult<Option<HostedRunView>> {
        self.read_hosted_run(id, |projection| projection.logic_view().clone())
    }

    /// A fresh observation. Only a finished run can lend its immutable state.
    pub fn hosted_run_observation(&self, id: &str) -> AgentResult<Option<HostedRunView<Arc<Value>>>> {
        self.read_hosted_run(id, |projection| {
            use crate::kernel::RunStatus;
            let mut state = projection.state;
            if RunStatus::read(&state) != Some(RunStatus::Finished) || !state["finishedAt"].is_string() {
                // Detach on this reader before a later append could pay for the copy.
                Arc::make_mut(&mut state);
            }
            state
        })
    }

    /// N10 (23 Dec 2026): see `ActorHandle::stop_unconfirmed`. A run whose CLI another run holds
    /// now has nothing left to confirm.
    pub fn stop_unconfirmed(&self, id: &str) -> bool {
        self.actor(id).is_ok_and(|actor| actor.stop_unconfirmed())
    }

    /// Closes the CLI of a run that was stopped and never confirmed it, with all it started.
    pub fn end_unconfirmed_stop(&self, id: &str) {
        if let Some(actor) = self.actor(id).ok().filter(|actor| actor.stop_unconfirmed()) {
            actor.retire();
        }
    }

    /// N10 (23 Dec 2026): the work of this conversation goes to another agent, so its CLIs end with
    /// all they started (each one's own Job, nothing else), background commands included. True only
    /// when every one of them is proven closed; waits up to `wait` for the ones asked now.
    /// A turn that still works and is no turn of the CLI's own is the owner's: nothing is closed.
    pub fn close_conversation(
        &self, projects: &codevalanche_projects::ProjectsContext, workspace_id: &str, conversation_id: &str, wait: Duration,
    ) -> bool {
        let until = std::time::Instant::now() + wait;
        // Asked on an earlier call and still open: this one only looks.
        let mut asked_now = false;
        loop {
            let mut open = false;
            {
                let Ok(runs) = self.owned.lock() else { return false };
                let mine: Vec<_> = runs.iter().filter(|(_, run)| {
                    let scope = &run.scope;
                    scope.tenant_id == projects.tenant_id && scope.actor_id == projects.owner_id
                        && scope.workspace_id == workspace_id && scope.conversation_id == conversation_id
                }).collect();
                let works = |run: &super::admission::OwnedRun| run.executing || run.foreground.as_ref().is_some_and(|cycle| cycle.active());
                if mine.iter().any(|(_, run)| works(run) && !run.own_turn) {
                    return false;
                }
                for (id, run) in mine {
                    open |= works(run);
                    if run.physical.as_ref().is_some_and(|actor| !actor.owns(id)) {
                        continue;
                    }
                    let closed = match (&run.physical, &run.actor) {
                        (Some(actor), _) => actor.proven_closed(run.reservation.as_ref()),
                        (None, Some(actor)) => !actor.is_alive() && !actor.job_held(),
                        (None, None) => true,
                    };
                    if !closed {
                        open = true;
                        // A quota pause lets go of `actor`; the Job is still the physical one's.
                        let held = run.physical.as_ref().map_or_else(|| run.held_handle(id), |actor| actor.bound_handle(id));
                        if let Some(actor) = held.filter(|actor| !actor.retiring()) {
                            asked_now = true;
                            actor.retire();
                        }
                    }
                }
            }
            if !open {
                return true;
            }
            if !asked_now || std::time::Instant::now() >= until {
                return false;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    fn read_hosted_run<S>(&self, id: &str, take: impl FnOnce(WireProjection) -> S) -> AgentResult<Option<HostedRunView<S>>> {
        let state = match self.state_unchecked(id) {
            Ok(projection) => projection,
            Err(error) if error.code == "run_not_found" => return Ok(None),
            Err(error) => return Err(error),
        };
        if state.logic_view()["runId"].is_null() {
            return Ok(None);
        }
        let state = take(state);
        let observed = self.execution_observation(id)?;
        Ok(Some(HostedRunView { running: observed.running, stop_unconfirmed: self.stop_unconfirmed(id), state }))
    }
}
