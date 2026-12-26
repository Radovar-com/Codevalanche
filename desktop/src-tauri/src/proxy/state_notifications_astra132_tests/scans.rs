//! Test seam: the scans the broker finished, for tests that wait on scans.
use crate::proxy::state_notifications::StateNotifications;
use std::{sync::{Condvar, Mutex}, time::Duration};

#[derive(Default)]
pub(crate) struct ScanCount { finished: Mutex<u64>, changed: Condvar }

impl ScanCount {
    /// Counts one finished scan when the guard drops, whichever way the scan ended.
    pub(crate) fn scan(&self) -> ScanDone<'_> { ScanDone(self) }
}

pub(crate) struct ScanDone<'a>(&'a ScanCount);
impl Drop for ScanDone<'_> {
    fn drop(&mut self) {
        *self.0.finished.lock().unwrap_or_else(|p| p.into_inner()) += 1;
        self.0.changed.notify_all();
    }
}

impl StateNotifications {
    /// Waits until `scans` more scans have finished, each after it published
    /// what it saw, for at most `timeout`. Returns whether they did.
    pub(crate) fn wait_scans(&self, scans: u64, timeout: Duration) -> bool {
        let count = &*self.scans_done;
        let seen = count.finished.lock().unwrap_or_else(|p| p.into_inner());
        let target = *seen + scans;
        let (seen, _) = count.changed.wait_timeout_while(seen, timeout, |seen| *seen < target).unwrap_or_else(|p| p.into_inner());
        *seen >= target
    }
}
