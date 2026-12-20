//! #150 (owner's cold-boot census, 12 Oct 2026): a COLD boot keeps warming.
//!
//! WHAT WAS WRONG. The boot called `finish()` the moment the sidecar answered,
//! and `finish()` cancels. On a warm boot that is right and costs nothing: the
//! payload is already in RAM and the workers stopped themselves long before
//! (`resident`). On a cold boot it is backwards. The field log after a Windows
//! restart shows 14.4 MB of 151 MB read when readiness cut the prewarm off, and
//! the first page then stayed loading for three more seconds while the loader
//! read the rest itself, the slow way.
//!
//! WHAT HAPPENS NOW. `finish_after_readiness` lets a prewarm that is still
//! reading at readiness carry on until its queue drains, at the background CPU
//! and I/O priority its workers have always run at. Nothing waits on it: the
//! boot gets its report at once, with no join and no `MAX_FINISH_WAIT`, so the
//! first paint is not delayed by it. A boot that did NOT become ready, a warm
//! (resident) payload and an already drained queue all end exactly as before.
//!
//! STOP CONDITIONS for the background reading (whichever comes first):
//! - the queue drained (`drained`);
//! - the residency probe found the payload already in RAM (`resident`);
//! - the shared byte budget `MAX_TOTAL_BYTES` (`budget`);
//! - `BACKGROUND_LIMIT` after readiness (`deadline`), so a slow or stalled disk
//!   cannot keep it alive for the session;
//! - the runtime dropping its `PrewarmCleanup` at exit (`cancelled`), which
//!   publishes the cancel bit and aborts an in-kernel read as before.
//!
//! IDLE COST: none. The workers read files the loader is about to read anyway,
//! bounded by the budget and the limit above; once they stop, nothing remains
//! but one `main.log` line.

use super::{
    CancelIoResult, FinishedPrewarm, Prewarm, PrewarmCleanup, PrewarmReport, MAX_TOTAL_BYTES,
};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// How long after readiness a cold prewarm may keep reading. The measured cold
/// payload (151 MB) reads in a few seconds even on the slow disk; this is the
/// outer bound for a disk that is slower still, not an expected duration.
pub(super) const BACKGROUND_LIMIT: Duration = Duration::from_secs(30);

/// What a prewarm that continued past readiness did in the end.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct BackgroundReport {
    pub files: usize,
    pub bytes: u64,
    pub reading_ms: u64,
    pub after_readiness_ms: u64,
    pub reason: &'static str,
}

/// Shared by the handle and every worker: whether the prewarm went on past
/// readiness, until when, and how many workers are still reading.
pub(super) struct Continuation {
    /// The reading phase's clock (`reading_started`), so `reading_ms` agrees.
    epoch: Instant,
    /// Microseconds since `epoch`; `u64::MAX` until the prewarm continues.
    deadline_micros: AtomicU64,
    deadline_reached: AtomicBool,
    readiness_micros: AtomicU64,
    live_workers: AtomicUsize,
    background: AtomicBool,
    files: Arc<AtomicUsize>,
    bytes: Arc<AtomicU64>,
    read_micros: Arc<AtomicU64>,
    cancel: Arc<AtomicBool>,
    resident: Arc<AtomicBool>,
    finished: Mutex<Option<BackgroundReport>>,
}

impl Continuation {
    pub(super) fn new(
        epoch: Instant,
        workers: usize,
        (files, bytes, read_micros): (&Arc<AtomicUsize>, &Arc<AtomicU64>, &Arc<AtomicU64>),
        (cancel, resident): (&Arc<AtomicBool>, &Arc<AtomicBool>),
    ) -> Self {
        Self {
            epoch,
            deadline_micros: AtomicU64::new(u64::MAX),
            deadline_reached: AtomicBool::new(false),
            readiness_micros: AtomicU64::new(0),
            live_workers: AtomicUsize::new(workers),
            background: AtomicBool::new(false),
            files: files.clone(),
            bytes: bytes.clone(),
            read_micros: read_micros.clone(),
            cancel: cancel.clone(),
            resident: resident.clone(),
            finished: Mutex::new(None),
        }
    }

    fn now_micros(&self) -> u64 {
        u64::try_from(self.epoch.elapsed().as_micros()).unwrap_or(u64::MAX)
    }

    /// Checked by a worker before every file. Never true before readiness.
    pub(super) fn past_deadline(&self) -> bool {
        let deadline = self.deadline_micros.load(Ordering::Acquire);
        if deadline == u64::MAX || self.now_micros() < deadline {
            return false;
        }
        self.deadline_reached.store(true, Ordering::Release);
        true
    }

    fn continue_in_background(&self, limit: Duration) {
        let now = self.now_micros();
        let limit = u64::try_from(limit.as_micros()).unwrap_or(u64::MAX);
        self.readiness_micros.store(now, Ordering::Release);
        self.deadline_micros.store(
            now.saturating_add(limit).min(u64::MAX - 1),
            Ordering::Release,
        );
        // SeqCst with `worker_exited`: either the last worker sees `background`
        // and reports, or this side sees no live worker and reports. Both may;
        // `report_background` keeps the first.
        self.background.store(true, Ordering::SeqCst);
        if self.live_workers.load(Ordering::SeqCst) == 0 {
            self.report_background();
        }
    }

    fn worker_exited(&self) {
        if self.live_workers.fetch_sub(1, Ordering::SeqCst) == 1
            && self.background.load(Ordering::SeqCst)
        {
            self.report_background();
        }
    }

    fn background_reason(&self) -> &'static str {
        if self.resident.load(Ordering::Acquire) {
            "resident"
        } else if self.cancel.load(Ordering::Acquire) {
            "cancelled"
        } else if self.deadline_reached.load(Ordering::Acquire) {
            "deadline"
        } else if self.bytes.load(Ordering::Acquire) >= MAX_TOTAL_BYTES {
            "budget"
        } else {
            "drained"
        }
    }

    fn report_background(&self) {
        let mut finished = self
            .finished
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if finished.is_some() {
            return;
        }
        let report = BackgroundReport {
            files: self.files.load(Ordering::Acquire),
            bytes: self.bytes.load(Ordering::Acquire),
            reading_ms: self.read_micros.load(Ordering::Acquire) / 1_000,
            after_readiness_ms: self
                .now_micros()
                .saturating_sub(self.readiness_micros.load(Ordering::Acquire))
                / 1_000,
            reason: self.background_reason(),
        };
        *finished = Some(report);
        drop(finished);
        // Not a boot event: the timeline closed at readiness. This line says
        // how the reading it reported as `continuing` actually ended.
        crate::logging::info(
            "payload prewarm finished in the background",
            Some(serde_json::json!({
                "files": report.files,
                "bytes": report.bytes,
                "readingMs": report.reading_ms,
                "afterReadinessMs": report.after_readiness_ms,
                "reason": report.reason,
            })),
        );
    }

    /// A continuation no worker shares, for a handle built by hand in a test.
    #[cfg(test)]
    pub(super) fn detached() -> Self {
        let counters = (&Arc::default(), &Arc::default(), &Arc::default());
        Self::new(
            Instant::now(),
            0,
            counters,
            (&Arc::default(), &Arc::default()),
        )
    }

    #[cfg(test)]
    pub(super) fn background_report(&self) -> Option<BackgroundReport> {
        *self
            .finished
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// Owned by each worker thread; counts it out however it ends, panic included.
pub(super) struct WorkerExit(pub(super) Arc<Continuation>);

impl WorkerExit {
    pub(super) fn past_deadline(&self) -> bool {
        self.0.past_deadline()
    }
}

impl Drop for WorkerExit {
    fn drop(&mut self) {
        self.0.worker_exited();
    }
}

impl Prewarm {
    /// The boot's call once the sidecar answered (`ready`) or failed to.
    ///
    /// Ready while the workers are still reading cold files: they carry on in
    /// the background (see the module) and the report says `continuing`.
    /// Every other case is `finish()`, unchanged.
    pub fn finish_after_readiness(self, ready: bool) -> FinishedPrewarm {
        self.finish_after_readiness_within(ready, BACKGROUND_LIMIT)
    }

    fn finish_after_readiness_within(mut self, ready: bool, limit: Duration) -> FinishedPrewarm {
        let still_reading = ready
            && !self.cancel.load(Ordering::Acquire)
            && !self.resident.load(Ordering::Acquire)
            && self.workers.iter().any(|worker| !worker.is_finished());
        if !still_reading {
            return self.finish();
        }
        self.continuation.continue_in_background(limit);
        let workers = std::mem::take(&mut self.workers);
        let reading = workers
            .iter()
            .filter(|worker| !worker.is_finished())
            .count();
        let report = self.report_now(reading, CancelIoResult::default(), false, "continuing");
        // This handle's Drop cancels; it must not, now. The real bit goes to
        // the cleanup the runtime keeps, which publishes it at exit.
        let cancel = std::mem::replace(&mut self.cancel, Arc::new(AtomicBool::new(false)));
        FinishedPrewarm {
            report,
            cleanup: PrewarmCleanup {
                workers,
                cancel: Some(cancel),
                starters: Vec::new(),
            },
        }
    }

    /// The timeline's numbers as they stand now. Both endings build the report
    /// (`finish` after stopping the workers, `finish_after_readiness` while they
    /// keep reading), so it is built in one place.
    pub(super) fn report_now(
        &self,
        deferred_workers: usize,
        cancel_io: CancelIoResult,
        cancelled: bool,
        reason: &'static str,
    ) -> PrewarmReport {
        PrewarmReport {
            files: self.files.load(Ordering::Acquire),
            bytes: self.bytes.load(Ordering::Acquire),
            elapsed_ms: self.started.elapsed().as_millis() as u64,
            collection_ms: self.collection_ms,
            reading_ms: self.read_micros.load(Ordering::Acquire) / 1_000,
            discovered_files: self.discovered_files,
            candidate_bytes: self.candidate_bytes,
            collection_entries: self.collection_entries,
            collection_path_bytes: self.collection_path_bytes,
            collection_peak_memory_bytes: self.collection_peak_memory_bytes,
            collection_truncated: self.collection_truncated,
            rejected_links: self.rejected_links,
            rejected_handles: self
                .rejected_handles
                .saturating_add(self.worker_rejected_handles.load(Ordering::Acquire)),
            rejected_directories: self.rejected_directories,
            deferred_workers,
            cancel_io_requests: cancel_io.requests,
            cancel_io_confirmed: cancel_io.confirmed,
            cancelled,
            reason,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        start_with_options, CandidateOpener, DiscoveryLimits, OpenedCandidate, OsCandidateOpener,
        MAX_FINISH_WAIT,
    };
    use super::*;
    use std::io::Read;
    use std::path::Path;

    /// A real file, read slowly: the cold disk, without depending on one.
    struct SlowReader {
        inner: Box<dyn Read + Send>,
        delay: Duration,
    }

    impl Read for SlowReader {
        fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
            std::thread::sleep(self.delay);
            self.inner.read(buffer)
        }
    }

    struct SlowOpener(Duration);

    impl CandidateOpener for SlowOpener {
        fn open(&self, path: &Path) -> std::io::Result<OpenedCandidate> {
            let opened = OsCandidateOpener.open(path)?;
            Ok(OpenedCandidate {
                reader: Box::new(SlowReader {
                    inner: opened.reader,
                    delay: self.0,
                }),
                evidence: opened.evidence,
            })
        }
    }

    fn cold_payload(files: usize) -> tempfile::TempDir {
        let root = tempfile::tempdir().expect("tempdir");
        let modules = root
            .path()
            .join(".next")
            .join("standalone")
            .join("node_modules");
        std::fs::create_dir_all(&modules).expect("modules");
        for index in 0..files {
            std::fs::write(modules.join(format!("m{index}.js")), vec![b'x'; 512]).expect("write");
        }
        root
    }

    fn start_cold(root: &Path) -> Prewarm {
        let opener = Arc::new(SlowOpener(Duration::from_millis(2)));
        start_with_options(root, opener, DiscoveryLimits::production(), MAX_FINISH_WAIT)
            .expect("prewarm")
    }

    fn wait_for_background(continuation: &Continuation) -> BackgroundReport {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            if let Some(report) = continuation.background_report() {
                return report;
            }
            assert!(
                Instant::now() < deadline,
                "the background prewarm never reported"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// THE FIX: readiness on a cold payload no longer cuts the prewarm off. The
    /// boot gets its report at once and the queue is still read to the end.
    #[test]
    fn a_ready_cold_boot_keeps_warming_in_the_background_until_the_queue_drains() {
        let root = cold_payload(300);
        let prewarm = start_cold(root.path());
        let continuation = prewarm.continuation.clone();

        let called = Instant::now();
        let finished = prewarm.finish_after_readiness(true);
        assert!(
            called.elapsed() < Duration::from_millis(500),
            "readiness waited {:?} on the prewarm",
            called.elapsed()
        );
        let report = finished.report;
        assert_eq!(
            report.reason, "continuing",
            "a cold prewarm was cut off at readiness"
        );
        assert!(
            !report.cancelled,
            "a continuing prewarm reported itself cancelled"
        );
        assert!(
            report.files < report.discovered_files,
            "the fixture drained before readiness, so nothing was left to continue"
        );

        let background = wait_for_background(&continuation);
        assert_eq!(background.reason, "drained");
        assert_eq!(
            background.files, report.discovered_files,
            "the background reading stopped early"
        );
        drop(finished);
    }

    /// The runtime's cleanup is still the owner of the workers: dropping it at
    /// exit stops a continuing prewarm, and the report says it was cancelled.
    #[test]
    fn dropping_the_runtime_cleanup_stops_a_continuing_prewarm() {
        let root = cold_payload(2_000);
        let prewarm = start_cold(root.path());
        let continuation = prewarm.continuation.clone();
        let finished = prewarm.finish_after_readiness(true);
        assert_eq!(finished.report.reason, "continuing");
        let discovered = finished.report.discovered_files;

        drop(finished);
        // Shutdown joined every worker, and the last one reports on its way out.
        let background = continuation
            .background_report()
            .expect("the joined workers did not report");
        assert_eq!(background.reason, "cancelled");
        assert!(
            background.files < discovered,
            "exit waited for the whole queue"
        );
    }

    /// A disk too slow to finish inside the limit stops at the limit instead of
    /// reading for the rest of the session.
    #[test]
    fn a_continuing_prewarm_stops_at_its_background_limit() {
        let root = cold_payload(2_000);
        let prewarm = start_cold(root.path());
        let continuation = prewarm.continuation.clone();
        let finished = prewarm.finish_after_readiness_within(true, Duration::from_millis(40));
        assert_eq!(finished.report.reason, "continuing");

        let background = wait_for_background(&continuation);
        assert_eq!(background.reason, "deadline");
        assert!(background.files < finished.report.discovered_files);
    }

    /// Unchanged: a boot that failed does not leave anyone reading for it.
    #[test]
    fn a_boot_that_did_not_become_ready_still_cancels_at_once() {
        let root = cold_payload(2_000);
        let prewarm = start_cold(root.path());
        let continuation = prewarm.continuation.clone();
        let mut finished = prewarm.finish_after_readiness(false);
        assert!(
            finished.report.cancelled,
            "a failed boot did not cancel the prewarm"
        );
        assert_ne!(finished.report.reason, "continuing");

        finished.cleanup.shutdown();
        assert_eq!(
            continuation.background_report(),
            None,
            "a cancelled prewarm wrote a background line"
        );
    }
}
