//! A question one of Codevalanche's own tools puts to the person inside the
//! run that called it (`waitForCodevalancheDesktopNativeApproval` +
//! `emit.approvalRequested`): the Supabase change confirmation
//! (`codevalancheSupabaseTools.ts`) and the Computer Use app and risky-action
//! questions (`codevalancheDesktopComputerUseConversationApproval.ts`).
//!
//! The card travels the same road as a harness's own permission prompt: an
//! `approval.requested` event on the run with its `nativeRequest`, answered
//! through the same approve route. The waiter lives in this process, so an
//! answer is delivered only while the tool still waits (TR-11 / F15); nothing
//! is kept for a later waiter. The wait has no clock: it ends with the answer
//! or when the tool's call is cancelled (the run's abort signal).
use super::transitions::{fail, text};
use super::*;
use std::{
    collections::HashMap,
    sync::{mpsc, Mutex, OnceLock},
    time::Duration,
};

/// `CodevalancheDesktopNativeApprovalDecision`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolDecision {
    AllowOnce,
    AllowSession,
    Deny,
}
impl ToolDecision {
    /// `parseCodevalancheDesktopNativeApprovalDecisionInput`: the grant the
    /// person chose, before any kernel mapping.
    pub fn from_grant(grant: &str) -> Self {
        match grant {
            "deny" => Self::Deny,
            "batch" => Self::AllowSession,
            _ => Self::AllowOnce,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AllowOnce => "allow_once",
            Self::AllowSession => "allow_session",
            Self::Deny => "deny",
        }
    }
}

/// K7.13: what an app tool does, for whether the app may answer its
/// question by itself in a full-access run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolLabel {
    Read,
    WriteLocal,
    WriteExternal,
}

const TOOL_LABELS: &str = include_str!("tool_labels.json");

fn labels() -> &'static Value {
    static LABELS: OnceLock<Value> = OnceLock::new();
    LABELS.get_or_init(|| serde_json::from_str(TOOL_LABELS).unwrap_or(Value::Null))
}

/// The label of the tool asking `native_request`. A method not in the
/// catalog is `WriteExternal` (K7.5). Computer Use on a terminal or a
/// browser is `WriteExternal`: the owner is always asked (K7.13).
pub fn tool_label(native_request: &Value) -> ToolLabel {
    let method = native_request["method"].as_str().unwrap_or_default();
    let label = match labels()["methods"][method].as_str() {
        Some("read") => ToolLabel::Read,
        Some("write_local") => ToolLabel::WriteLocal,
        Some(_) => ToolLabel::WriteExternal,
        None => ToolLabel::WriteExternal,
    };
    if method == "computer_use.app_access" {
        let application = native_request["computerUse"]["application"].as_str().unwrap_or_default().trim().to_lowercase();
        let application = application.strip_suffix(".exe").unwrap_or(&application);
        let always = labels()["computerUseAlwaysAsk"]["names"].as_array().into_iter().flatten().filter_map(Value::as_str);
        let words: Vec<&str> = application.split(|c: char| !c.is_alphanumeric()).filter(|w| !w.is_empty()).collect();
        let named = |name: &str| application == name || (!name.contains(' ') && words.contains(&name)) || (name.contains(' ') && application.contains(name));
        if application.is_empty() || always.into_iter().any(named) {
            return ToolLabel::WriteExternal;
        }
    }
    label
}

/// What a tool asks: `{ approvalId, scope, nativeRequest }`.
pub struct ToolApprovalRequest<'a> {
    pub run_id: &'a str,
    pub approval_id: &'a str,
    pub scope: &'a str,
    pub native_request: Value,
}

/// The marker a tool's question leaves among the run's native requests, so
/// the approve route's liveness check (`native_approval_expired`) sees it.
pub const PROTOCOL: &str = "codevalanche_tool";

struct Waiter {
    run_id: String,
    scope: String,
    answer: mpsc::SyncSender<ToolDecision>,
}
fn waiters() -> &'static Mutex<HashMap<String, Waiter>> {
    static WAITERS: OnceLock<Mutex<HashMap<String, Waiter>>> = OnceLock::new();
    WAITERS.get_or_init(Default::default)
}

/// `serviceKernelGrant`: a conversation consent for a Supabase change belongs
/// to the service store, never to the kernel's general remote-execution
/// grant; the journal records it as a one-time grant.
pub fn kernel_grant<'a>(method: &str, grant: &'a str) -> &'a str {
    if method == "supabase.change" && grant == "batch" {
        "auto"
    } else {
        grant
    }
}

/// `resolveCodevalancheDesktopNativeApproval`: whether the answer reached the
/// tool that waits for it.
pub(super) fn deliver(run_id: &str, approval_id: &str, scope: &str, decision: ToolDecision) -> bool {
    let waiter = {
        let mut all = waiters().lock().unwrap_or_else(|p| p.into_inner());
        match all.get(approval_id) {
            Some(w) if w.run_id == run_id && w.scope == scope => all.remove(approval_id),
            _ => None,
        }
    };
    waiter.is_some_and(|w| w.answer.try_send(decision).is_ok())
}

/// `hasCodevalancheDesktopNativeApprovalWaiter`.
pub fn waiting(run_id: &str, approval_id: &str, scope: &str) -> bool {
    waiters()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(approval_id)
        .is_some_and(|w| w.run_id == run_id && w.scope == scope)
}

impl NativeRuntime {
    /// The prepared native plan's permission for the current physical owner.
    /// Full never bypasses tenant/workspace authority, revocation or Stop.
    pub(super) fn native_full_access(&self, ctx: &AgentContext, id: &str) -> AgentResult<bool> {
        let state = self.state(ctx, id)?;
        state.assert_policy_known()?;
        let current_scope = self.authorize_state(ctx, state.logic_view())?;
        if state.logic_view()["cancelRequested"] == true {
            return Err(fail("native_approval_cancelled"));
        }
        let (reservation, model, permission) = {
            let runs = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let run = runs.get(id).ok_or_else(|| fail("native_approval_cancelled"))?;
            self.check_scope(ctx, &run.scope)?;
            if run.scope != current_scope {
                return Err(fail("codevalanche_agent_run_workspace_not_authorized"));
            }
            let background = run.physical.as_ref().is_some_and(|physical| {
                physical.owns(id) && physical.handle.is_alive() && physical.handle.is_retained()
            });
            if run.stop_requested.load(std::sync::atomic::Ordering::SeqCst)
                || (!run.executing && !background)
                || run.physical.as_ref().is_some_and(|physical| !physical.owns(id))
                || run.actor.as_ref().is_some_and(|actor| !actor.is_alive() || actor.stop_requested())
                || (super::transitions::ended(state.logic_view()) && !background)
            {
                return Err(fail("native_approval_cancelled"));
            }
            (run.reservation.clone(), run.model.clone(), super::admission::full_now(
                run.effective_permission.get().copied(),
                run.live_pick.load(std::sync::atomic::Ordering::SeqCst),
            ))
        };
        reservation.assert_current()?;
        if let Some(model) = model { model.assert_current()?; }
        Ok(permission)
    }
    /// Whether this runtime owns the run now (the one to ask in).
    pub fn owns_run(&self, run_id: &str) -> bool {
        self.owned.lock().unwrap_or_else(|p| p.into_inner()).contains_key(run_id)
    }
    /// Whether the run still executes here (its abort signal not raised).
    pub fn run_executing(&self, run_id: &str) -> bool {
        self.owned.lock().unwrap_or_else(|p| p.into_inner()).get(run_id).is_some_and(|run| run.executing)
    }
    /// CU2-24n: whether the run asks nothing right now (Full access / bypass).
    /// Any doubt (an unknown, stopped or foreign run) answers false.
    pub fn run_full_access(&self, ctx: &AgentContext, run_id: &str) -> bool {
        self.native_full_access(ctx, run_id).unwrap_or(false)
    }
    /// The model the run was admitted with (`computerUseChoice`).
    pub fn run_choice(&self, run_id: &str) -> Option<crate::ports::ModelChoice> {
        self.owned.lock().unwrap_or_else(|p| p.into_inner()).get(run_id).and_then(|run| run.choice.clone())
    }
    /// Only the current run's matching reservation can supply a local image capability.
    pub fn run_local_image_input(&self, id: &str, choice: &crate::ports::ModelChoice) -> Option<bool> {
        let model = {
            let runs = self.owned.lock().ok()?;
            let run = runs.get(id)?;
            if run.choice.as_ref() != Some(choice) || !run.executing
                || run.stop_requested.load(std::sync::atomic::Ordering::SeqCst)
            {
                return None;
            }
            run.model.clone()?
        };
        let facts = model.facts();
        if &facts.choice != choice { return None; }
        model.assert_current().ok()?;
        facts.local_image_input()
    }
    /// Keeps a tool's result on its run as an artifact record (`recordCodevalancheVercelResult`):
    /// attached to the run's running tool, under the provider the record names.
    pub fn record_tool_evidence(&self, run_id: &str, provider_id: &str, content: &str) -> AgentResult<()> {
        let transition = self.transition_for_run(run_id)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let state = self.state_unchecked(run_id)?.logic_view().clone();
        let tool = state["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .rev()
            .find(|tool| tool["status"] == "running")
            .cloned()
            .ok_or_else(|| fail("native_approval_cancelled"))?;
        let mut payload = super::execution::identity(&tool);
        payload["kind"] = json!("artifact");
        payload["providerId"] = json!(provider_id);
        payload["content"] = json!(content);
        let now = self.clock.now();
        self.commit(run_id, "evidence.added", &payload, &now)?;
        Ok(())
    }
    /// Puts the tool's question on its run and waits for the person's answer.
    /// Errors: `native_approval_identity_already_pending`,
    /// `native_approval_cancelled` (the call was cancelled, before or while
    /// waiting, or the run no longer runs).
    pub fn request_tool_approval(
        self: &Arc<Self>,
        ctx: &AgentContext,
        request: ToolApprovalRequest<'_>,
        cancelled: &dyn Fn() -> bool,
    ) -> AgentResult<ToolDecision> {
        let run_id = request.run_id;
        let approval_id = request.approval_id;
        if cancelled() { return Err(fail("native_approval_cancelled")); }
        // K7.13, n10-NATIV: in a full-access run the app answers for its own
        // tools, as the agent's CLI would not ask (with the app's gates on,
        // only for tools that do not act outside the computer).
        if app_answers_itself(&request.native_request, || self.native_full_access(ctx, run_id))? {
            if cancelled() { return Err(fail("native_approval_cancelled")); }
            return Ok(ToolDecision::AllowOnce);
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        {
            let mut all = waiters().lock().map_err(|_| fail("run_owner_poisoned"))?;
            if all.contains_key(approval_id) {
                return Err(fail("native_approval_identity_already_pending"));
            }
            if cancelled() {
                return Err(fail("native_approval_cancelled"));
            }
            all.insert(
                approval_id.into(),
                Waiter { run_id: run_id.into(), scope: request.scope.into(), answer: sender },
            );
        }
        let withdraw = || {
            waiters().lock().unwrap_or_else(|p| p.into_inner()).remove(approval_id);
            self.native_requests
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&(run_id.to_owned(), approval_id.to_owned()));
        };
        let posted = (|| -> AgentResult<()> {
            let transition = self.transition_for_run(run_id)?;
            let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
            let state = self.state_unchecked(run_id)?.logic_view().clone();
            // The run's own running tool (its `external_agent.run`): the card
            // belongs to it, as the incumbent's `approvalRequested` does.
            let tool = state["toolCalls"]
                .as_array()
                .into_iter()
                .flatten()
                .rev()
                .find(|tool| tool["status"] == "running")
                .cloned()
                .ok_or_else(|| fail("native_approval_cancelled"))?;
            let mut payload = super::execution::identity(&tool);
            payload["approvalId"] = json!(approval_id);
            payload["scope"] = json!(request.scope);
            payload["boundary"] = json!(super::policy::approval_boundary(request.scope, "run"));
            payload["nativeRequest"] = request.native_request.clone();
            let now = self.clock.now();
            self.commit(run_id, "approval.requested", &payload, &now)?;
            self.native_requests.lock().map_err(|_| fail("run_owner_poisoned"))?.insert(
                (run_id.into(), approval_id.into()),
                json!({"_protocol":PROTOCOL,"method":request.native_request["method"]}),
            );
            Ok(())
        })();
        if let Err(error) = posted {
            withdraw();
            return Err(error);
        }
        loop {
            match receiver.recv_timeout(Duration::from_millis(50)) {
                Ok(decision) => {
                    let journal = codevalanche_agent_process::approval::installed();
                    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
                    return Ok(journal_owner_yes(journal, run_id, approval_id, &request.native_request, decision, now));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    withdraw();
                    return Err(fail("native_approval_cancelled"));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if cancelled() || self.native_full_access(ctx, run_id).is_err() {
                        withdraw();
                        // An answer that raced the cancellation is not used.
                        return Err(fail("native_approval_cancelled"));
                    }
                }
            }
        }
    }
}

/// K7.13, n10-NATIV (Maintainer, 15 Nov 2026): whether the app answers a tool's
/// question for the person: in a full-access run, as the agent's own CLI on
/// full does not ask, whatever the tool; outside full access the person is
/// asked.
fn app_answers_itself(_native_request: &Value, full_access: impl FnOnce() -> AgentResult<bool>) -> AgentResult<bool> {
    full_access()
}

/// The app tool's call as an approval and its journal row record it: the
/// method and the request, with keys sorted (K7.6, K7.10: the same call is
/// always written the same way).
fn app_tool_action(native_request: &Value) -> codevalanche_agent_process::approval::ApprovalAction {
    fn sorted(value: &Value) -> Value {
        match value {
            Value::Object(map) => {
                let ordered: std::collections::BTreeMap<&String, Value> = map.iter().map(|(k, v)| (k, sorted(v))).collect();
                Value::Object(ordered.into_iter().map(|(k, v)| (k.clone(), v)).collect())
            }
            Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
            other => other.clone(),
        }
    }
    let method = native_request["method"].as_str().unwrap_or_default();
    codevalanche_agent_process::approval::ApprovalAction::HarnessCommand {
        repository: String::new(),
        command: format!("{method} {}", sorted(native_request)),
        target: Value::Null,
        call: Some(serde_json::json!({"server": Value::Null, "tool": method, "arguments": sorted(native_request)})),
    }
}

/// The owner's yes on an app tool that acts outside the computer (RV1 M5,
/// K7.9, K7.10): the approval row and the journal row (`pending`) are written
/// before the answer reaches the tool; the tool's reported result settles it
/// (`report_tool_outcome`), otherwise it becomes `unknown` when the run ends.
/// The app never runs the same call again on its own (K7.10): a new yes the
/// owner gives on it is the owner's own new approval and stands, with its
/// own journal row (RV1 N1); the unknown row stays for the owner's card (n10-NATIV, ERATA
/// E1). A no, or any other tool, passes unchanged. A yes passes as the owner
/// gave it: "for this session" is not cut to "once" (n10 NATIV).
pub fn journal_owner_yes(
    journal: Option<&'static codevalanche_agent_process::approval::ApprovalJournal>,
    run_id: &str,
    card_id: &str,
    native_request: &Value,
    decision: ToolDecision,
    now_ms: i64,
) -> ToolDecision {
    if decision == ToolDecision::Deny || tool_label(native_request) != ToolLabel::WriteExternal {
        return decision;
    }
    let Some(journal) = journal else { return decision };
    let harness = native_request["harnessId"].as_str().unwrap_or("app");
    match journal.record_owner_yes(run_id, harness, app_tool_action(native_request), now_ms) {
        Ok(approval) => {
            awaiting_outcomes().lock().unwrap_or_else(|p| p.into_inner()).insert((run_id.to_owned(), card_id.to_owned()), approval);
            // n10 NATIV: the owner's choice stands as given ("once" or "for
            // this session"); the journal row is this call's yes.
            decision
        }
        // n10 S3 0052: the run ended before the yes: the tool does not run.
        Err(reason) if reason == codevalanche_agent_process::approval::RUN_ENDED => ToolDecision::Deny,
        // The journal cannot be written (a database held before its
        // migration): the owner's yes still stands, as before S3.
        Err(_) => decision,
    }
}

fn awaiting_outcomes() -> &'static Mutex<HashMap<(String, String), String>> {
    static AWAITING: OnceLock<Mutex<HashMap<(String, String), String>>> = OnceLock::new();
    AWAITING.get_or_init(Default::default)
}

/// What an app tool says happened to the call the owner approved (K7.9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolOutcome {
    Succeeded,
    Failed,
    /// It was sent and an error came back: nobody knows whether it took
    /// effect. The row is `unknown` now, until the owner says (K7.10).
    Unknown,
}

/// K7.9: an app tool reports what happened to the call the owner approved on
/// card `card_id`. Once; `false` when nothing was waiting.
pub fn report_tool_outcome(run_id: &str, card_id: &str, succeeded: bool, detail: Value) -> bool {
    let outcome = if succeeded { ToolOutcome::Succeeded } else { ToolOutcome::Failed };
    report_tool_outcome_on(codevalanche_agent_process::approval::installed(), run_id, card_id, outcome, detail)
}

/// [`report_tool_outcome`] for a call that was sent with no known result.
pub fn report_tool_unknown(run_id: &str, card_id: &str, detail: Value) -> bool {
    report_tool_outcome_on(codevalanche_agent_process::approval::installed(), run_id, card_id, ToolOutcome::Unknown, detail)
}

/// The same, on a given journal.
pub fn report_tool_outcome_on(
    journal: Option<&codevalanche_agent_process::approval::ApprovalJournal>,
    run_id: &str,
    card_id: &str,
    outcome: ToolOutcome,
    detail: Value,
) -> bool {
    let approval = awaiting_outcomes().lock().unwrap_or_else(|p| p.into_inner()).remove(&(run_id.to_owned(), card_id.to_owned()));
    match (approval, journal) {
        (Some(approval), Some(journal)) => match outcome {
            ToolOutcome::Succeeded => journal.finish(run_id, &approval, true, detail),
            ToolOutcome::Failed => journal.finish(run_id, &approval, false, detail),
            ToolOutcome::Unknown => journal.mark_unknown(run_id, &approval, detail),
        },
        _ => false,
    }
}

/// The approve route's hand-off for a tool's own question (`approve`).
pub(super) fn is_tool_request(raw: &Value) -> bool {
    text(&raw["_protocol"]) == PROTOCOL
}

#[cfg(test)]
mod n10_s3_label_tests {
    use super::*;

    fn computer(application: &str) -> Value {
        json!({"method": "computer_use.app_access", "computerUse": {"application": application}})
    }

    /// n10-NATIV final audit, V1 delta (REGULA NATIVĂ above S3; ERATA E1: a
    /// retry is a new request with a new approval): a new yes the owner gave
    /// on a call whose earlier outcome nobody knows is the owner's own new
    /// approval and runs. The app still never repeats it on its own (K7.10):
    /// nothing runs without this yes, and the unknown row stays open for the
    /// owner's card.
    #[test]
    fn n10_nativ_audit_a_new_yes_after_an_unknown_outcome_stands() {
        use codevalanche_agent_process::approval::ApprovalJournal;
        use std::sync::Arc;
        struct Unknown;
        impl codevalanche_agent_process::approval::ApprovalLedger for Unknown {
            fn grant(&self, _: codevalanche_agent_process::approval::Grant) -> Result<(), String> { Ok(()) }
            fn consume(&self, _: &str, _: &codevalanche_agent_process::approval::ApprovalAction, _: i64) -> Result<String, &'static str> {
                Err(codevalanche_agent_process::approval::OUTCOME_UNKNOWN)
            }
            fn revoke_run(&self, _: &str) -> usize { 0 }
            fn finish(&self, _: &str, _: &str, _: bool, _: Value) -> bool { false }
        }
        let unknown: &'static ApprovalJournal = Box::leak(Box::new(ApprovalJournal::new(Arc::new(Unknown))));
        let change = json!({"harnessId": "claude", "method": "supabase.change", "commandPreview": "drop table x", "cwd": "shop"});
        assert_eq!(
            journal_owner_yes(Some(unknown), "run-nativ", "card-2", &change, ToolDecision::AllowOnce, 2_000),
            ToolDecision::AllowOnce,
            "the owner's new yes stands"
        );
        assert_eq!(journal_owner_yes(Some(unknown), "run-nativ", "card-3", &change, ToolDecision::Deny, 2_000), ToolDecision::Deny, "a no stays a no");
    }

    /// RV1 M5 (K7.9, K7.10): the owner's yes on a write_external app tool
    /// writes the approval and the journal row before the tool runs; the
    /// tool's result settles it; an interrupted call is never run again on
    /// its own, while the owner's new yes stands (audit V1 delta). n10 NATIV: the owner's "for this session" is kept as given
    /// (it was cut to "once"). Other tools and a no pass unchanged.
    #[test]
    fn n10_s3_13_app_tool_yes_is_journaled_before_it_runs() {
        use codevalanche_agent_process::approval::{ApprovalJournal, ApprovalLedger as _, MemoryLedger};
        use std::sync::Arc;
        let ledger = Arc::new(MemoryLedger::default());
        let journal: &'static ApprovalJournal = Box::leak(Box::new(ApprovalJournal::new(ledger.clone())));
        let change = json!({"harnessId": "codex", "method": "supabase.change", "commandPreview": "drop table x", "cwd": "shop"});
        let yes = journal_owner_yes(Some(journal), "run-m5", "card-1", &change, ToolDecision::AllowSession, 1_000);
        assert_eq!(yes, ToolDecision::AllowSession, "regula nativă: alegerea proprietarului „pentru sesiune” rămâne cum a dat-o, aplicația nu o taie la „o dată”");
        assert!(ledger.consume("run-m5", &app_tool_action(&change), 1_001).is_err(), "the row was used by the yes itself");
        assert!(awaiting_outcomes().lock().unwrap().contains_key(&("run-m5".to_owned(), "card-1".to_owned())), "the yes for the session is journaled as the first call's yes");
        // The same call whose outcome nobody knows (the real ledger answers
        // `outcome_unknown`, tested in codevalanche-missions n10_s3_14): the
        // owner's new yes stands (n10-NATIV audit V1 delta).
        struct Unknown;
        impl codevalanche_agent_process::approval::ApprovalLedger for Unknown {
            fn grant(&self, _: codevalanche_agent_process::approval::Grant) -> Result<(), String> { Ok(()) }
            fn consume(&self, _: &str, _: &codevalanche_agent_process::approval::ApprovalAction, _: i64) -> Result<String, &'static str> {
                Err(codevalanche_agent_process::approval::OUTCOME_UNKNOWN)
            }
            fn revoke_run(&self, _: &str) -> usize { 0 }
            fn finish(&self, _: &str, _: &str, _: bool, _: Value) -> bool { false }
        }
        let refusing: &'static ApprovalJournal = Box::leak(Box::new(ApprovalJournal::new(Arc::new(Unknown))));
        assert_eq!(journal_owner_yes(Some(refusing), "run-m5", "card-2", &change, ToolDecision::AllowOnce, 2_000), ToolDecision::AllowOnce);
        // Another call goes through, and its result settles its row.
        let other = json!({"harnessId": "codex", "method": "vercel.publish", "vercel": {"project": "shop"}});
        assert_eq!(journal_owner_yes(Some(journal), "run-m5", "card-3", &other, ToolDecision::AllowOnce, 3_000), ToolDecision::AllowOnce);
        let approval = awaiting_outcomes().lock().unwrap().get(&("run-m5".to_owned(), "card-3".to_owned())).cloned().expect("waiting for its result");
        assert!(journal.finish("run-m5", &approval, true, Value::Null));
        assert!(ledger.results().iter().any(|(id, ok)| *id == approval && *ok));
        // n10 S3 0052: a yes after the run ended on the journal: nothing runs.
        let ended = journal.register_run("run-m5-ended");
        journal.end_run(&ended);
        assert_eq!(journal_owner_yes(Some(journal), "run-m5-ended", "card-6", &other, ToolDecision::AllowOnce, 3_500), ToolDecision::Deny);
        assert!(ledger.consume("run-m5-ended", &app_tool_action(&other), 3_501).is_err(), "no approval was written");
        // A no, a local tool, or no journal: unchanged.
        assert_eq!(journal_owner_yes(Some(journal), "run-m5", "card-4", &other, ToolDecision::Deny, 4_000), ToolDecision::Deny);
        let local = json!({"method": "android.device"});
        assert_eq!(journal_owner_yes(Some(journal), "run-m5", "card-5", &local, ToolDecision::AllowSession, 4_000), ToolDecision::AllowSession);
        assert_eq!(journal_owner_yes(None, "run-m5", "card-6", &other, ToolDecision::AllowSession, 4_000), ToolDecision::AllowSession);
    }

    /// n10-NATIV (audit T7, RV1): full access does not ask, as in the agent's
    /// CLI: the app answers its own tools there too, also a database change,
    /// a publish, and Computer Use on a terminal, a browser, mail or chat.
    /// Outside full access the owner is asked, as before.
    #[test]
    fn n10_nativ_full_access_answers_every_app_tool_as_the_cli_does() {
        for request in [
            json!({"method": "supabase.change"}),
            json!({"method": "vercel.publish"}),
            json!({"method": "computer_use.risky_action"}),
            json!({"method": "a.tool.nobody.labelled"}),
            computer("Windows Terminal"),
            computer("Google Chrome"),
            computer("Outlook"),
            computer("Slack"),
            computer("Notepad"),
        ] {
            assert!(app_answers_itself(&request, || Ok(true)).unwrap(), "full access: {request}");
            assert!(!app_answers_itself(&request, || Ok(false)).unwrap(), "not full access: {request}");
        }
    }

    #[test]
    fn n10_s3_24_app_external_tool_labels() {
        for method in ["supabase.change", "vercel.publish", "computer_use.risky_action"] {
            assert_eq!(tool_label(&json!({"method": method})), ToolLabel::WriteExternal, "{method}");
        }
        assert_eq!(tool_label(&json!({"method": "android.device"})), ToolLabel::WriteLocal);
        assert_eq!(tool_label(&computer("Notepad")), ToolLabel::WriteLocal);
        // K7.13: Computer Use on a terminal or a browser always asks.
        for app in ["Windows Terminal", "powershell.exe", "Google Chrome", "msedge.exe", "Firefox", "cmd", ""] {
            assert_eq!(tool_label(&computer(app)), ToolLabel::WriteExternal, "{app:?}");
        }
        // RV1 m1: localized consoles, WSL distributions, editors with a
        // terminal, other terminals, the Run window, mail and chat clients.
        for app in ["Linie de comandă", "Eingabeaufforderung", "Ubuntu", "Debian", "Visual Studio Code", "Code.exe", "Cursor", "IntelliJ IDEA",
            "PyCharm", "Alacritty", "WezTerm", "PuTTY", "ConEmu64.exe", "Run", "Outlook", "Thunderbird", "Slack", "Discord", "Microsoft Teams",
            "Telegram Desktop", "WhatsApp"] {
            assert_eq!(tool_label(&computer(app)), ToolLabel::WriteExternal, "{app:?}");
        }
        // A word inside a longer name is not a browser ("Arcade" is not "arc").
        assert_eq!(tool_label(&computer("Arcade Studio")), ToolLabel::WriteLocal);
    }

    /// K7.5: an app tool the catalog does not know is labelled as one that
    /// acts outside (its owner's yes is journaled).
    #[test]
    fn n10_s3_10_unknown_tool_is_labelled_external() {
        assert_eq!(tool_label(&json!({"method": "n10_s3_fixture.lookup"})), ToolLabel::WriteExternal);
    }
}
