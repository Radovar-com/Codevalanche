use crate::{
    kernel::{self, RunStatus},
    AgentError, AgentResult, RuntimeStore,
};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{atomic::{AtomicUsize, Ordering}, Arc, LockResult, Mutex, MutexGuard, Weak},
    time::{Duration, Instant},
};

type TransitionKey = (String, String);
type TransitionGate = Arc<ConversationGate>;

/// Stop releases the transition lock before host and queue I/O. Completions
/// can then publish and wake the dispatcher, but the queue cannot take over
/// this conversation before the Stop's pause receipt. Count overlapping Stops.
#[derive(Default)]
pub(super) struct ConversationGate {
    serial: Mutex<()>,
    pending_pauses: AtomicUsize,
}

pub(super) struct PendingPause<'a>(&'a AtomicUsize);
impl Drop for PendingPause<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Release);
    }
}

impl ConversationGate {
    pub(super) fn lock(&self) -> LockResult<MutexGuard<'_, ()>> {
        self.serial.lock()
    }
    pub(super) fn try_lock(&self) -> std::sync::TryLockResult<MutexGuard<'_, ()>> {
        self.serial.try_lock()
    }
    pub(super) fn begin_pause(&self) -> PendingPause<'_> {
        self.pending_pauses.fetch_add(1, Ordering::AcqRel);
        PendingPause(&self.pending_pauses)
    }
    pub(super) fn pause_pending(&self) -> bool {
        self.pending_pauses.load(Ordering::Acquire) != 0
    }
}

/// Compound decisions about a run and its retained actor still serialize
/// with admission and completion of that conversation. The directory mutex
/// protects only gate lookup, never a journal read, writer or native effect.
#[derive(Default)]
pub(super) struct ConversationTransitions(Mutex<TransitionSlots>);

#[derive(Default)]
struct TransitionSlots {
    gates: HashMap<TransitionKey, Weak<ConversationGate>>,
    next_sweep: Option<Instant>,
}

impl ConversationTransitions {
    fn gate(&self, workspace: String, conversation: String) -> AgentResult<TransitionGate> {
        // A run without a chat id has its own blank slot: there is no General.
        let mut slots = self.0.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let now = Instant::now();
        if slots.next_sweep.is_none_or(|next| now >= next) {
            slots.gates.retain(|_, gate| gate.strong_count() != 0);
            slots.next_sweep = Some(now + Duration::from_secs(30));
        }
        let slot = slots.gates.entry((workspace, conversation)).or_default();
        if let Some(gate) = slot.upgrade() {
            return Ok(gate);
        }
        let gate = Arc::new(ConversationGate::default());
        *slot = Arc::downgrade(&gate);
        Ok(gate)
    }
}

impl super::NativeRuntime {
    pub(super) fn transition_for_scope(&self, scope: &super::RunScope) -> AgentResult<TransitionGate> {
        self.transitions.gate(scope.workspace_id.clone(), scope.conversation_id.clone())
    }

    /// The gate for one of the agent's own events: a Stop that waits for it goes first (`stop_first.rs`).
    pub(super) fn transition_after_a_waiting_stop(&self, scope: &super::RunScope) -> AgentResult<TransitionGate> {
        self.stop_first.let_stop_pass();
        self.transition_for_scope(scope)
    }

    pub(super) fn transition_for_run(&self, id: &str) -> AgentResult<TransitionGate> {
        let owned_scope = {
            let owned = self.owned.lock().map_err(|_| fail("run_owner_poisoned"))?;
            owned.get(id).map(|run| (run.scope.workspace_id.clone(), run.scope.conversation_id.clone()))
        };
        if let Some((workspace, conversation)) = owned_scope {
            return self.transitions.gate(workspace, conversation);
        }
        // Use the identity already folded from the journal on cold runs.
        // The caller still authorizes the run through its ordinary path.
        let (workspace, conversation) = self.store.indexed_transition_scope(id)?
            .ok_or_else(|| fail("run_not_found"))?;
        self.transitions.gate(workspace, conversation)
    }
}

pub(super) fn fail(code: &str) -> AgentError {
    AgentError::new(409, code, code)
}
/// n10-NATIV T6/T6b: the conversation is busy, and this run holds it. Every busy refusal names it,
/// so whoever relays the refusal can hand a Steer message to THAT run instead of the next turn.
pub(super) fn busy_with(run: &str) -> AgentError {
    let mut error = fail("conversation_run_already_running");
    error.details = Some(serde_json::json!({"runId": run}));
    error
}
pub(super) fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
pub(super) fn ended(state: &Value) -> bool {
    RunStatus::read(state).is_some_and(RunStatus::is_terminal)
}
pub fn cancel_journal(store: &RuntimeStore, id: &str, reason: &str, now: &str) -> AgentResult<()> {
    cancel_journal_at_boundary(store, id, reason, now, false)
}
pub(super) fn cancel_journal_at_boundary(
    store: &RuntimeStore,
    id: &str,
    reason: &str,
    now: &str,
    require_known_outcome: bool,
) -> AgentResult<()> {
    let projection=kernel::replay_wire_events(&store.read_run_for_wire(id)?)?;
    projection.assert_policy_known()?;
    let mut state=projection.logic_view().clone();
    if state["runId"].is_null() {
        return Err(fail("run_not_found"));
    }
    if ended(&state) {
        return Ok(());
    }
    if state["cancelRequested"] != true {
        store.append(id, "run.cancel.requested", &json!({"reason":reason}), now)?;
    }
    let pending = &state["pendingUserQuestion"];
    if matches!(text(&pending["status"]), "waiting" | "answered") {
        store.append(id,"user_question.cancelled",&json!({"requestId":pending["requestId"],"toolCallId":pending["toolCallId"],"providerId":pending["providerId"]}),now)?;
    }
    for tool in state["toolCalls"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|t| t["status"] == "requested")
    {
        super::operations::append_tool(
            store,
            id,
            "tool.failed",
            &json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":"run_cancelled_before_tool_start","message":"The run was cancelled before this tool started."}}),
            now,
            store.owner_id(),
            tool["operation"]["runtimeInstanceId"]
                .as_str()
                .unwrap_or(""),
        )?;
    }
    let projection=kernel::replay_wire_events(&store.read_run_for_wire(id)?)?;
    projection.assert_policy_known()?;
    state=projection.logic_view().clone();
    if !state["toolCalls"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|t| {
            t["status"] == "running"
                || require_known_outcome && t["status"] == "needs_verification"
        })
    {
        store.append(
            id,
            "run.cancelled",
            &json!({"reason":"safe_boundary_reached"}),
            now,
        )?;
    }
    Ok(())
}
impl super::NativeRuntime {
    pub(super) fn settle_denied(
        &self,
        ctx: &crate::AgentContext,
        id: &str,
    ) -> AgentResult<crate::kernel::WireProjection> {
        let transition = self.transition_for_run(id)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let state = self.state(ctx, id)?;
        let scope = self.authorize_state(ctx, state.logic_view())?;
        let events = self.store.read_run(id)?;
        if events.iter().any(|e| {
            matches!(
                text(&e["kind"]),
                "run.finished" | "run.failed" | "run.cancelled"
            )
        }) {
            return Ok(state);
        }
        if RunStatus::read(state.logic_view()) != Some(RunStatus::Failed) {
            return Ok(state);
        }
        let reason = state.logic_view()["failedReason"]
            .as_str()
            .unwrap_or("run_failed")
            .to_owned();
        for tool in state.logic_view()["toolCalls"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|t| t["status"] == "requested")
        {
            self.commit_tool(id,"tool.failed",&json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":"run_failed_before_tool_start","message":"The run failed before this tool started."}}),&ctx.now)?;
        }
        self.commit(id, "run.failed", &json!({"reason":reason}), &ctx.now)?;
        let state = self.state_unchecked(id)?;
        self.publish_terminal_projection(ctx, &scope, id, state.logic_view(), None);
        self.services.queue.wake(&scope);
        Ok(state)
    }
}

impl super::NativeRuntime {
    /// Node `finishRun({ failed: true })` (1.1.19, LOT2 0001): a run whose
    /// first input was refused, or whose accepted prompt could not be saved,
    /// ends `failed` with the refusal as its reason, never `finished`. A run
    /// that already settles (a terminal event, a failure, a reachable Stop)
    /// settles that way instead. The terminal transcript row is written so the
    /// person reads why on every reload.
    pub(super) fn finish_failed(
        &self,
        ctx: &crate::AgentContext,
        id: &str,
        payload: &Value,
    ) -> AgentResult<crate::kernel::WireProjection> {
        let transition = self.transition_for_run(id)?;
        let serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let state = self.state(ctx, id)?;
        let scope = self.authorize_state(ctx, state.logic_view())?;
        if self.store.read_run(id)?.iter().any(|e| matches!(text(&e["kind"]), "run.finished" | "run.failed" | "run.cancelled")) {
            return Ok(state);
        }
        let view = state.logic_view();
        if RunStatus::read(view) == Some(RunStatus::Failed) {
            drop(serial);
            return self.settle_denied(ctx, id);
        }
        let tools = || view["toolCalls"].as_array().into_iter().flatten();
        let stop = view["cancelRequested"] == true && !tools().any(|t| t["status"] == "running");
        let (code, message) = if stop {
            ("run_cancelled_before_tool_start", "The run was cancelled before this tool started.")
        } else {
            ("run_failed_before_tool_start", "The run failed before this tool started.")
        };
        for tool in tools().filter(|t| t["status"] == "requested") {
            self.commit_tool(id,"tool.failed",&json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"],"error":{"code":code,"message":message}}),&ctx.now)?;
        }
        if stop {
            self.commit(id, "run.cancelled", &json!({"reason":"safe_boundary_reached"}), &ctx.now)?;
        } else {
            let reason = payload.get("reason").filter(|value| crate::projection::truthy(value)).cloned().unwrap_or(json!("run_failed"));
            self.commit(id, "run.failed", &json!({"reason":reason}), &ctx.now)?;
        }
        drop(serial);
        let state = self.state_unchecked(id)?;
        self.publish_terminal_projection(ctx, &scope, id, state.logic_view(), None);
        self.services.queue.wake(&scope);
        Ok(state)
    }

    /// The input route's refusal (Node `refuseCodevalancheDesktopRunInput`,
    /// LOT2 0001). The code is traced either way; a run whose turn was never
    /// accepted is closed failed at once, since nothing will ever drive it. A
    /// refused retry of an accepted input leaves the run to its turn.
    pub fn refuse_input(&self, ctx: &crate::AgentContext, id: &str, code: &str) {
        super::run_trace::trace(id, "input.refused", json!({"code":code}));
        let accepted = self
            .store
            .read_run(id)
            .map(|events| events.iter().any(|event| event["kind"] == "tool.requested"))
            .unwrap_or(true);
        if accepted {
            return;
        }
        if let Err(error) = self.finish_failed(ctx, id, &json!({"reason":code})) {
            super::run_trace::trace(id, "input.refused_run_not_closed", json!({"code":error.code}));
        }
    }
}
