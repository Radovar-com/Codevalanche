//! Session/generation preparation is distinct from HTTP health: trusted native
//! bootstrap traffic must run while ordinary queued requests still wait.
use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};
pub type ReadinessProbe = Arc<dyn Fn() -> Result<bool, String> + Send + Sync>;
struct State {
    required: bool,
    probe: Option<ReadinessProbe>,
}
pub(super) struct Readiness {
    state: Mutex<State>,
    changed: Condvar,
    epoch: Arc<AtomicU64>,
    stopped: AtomicBool,
}
impl Readiness {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State {
                required: false,
                probe: None,
            }),
            changed: Condvar::new(),
            epoch: Arc::new(AtomicU64::new(0)),
            stopped: AtomicBool::new(false),
        }
    }
    pub fn require(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.required = true;
    }
    pub fn set_probe(&self, probe: ReadinessProbe) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.probe = Some(probe);
        self.changed.notify_all();
    }
    pub fn epoch(&self) -> Arc<AtomicU64> {
        self.epoch.clone()
    }
    pub fn stop(&self) {
        self.stopped.store(true, Ordering::Release);
        self.changed.notify_all();
    }
    pub fn wait(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now()
            .checked_add(timeout)
            .unwrap_or_else(Instant::now);
        loop {
            if self.stopped.load(Ordering::Acquire) {
                return Err("node_demand_stopped".into());
            }
            let epoch = self.epoch.load(Ordering::Acquire);
            let probe = {
                let state = self
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                // Account/cookie state can change without a process change.
                // Every admitted operation revalidates; a previous request's
                // proof is never authority for the current request.
                if !state.required {
                    return Ok(());
                }
                state.probe.clone()
            };
            if let Some(probe) = probe {
                let ready = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| probe()))
                    .unwrap_or(Ok(false))
                    .unwrap_or(false);
                if ready && self.epoch.load(Ordering::Acquire) == epoch {
                    return Ok(());
                }
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("node_demand_preparation_timeout".into());
            }
            let state = self
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let _ = self
                .changed
                .wait_timeout(state, remaining.min(Duration::from_millis(50)));
        }
    }
}
