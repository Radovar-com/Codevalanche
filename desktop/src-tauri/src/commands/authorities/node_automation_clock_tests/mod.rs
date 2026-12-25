//! The native automation clock and its Node handoff, moved here from the
//! standalone `tests/rust/astra133-clock` harness once the demand sources it
//! compiled (proxy, sidecar supervisor) needed the whole shell.
mod contracts;
mod handoff;
mod measure;
mod residence;

use crate::sidecar_supervisor::demand::NodeDemand;
use std::{
    process::Child,
    sync::{Arc, Mutex},
};

/// Closes the real Node child a test launched when the test ends, also when
/// it fails part-way: an orphan Node keeps the test binary's output open and
/// cargo never finishes. Demand stops first, so nothing launches another.
struct NodeChildGuard {
    demand: Arc<NodeDemand>,
    child: Arc<Mutex<Option<Child>>>,
}
impl Drop for NodeChildGuard {
    fn drop(&mut self) {
        self.demand.stop();
        let mut slot = self.child.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(mut child) = slot.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}
