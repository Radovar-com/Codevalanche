//! H104: the restart the person confirmed over running work, natively.
//!
//! Ported from the retained Node owner (`recordCodevalancheDesktopAgentRestartIntent`,
//! `withdrawCodevalancheDesktopAgentRestartIntent` and
//! `readCodevalancheDesktopAgentRunRestartIntent` in
//! `app/api/codevalanche-desktop/agent/_runtime.ts`, consumed by
//! `readConfirmedRestartInterruption` in `lib/agent/codevalancheAgentRunOwner.ts`).
//!
//! `POST /agent/restart-intent` records the intent for the runs whose harness
//! turn is executing in this process now; the shutdown that follows ends each
//! harness child, and the turn's failure is then written as what the restart
//! did (`external_agent_interrupted_by_runtime_restart`, the run left
//! interrupted for Continue / Verify / Repeat / Stop) instead of a failure of
//! its own. Nothing here stops, pauses or journals a run.
use super::transitions::ended;
use super::*;
use std::collections::HashMap;

/// `CODEVALANCHE_DESKTOP_AGENT_RESTART_INTENT_VALID_MS`.
pub const RESTART_INTENT_VALID_MS: i64 = 120_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RestartIntent {
    pub reason: String,
    pub recorded_at_ms: i64,
}

/// The process-local record (Node keeps it on `globalThis`).
#[derive(Default)]
pub struct RestartIntents(std::sync::Mutex<HashMap<String, RestartIntent>>);
impl RestartIntents {
    pub fn record(&self, run_ids: &[String], reason: &str, now_ms: i64) -> usize {
        let Ok(mut intents) = self.0.lock() else { return 0 };
        for id in run_ids {
            intents.insert(id.clone(), RestartIntent { reason: reason.into(), recorded_at_ms: now_ms });
        }
        run_ids.len()
    }
    pub fn withdraw(&self) {
        if let Ok(mut intents) = self.0.lock() {
            intents.clear();
        }
    }
    /// The intent for `run_id` while it may still be the cause; one outside
    /// its window (either side) is forgotten.
    pub fn read(&self, run_id: &str, now_ms: i64) -> Option<RestartIntent> {
        let mut intents = self.0.lock().ok()?;
        let id = crate::projection::js_trim(run_id);
        let intent = intents.get(id)?.clone();
        let age = now_ms - intent.recorded_at_ms;
        if !(0..=RESTART_INTENT_VALID_MS).contains(&age) {
            intents.remove(id);
            return None;
        }
        Some(intent)
    }
}

/// The error a confirmed restart writes on the turn it ended.
pub fn restart_interruption_error(reason: &str) -> Value {
    let message = match reason {
        "service" => "Codevalanche restarted its background service while the agent was working, as you confirmed. What the agent finished was not assumed.",
        "rollback" => "Codevalanche restarted into the previous version while the agent was working, as you confirmed. What the agent finished was not assumed.",
        _ => "Codevalanche restarted to update while the agent was working, as you confirmed. What the agent finished was not assumed.",
    };
    json!({"code":"external_agent_interrupted_by_runtime_restart","message":message})
}

impl NativeRuntime {
    /// Records `reason` for every run whose harness turn executes in this
    /// process now (Node: every registered harness abort controller). Returns
    /// how many runs were recorded.
    pub fn record_restart_intent(&self, reason: &str, now_ms: i64) -> AgentResult<usize> {
        let executing: Vec<String> = self
            .owned
            .lock()
            .map_err(|_| super::transitions::fail("run_owner_poisoned"))?
            .iter()
            .filter(|(_, run)| run.executing && run.actor.is_some())
            .map(|(id, _)| id.clone())
            .collect();
        Ok(self.restart_intents.record(&executing, reason, now_ms))
    }
    /// The restart did not happen: every recorded intent goes.
    pub fn withdraw_restart_intent(&self) {
        self.restart_intents.withdraw()
    }
    pub fn read_run_restart_intent(&self, run_id: &str, now_ms: i64) -> Option<RestartIntent> {
        self.restart_intents.read(run_id, now_ms)
    }
    /// `readConfirmedRestartInterruption`: the error a failed native harness
    /// turn is written with when a confirmed restart ended it, or `None` (a
    /// success, another capability, a person's Stop, a closed or cancelling run).
    pub(super) fn confirmed_restart_interruption(
        &self,
        run_id: &str,
        tool: &Value,
        failed: bool,
        state: &Value,
    ) -> Option<Value> {
        if !failed
            || tool["capabilityId"] != "external_agent.run"
            || tool["providerId"] != "external-agent"
        {
            return None;
        }
        let restart = self.read_run_restart_intent(run_id, self.clock.unix_ms() as i64)?;
        // A Stop the person pressed is theirs, journaled or still in memory.
        let stop = self.owned.lock().ok()?.get(run_id).is_some_and(|run| run.stop_requested.load(std::sync::atomic::Ordering::SeqCst));
        if stop || ended(state) || state["cancelRequested"] == true {
            return None;
        }
        Some(restart_interruption_error(&restart.reason))
    }

    /// Sol 24 Nov 2026 (P10-P12, measured on Maintainer's profile): a native harness
    /// turn asked the person a question, and its process ended before the answer
    /// (the app was closed for an update). It was written `failed`, so the open
    /// question lost its way back: the card stayed, the answer was refused. A turn
    /// that waits on the person is not the agent failing; it is written as an
    /// interruption, and the answer, given later, continues the conversation in a
    /// new turn (`resume_after_unwaited_question`). Not for a person's Stop or a
    /// closed or cancelling run, and not for a question whose answer the agent took.
    pub(super) fn waiting_person_interruption(
        &self,
        run_id: &str,
        tool: &Value,
        failed: Option<&str>,
        state: &Value,
    ) -> Option<Value> {
        let failed = failed?;
        if failed == "cancelled"
            || tool["capabilityId"] != "external_agent.run"
            || tool["providerId"] != "external-agent"
            || state["pendingUserQuestion"]["elicitation"].is_object()
            // An answer that waits its turn has not reached the agent either.
            || (state["pendingUserQuestion"]["status"] != "waiting"
                && !self.answer_kept(run_id)
                && !self.undelivered_answer(run_id, &state["pendingUserQuestion"]))
        {
            return None;
        }
        let stop = self.owned.lock().ok()?.get(run_id).is_some_and(|run| run.stop_requested.load(std::sync::atomic::Ordering::SeqCst));
        if stop || ended(state) || state["cancelRequested"] == true {
            return None;
        }
        Some(waiting_person_interruption_error())
    }
}

/// The error written on a turn whose harness ended while the person's answer was awaited.
pub fn waiting_person_interruption_error() -> Value {
    json!({"code":"external_agent_interrupted_by_runtime_restart","message":"The agent stopped while it waited for your answer. Answer its question to continue."})
}
