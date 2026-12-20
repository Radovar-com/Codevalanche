//! Completion observation for a whole run-next-actions cycle. Physical actor
//! ownership remains in retained.rs and is independent of HTTP observation.
use crate::RuntimeStore;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Weak,
};
pub(crate) struct ForegroundCycle {
    active: AtomicBool,
    store: Weak<RuntimeStore>,
    run_id: String,
}
impl ForegroundCycle {
    pub fn new(store: &Arc<RuntimeStore>, run_id: &str) -> Arc<Self> {
        Arc::new(Self {
            active: AtomicBool::new(true),
            store: Arc::downgrade(store),
            run_id: run_id.to_owned(),
        })
    }
    pub fn active(&self) -> bool {
        self.active.load(Ordering::Acquire)
    }
    pub fn finish(&self) {
        if !self.active.swap(false, Ordering::AcqRel) {
            return;
        }
        if let Some(store) = self.store.upgrade() {
            store.run_wakes.notify_run(&self.run_id);
        }
    }
}
pub(super) struct CompletionGuard {
    pub cycle: Option<Arc<ForegroundCycle>>,
    pub armed: bool,
}
impl CompletionGuard {
    pub fn new(cycle: Option<Arc<ForegroundCycle>>) -> Self {
        Self { cycle, armed: true }
    }
}
impl Drop for CompletionGuard {
    fn drop(&mut self) {
        if self.armed {
            if let Some(cycle) = &self.cycle {
                cycle.finish();
            }
        }
    }
}
