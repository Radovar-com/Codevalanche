//! #81: ending the kept Claude processes of settled (parked) runs when a
//! restart or an update needs them gone. The same act as a Stop: each process
//! is ended outside the activity lock, bounded, its unread output discarded,
//! and its operation released with the settlement it already carries
//! (`update_backend_operations_parked.rs`). A process that will not end stays
//! parked and owned; the shell's own exit still ends its job.
use super::*;

impl UpdateAuthorityImpl {
    /// `all`: every parked process (an update's freeze); otherwise only those a
    /// replaced or contained sidecar generation left behind.
    pub(crate) fn end_parked_backend_processes(&self, all: bool) {
        let Ok(processes) = self.activity.lock().map(|state| state.backend.parked_processes(all)) else { return; };
        for process in processes {
            if !process.is_empty() && process.stop(Duration::from_secs(2)).is_err() { continue; }
            let _ = process.drain_retired_output(Duration::from_secs(2));
        }
        let Ok(mut state) = self.activity.lock() else { return; };
        if state.backend.release_settled_parked() {
            if let Some(epoch) = state.epoch.checked_add(1) { state.epoch = epoch; }
            drop(state);
            self.activity_changed.notify_all();
            self.notify_backend_activity();
        }
    }
}
