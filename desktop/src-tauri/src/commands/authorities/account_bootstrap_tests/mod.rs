//! The account sign-in bootstrap behind Node demand (cold boot, renewal
//! queue and receipts, restore hold), moved here from the standalone
//! `tests/rust/astra129-account-bootstrap` harness once the demand sources it
//! compiled needed the whole shell. renewal_queue.rs stays in that harness:
//! it queues a write for Node behind the proxy, and since 4573255777 the
//! proxy answers every unknown route natively and never forwards to Node.
use super::super::node_demand_account_bootstrap;
use crate::commands::authorities::account_auth;
use crate::sidecar_supervisor;
use std::{
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

/// What these tests wait on: every state frame, factory call and restore the
/// test observes bumps it, and a waiter re-checks its condition only then.
#[derive(Default)]
pub(super) struct Changes {
    seen: Mutex<u64>,
    changed: Condvar,
}

impl Changes {
    pub(super) fn bump(&self) {
        *self.seen.lock().unwrap() += 1;
        self.changed.notify_all();
    }

    /// A state sink that only reports that a frame was published.
    pub(super) fn sink(self: &Arc<Self>) -> account_auth::StateSink {
        let changes = self.clone();
        Arc::new(move |_| changes.bump())
    }

    /// Waits until `ready` holds, for at most 3 s. The count is read before
    /// each check, so a change that lands during the check is not missed;
    /// the lock is not held while `ready` runs, because it may publish a
    /// frame itself.
    pub(super) fn wait_until(&self, mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let before = *self.seen.lock().unwrap();
            if ready() {
                return;
            }
            let left = deadline.saturating_duration_since(Instant::now());
            assert!(!left.is_zero(), "condition timed out");
            let seen = self.seen.lock().unwrap();
            drop(
                self.changed
                    .wait_timeout_while(seen, left, |seen| *seen == before)
                    .unwrap(),
            );
        }
    }
}

// renewal_receipts.rs is a test module of account_auth_backend, which keeps
// the renewal receipts private.
mod cold_boot;
mod restore_hold;
