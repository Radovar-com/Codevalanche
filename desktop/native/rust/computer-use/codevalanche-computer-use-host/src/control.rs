//! One independent withdrawal authority. No backend/COM/capture lock is held here.
use codevalanche_computer_use_protocol::{ComputerUseError, ComputerUseErrorCode, StopReason};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnedInputCleanup {
    Complete,
    Pending,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ControlScope {
    pub host_epoch: String,
    pub generation: Option<u64>,
    pub run_id: Option<String>,
    pub turn_id: Option<String>,
    pub session_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ControlRequest {
    pub control_seq: u64,
    pub scope: ControlScope,
    pub authority_epoch: u64,
    pub reason: StopReason,
    /// UTC Unix milliseconds. An expired deadline never prevents fencing.
    pub deadline: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ControlAppliedState {
    Stopping,
    Stopped,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopAck {
    pub host_epoch: String,
    pub control_seq: u64,
    pub scope: ControlScope,
    pub authority_epoch: u64,
    pub reason: StopReason,
    pub accepted_at: u64,
    pub fence_installed_at: u64,
    pub owned_input_cleanup: OwnedInputCleanup,
    pub completed_effects: Vec<u64>,
    pub unknown_effects: Vec<u64>,
    pub applied_state: ControlAppliedState,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlOwner {
    pub generation: u64,
    pub run_id: String,
    pub turn_id: String,
    pub session_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlSnapshot {
    pub host_epoch: String,
    pub authority_epoch: u64,
    pub owner: Option<ControlOwner>,
    pub fenced: bool,
    pub admission_closed: bool,
    pub cleanup: OwnedInputCleanup,
    pub in_flight_effects: usize,
}

#[derive(Clone)]
pub struct NativeControl(Arc<Inner>);
struct Inner {
    host_epoch: String,
    state: Mutex<State>,
    armed_generation: AtomicU64,
    revoked_generation: AtomicU64,
    escape_generation: AtomicU64,
    monitor_failure_generation: AtomicU64,
    service_started: AtomicBool,
    service_thread: OnceLock<std::thread::Thread>,
    cleanup: Box<dyn Fn() -> OwnedInputCleanup + Send + Sync>,
}
struct State {
    epoch: u64,
    next_effect: u64,
    last_control_seq: u64,
    current: Option<ControlOwner>,
    cleanup: OwnedInputCleanup,
    cleanup_running: bool,
    admission_closed: bool,
    /// CU3-26n: admission was closed only by the end of a run's turn, so it
    /// reopens by itself once that run's input is released and it is gone.
    reopen_when_settled: bool,
    effects: BTreeMap<u64, EffectState>,
    receipts: BTreeMap<u64, (ControlRequest, StopAck)>,
    escape_reason: bool,
    monitor_failure_seen: bool,
}
struct EffectState {
    in_flight: bool,
    completed: bool,
}

/// A positive admission, captured before any blocking backend work.
#[derive(Clone)]
pub struct ControlTicket {
    port: NativeControl,
    pub generation: u64,
}
pub struct EffectPermit {
    ticket: ControlTicket,
    id: u64,
    settled: bool,
}

impl NativeControl {
    pub fn new(
        host_epoch: String,
        cleanup: impl Fn() -> OwnedInputCleanup + Send + Sync + 'static,
    ) -> Self {
        Self(Arc::new(Inner {
            host_epoch,
            state: Mutex::new(State {
                epoch: 0,
                next_effect: 0,
                last_control_seq: 0,
                current: None,
                cleanup: OwnedInputCleanup::Complete,
                cleanup_running: false,
                admission_closed: false,
                reopen_when_settled: false,
                effects: BTreeMap::new(),
                receipts: BTreeMap::new(),
                escape_reason: false,
                monitor_failure_seen: false,
            }),
            armed_generation: AtomicU64::new(0),
            revoked_generation: AtomicU64::new(0),
            escape_generation: AtomicU64::new(0),
            monitor_failure_generation: AtomicU64::new(0),
            service_started: AtomicBool::new(false),
            service_thread: OnceLock::new(),
            cleanup: Box::new(cleanup),
        }))
    }
    pub fn host_epoch(&self) -> &str {
        &self.0.host_epoch
    }
    pub fn snapshot(&self) -> ControlSnapshot {
        let state = self.0.state.lock().unwrap_or_else(|e| e.into_inner());
        ControlSnapshot {
            host_epoch: self.0.host_epoch.clone(),
            authority_epoch: state.epoch,
            owner: state.current.clone(),
            fenced: self.fenced_generation(state.epoch),
            admission_closed: state.admission_closed,
            cleanup: state.cleanup,
            in_flight_effects: state.effects.values().filter(|v| v.in_flight).count(),
        }
    }
    pub(crate) fn begin_owner(
        &self,
        run_id: &str,
        turn_id: &str,
    ) -> Result<ControlTicket, ComputerUseError> {
        let mut state = self.0.state.lock().map_err(|_| unavailable())?;
        if !self.physical_escape_pending(state.epoch) {
            reopen_if_settled(&mut state);
        }
        if self.0.host_epoch.is_empty()
            || state.admission_closed
            || state.current.is_some()
            || state.cleanup_running
            || state.cleanup != OwnedInputCleanup::Complete
        {
            return Err(interrupted());
        }
        state.epoch = state.epoch.checked_add(1).ok_or_else(unavailable)?;
        state.effects.clear();
        state.escape_reason = false;
        state.monitor_failure_seen = false;
        let generation = state.epoch;
        state.current = Some(ControlOwner {
            generation,
            run_id: run_id.into(),
            turn_id: turn_id.into(),
            session_id: None,
        });
        self.0.armed_generation.store(generation, Ordering::Release);
        Ok(ControlTicket {
            port: self.clone(),
            generation,
        })
    }
    /// Called only by the trusted admission transport after a fresh positive
    /// authorization. A queued pre-Stop begin must not rearm this gate itself.
    pub fn rearm(&self, expected_authority_epoch: u64) -> Result<(), ComputerUseError> {
        let mut state = self.0.state.lock().map_err(|_| unavailable())?;
        if state.epoch != expected_authority_epoch
            || state.cleanup_running
            || state.cleanup != OwnedInputCleanup::Complete
            || state.effects.values().any(|v| v.in_flight)
            || state.current.is_some()
        {
            return Err(interrupted());
        }
        state.admission_closed = false;
        state.reopen_when_settled = false;
        Ok(())
    }
    pub(crate) fn bind_session(
        &self,
        ticket: &ControlTicket,
        session_id: &str,
    ) -> Result<(), ComputerUseError> {
        if !Arc::ptr_eq(&self.0, &ticket.port.0) {
            return Err(interrupted());
        }
        let mut state = self.0.state.lock().map_err(|_| unavailable())?;
        ticket.check()?;
        let owner = state
            .current
            .as_mut()
            .filter(|o| o.generation == ticket.generation)
            .ok_or_else(interrupted)?;
        owner.session_id = Some(session_id.into());
        Ok(())
    }
    pub(crate) fn finish_owner(&self, ticket: &ControlTicket) -> Result<(), ComputerUseError> {
        if !Arc::ptr_eq(&self.0, &ticket.port.0) {
            return Err(interrupted());
        }
        let mut state = self.0.state.lock().map_err(|_| unavailable())?;
        if state
            .current
            .as_ref()
            .is_none_or(|o| o.generation != ticket.generation)
            || state.cleanup_running
            || state.cleanup != OwnedInputCleanup::Complete
            || state.effects.values().any(|v| v.in_flight)
        {
            return Err(interrupted());
        }
        self.0
            .revoked_generation
            .fetch_max(ticket.generation, Ordering::AcqRel);
        // A quick worker must not retire the owner before the service has
        // absorbed an atomic Escape/monitor-loss latch and reopen admission.
        if self.physical_escape_pending(ticket.generation)
            || self.0.monitor_failure_generation.load(Ordering::Acquire) == ticket.generation
        {
            state.admission_closed = true;
            state.reopen_when_settled = false;
        }
        self.0.armed_generation.store(0, Ordering::Release);
        state.current = None;
        reopen_if_settled(&mut state);
        Ok(())
    }
    pub(crate) fn cleanup_may_retry(&self, ticket: Option<&ControlTicket>) -> bool {
        let Ok(state) = self.0.state.lock() else {
            return false;
        };
        let owns = match (state.current.as_ref(), ticket) {
            (None, None) => true,
            (Some(owner), Some(ticket)) => {
                Arc::ptr_eq(&self.0, &ticket.port.0) && owner.generation == ticket.generation
            }
            _ => false,
        };
        owns && !state.cleanup_running && !state.effects.values().any(|effect| effect.in_flight)
    }
    pub(crate) fn confirm_cleanup(&self, ticket: &ControlTicket, cleanup: OwnedInputCleanup) {
        if !Arc::ptr_eq(&self.0, &ticket.port.0) {
            return;
        }
        if let Ok(mut state) = self.0.state.lock() {
            if state
                .current
                .as_ref()
                .is_some_and(|o| o.generation == ticket.generation)
                && !state.cleanup_running
            {
                state.cleanup = cleanup;
                self.refresh_receipts(&mut state);
            }
        }
    }
    pub fn control(&self, request: ControlRequest) -> Result<StopAck, ComputerUseError> {
        let mut state = self.0.state.lock().map_err(|_| unavailable())?;
        if let Some((original, ack)) = state.receipts.get(&request.control_seq) {
            return if original == &request {
                Ok(ack.clone())
            } else {
                Err(interrupted())
            };
        }
        if request.control_seq == 0
            || request.control_seq <= state.last_control_seq
            || request.scope.host_epoch != self.0.host_epoch
            || request.authority_epoch != state.epoch
            || !scope_matches(&request.scope, state.current.as_ref())
        {
            return Err(interrupted());
        }
        // No backend, ledger, SDK or worker wait after taking this lock.
        self.0
            .revoked_generation
            .fetch_max(state.epoch, Ordering::AcqRel);
        // A stop the person asked for (or a stop of the whole host) wins over
        // an earlier turn-end stop that would have reopened by itself.
        state.reopen_when_settled = if state.admission_closed {
            state.reopen_when_settled && !closes_admission(&request)
        } else {
            !closes_admission(&request)
        };
        state.admission_closed = true;
        state.cleanup = OwnedInputCleanup::Pending;
        state.last_control_seq = request.control_seq;
        let now = crate::current_time_millis();
        let ack = StopAck {
            host_epoch: self.0.host_epoch.clone(),
            control_seq: request.control_seq,
            scope: request.scope.clone(),
            authority_epoch: request.authority_epoch,
            reason: request.reason,
            accepted_at: now,
            fence_installed_at: now,
            owned_input_cleanup: state.cleanup,
            completed_effects: vec![],
            unknown_effects: vec![],
            applied_state: ControlAppliedState::Stopping,
        };
        state.receipts.insert(request.control_seq, (request, ack));
        self.refresh_receipts(&mut state);
        let ack = state
            .receipts
            .get(&state.last_control_seq)
            .ok_or_else(unavailable)?
            .1
            .clone();
        drop(state);
        self.wake_cleanup();
        Ok(ack)
    }
    pub fn receipt(&self, control_seq: u64) -> Option<StopAck> {
        let mut state = self.0.state.lock().ok()?;
        self.absorb_escape(&mut state);
        self.refresh_receipts(&mut state);
        state.receipts.get(&control_seq).map(|(_, ack)| ack.clone())
    }
    /// The hook calls this only for a non-injected physical Escape-down.
    /// Key-up never clears it. No mutex, allocation or SDK in the callback.
    pub fn latch_physical_escape(&self) {
        let generation = self.0.armed_generation.load(Ordering::Acquire);
        if generation != 0 {
            self.0
                .revoked_generation
                .fetch_max(generation, Ordering::AcqRel);
            self.0
                .escape_generation
                .fetch_max(generation, Ordering::AcqRel);
            self.wake_cleanup();
        }
    }
    pub fn physical_escape_pending(&self, generation: u64) -> bool {
        self.0.escape_generation.load(Ordering::Acquire) == generation && generation != 0
    }
    pub(crate) fn latch_monitor_failure(&self) {
        let generation = self.0.armed_generation.load(Ordering::Acquire);
        if generation != 0 {
            self.0
                .revoked_generation
                .fetch_max(generation, Ordering::AcqRel);
            self.0
                .monitor_failure_generation
                .fetch_max(generation, Ordering::AcqRel);
            self.wake_cleanup();
        }
    }
    pub fn permits_own_input(&self) -> bool {
        let generation = self.0.armed_generation.load(Ordering::Acquire);
        generation != 0 && !self.fenced_generation(generation)
    }
    pub fn wake_cleanup(&self) {
        if let Some(thread) = self.0.service_thread.get() {
            thread.unpark();
        }
    }
    /// One service for this same authority. A stalled cleanup callback cannot
    /// stall fence installation or receipt inspection on the control transport.
    pub fn start_service(&self) -> Result<(), ComputerUseError> {
        if self.0.service_started.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let weak = Arc::downgrade(&self.0);
        let thread = std::thread::Builder::new()
            .name("computer-use-owned-cleanup".into())
            .spawn(move || {
                loop {
                    let Some(inner) = weak.upgrade() else {
                        break;
                    };
                    NativeControl(inner).service_cleanup();
                    // Keep only Weak while parked, so tests/host teardown can drop it.
                    std::thread::park_timeout(std::time::Duration::from_millis(100));
                }
            })
            .map_err(|_| {
                self.0.service_started.store(false, Ordering::Release);
                unavailable()
            })?;
        let _ = self.0.service_thread.set(thread.thread().clone());
        self.wake_cleanup();
        Ok(())
    }
    pub fn service_cleanup(&self) -> bool {
        let generation = {
            let Ok(mut state) = self.0.state.lock() else {
                return false;
            };
            self.absorb_escape(&mut state);
            if !state.admission_closed
                || state.cleanup_running
                || state.cleanup == OwnedInputCleanup::Complete
            {
                return false;
            }
            state.cleanup_running = true;
            state.epoch
        };
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.0.cleanup)()))
            .unwrap_or(OwnedInputCleanup::Unavailable);
        if let Ok(mut state) = self.0.state.lock() {
            if state.epoch == generation {
                state.cleanup_running = false;
                state.cleanup = outcome;
                self.refresh_receipts(&mut state);
                reopen_if_settled(&mut state);
            }
        }
        true
    }
    /// The same, for a Stop that answers at once: when the service thread is
    /// already in the middle of this cleanup, its outcome is waited for, at
    /// most `limit`. Otherwise a stop that worked was answered as unconfirmed.
    pub fn service_cleanup_within(&self, limit: std::time::Duration) {
        let start = std::time::Instant::now();
        while !self.service_cleanup() && self.cleanup_running() && start.elapsed() < limit {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    fn cleanup_running(&self) -> bool {
        self.0.state.lock().is_ok_and(|state| state.cleanup_running)
    }
    pub(crate) fn begin_effect(
        &self,
        ticket: &ControlTicket,
    ) -> Result<EffectPermit, ComputerUseError> {
        if !Arc::ptr_eq(&self.0, &ticket.port.0) {
            return Err(interrupted());
        }
        let mut state = self.0.state.lock().map_err(|_| unavailable())?;
        ticket.check()?;
        if state
            .current
            .as_ref()
            .is_none_or(|o| o.generation != ticket.generation)
        {
            return Err(interrupted());
        }
        state.next_effect = state.next_effect.checked_add(1).ok_or_else(unavailable)?;
        let id = state.next_effect;
        state.effects.insert(
            id,
            EffectState {
                in_flight: true,
                completed: false,
            },
        );
        state.cleanup = OwnedInputCleanup::Pending;
        Ok(EffectPermit {
            ticket: ticket.clone(),
            id,
            settled: false,
        })
    }
    fn fenced_generation(&self, generation: u64) -> bool {
        generation != 0 && self.0.revoked_generation.load(Ordering::Acquire) >= generation
    }
    pub fn withdrawal_reason(&self, generation: u64) -> Option<StopReason> {
        if !self.fenced_generation(generation) {
            return None;
        }
        if self.physical_escape_pending(generation) {
            return Some(StopReason::EscapePressed);
        }
        if self.0.monitor_failure_generation.load(Ordering::Acquire) == generation {
            return Some(StopReason::OwnerExited);
        }
        let state = self.0.state.lock().ok()?;
        state
            .receipts
            .values()
            .rev()
            .find(|(r, _)| r.authority_epoch == generation)
            .map(|(r, _)| r.reason)
    }
    fn absorb_escape(&self, state: &mut State) {
        if state.epoch != 0
            && self.0.monitor_failure_generation.load(Ordering::Acquire) == state.epoch
            && state.current.is_some()
        {
            if !state.monitor_failure_seen {
                state.cleanup = OwnedInputCleanup::Pending;
            }
            state.monitor_failure_seen = true;
            state.admission_closed = true;
            state.reopen_when_settled = false;
        }
        if self.physical_escape_pending(state.epoch) && state.current.is_some() {
            if !state.escape_reason {
                state.cleanup = OwnedInputCleanup::Pending;
            }
            state.escape_reason = true;
            state.admission_closed = true;
            state.reopen_when_settled = false;
        }
    }
    fn refresh_receipts(&self, state: &mut State) {
        let in_flight = state.effects.values().any(|v| v.in_flight);
        let complete: Vec<_> = state
            .effects
            .iter()
            .filter(|(_, v)| !v.in_flight && v.completed)
            .map(|(id, _)| *id)
            .collect();
        let unknown: Vec<_> = state
            .effects
            .iter()
            .filter(|(_, v)| v.in_flight || !v.completed)
            .map(|(id, _)| *id)
            .collect();
        for (_, ack) in state
            .receipts
            .values_mut()
            .filter(|(r, _)| r.authority_epoch == state.epoch)
        {
            ack.owned_input_cleanup = state.cleanup;
            ack.completed_effects = complete.clone();
            ack.unknown_effects = unknown.clone();
            ack.applied_state = if state.cleanup == OwnedInputCleanup::Complete && !in_flight {
                ControlAppliedState::Stopped
            } else {
                ControlAppliedState::Unknown
            };
        }
    }
}
impl ControlTicket {
    pub fn check(&self) -> Result<(), ComputerUseError> {
        if self.port.fenced_generation(self.generation) {
            Err(interrupted())
        } else {
            Ok(())
        }
    }
}
impl EffectPermit {
    pub fn check(&self) -> Result<(), ComputerUseError> {
        self.ticket.check()
    }
    pub fn complete(mut self) {
        self.settle(true);
    }
    pub fn unknown(mut self) {
        self.settle(false);
    }
    fn settle(&mut self, completed: bool) {
        if self.settled {
            return;
        }
        if let Ok(mut state) = self.ticket.port.0.state.lock() {
            if state.epoch == self.ticket.generation {
                if let Some(effect) = state.effects.get_mut(&self.id) {
                    effect.in_flight = false;
                    effect.completed = completed;
                }
                // An effect might finish after an earlier empty cleanup scan.
                if state.admission_closed {
                    state.cleanup = OwnedInputCleanup::Pending;
                }
                self.ticket.port.refresh_receipts(&mut state);
            }
        }
        self.settled = true;
        self.ticket.port.wake_cleanup();
    }
}
impl Drop for EffectPermit {
    fn drop(&mut self) {
        self.settle(false);
    }
}
fn scope_matches(scope: &ControlScope, owner: Option<&ControlOwner>) -> bool {
    if scope.generation.is_none()
        && scope.run_id.is_none()
        && scope.turn_id.is_none()
        && scope.session_id.is_none()
    {
        return true;
    }
    owner.is_some_and(|o| {
        scope.generation == Some(o.generation)
            && scope.run_id.as_deref() == Some(&o.run_id)
            && scope.turn_id.as_deref() == Some(&o.turn_id)
            && scope
                .session_id
                .as_ref()
                .is_none_or(|s| Some(s) == o.session_id.as_ref())
    })
}
/// CU3-26n: which stops make the next session ask the person again.
///
/// Every stop fences the generation it hits and closes admission until the
/// owned input is released, so nothing the stopped owner had queued can act
/// afterwards. Only a stop the person asked for (Stop, Esc) or a stop of the
/// whole host (Codevalanche lost its controller) keeps it closed after that.
/// The end of one run's turn does not: before, every message the agent
/// finished closed Computer Use, and in the next message even opening File
/// Explorer failed with "authority was withdrawn" while nothing could ask
/// the person to reopen it.
fn closes_admission(request: &ControlRequest) -> bool {
    request.reason.withdraws_approval() || request.scope.run_id.is_none()
}
/// Reopens an admission closed only by a turn-end stop, once its cleanup is
/// confirmed, no owner remains and nothing is still acting.
fn reopen_if_settled(state: &mut State) {
    if state.admission_closed
        && state.reopen_when_settled
        && state.current.is_none()
        && !state.cleanup_running
        && state.cleanup == OwnedInputCleanup::Complete
        && !state.effects.values().any(|v| v.in_flight)
    {
        state.admission_closed = false;
        state.reopen_when_settled = false;
    }
}
fn interrupted() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::Interrupted,
        "Native Computer Use authority was withdrawn or does not match this generation.",
        false,
    )
}
fn unavailable() -> ComputerUseError {
    ComputerUseError::new(
        ComputerUseErrorCode::Unavailable,
        "Native Computer Use control is unavailable.",
        false,
    )
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
mod tests {
    use super::*;
    #[test]
    fn v203_cleanup_retry_requires_settled_effects_and_the_same_positive_owner() {
        let port = NativeControl::new("retry-owner".into(), || OwnedInputCleanup::Complete);
        let owner = port.begin_owner("run", "turn").unwrap();
        assert!(port.cleanup_may_retry(Some(&owner)));
        assert!(!port.cleanup_may_retry(None));
        let effect = port.begin_effect(&owner).unwrap();
        assert!(!port.cleanup_may_retry(Some(&owner)));
        effect.unknown();
        assert!(port.cleanup_may_retry(Some(&owner)));
        let other = NativeControl::new("other".into(), || OwnedInputCleanup::Complete)
            .begin_owner("run", "turn")
            .unwrap();
        assert!(!port.cleanup_may_retry(Some(&other)));
    }
    #[test]
    fn v203_fast_cleanup_cannot_reopen_an_unabsorbed_physical_latch() {
        let port = NativeControl::new("fast-retire".into(), || OwnedInputCleanup::Complete);
        let owner = port.begin_owner("run", "turn").unwrap();
        port.latch_physical_escape();
        port.confirm_cleanup(&owner, OwnedInputCleanup::Complete);
        port.finish_owner(&owner).unwrap();
        assert!(port.begin_owner("queued", "turn").is_err());
        port.rearm(owner.generation).unwrap();
        assert!(port.begin_owner("authorized", "turn").is_ok());
    }
    #[test]
    fn v203_cleanup_service_in_progress_is_not_worker_settlement() {
        let (entered, entry) = std::sync::mpsc::channel();
        let (release, gate) = std::sync::mpsc::channel();
        let gate = Mutex::new(gate);
        let port = NativeControl::new("cleanup-running".into(), move || {
            entered.send(()).unwrap();
            gate.lock().unwrap().recv().unwrap();
            OwnedInputCleanup::Complete
        });
        let owner = port.begin_owner("run", "turn").unwrap();
        port.control(stop(&port, 1)).unwrap();
        let service = port.clone();
        let worker = std::thread::spawn(move || service.service_cleanup());
        entry
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        let may_retry = port.cleanup_may_retry(Some(&owner));
        release.send(()).unwrap();
        worker.join().unwrap();
        assert!(!may_retry);
        assert!(port.cleanup_may_retry(Some(&owner)));
    }
    /// 1 Jan 2027: Stop answered "unconfirmed" when the service thread was in
    /// the middle of the same cleanup.
    #[test]
    fn a_stop_waits_for_the_cleanup_already_running_but_not_forever() {
        let (entered, entry) = std::sync::mpsc::channel();
        let (release, gate) = std::sync::mpsc::channel();
        let gate = Mutex::new(gate);
        let port = NativeControl::new("stop-waits".into(), move || {
            entered.send(()).unwrap();
            gate.lock().unwrap().recv().unwrap();
            OwnedInputCleanup::Complete
        });
        port.control(stop(&port, 1)).unwrap();
        let service = port.clone();
        let worker = std::thread::spawn(move || service.service_cleanup());
        entry
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        port.service_cleanup_within(std::time::Duration::from_millis(20));
        let held = port.receipt(1).unwrap();
        assert_ne!(held.applied_state, ControlAppliedState::Stopped);
        release.send(()).unwrap();
        port.service_cleanup_within(std::time::Duration::from_secs(5));
        let done = port.receipt(1).unwrap();
        worker.join().unwrap();
        assert_eq!(done.applied_state, ControlAppliedState::Stopped);
        assert_eq!(done.owned_input_cleanup, OwnedInputCleanup::Complete);
    }
    fn stop(port: &NativeControl, seq: u64) -> ControlRequest {
        let snap = port.snapshot();
        ControlRequest {
            control_seq: seq,
            scope: ControlScope {
                host_epoch: snap.host_epoch,
                generation: None,
                run_id: None,
                turn_id: None,
                session_id: None,
            },
            authority_epoch: snap.authority_epoch,
            reason: StopReason::UserRequested,
            deadline: 0,
        }
    }
    /// CU3-26n: the end of a run's turn fences that run but leaves the next
    /// run free to start; Stop, Esc and a lost controller still close it.
    #[test]
    fn only_a_person_stop_or_a_host_stop_closes_admission() {
        for (reason, scoped, closes) in [
            (StopReason::OwnerExited, true, false),
            (StopReason::RunCancelled, true, false),
            (StopReason::AgentRequested, true, false),
            (StopReason::UserRequested, true, true),
            (StopReason::EscapePressed, true, true),
            (StopReason::OwnerExited, false, true),
        ] {
            let port = NativeControl::new("turn-end".into(), || OwnedInputCleanup::Complete);
            let ticket = port.begin_owner("run", "turn").unwrap();
            let mut request = stop(&port, 1);
            request.reason = reason;
            if scoped {
                request.scope.generation = Some(ticket.generation);
                request.scope.run_id = Some("run".into());
                request.scope.turn_id = Some("turn".into());
            }
            port.control(request).unwrap();
            assert!(ticket.check().is_err(), "{reason:?}: the stopped run is fenced");
            port.service_cleanup();
            port.finish_owner(&ticket).unwrap();
            assert_eq!(port.snapshot().admission_closed, closes, "{reason:?} scoped={scoped}");
            assert_eq!(port.begin_owner("next-run", "turn").is_ok(), !closes, "{reason:?} scoped={scoped}");
        }
    }
    #[test]
    fn priority_control_fences_an_unpublished_admission_before_worker_returns() {
        let port = NativeControl::new("boot".into(), || OwnedInputCleanup::Complete);
        let ticket = port.begin_owner("run", "turn").unwrap();
        let req = stop(&port, 1);
        let ack = port.control(req.clone()).unwrap();
        assert!(ticket.check().is_err());
        assert!(port.bind_session(&ticket, "late-session").is_err());
        assert_eq!(ack.owned_input_cleanup, OwnedInputCleanup::Pending);
        port.service_cleanup();
        assert_eq!(
            port.receipt(1).unwrap().applied_state,
            ControlAppliedState::Stopped
        );
        assert_eq!(
            port.control(req).unwrap().applied_state,
            ControlAppliedState::Stopped
        );
        assert!(port.begin_owner("queued-old-run", "turn").is_err());
        port.finish_owner(&ticket).unwrap();
        assert!(port.begin_owner("queued-old-run", "turn").is_err());
        port.rearm(ticket.generation).unwrap();
        let next = port.begin_owner("new-run", "turn").unwrap();
        assert!(next.generation > ticket.generation);
        assert!(ticket.check().is_err());
        assert!(next.check().is_ok());
    }
    #[test]
    fn priority_control_blocked_effect_stays_unknown_even_after_empty_cleanup() {
        let held = Arc::new(AtomicBool::new(false));
        let sink = held.clone();
        let port = NativeControl::new("boot".into(), move || {
            sink.store(false, Ordering::Release);
            OwnedInputCleanup::Complete
        });
        let ticket = port.begin_owner("run", "turn").unwrap();
        let effect = port.begin_effect(&ticket).unwrap();
        let ack = port.control(stop(&port, 1)).unwrap();
        assert_eq!(ack.unknown_effects.len(), 1);
        assert_eq!(ack.applied_state, ControlAppliedState::Unknown);
        port.service_cleanup();
        assert_eq!(
            port.receipt(1).unwrap().applied_state,
            ControlAppliedState::Unknown
        );
        assert!(effect.check().is_err());
        // Counterexample: SDK was already in flight and accepted a down late.
        held.store(true, Ordering::Release);
        effect.unknown();
        assert_eq!(
            port.receipt(1).unwrap().owned_input_cleanup,
            OwnedInputCleanup::Pending
        );
        assert!(port.finish_owner(&ticket).is_err());
        port.service_cleanup();
        assert!(!held.load(Ordering::Acquire));
        let final_ack = port.receipt(1).unwrap();
        assert_eq!(final_ack.applied_state, ControlAppliedState::Stopped);
        assert_eq!(
            final_ack.unknown_effects.len(),
            1,
            "past uncertain effect is never relabeled completed"
        );
    }
    #[test]
    fn priority_control_receipt_and_fence_do_not_wait_for_cleanup_sdk() {
        let (entered, entry) = std::sync::mpsc::channel();
        let (release, gate) = std::sync::mpsc::channel();
        let gate = Mutex::new(gate);
        let port = NativeControl::new("boot".into(), move || {
            entered.send(()).unwrap();
            gate.lock().unwrap().recv().unwrap();
            OwnedInputCleanup::Complete
        });
        let ticket = port.begin_owner("run", "turn").unwrap();
        port.control(stop(&port, 1)).unwrap();
        let service = port.clone();
        let thread = std::thread::spawn(move || service.service_cleanup());
        entry
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap();
        let snapshot = (
            ticket.check().is_err(),
            port.receipt(1).unwrap(),
            port.begin_owner("next", "turn").is_err(),
        );
        release.send(()).unwrap();
        thread.join().unwrap();
        assert!(snapshot.0 && snapshot.2);
        assert_ne!(snapshot.1.applied_state, ControlAppliedState::Stopped);
        assert_eq!(
            port.receipt(1).unwrap().applied_state,
            ControlAppliedState::Stopped
        );
    }
    #[test]
    fn priority_control_rejects_wrong_boot_epoch_owner_and_reused_sequence_payload() {
        let port = NativeControl::new("boot".into(), || OwnedInputCleanup::Complete);
        let ticket = port.begin_owner("run", "turn").unwrap();
        for mutate in 0..4 {
            let mut req = stop(&port, 1);
            match mutate {
                0 => req.scope.host_epoch = "foreign".into(),
                1 => req.authority_epoch += 1,
                2 => req.scope.run_id = Some("foreign".into()),
                _ => req.scope.generation = Some(ticket.generation + 1),
            }
            assert!(port.control(req).is_err());
            assert!(ticket.check().is_ok());
        }
        let req = stop(&port, 1);
        port.control(req.clone()).unwrap();
        let mut changed = req.clone();
        changed.deadline = 1;
        assert!(port.control(changed).is_err());
        assert!(port.control(req).is_ok());
    }
    #[test]
    fn priority_control_old_receipt_and_effect_cannot_mutate_a_new_owner() {
        let port = NativeControl::new("boot".into(), || OwnedInputCleanup::Complete);
        let old = port.begin_owner("run", "turn").unwrap();
        let req = stop(&port, 1);
        port.control(req.clone()).unwrap();
        port.service_cleanup();
        port.finish_owner(&old).unwrap();
        port.rearm(old.generation).unwrap();
        let fresh = port.begin_owner("next", "turn").unwrap();
        assert!(
            port.control(req.clone()).is_ok(),
            "idempotent old receipt remains inspectable"
        );
        assert!(fresh.check().is_ok());
        let mut replay = req;
        replay.control_seq = 2;
        assert!(port.control(replay).is_err());
        assert!(port.begin_effect(&old).is_err());
        let foreign = NativeControl::new("different".into(), || OwnedInputCleanup::Complete)
            .begin_owner("other", "turn")
            .unwrap();
        assert!(port.begin_effect(&foreign).is_err());
        assert!(fresh.check().is_ok());
    }
    #[test]
    fn priority_control_physical_pulse_latches_without_worker_or_idle_poll() {
        let cleanups = Arc::new(AtomicU64::new(0));
        let counter = cleanups.clone();
        let port = NativeControl::new("boot".into(), move || {
            counter.fetch_add(1, Ordering::AcqRel);
            OwnedInputCleanup::Complete
        });
        let ticket = port.begin_owner("run", "turn").unwrap();
        port.latch_physical_escape(); // release does not clear the latch
        assert!(ticket.check().is_err());
        assert!(!port.permits_own_input());
        assert!(port.physical_escape_pending(ticket.generation));
        port.service_cleanup();
        assert_eq!(cleanups.load(Ordering::Acquire), 1);
        assert_eq!(
            port.withdrawal_reason(ticket.generation),
            Some(StopReason::EscapePressed)
        );
        port.service_cleanup();
        assert_eq!(cleanups.load(Ordering::Acquire), 1);
    }
    #[test]
    fn priority_control_pending_owned_input_never_promotes_terminal_or_rearms() {
        let outcome = Arc::new(AtomicBool::new(false));
        let ready = outcome.clone();
        let port = NativeControl::new("boot".into(), move || {
            if ready.load(Ordering::Acquire) {
                OwnedInputCleanup::Complete
            } else {
                OwnedInputCleanup::Pending
            }
        });
        let ticket = port.begin_owner("run", "turn").unwrap();
        port.control(stop(&port, 1)).unwrap();
        port.service_cleanup();
        assert_eq!(
            port.receipt(1).unwrap().applied_state,
            ControlAppliedState::Unknown
        );
        assert!(port.finish_owner(&ticket).is_err());
        assert!(port.rearm(ticket.generation).is_err());
        outcome.store(true, Ordering::Release);
        port.service_cleanup();
        assert_eq!(
            port.receipt(1).unwrap().applied_state,
            ControlAppliedState::Stopped
        );
    }
}
