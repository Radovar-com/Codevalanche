//! One answer per command id (17 Dec 2026): a state-changing command (Send,
//! Stop, an approval or question answer) may carry a client-minted command id,
//! minted once per user action and reused on every retry of that action. The
//! first request with an id runs the command and keeps its answer here; a
//! retry with the same id gets that stored answer and the command does not run
//! again, so a resend after a dropped connection never executes twice.
//!
//! The store is bounded (oldest settled receipts leave first), every receipt
//! expires, and keys are scoped by the caller (profile, account, device) so
//! ids cannot collide across users. It lives as long as the engine process,
//! which outlives every phone, browser or window reconnect. Across an engine
//! restart the commands keep their own durable identities (the Send admission
//! key, the approval's single effect, a Stop being harmless twice).
//!
//! Requests without an id are not touched: old clients behave exactly as before.
use std::{
    collections::{HashMap, VecDeque},
    sync::{Condvar, Mutex},
    time::{Duration, Instant},
};

/// How long a settled receipt answers a retry.
pub const RECEIPT_TTL: Duration = Duration::from_secs(15 * 60);
/// How many receipts are kept at most; the oldest settled one leaves first.
pub const RECEIPT_LIMIT: usize = 1024;
/// How long a retry waits for the same command still running elsewhere.
pub const IN_FLIGHT_WAIT: Duration = Duration::from_secs(30);

/// The answer a command produced, kept byte for byte.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StoredAnswer {
    pub status: u16,
    pub headers: std::collections::BTreeMap<String, String>,
    pub body: Vec<u8>,
}

/// What became of one command request.
#[derive(Debug, PartialEq, Eq)]
pub enum Receipted {
    /// The command ran now; `None` when its route declined it (nothing kept).
    Ran(Option<StoredAnswer>),
    /// The same id already ran: its stored answer, the command did not run again.
    Replayed(StoredAnswer),
    /// The same id was used for another command (another route, run or body).
    Conflict,
    /// The same id is still running elsewhere past the wait.
    InProgress,
}

enum Entry {
    Running { fingerprint: String },
    Settled { fingerprint: String, answer: StoredAnswer, expires_at: Instant },
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    /// Keys in the order they were claimed, for the bound.
    order: VecDeque<String>,
}

pub struct CommandReceipts {
    inner: Mutex<Inner>,
    settled: Condvar,
    ttl: Duration,
    limit: usize,
    wait: Duration,
}

impl Default for CommandReceipts {
    fn default() -> Self {
        Self::new(RECEIPT_TTL, RECEIPT_LIMIT, IN_FLIGHT_WAIT)
    }
}

/// Removes a claim whose command did not settle (declined, failed or panicked),
/// so a retry can run it.
struct Claim<'a> {
    receipts: &'a CommandReceipts,
    key: &'a str,
    settled: bool,
}
impl Drop for Claim<'_> {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        if let Ok(mut inner) = self.receipts.inner.lock() {
            if matches!(inner.entries.get(self.key), Some(Entry::Running { .. })) {
                inner.entries.remove(self.key);
                inner.order.retain(|key| key != self.key);
            }
        }
        self.receipts.settled.notify_all();
    }
}

impl CommandReceipts {
    pub fn new(ttl: Duration, limit: usize, wait: Duration) -> Self {
        Self { inner: Mutex::new(Inner::default()), settled: Condvar::new(), ttl, limit: limit.max(1), wait }
    }

    /// Runs `execute` once per `key`. A retry with the same key and the same
    /// `fingerprint` gets the stored answer; `now` is the clock receipts expire on.
    /// Only answers below 500 are kept: a server failure leaves the id free to retry.
    pub fn run(
        &self,
        key: &str,
        fingerprint: &str,
        now: Instant,
        execute: impl FnOnce() -> Option<StoredAnswer>,
    ) -> Receipted {
        let deadline = Instant::now() + self.wait;
        let mut inner = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            Self::expire(&mut inner, now);
            match inner.entries.get(key) {
                Some(Entry::Settled { fingerprint: kept, answer, .. }) => {
                    return if kept == fingerprint { Receipted::Replayed(answer.clone()) } else { Receipted::Conflict };
                }
                Some(Entry::Running { fingerprint: kept }) => {
                    if kept != fingerprint {
                        return Receipted::Conflict;
                    }
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        return Receipted::InProgress;
                    }
                    inner = self
                        .settled
                        .wait_timeout(inner, left)
                        .map(|(guard, _)| guard)
                        .unwrap_or_else(|poisoned| poisoned.into_inner().0);
                }
                None => break,
            }
        }
        self.make_room(&mut inner);
        inner.entries.insert(key.to_owned(), Entry::Running { fingerprint: fingerprint.to_owned() });
        inner.order.push_back(key.to_owned());
        drop(inner);

        let mut claim = Claim { receipts: self, key, settled: false };
        let answer = execute();
        if let Some(kept) = answer.as_ref().filter(|answer| answer.status < 500) {
            let mut inner = self.inner.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            inner.entries.insert(
                key.to_owned(),
                Entry::Settled { fingerprint: fingerprint.to_owned(), answer: kept.clone(), expires_at: now + self.ttl },
            );
            claim.settled = true;
            drop(inner);
            self.settled.notify_all();
        }
        drop(claim);
        Receipted::Ran(answer)
    }

    /// How many receipts are kept now (settled or running).
    pub fn len(&self) -> usize {
        self.inner.lock().map(|inner| inner.entries.len()).unwrap_or(0)
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn expire(inner: &mut Inner, now: Instant) {
        let before = inner.entries.len();
        inner.entries.retain(|_, entry| !matches!(entry, Entry::Settled { expires_at, .. } if *expires_at <= now));
        if inner.entries.len() != before {
            let Inner { entries, order } = inner;
            order.retain(|key| entries.contains_key(key));
        }
    }

    /// Frees one place when the store is full: the oldest settled receipt
    /// leaves. A command still running is never forgotten.
    fn make_room(&self, inner: &mut Inner) {
        while inner.entries.len() >= self.limit {
            let Some(position) = inner
                .order
                .iter()
                .position(|key| matches!(inner.entries.get(key), Some(Entry::Settled { .. })))
            else {
                return;
            };
            if let Some(key) = inner.order.remove(position) {
                inner.entries.remove(&key);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Barrier,
    };

    fn answer(status: u16, body: &str) -> StoredAnswer {
        StoredAnswer { status, headers: Default::default(), body: body.as_bytes().to_vec() }
    }

    fn counted<'a>(runs: &'a AtomicUsize, status: u16, body: &'a str) -> impl FnOnce() -> Option<StoredAnswer> + 'a {
        move || {
            runs.fetch_add(1, Ordering::SeqCst);
            Some(answer(status, body))
        }
    }

    #[test]
    fn a_replayed_id_returns_the_stored_answer_without_running_again() {
        let receipts = CommandReceipts::default();
        let runs = AtomicUsize::new(0);
        let now = Instant::now();
        assert_eq!(receipts.run("a", "f", now, counted(&runs, 200, "first")), Receipted::Ran(Some(answer(200, "first"))));
        assert_eq!(receipts.run("a", "f", now, counted(&runs, 200, "second")), Receipted::Replayed(answer(200, "first")));
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_different_id_runs_its_own_command() {
        let receipts = CommandReceipts::default();
        let runs = AtomicUsize::new(0);
        let now = Instant::now();
        receipts.run("a", "f", now, counted(&runs, 200, "a"));
        assert_eq!(receipts.run("b", "f", now, counted(&runs, 200, "b")), Receipted::Ran(Some(answer(200, "b"))));
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn the_same_id_for_another_command_is_a_conflict_and_runs_nothing() {
        let receipts = CommandReceipts::default();
        let runs = AtomicUsize::new(0);
        let now = Instant::now();
        receipts.run("a", "cancel run_1", now, counted(&runs, 200, "a"));
        assert_eq!(receipts.run("a", "cancel run_2", now, counted(&runs, 200, "b")), Receipted::Conflict);
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn an_expired_receipt_lets_the_id_run_again() {
        let receipts = CommandReceipts::new(Duration::from_secs(60), 8, Duration::from_millis(10));
        let runs = AtomicUsize::new(0);
        let start = Instant::now();
        receipts.run("a", "f", start, counted(&runs, 200, "first"));
        assert!(matches!(receipts.run("a", "f", start + Duration::from_secs(59), counted(&runs, 200, "x")), Receipted::Replayed(_)));
        assert_eq!(
            receipts.run("a", "f", start + Duration::from_secs(61), counted(&runs, 200, "again")),
            Receipted::Ran(Some(answer(200, "again")))
        );
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn the_store_is_bounded_and_the_oldest_receipt_leaves_first() {
        let receipts = CommandReceipts::new(Duration::from_secs(60), 3, Duration::from_millis(10));
        let runs = AtomicUsize::new(0);
        let now = Instant::now();
        for key in ["a", "b", "c", "d"] {
            receipts.run(key, "f", now, counted(&runs, 200, key));
        }
        assert_eq!(receipts.len(), 3);
        assert!(matches!(receipts.run("d", "f", now, counted(&runs, 200, "x")), Receipted::Replayed(_)));
        assert!(matches!(receipts.run("b", "f", now, counted(&runs, 200, "x")), Receipted::Replayed(_)));
        // "a" was the oldest: it was forgotten and runs again.
        assert!(matches!(receipts.run("a", "f", now, counted(&runs, 200, "x")), Receipted::Ran(_)));
        assert_eq!(receipts.len(), 3);
    }

    #[test]
    fn a_server_failure_or_a_declined_route_is_not_kept() {
        let receipts = CommandReceipts::default();
        let runs = AtomicUsize::new(0);
        let now = Instant::now();
        assert!(matches!(receipts.run("a", "f", now, counted(&runs, 500, "boom")), Receipted::Ran(_)));
        assert_eq!(receipts.run("b", "f", now, || None), Receipted::Ran(None));
        assert!(receipts.is_empty());
        assert!(matches!(receipts.run("a", "f", now, counted(&runs, 200, "ok")), Receipted::Ran(Some(_))));
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn a_retry_during_the_first_execution_waits_for_its_answer() {
        let receipts = Arc::new(CommandReceipts::default());
        let runs = Arc::new(AtomicUsize::new(0));
        let inside = Arc::new(Barrier::new(2));
        let first = {
            let (receipts, runs, inside) = (receipts.clone(), runs.clone(), inside.clone());
            std::thread::spawn(move || {
                receipts.run("a", "f", Instant::now(), || {
                    runs.fetch_add(1, Ordering::SeqCst);
                    inside.wait();
                    std::thread::sleep(Duration::from_millis(50));
                    Some(answer(200, "first"))
                })
            })
        };
        inside.wait();
        let retry = receipts.run("a", "f", Instant::now(), counted(&runs, 200, "second"));
        assert_eq!(retry, Receipted::Replayed(answer(200, "first")));
        assert_eq!(first.join().unwrap(), Receipted::Ran(Some(answer(200, "first"))));
        assert_eq!(runs.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_panicking_command_frees_its_id() {
        let receipts = CommandReceipts::default();
        let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            receipts.run("a", "f", Instant::now(), || panic!("boom"))
        }));
        assert!(caught.is_err());
        assert!(receipts.is_empty());
    }
}
