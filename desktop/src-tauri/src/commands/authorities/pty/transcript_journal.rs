//! Z1 (Astra's audit, 3 Dec 2026): a terminal's screen never waits on the disk.
//!
//! The pump used to append each published frame to the shared transcript
//! store while holding its session, and the store's one lock. A slow write
//! for one terminal then delayed the output, typing and resize of every
//! terminal. Frames now go to one writer thread in the order they were
//! published; the pump only queues them. The queue is bounded in bytes: a
//! frame that does not fit is not kept, and the transcript records the gap
//! (`lostRanges`) instead of joining both sides. The screen and the in-memory
//! replay are unaffected, so a reconnect still shows exactly what is retained.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use super::super::pty_transcripts::TranscriptStore;

/// Frames waiting for the disk, across all terminals, before new ones are
/// recorded as missing instead of queued.
pub const PENDING_BUDGET_BYTES: u64 = 8 << 20;

enum Job {
    Append { session_id: String, text: String, produced_bytes: u64 },
    Close { session_id: String, ended_at: String, exit_code: Option<i64>, produced_bytes: u64, closed_by_user: bool },
    Drained(Sender<()>),
    Flush(Sender<Result<(), String>>),
}

struct Shared {
    store: Arc<Mutex<TranscriptStore>>,
    pending: AtomicU64,
    budget: u64,
}

/// The transcript store, written behind the terminals instead of in front of them.
#[derive(Clone)]
pub struct TranscriptJournal {
    shared: Arc<Shared>,
    /// `None` when the writer thread could not start: frames are then written
    /// in place, as before.
    jobs: Option<Sender<Job>>,
}

impl TranscriptJournal {
    pub fn new(store: TranscriptStore) -> Self {
        Self::with_budget(store, PENDING_BUDGET_BYTES)
    }

    pub fn with_budget(store: TranscriptStore, budget: u64) -> Self {
        let shared = Arc::new(Shared {
            store: Arc::new(Mutex::new(store)),
            pending: AtomicU64::new(0),
            budget,
        });
        let (jobs, queue) = channel();
        let writer = shared.clone();
        let jobs = std::thread::Builder::new()
            .name("pty-transcripts".to_owned())
            .spawn(move || writer.drain(queue))
            .ok()
            .map(|_| jobs);
        Self { shared, jobs }
    }

    /// The store itself, for what must answer now (open, read).
    pub fn store(&self) -> &Arc<Mutex<TranscriptStore>> {
        &self.shared.store
    }

    /// Tests read the store as the app would see it once the queue is written.
    #[cfg(test)]
    pub fn lock(&self) -> std::sync::LockResult<MutexGuard<'_, TranscriptStore>> {
        self.drained(Duration::from_secs(10));
        self.shared.store.lock()
    }

    /// Queues one published frame; never waits on the disk or the store.
    pub fn append(&self, session_id: &str, text: &str, produced_bytes: u64) {
        if text.is_empty() {
            return;
        }
        let bytes = text.len() as u64;
        if self.jobs.is_some() && self.shared.pending.fetch_add(bytes, Ordering::AcqRel).saturating_add(bytes) > self.shared.budget {
            self.shared.pending.fetch_sub(bytes, Ordering::AcqRel);
            return;
        }
        let job = Job::Append { session_id: session_id.to_owned(), text: text.to_owned(), produced_bytes };
        if let Some(jobs) = &self.jobs {
            if jobs.send(job).is_err() {
                self.shared.pending.fetch_sub(bytes, Ordering::AcqRel);
            }
        } else {
            self.shared.write(job, false);
        }
    }

    /// Records how the session ended, after every frame queued before it.
    pub fn close(&self, session_id: &str, ended_at: &str, exit_code: Option<i64>, produced_bytes: u64, closed_by_user: bool) {
        let job = Job::Close {
            session_id: session_id.to_owned(),
            ended_at: ended_at.to_owned(),
            exit_code,
            produced_bytes,
            closed_by_user,
        };
        match &self.jobs {
            Some(jobs) => {
                if let Err(refused) = jobs.send(job) {
                    self.shared.write(refused.0, false);
                }
            }
            None => self.shared.write(job, false),
        }
    }

    /// Waits, at most `limit`, until every frame queued so far is written.
    pub fn drained(&self, limit: Duration) -> bool {
        let Some(jobs) = &self.jobs else {
            return true;
        };
        let (done, written) = channel();
        jobs.send(Job::Drained(done)).is_ok() && written.recv_timeout(limit).is_ok()
    }

    /// Normal Quit keeps the process alive until the writer acknowledges its final frame.
    /// Windows session-end owns its own deadline outside the PTY.
    pub fn drain_for_quit(&self) -> Result<(), String> {
        self.flush(None)
    }

    pub fn flush(&self, limit: Option<Duration>) -> Result<(), String> {
        let (done, written) = channel();
        let job = Job::Flush(done);
        if let Some(jobs) = &self.jobs {
            jobs.send(job).map_err(|_| "pty_transcript_writer_closed".to_owned())?;
        } else if limit.is_some() {
            let shared = self.shared.clone();
            std::thread::Builder::new().name("pty-flush".into()).spawn(move || shared.write(job, false))
                .map_err(|e| e.to_string())?;
        } else {
            self.shared.write(job, false);
        }
        match limit {
            Some(limit) => written.recv_timeout(limit).map_err(|_| "pty_transcript_flush_unconfirmed".to_owned())?,
            None => written.recv().map_err(|_| "pty_transcript_writer_closed".to_owned())?,
        }
    }
}

impl Shared {
    fn drain(&self, queue: Receiver<Job>) {
        for job in queue {
            self.write(job, true);
        }
    }

    fn store(&self) -> MutexGuard<'_, TranscriptStore> {
        self.store.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn write(&self, job: Job, counted: bool) {
        match job {
            Job::Append { session_id, text, produced_bytes } => {
                let bytes = text.len() as u64;
                self.store().append(&session_id, &text, produced_bytes);
                if counted {
                    self.pending.fetch_sub(bytes, Ordering::AcqRel);
                }
            }
            Job::Close { session_id, ended_at, exit_code, produced_bytes, closed_by_user } => {
                self.store().close(&session_id, &ended_at, exit_code, produced_bytes, closed_by_user);
            }
            Job::Drained(done) => {
                let _ = done.send(());
            }
            Job::Flush(done) => {
                let _ = done.send(self.store().retry_closed_metadata().map_err(|e| e.to_string()));
            }
        }
    }
}
