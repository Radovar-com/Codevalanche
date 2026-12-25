//! Optional request-driven residency for the one Node sidecar.
//!
//! Admission, idle expiry and sleep commit share one gate. A request reserves a
//! lease before asking for a wake and retains it until its response stream ends.
//! Sleep never waits for an observer or an OS operation while holding that gate.
//! Missing coverage is Unknown: it cannot authorize ending the process.

use std::cell::Cell;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};
#[path = "demand_readiness.rs"]
mod readiness;
pub use readiness::ReadinessProbe;

pub const IDLE_MINUTES_ENV: &str = "CODEVALANCHE_DESKTOP_NODE_IDLE_MINUTES";
const DEFAULT_IDLE_MINUTES: u64 = 5;
const MAX_IDLE_MINUTES: u64 = 1_440;

thread_local! {
    static OBSERVATION_DEPTH: Cell<usize> = const { Cell::new(0) };
}

/// Only the read-only blocker census may bypass its own request-admission gate.
/// A different thread always takes a lease, including while the census runs.
pub fn observation_in_progress() -> bool {
    OBSERVATION_DEPTH.with(|depth| depth.get() != 0)
}

struct ObservationScope;

impl ObservationScope {
    fn enter() -> Self {
        OBSERVATION_DEPTH.with(|depth| depth.set(depth.get().saturating_add(1)));
        Self
    }
}

impl Drop for ObservationScope {
    fn drop(&mut self) {
        OBSERVATION_DEPTH.with(|depth| depth.set(depth.get().saturating_sub(1)));
    }
}

#[derive(Clone, Copy, Debug)]
pub struct DemandConfig {
    pub enabled: bool,
    pub idle_timeout: Duration,
    /// Bounds a queued request, including the request that triggers the wake.
    /// The launch callback must also honor the supervisor's shutdown flag.
    pub wait_timeout: Duration,
}

impl DemandConfig {
    pub fn from_environment() -> Self {
        Self::from_values(
            None,
            std::env::var(IDLE_MINUTES_ENV).ok().as_deref(),
        )
    }

    pub fn from_values(enabled: Option<&str>, idle_minutes: Option<&str>) -> Self {
        let minutes = idle_minutes
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|value| (1..=MAX_IDLE_MINUTES).contains(value))
            .unwrap_or(DEFAULT_IDLE_MINUTES);
        Self {
            enabled: enabled == Some("1"),
            idle_timeout: Duration::from_secs(minutes * 60),
            wait_timeout: Duration::from_secs(60),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DemandPhase {
    Dormant,
    Running,
    Waking,
    Sleeping,
    Stopped,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdleObservation {
    /// The observer covers every producer that requires Node to remain alive.
    Idle,
    Busy,
    Unknown,
}

pub type Transition = Arc<dyn Fn() -> Result<(), String> + Send + Sync>;
pub type IdleObserver = Arc<dyn Fn() -> IdleObservation + Send + Sync>;

struct State {
    phase: DemandPhase,
    active: usize,
    last_activity: Instant,
    wake_sequence: u64,
    failed_wake: Option<(u64, String)>,
    observer: Option<IdleObserver>,
    observer_revision: u64,
}

pub struct NodeDemand {
    config: DemandConfig,
    state: Mutex<State>,
    changed: Condvar,
    wake: Transition,
    sleep: Transition,
    readiness: readiness::Readiness,
}

/// A lease covers both waiting for Node and the complete downstream response.
/// It carries no request content or credentials.
pub struct RequestLease {
    demand: Option<Arc<NodeDemand>>,
    /// A background read never counts as activity when it ends.
    background: bool,
}

impl NodeDemand {
    pub fn new(
        config: DemandConfig,
        initial_running: bool,
        wake: Transition,
        sleep: Transition,
    ) -> Arc<Self> {
        Arc::new(Self {
            config,
            state: Mutex::new(State {
                phase: if initial_running || !config.enabled {
                    DemandPhase::Running
                } else {
                    DemandPhase::Dormant
                },
                active: 0,
                last_activity: Instant::now(),
                wake_sequence: 0,
                failed_wake: None,
                observer: None,
                observer_revision: 0,
            }),
            changed: Condvar::new(),
            wake,
            sleep,
            readiness: readiness::Readiness::new(),
        })
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub fn set_observer(&self, observer: IdleObserver) {
        let mut state = self.lock();
        state.observer = Some(observer);
        state.observer_revision = state.observer_revision.saturating_add(1);
    }

    pub fn phase(&self) -> DemandPhase {
        self.lock().phase
    }

    pub fn active_count(&self) -> usize {
        self.lock().active
    }

    /// Test seam: waits until `ready(phase, active leases)` holds. It is
    /// checked again on every lease and phase change, for at most `timeout`;
    /// the answer is the last check.
    #[cfg(test)]
    pub(crate) fn wait_until(
        &self,
        timeout: Duration,
        mut ready: impl FnMut(DemandPhase, usize) -> bool,
    ) -> bool {
        let state = self.lock();
        let (state, _) = self
            .changed
            .wait_timeout_while(state, timeout, |state| !ready(state.phase, state.active))
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        ready(state.phase, state.active)
    }

    pub fn require_readiness(&self) {
        self.readiness.require();
    }
    pub fn set_readiness_probe(&self, probe: ReadinessProbe) {
        self.readiness.set_probe(probe);
    }
    pub fn wait_ready(&self) -> Result<(), String> {
        self.readiness.wait(self.config.wait_timeout)
    }
    pub fn readiness_epoch(&self) -> Arc<std::sync::atomic::AtomicU64> {
        self.readiness.epoch()
    }

    /// Admits exactly one request. All callers in the same wake share one
    /// launcher; a caller that times out never starts a replacement launcher.
    pub fn acquire(self: &Arc<Self>) -> Result<RequestLease, String> {
        if !self.config.enabled {
            return Ok(RequestLease { demand: None, background: false });
        }
        let deadline = Instant::now()
            .checked_add(self.config.wait_timeout)
            .unwrap_or_else(Instant::now);
        let mut state = self.lock();
        if state.phase == DemandPhase::Stopped {
            return Err("node_demand_stopped".into());
        }
        // Finish refusing the old wave before accepting a new one. Its error
        // then cannot be overwritten while an old queued caller still needs it.
        if state.phase == DemandPhase::Dormant && state.active != 0 {
            if let Some((_, error)) = &state.failed_wake {
                return Err(error.clone());
            }
        }
        state.active = state
            .active
            .checked_add(1)
            .ok_or_else(|| "node_demand_capacity".to_owned())?;
        let mut joined_wake = None;
        loop {
            // Check the joined wave before Running: a new request may already
            // have completed a later wake when this refused caller is scheduled.
            if let Some((sequence, error)) = &state.failed_wake {
                if joined_wake == Some(*sequence) {
                    let error = error.clone();
                    Self::release_locked(&mut state);
                    return Err(error);
                }
            }
            match state.phase {
                DemandPhase::Running => {
                    return Ok(RequestLease {
                        demand: Some(self.clone()),
                        background: false,
                    });
                }
                DemandPhase::Stopped => {
                    Self::release_locked(&mut state);
                    return Err("node_demand_stopped".into());
                }
                DemandPhase::Dormant => {
                    let Some(sequence) = state.wake_sequence.checked_add(1) else {
                        Self::release_locked(&mut state);
                        return Err("node_demand_sequence_exhausted".into());
                    };
                    state.wake_sequence = sequence;
                    state.phase = DemandPhase::Waking;
                    joined_wake = Some(sequence);
                    drop(state);
                    let demand = self.clone();
                    // OS launch/readiness is never on a proxy executor thread,
                    // and no gate is held across it. The phase is reserved
                    // before spawning, so concurrent callers cannot duplicate it.
                    let spawned = std::thread::Builder::new()
                        .name("codevalanche-node-demand-wake".into())
                        .spawn(move || demand.finish_wake(sequence));
                    state = self.lock();
                    if spawned.is_err() {
                        if state.phase != DemandPhase::Stopped {
                            state.failed_wake =
                                Some((sequence, "node_demand_worker_unavailable".into()));
                            state.phase = DemandPhase::Dormant;
                        }
                        self.changed.notify_all();
                    }
                    continue;
                }
                DemandPhase::Waking => {
                    joined_wake.get_or_insert(state.wake_sequence);
                }
                DemandPhase::Sleeping => {}
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                Self::release_locked(&mut state);
                return Err("node_demand_wake_timeout".into());
            }
            let waited = self.changed.wait_timeout(state, remaining);
            state = match waited {
                Ok((state, _)) => state,
                Err(poisoned) => poisoned.into_inner().0,
            };
        }
    }

    /// Admits a background poll (periodic usage, focus refresh) only while
    /// Node is already running. It holds off sleep for its own response but
    /// never wakes Node and never extends the idle window, so a poll whose
    /// cadence matches the idle timeout cannot keep Node resident.
    pub fn acquire_background(self: &Arc<Self>) -> Result<RequestLease, String> {
        if !self.config.enabled {
            return Ok(RequestLease { demand: None, background: true });
        }
        let mut state = self.lock();
        if state.phase != DemandPhase::Running {
            return Err("node_demand_background_dormant".into());
        }
        state.active = state
            .active
            .checked_add(1)
            .ok_or_else(|| "node_demand_capacity".to_owned())?;
        Ok(RequestLease {
            demand: Some(self.clone()),
            background: true,
        })
    }

    fn finish_wake(&self, sequence: u64) {
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.wake)()))
            .unwrap_or_else(|_| Err("node_demand_wake_panicked".into()));
        let mut state = self.lock();
        if state.phase != DemandPhase::Stopped && state.wake_sequence == sequence {
            match outcome {
                Ok(()) => {
                    // A later successful wave begins only after the failed
                    // wave drained. Its refusal must not escape into requests
                    // queued during a subsequent intentional sleep.
                    state.failed_wake = None;
                    state.phase = DemandPhase::Running;
                }
                Err(error) => {
                    state.failed_wake = Some((sequence, error));
                    state.phase = DemandPhase::Dormant;
                }
            }
            state.last_activity = Instant::now();
        }
        self.changed.notify_all();
    }

    /// Attempts one idle cut. New requests reserve their leases under the same
    /// gate, so they either cancel an uncommitted sleep or wait for the completed
    /// stop and its next wake. They can never forward into a stopping process.
    pub fn try_sleep(self: &Arc<Self>, now: Instant) -> Result<bool, String> {
        if !self.config.enabled {
            return Ok(false);
        }
        let (observer, revision) = {
            let mut state = self.lock();
            if state.phase != DemandPhase::Running
                || state.active != 0
                || now.saturating_duration_since(state.last_activity) < self.config.idle_timeout
            {
                return Ok(false);
            }
            state.phase = DemandPhase::Sleeping;
            (state.observer.clone(), state.observer_revision)
        };
        let observation = observer
            .and_then(|observe| {
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    let _scope = ObservationScope::enter();
                    observe()
                }))
                .ok()
            })
            .unwrap_or(IdleObservation::Unknown);
        {
            let mut state = self.lock();
            if state.phase == DemandPhase::Stopped {
                return Err("node_demand_stopped".into());
            }
            if observation != IdleObservation::Idle
                || revision != state.observer_revision
                || state.active != 0
            {
                state.phase = DemandPhase::Running;
                self.changed.notify_all();
                return Ok(false);
            }
            // Sleep is committed. Admission may now queue, but cannot return a
            // usable lease until this callback finishes and a wake is ready.
        }
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (self.sleep)()))
            .unwrap_or_else(|_| Err("node_demand_sleep_panicked".into()));
        let mut state = self.lock();
        if state.phase != DemandPhase::Stopped {
            state.phase = if outcome.is_ok() {
                DemandPhase::Dormant
            } else {
                // A failed containment/stop must not authorize a duplicate
                // process. The owning supervisor remains responsible for it.
                DemandPhase::Running
            };
            state.last_activity = Instant::now();
        }
        self.changed.notify_all();
        outcome.map(|()| true)
    }

    pub fn stop(&self) {
        self.readiness.stop();
        let mut state = self.lock();
        state.phase = DemandPhase::Stopped;
        self.changed.notify_all();
    }

    fn release_locked(state: &mut State) {
        state.active = state.active.saturating_sub(1);
        state.last_activity = Instant::now();
    }
}

impl Drop for RequestLease {
    fn drop(&mut self) {
        if let Some(demand) = self.demand.take() {
            let mut state = demand.lock();
            if self.background {
                state.active = state.active.saturating_sub(1);
            } else {
                NodeDemand::release_locked(&mut state);
            }
            demand.changed.notify_all();
        }
    }
}
