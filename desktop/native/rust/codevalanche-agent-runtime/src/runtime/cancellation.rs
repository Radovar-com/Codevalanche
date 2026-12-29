//! Stop's synchronous abort, independent queue-pause receipt and canonical
//! cancellation transition. A queue write failure never prevents Stop.
use super::{
    transitions::{cancel_journal_at_boundary, ended, fail, text},
    NativeRuntime, RunScope,
};
use crate::{
    kernel::{replay_wire_events, RunStatus, WireProjection},
    AgentContext, AgentResult,
};
use serde_json::{json, Value};

pub(crate) const LEASE_INVALID: &str = "run_lease_invalid";
pub(crate) const LEASE_HELD: &str = "run_lease_held";
pub(crate) const INVALID_CURSOR: &str = "stop_view_cursor_invalid";
pub(crate) const STARTED_AFTER_PRESS: &str = "stop_target_started_after_press";
pub(crate) const NO_LONGER_CURRENT: &str = "stop_target_no_longer_current";
use super::TERMINAL_ERROR_PREFIX as TERMINAL_PREFIX;
pub(crate) const DURABLE_CANCEL_WINDOW: std::time::Duration = std::time::Duration::from_secs(2);
pub(crate) const DURABLE_CANCEL_TICK: std::time::Duration = std::time::Duration::from_millis(10);

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
pub struct QueuePauseOutcome {
    pub attempted: bool,
    pub paused: bool,
    pub error: Option<String>,
}
impl QueuePauseOutcome {
    pub fn to_value(&self) -> Value {
        json!(self)
    }
}
pub struct CancelOutcome {
    pub(crate) stopped_run_id: Option<String>,
    /// Agent API refusals remain beside the real queue-pause receipt.
    pub result: AgentResult<WireProjection>,
    pub queue_pause: QueuePauseOutcome,
    pub answer_kept: bool,
}

impl CancelOutcome {
    fn refused(error: crate::AgentError) -> Self {
        Self {
            stopped_run_id: None,
            result: Err(error),
            queue_pause: QueuePauseOutcome { attempted: false, paused: false, error: None },
            answer_kept: false,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StopFacts {
    pub requested_seq: Option<u64>,
    pub confirmed_seq: Option<u64>,
}

impl NativeRuntime {
    /// Send receipts read both facts from the same durable run journal.
    pub fn stop_facts(&self, ctx: &AgentContext, id: &str) -> AgentResult<StopFacts> {
        let events = self.store.read_run_for_wire(id)?;
        self.stop_facts_in(ctx, id, &events)
    }

    pub(super) fn stop_facts_in(
        &self, ctx: &AgentContext, id: &str, events: &[crate::kernel::WireEvent],
    ) -> AgentResult<StopFacts> {
        let first = events
            .first()
            .filter(|event| event.value["kind"] == "run.started")
            .ok_or_else(|| fail(super::RUN_NOT_FOUND))?;
        self.authorize_run_start(ctx, id, Some(first))?;

        let mut facts = StopFacts::default();
        for (index, event) in events.iter().enumerate() {
            let kind = text(&event.value["kind"]);
            if kind == "run.cancel.requested" {
                facts.requested_seq = event.value["seq"].as_u64();
            } else if kind == "run.cancelled" && facts.requested_seq.is_some() {
                let state = replay_wire_events(&events[..=index])?;
                state.assert_policy_known()?;
                // Historical settlement could close an interrupted journal
                // while leaving the actor's actual outcome uncertain.
                if state.logic_view()["toolCalls"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .all(|tool| matches!(text(&tool["status"]), "failed" | "resolved"))
                {
                    facts.confirmed_seq = event.value["seq"].as_u64();
                }
                break;
            }
        }
        Ok(facts)
    }

    pub fn cancel_with_outcome(
        &self,
        ctx: &AgentContext,
        id: &str,
        reason: &str,
    ) -> AgentResult<CancelOutcome> {
        self.cancel_at_press(ctx, id, reason, None, None)
    }

    /// Apply a Stop to the run named by the caller. A stale press never
    /// acquires authority over another run in the same conversation.
    pub(crate) fn cancel_at_press(
        &self,
        ctx: &AgentContext,
        id: &str,
        reason: &str,
        pressed_at_ms: Option<i64>,
        view_cursor: Option<(&str, u64)>,
    ) -> AgentResult<CancelOutcome> {
        // C0 follow-up: where a late Stop spends its time before the intent (diagnostic only).
        let press_trace = ctx.request_id.strip_prefix("req_")
            .is_some_and(|token| token.len() == 12 && token.bytes().all(|byte| byte.is_ascii_hexdigit()))
            .then_some(ctx.request_id.as_str());
        if let Some(press) = press_trace {
            super::run_trace::trace(id, "turn_stop.received", json!({"traceId": press}));
        }
        let initial = self.state_unchecked(id)?;
        let scope = self.authorize_state(ctx, initial.logic_view())?;
        if let Some((generation, seq)) = view_cursor {
            if !self.store.has_running_work_cursor(&ctx.projects, generation, seq)? {
                return Ok(CancelOutcome::refused(fail(INVALID_CURSOR)));
            }
        }
        if let Some(pressed_at) = pressed_at_ms {
            let started_at = initial.logic_view()["startedAt"]
                .as_str()
                .and_then(crate::journal_compaction::parse_iso);
            if !started_at.is_some_and(|started| started <= pressed_at) {
                return Ok(CancelOutcome::refused(fail(STARTED_AFTER_PRESS)));
            }
        }
        // Only this conversation can race with Stop's selection of its actor
        // or publication of its terminal event. The intent must be recorded
        // before this actor can publish its exit.
        let transition = self.transition_for_scope(&scope)?;
        // The agent's events take this gate for every durable write; they stand aside for a Stop
        // that waits (`stop_first.rs`), so Stop waits for one write, not for the whole backlog.
        let waiting = self.stop_first.waiting();
        let serial = transition.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
        drop(waiting);
        if let Some(press) = press_trace {
            super::run_trace::trace(id, "turn_stop.gate_acquired", json!({"traceId": press}));
        }
        let initial = self.state_unchecked(id)?;
        let was_ended = ended(initial.logic_view());
        let (adopted_elsewhere, successor_working) = {
            let owned = self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
            let adopted = owned.get(id).and_then(|run| run.physical.as_ref()).is_some_and(|physical| !physical.owns(id));
            // P14: a Stop that reaches an ended run after the conversation's next
            // run started belongs to the past. It never pauses that run's queue.
            let successor = was_ended && owned.iter().any(|(other, run)| other != id && run.executing
                && run.scope.workspace_id == scope.workspace_id
                && run.scope.conversation_id == scope.conversation_id);
            (adopted, successor)
        };
        if view_cursor.is_some() {
            if was_ended {
                return Ok(CancelOutcome::refused(self.terminal_cancel_refusal(id)?));
            }
            if adopted_elsewhere {
                return Ok(CancelOutcome::refused(fail(NO_LONGER_CURRENT)));
            }
        }
        let actor = self
            .actor(id)
            .ok()
            .filter(|a| a.is_alive() || a.is_retained());
        // This must happen before any queue I/O. ActorHandle snapshots the
        // completed-answer fact and sets its urgent source-abort atomically.
        let trace_id = press_trace.filter(|_| !was_ended && !adopted_elsewhere);
        let snapshot = actor.as_ref().map(|actor| actor.stop_with_trace(trace_id.map(|press| (id, press))));
        let answer_kept = snapshot.is_some_and(|stop| {
            stop.answered_before_abort || RunStatus::read(initial.logic_view()) == Some(RunStatus::Finished)
        });
        let mut current = ctx.clone();
        current.now = self.clock.now();
        current.projects.now = current.now.clone();
        if let Some(run) = self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?.get(id) {
            if let Some(press) = trace_id.filter(|_| snapshot.is_none()
                && !run.stop_requested.load(std::sync::atomic::Ordering::SeqCst)) {
                super::run_trace::remember_press(&run.stop_requested, press);
            }
            run.stop_requested.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        let requested = !was_ended && !answer_kept;
        let intent = if requested {
            // A Stop retry cannot close a tool whose native outcome is uncertain.
            self.cancel_with_lease_takeover(id, reason, &current.now, true)
        } else {
            Ok(())
        };
        let workspace = &initial.logic_view()["workspace"];
        let attempted = !successor_working
            && !text(&workspace["id"]).is_empty()
            && !text(&workspace["conversationId"]).is_empty()
            && text(&workspace["rootRef"]).starts_with("local:");
        let pending_pause = attempted.then(|| transition.begin_pause());
        // Host Stop and queue persistence can block or fail. Neither may delay
        // the urgent abort or let its process exit overtake durable intent.
        drop(serial);
        if let Some(trace_id) = trace_id.filter(|_| snapshot.is_some()) {
            super::run_trace::trace(id, "turn_stop.actor_signalled", json!({"traceId": trace_id}));
        }
        let reservation = {
            let runs = self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
            runs.get(id).map(|run| run.reservation.clone())
        };
        let host_stop = reservation
            .filter(|_| !adopted_elsewhere)
            .map(|reservation| reservation.request_stop(answer_kept))
            .transpose();
        let pause = if attempted {
            self.services.queue.pause(ctx, &scope)
        } else {
            Ok(())
        };
        drop(pending_pause);
        let queue_pause = QueuePauseOutcome {
            attempted,
            paused: attempted && pause.is_ok(),
            error: pause.err().map(|error| error.message),
        };
        if let Err(error) = host_stop {
            return Ok(CancelOutcome {
                stopped_run_id: None,
                result: Err(error),
                queue_pause,
                answer_kept,
            });
        }
        if let Err(error) = intent {
            return Ok(CancelOutcome { stopped_run_id: None, result: Err(error), queue_pause, answer_kept });
        }
        let mut late_signal = None;
        // C0 (1.1.85.2): the completion that journals `run.cancelled` keeps this gate while it
        // writes the turn's transcript and custody (0.3-0.75 s). A Stop the actor already holds
        // needs nothing from that work: once its run is durably cancelled, the answer below is
        // that state, the same one it reads after the gate. It never answers before the event.
        let _serial = match self.gate_or_durable_cancel(id, &transition, snapshot.is_some() && !adopted_elsewhere)? {
            Ok(serial) => serial,
            Err(cancelled) => {
                return Ok(CancelOutcome { stopped_run_id: Some(id.to_owned()), result: Ok(cancelled), queue_pause, answer_kept });
            }
        };
        let result = (|| {
            let state = self.state_unchecked(id)?;
            if ended(state.logic_view()) {
                // The physical process already belongs to a newer run. An old
                // cancel is an idempotent read of this terminal row and never
                // acquires Stop authority over the adopting foreground.
                if adopted_elsewhere {
                    return if pressed_at_ms.is_some() {
                        Err(self.terminal_cancel_refusal(id)?)
                    } else {
                        Ok(state)
                    };
                }
                let status = RunStatus::read(state.logic_view());
                if requested && status == Some(RunStatus::Cancelled) {
                    if snapshot.is_none() {
                        self.finish_cancel_projection(&current, &scope, id, &state)?;
                    }
                    return Ok(state);
                }
                // A live Stop can win while the queue write was in flight.
                // A second press, without a live child, keeps its refusal.
                // P13: Stop on a failed run ends what its agent left running.
                if snapshot.is_some()
                    && (status == Some(RunStatus::Cancelled)
                        || answer_kept && status == Some(RunStatus::Finished)
                        || actor.as_ref().is_some_and(|a| a.holds_background_only()))
                {
                    return Ok(state);
                }
                return Err(self.terminal_cancel_refusal(id)?);
            }
            let mut pending = None;
            // Actor admission can complete while the queue pause was awaited,
            // or after this lock: the driver re-checks this mark under it.
            if let Some(run) = self
                .owned
                .lock()
                .map_err(|_| fail(super::RUN_OWNER_POISONED))?
                .get_mut(id)
            {
                run.stop_requested.store(true, std::sync::atomic::Ordering::SeqCst);
                if snapshot.is_none() {
                    pending = Some(run.stop_requested.clone());
                }
            }
            if snapshot.is_none() {
                if let Ok(actor) = self.actor(id) {
                    let press = pending.as_ref().and_then(super::run_trace::take_press);
                    actor.stop_with_trace(press.as_deref().or(trace_id).map(|p| (id, p)));
                    late_signal = press;
                }
            }
            let settled_retained = self.settle_retained_stop(&current, &scope, id)?;
            let state = self.state_unchecked(id)?;
            if ended(state.logic_view()) && !was_ended && !settled_retained {
                self.finish_cancel_projection(&current, &scope, id, &state)?;
            }
            Ok(state)
        })();
        drop(_serial);
        if let Some(press) = late_signal {
            super::run_trace::trace(id, "turn_stop.actor_signalled", json!({"traceId":press}));
        }
        Ok(CancelOutcome {
            stopped_run_id: (result.is_ok() && !adopted_elsewhere).then(|| id.to_owned()),
            result,
            queue_pause,
            answer_kept,
        })
    }
    /// The conversation gate, or -- for a Stop its actor already holds, while someone else holds
    /// the gate -- the run's durable `cancelled` state as soon as it is journaled.
    fn gate_or_durable_cancel<'g>(
        &self,
        id: &str,
        transition: &'g super::transitions::ConversationGate,
        signalled: bool,
    ) -> AgentResult<Result<std::sync::MutexGuard<'g, ()>, WireProjection>> {
        if !signalled {
            return transition.lock().map(Ok).map_err(|_| fail(super::RUN_OWNER_POISONED));
        }
        // Every journal append for this run wakes the subscription; the gate itself has no
        // wake, so its release is noticed on a short tick. Past a bound with no cancellation in
        // sight, this waits for the gate as before, so a busy gate cannot be polled forever.
        let subscription = self.store.run_wakes.subscribe(id);
        let until = std::time::Instant::now() + DURABLE_CANCEL_WINDOW;
        let mut read_at = None;
        loop {
            if std::time::Instant::now() >= until {
                return transition.lock().map(Ok).map_err(|_| fail(super::RUN_OWNER_POISONED));
            }
            let seen = subscription.wake.generation();
            match transition.try_lock() {
                Ok(serial) => return Ok(Ok(serial)),
                Err(std::sync::TryLockError::Poisoned(_)) => return Err(fail(super::RUN_OWNER_POISONED)),
                Err(std::sync::TryLockError::WouldBlock) => {}
            }
            if read_at != Some(seen) {
                read_at = Some(seen);
                let state = self.state_unchecked(id)?;
                if RunStatus::read(state.logic_view()) == Some(RunStatus::Cancelled) {
                    return Ok(Err(state));
                }
            }
            subscription.wake.wait_since(seen, DURABLE_CANCEL_TICK, || false);
        }
    }
    fn terminal_cancel_refusal(&self, id: &str) -> AgentResult<crate::AgentError> {
        let terminal = self.store.read_window_for_wire(
            id,
            self.store.head_sequence(id)?.saturating_sub(1),
            1,
        )?;
        let kind = terminal
            .as_ref()
            .and_then(|window| window.events.last())
            .map(|event| text(&event.value["kind"]))
            .unwrap_or("run.finished");
        Ok(fail(&format!("{TERMINAL_PREFIX}{id}:{kind}")))
    }
    fn finish_cancel_projection(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
        id: &str,
        state: &WireProjection,
    ) -> AgentResult<()> {
        // The durable terminal event is authoritative. As in the retained
        // desktop route, a transcript projection miss is reported separately.
        self.publish_terminal_projection(ctx, scope, id, state.logic_view(), None);
        let reservation = {
            let mut runs = self.owned.lock().map_err(|_| fail(super::RUN_OWNER_POISONED))?;
            runs.get_mut(id).and_then(|run| {
                // Completion reads these cached fields before the journal.
                // A durably cancelled turn can no longer be parked.
                run.quota_pause = None;
                run.quota_pause_error = None;
                (!run.executing && run.actor.is_none()).then(|| run.reservation.clone())
            })
        };
        if let Some(reservation) = reservation {
            reservation.settle(true, false)?;
        }
        self.services.queue.wake(scope);
        Ok(())
    }
    pub(super) fn cancel_journal_with_takeover(&self, id: &str, reason: &str, at: &str) -> AgentResult<()> {
        self.cancel_with_lease_takeover(id, reason, at, false)
    }

    // None for this writer or a new journal, Some(expired) for another writer.
    pub(super) fn foreign_grant_expired(&self, id: &str, at: &str) -> AgentResult<Option<bool>> {
        let lease = codevalanche_projects::fs::checked_path(
            self.store.journal_root(), &format!("leases/{id}.lease.json"), false,
        )?;
        // One a power cut left blank names no writer; the append settles it.
        let blank = || std::fs::read(&lease).is_ok_and(|bytes| bytes.iter().all(|byte| *byte == 0));
        if lease.try_exists()? && !blank() {
            let previous = codevalanche_projects::fs::read_json(&lease)?;
            if previous["ownerId"] != self.store.owner_id() {
                let expires = previous["expiresAt"].as_str()
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                    .ok_or_else(|| fail(LEASE_INVALID))?;
                let now = chrono::DateTime::parse_from_rfc3339(at)
                    .map_err(|_| fail(LEASE_INVALID))?;
                return Ok(Some(expires <= now));
            }
        }
        Ok(None)
    }

    pub(super) fn cancel_with_lease_takeover(
        &self,
        id: &str,
        reason: &str,
        at: &str,
        require_known_outcome: bool,
    ) -> AgentResult<()> {
        // A refused append remains the writer's published error. Prepare the
        // existing fenced takeover before the first cancellation append rather
        // than trying to recover that writer after a known lease refusal.
        if self.foreign_grant_expired(id, at)? == Some(true) {
            // The trusted owner re-reads and the writer atomically
            // verifies the exact grant. This preflight grants nothing.
            self.take_over_expired_run_lease(id, at)?;
        }
        let cancel = || cancel_journal_at_boundary(&self.store, id, reason, at, require_known_outcome);
        match cancel() {
            Ok(()) => Ok(()),
            Err(error) if error.code == "run_lease_expired_requires_takeover" => {
                self.take_over_expired_run_lease(id, at)?;
                cancel()
            }
            Err(error) => Err(error),
        }
    }
    /// End run's takeover of a log lease whose owner is gone: refused when the
    /// lease is this owner's own or still live.
    pub(super) fn take_over_expired_run_lease(&self, id: &str, at: &str) -> AgentResult<()> {
        let root = self.store.journal_root();
        let path = codevalanche_projects::fs::checked_path(
            root,
            &format!("leases/{id}.lease.json"),
            false,
        )?;
        let previous = codevalanche_projects::fs::read_json(&path)?;
        let expires = previous["expiresAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .ok_or_else(|| fail(LEASE_INVALID))?;
        let now = chrono::DateTime::parse_from_rfc3339(at)
            .map_err(|_| fail(LEASE_INVALID))?;
        if previous["ownerId"] == self.store.owner_id() || expires > now {
            return Err(fail(LEASE_HELD));
        }
        let expiry = (now + chrono::Duration::milliseconds(30_000))
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let grant = json!({"ownerId":self.store.owner_id(),"previousOwnerId":previous["ownerId"],"acquiredAt":at,"heartbeatAt":at,"expiresAt":expiry,"previousHeartbeatAt":previous["heartbeatAt"],"previousExpiresAt":previous["expiresAt"],"reason":"takeover"});
        // The existing writer rechecks this exact grant under its
        // lease/append locks. A race refuses; no live lease is seized.
        self.commit(id, "lease.takeover", &grant, at)?;
        Ok(())
    }
}

impl NativeRuntime {
    /// `abortCodevalancheDesktopActiveAgentRun`: the desktop's own abort of a
    /// live harness (actor source-abort and the host's stop), with no journal
    /// write and no queue pause; the durable cancel stays the caller's.
    /// S4: the processes the run's last normally ended turn left running
    /// (counted inside its containment when the turn ended), for the task's facts.
    pub fn turn_processes_left(&self, id: &str) -> Option<u32> {
        self.actor(id).ok().and_then(|actor| actor.turn_processes_left())
    }
    pub fn abort_active_run(&self, id: &str) {
        let answered = self
            .actor(id)
            .ok()
            .filter(|a| a.is_alive() || a.is_retained())
            .map(|actor| actor.stop().answered_before_abort)
            .unwrap_or(false);
        if let Ok(mut runs) = self.owned.lock() {
            if let Some(run) = runs.get_mut(id) {
                run.stop_requested.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = run.reservation.request_stop(answered);
            }
        }
    }
    /// `persistRecoveredRunConversation`: an ended run's turn written with that
    /// end (`desktop-run-assistant:<runId>`). Total: `false` when it was not.
    pub fn persist_recovered_run_conversation(&self, ctx: &AgentContext, id: &str) -> bool {
        self.try_persist_recovered_run_conversation(ctx, id, false).unwrap_or(false)
    }

    /// Startup distinguishes an ineligible or already-recorded reply from a
    /// failed read or write, which must remain eligible for a later pass.
    /// `only_missing` puts a stopped reply back where the conversation has none;
    /// without it the row is written again with the decision just taken.
    pub(super) fn try_persist_recovered_run_conversation(&self, ctx: &AgentContext, id: &str, only_missing: bool) -> AgentResult<bool> {
        let mut state = self.state_unchecked(id)?;
        if only_missing && super::recovery::resolved_send(state.logic_view()) {
            // This conversation may have opened before the running list. Do
            // this outside the journal index scan, after the archive checks.
            state = self.reconcile(ctx, id)?;
            if super::recovery::resolved_send(state.logic_view()) {
                // A live or indeterminate worker, or a journal grant from the
                // old process. Keep this id pending instead of losing it.
                return Err(fail("run_recovery_pending"));
            }
        }
        let view = state.logic_view();
        let scope = self.authorize_state(ctx, view)?;
        let failed_send = super::transcript::failed_external_turn(view);
        let stopped = only_missing && super::transcript::stopped_external_turn(view);
        if RunStatus::read(view) == Some(RunStatus::Finished) || failed_send || stopped {
            if view["actor"]["id"] != ctx.projects.owner_id
                || self.store.runtime_truth()?["truthMode"] != "durable"
                || self.services.conversations.conversation_gone(ctx, &scope)?
                || self.services.conversations.recorded_run_replies(ctx, &scope, &[id])? != [false] {
                return Ok(false);
            }
            let events = self.store.read_run_full_for_wire(id)?;
            let (Some(start), Some(finish)) = (events.first(), events.last()) else { return Ok(false) };
            let payload = &start.value["payload"];
            if start.value["kind"] != "run.started" || payload["actor"]["id"] != ctx.projects.owner_id
                || payload["workspace"]["id"] != scope.workspace_id
                || payload["workspace"]["conversationId"].as_str().unwrap_or("") != scope.conversation_id
                || payload["workspace"]["rootRef"] != scope.workspace()["rootRef"]
                || payload["nativeRunBinding"]["tenantId"].as_str().is_some_and(|tenant| tenant != ctx.projects.tenant_id)
                || crate::projection_legacy_strings::contains_shadows(&payload["workspace"], &start.shadows) {
                return Ok(false);
            }
            if failed_send {
                // A disconnection can leave a committed failure without its
                // conversation row. Repair only that row, never the delivery.
                let reason = &finish.value["payload"]["reason"];
                if payload["sendAdmissionKey"].as_str().is_none_or(str::is_empty)
                    || finish.value["kind"] != "run.failed" || !reason.is_string()
                    || reason != &view["failedReason"]
                {
                    return Ok(false);
                }
                let tool_id = format!("external_{id}");
                let Some(failure) = events.iter().rev().find(|event|
                    event.value["kind"] == "tool.failed"
                        && event.value["payload"]["toolCallId"] == tool_id
                        && event.value["payload"]["capabilityId"] == "external_agent.run"
                        && event.value["payload"]["providerId"] == "external-agent"
                        && event.value["payload"]["error"]["code"] == *reason
                ) else { return Ok(false) };
                let Ok(failure) = failure.try_value() else { return Ok(false) };
                let Ok(restored) = crate::kernel::replay_wire_events(&events).and_then(|state| state.try_value()) else { return Ok(false) };
                let answer = failure["payload"]["output"]["assistantMessage"].as_str();
                return self.persist_terminal(ctx, &scope, id, &restored, answer, true).map(|()| true);
            }
            if stopped {
                // What the agent had said by the Stop. A Stop before any words
                // has nothing to put back.
                let Ok(restored) = crate::kernel::replay_wire_events(&events).and_then(|state| state.try_value()) else { return Ok(false) };
                let answer = restored["toolCalls"].as_array().into_iter().flatten().rev()
                    .find(|tool| tool["capabilityId"] == "external_agent.run")
                    .and_then(|tool| tool["output"]["assistantMessage"].as_str())
                    .filter(|said| !said.trim().is_empty());
                let Some(answer) = answer else { return Ok(false) };
                return self.persist_terminal(ctx, &scope, id, &restored, Some(answer), true).map(|()| true);
            }
            if finish.value["kind"] != "run.finished"
                || finish.value["payload"]["reason"] != "external_agent_conversation_completed" {
                return Ok(false);
            }
            // Both native completion paths resolve the closing external tool
            // before committing this terminal reason. Use its result, not the
            // aggregate of all tools unless the closing result was empty.
            let Some(resolved) = events.iter().rev().find(|event| event.value["kind"] == "tool.resolved"
                && event.value["payload"]["capabilityId"] == "external_agent.run") else { return Ok(false) };
            let Ok(resolved) = resolved.try_value() else { return Ok(false) };
            let Some(answer) = resolved["payload"]["output"]["assistantMessage"].as_str() else { return Ok(false) };
            let Ok(restored) = crate::kernel::replay_wire_events(&events).and_then(|state| state.try_value()) else { return Ok(false) };
            return self.persist_terminal(ctx, &scope, id, &restored, Some(answer), true).map(|()| true);
        }
        // H112: a run whose choice a new run carried ended for that reason, not a Stop.
        let carried = (RunStatus::read(view) == Some(RunStatus::Cancelled) && view["recovery"]["handoffRunId"].is_string()).then(|| {
            match text(&view["recovery"]["lastDecision"]) {
                "repeat" => "The run was interrupted when Codevalanche restarted. It was repeated in a new run.",
                "verify" => "The run was interrupted when Codevalanche restarted. The agent was asked to check its last step in a new run.",
                _ => "The run was interrupted when Codevalanche restarted. It was continued in a new run.",
            }
        });
        // A handoff's stock sentence must not replace the text received
        // before the interruption. The journal already records that decision.
        let partial = super::recovery::partial_answer(view);
        Ok(self.publish_terminal_projection(ctx, &scope, id, view, partial.or(carried)))
    }
}
