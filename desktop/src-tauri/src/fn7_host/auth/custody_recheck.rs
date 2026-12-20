//! The account recheck job of [`super::SupabaseCustody`] and the thread it runs on.
use super::*;

#[cfg(test)]
thread_local! {
    /// Tests: the next recheck thread started from this thread is refused, as
    /// `std::thread::Builder::spawn` refuses one (the job is dropped unrun).
    pub static REFUSE_RECHECK_THREAD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

fn spawn_recheck_thread(job: Box<dyn FnOnce() + Send>) -> std::io::Result<()> {
    #[cfg(test)]
    if REFUSE_RECHECK_THREAD.with(|refuse| refuse.replace(false)) {
        drop(job);
        return Err(std::io::Error::other("recheck thread refused (test)"));
    }
    std::thread::Builder::new().name("fn7-account-recheck".into()).spawn(job).map(drop)
}

pub fn thread_spawner() -> Spawner {
    Arc::new(|job| {
        if spawn_recheck_thread(job).is_err() {
            crate::logging::warn("fn7_account_recheck_unscheduled", None);
        }
    })
}

/// The one recheck a [`Flight`] waits for. However it ends (run, or dropped
/// unrun because its thread was refused, or unwound by a panic), the flight
/// is settled: callers waiting on it wake, and the entry is free for the next
/// recheck.
pub(super) struct Recheck {
    pub(super) custody: Arc<SupabaseCustody>,
    pub(super) key: String,
    pub(super) subject: String,
    pub(super) token: String,
    pub(super) generation: u64,
    pub(super) flight: Arc<Flight>,
    pub(super) settled: bool,
}

impl Recheck {
    pub(super) fn run(mut self) {
        let outcome = self.custody.verify_access(&self.token, &self.subject);
        self.settled = true;
        self.custody.settle_recheck(&self.key, self.generation, outcome, &self.flight);
    }
}

impl Drop for Recheck {
    fn drop(&mut self) {
        if !self.settled {
            // As an unreachable account service: no strike, no sign-out.
            self.custody.settle_recheck(&self.key, self.generation, Err(codes::STATUS_UNAVAILABLE), &self.flight);
        }
    }
}

/// Test seam: how many hold the recheck in flight for `reference` (the entry,
/// the recheck job and each caller waiting on it); 0 without one.
#[cfg(test)]
impl super::SupabaseCustody {
    pub(crate) fn recheck_holders(&self, reference: &str) -> usize {
        self.lock().entries.get(reference).and_then(|entry| entry.checking.as_ref()).map_or(0, std::sync::Arc::strong_count)
    }
}
