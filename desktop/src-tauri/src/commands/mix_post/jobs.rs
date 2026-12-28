//! Short registry operations only. Never hold a lock while awaiting or running a model.
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, RwLock,
    },
    time::{Duration, Instant},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MixError {
    MixPostInvalid,
    MixPostUnauthorized,
    MixPostBusy,
    MixPostDuplicate,
    MixPostUnavailable,
    MixPostCancelled,
    MixPostTimeout,
    MixPostInvalidReply,
}

use MixError::*;

pub struct Job {
    pub cancelled: AtomicBool,
    pub deadline: Instant,
    notify: Box<dyn Fn() + Send + Sync>,
}

impl Job {
    pub fn check(&self) -> Result<(), MixError> {
        if self.cancelled.load(Ordering::Acquire) {
            Err(MixPostCancelled)
        } else if Instant::now() >= self.deadline {
            Err(MixPostTimeout)
        } else {
            Ok(())
        }
    }

    fn cancel(&self) -> bool {
        if self.cancelled.swap(true, Ordering::AcqRel) {
            return false;
        }
        (self.notify)();
        true
    }
}

pub const TIMEOUT: Duration = Duration::from_secs(60);
const MAX_EARLY_STOPS: usize = 256;

#[derive(Default)]
struct Pending {
    active: HashMap<String, Arc<Job>>,
    // The synchronous stop command can overtake the async command's first poll.
    // Keep only an ID and expiry, never a request, prompt or account.
    early: HashMap<String, Instant>,
    saturated_until: Option<Instant>,
}

impl Pending {
    fn prune(&mut self, now: Instant) {
        self.early.retain(|_, expiry| *expiry > now);
        if self.saturated_until.is_some_and(|until| until <= now) {
            self.saturated_until = None;
        }
    }
}

pub struct PostJobs {
    capacity: usize,
    entries: RwLock<Pending>,
}

pub struct Ticket<'a> {
    registry: &'a PostJobs,
    id: String,
    pub job: Arc<Job>,
}

impl PostJobs {
    pub fn new(threads: usize) -> Self {
        Self {
            capacity: threads.clamp(2, 8),
            entries: RwLock::default(),
        }
    }

    pub fn register(
        &self,
        id: String,
        deadline: Instant,
        notify: impl Fn() + Send + Sync + 'static,
    ) -> Result<Ticket<'_>, MixError> {
        let mut entries = self.entries.write().map_err(|_| MixPostUnavailable)?;
        entries.prune(Instant::now());
        if entries.early.remove(&id).is_some() {
            return Err(MixPostCancelled);
        }
        if entries.active.contains_key(&id) {
            return Err(MixPostDuplicate);
        }
        if entries.saturated_until.is_some() || entries.active.len() >= self.capacity {
            return Err(MixPostBusy);
        }
        let job = Arc::new(Job {
            cancelled: AtomicBool::new(false),
            deadline,
            notify: Box::new(notify),
        });
        entries.active.insert(id.clone(), job.clone());
        Ok(Ticket {
            registry: self,
            id,
            job,
        })
    }

    pub fn cancel(&self, id: &str) -> Result<bool, MixError> {
        let mut entries = self.entries.write().map_err(|_| MixPostUnavailable)?;
        if let Some(job) = entries.active.get(id).cloned() {
            drop(entries);
            return Ok(job.cancel());
        }
        let now = Instant::now();
        entries.prune(now);
        if entries.early.contains_key(id) {
            return Ok(false);
        }
        if entries.early.len() >= MAX_EARLY_STOPS {
            // Do not evict an unexpired stop to make room for a different ID.
            entries.saturated_until = Some(now + TIMEOUT);
        } else {
            entries.early.insert(id.to_owned(), now + TIMEOUT);
        }
        Ok(true)
    }
}

impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        if let Ok(mut entries) = self.registry.entries.write() {
            entries.active.remove(&self.id);
        }
        // Also stops a detached blocking worker if the IPC future was dropped.
        self.job.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, time::Duration};

    #[test]
    fn concurrent_jobs_cancel_independently_and_release_capacity() {
        let registry = PostJobs::new(1);
        let deadline = Instant::now() + Duration::from_secs(60);
        let (tx, rx) = mpsc::channel();
        let a = registry
            .register("a".into(), deadline, move || tx.send(()).unwrap())
            .unwrap();
        let b = registry.register("b".into(), deadline, || {}).unwrap();
        assert_eq!(
            registry.register("a".into(), deadline, || {}).err(),
            Some(MixPostDuplicate)
        );
        assert_eq!(
            registry.register("c".into(), deadline, || {}).err(),
            Some(MixPostBusy)
        );
        std::thread::scope(|s| {
            s.spawn(|| assert_eq!(registry.cancel("a"), Ok(true)));
            rx.recv_timeout(Duration::from_secs(10)).unwrap();
            assert_eq!(a.job.check(), Err(MixPostCancelled));
            assert_eq!(b.job.check(), Ok(()));
            assert_eq!(registry.cancel("a"), Ok(false));
        });
        drop(a);
        let c = registry.register("a".into(), deadline, || {}).unwrap();
        assert_eq!(c.job.check(), Ok(()));
        let worker = c.job.clone();
        drop(c);
        assert_eq!(worker.check(), Err(MixPostCancelled));
    }

    #[test]
    fn cancel_before_registration_blocks_dispatch_for_only_that_id() {
        let registry = PostJobs::new(4);
        let deadline = Instant::now() + TIMEOUT;
        assert_eq!(registry.cancel("early"), Ok(true));
        assert_eq!(registry.cancel("early"), Ok(false));
        let other = registry.register("other".into(), deadline, || {}).unwrap();
        assert_eq!(
            registry
                .register("early".into(), deadline, || panic!("never registered"))
                .err(),
            Some(MixPostCancelled)
        );
        assert_eq!(other.job.check(), Ok(()));
        assert!(registry.entries.read().unwrap().early.is_empty());
    }

    #[test]
    fn racing_cancel_and_registration_cannot_lose_a_stop() {
        use std::sync::Barrier;
        let registry = PostJobs::new(2);
        for n in 0..16 {
            let id = format!("race-{n}");
            let barrier = Barrier::new(2);
            std::thread::scope(|s| {
                let stop = s.spawn(|| {
                    barrier.wait();
                    registry.cancel(&id)
                });
                barrier.wait();
                let ticket = registry.register(id.clone(), Instant::now() + TIMEOUT, || {});
                assert_eq!(stop.join().unwrap(), Ok(true));
                assert_eq!(ticket.and_then(|t| t.job.check()), Err(MixPostCancelled));
            });
        }
    }

    #[test]
    fn early_stop_storage_is_bounded_and_expires() {
        let registry = PostJobs::new(2);
        for n in 0..=MAX_EARLY_STOPS {
            registry.cancel(&format!("queued-{n}")).unwrap();
        }
        assert_eq!(
            registry.entries.read().unwrap().early.len(),
            MAX_EARLY_STOPS
        );
        assert_eq!(
            registry
                .register("later".into(), Instant::now() + TIMEOUT, || {})
                .err(),
            Some(MixPostBusy)
        );
        registry
            .entries
            .write()
            .unwrap()
            .prune(Instant::now() + TIMEOUT);
        assert!(registry
            .register("later".into(), Instant::now() + TIMEOUT, || {})
            .is_ok());
    }

    #[test]
    fn deadline_is_checked_even_after_a_late_success() {
        let registry = PostJobs::new(64);
        let job = registry
            .register("expired".into(), Instant::now(), || {})
            .unwrap();
        assert_eq!(job.job.check(), Err(MixPostTimeout));
        assert_eq!(registry.capacity, 8);
        assert_eq!(
            serde_json::to_string(&MixPostTimeout).unwrap(),
            "\"mix_post_timeout\""
        );
    }
}
