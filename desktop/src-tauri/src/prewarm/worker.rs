use super::*;

/// Internal completion state; wire labels stay in `PrewarmReport`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FinishReason {
    CleanupPending,
    Rejected,
    Partial,
    Resident,
    NoCandidates,
    Drained,
    Readiness,
}
impl FinishReason {
    fn as_str(self) -> &'static str {
        match self {
            Self::CleanupPending => "cleanup_pending",
            Self::Rejected => "rejected",
            Self::Partial => "partial",
            Self::Resident => "resident",
            Self::NoCandidates => "no_candidates",
            Self::Drained => "drained",
            Self::Readiness => "readiness",
        }
    }
}

/// What one prewarm did, for the boot timeline.
#[derive(Debug, Default, Clone, Copy)]
pub struct PrewarmReport {
    pub files: usize,
    pub bytes: u64,
    /// Wall clock from `start` to the boot calling `finish`. Because `finish`
    /// is called when readiness lands, this tracks the readiness wait and is
    /// NOT how long the prewarm spent reading — see `reading_ms`.
    pub elapsed_ms: u64,
    /// Time spent discovering and physically containing the candidate files.
    /// This is part of `elapsed_ms`, never part of `reading_ms`.
    pub collection_ms: u64,
    /// Wall time of the worker read phase, starting only after collection and
    /// ending at the last completed read. On a `resident` boot this is far below
    /// `elapsed_ms`; collection time is never relabelled as reading time.
    pub reading_ms: u64,
    pub discovered_files: usize,
    pub candidate_bytes: u64,
    pub collection_entries: usize,
    pub collection_path_bytes: usize,
    pub collection_peak_memory_bytes: usize,
    pub collection_truncated: bool,
    pub rejected_links: usize,
    pub rejected_handles: usize,
    pub rejected_directories: usize,
    pub deferred_workers: usize,
    pub cancel_io_requests: usize,
    pub cancel_io_confirmed: usize,
    /// True when readiness arrived before the queue was drained. Not a failure
    /// — it is the prewarm being correctly cut short by the thing it was
    /// helping — but it changes how the other two numbers read.
    pub cancelled: bool,
    /// Why it ended. The closed vocabulary distinguishes a complete drain,
    /// resident cache, readiness cancellation, truncated/partial discovery,
    /// rejected candidates, a valid empty payload, and `continuing` (#150).
    pub reason: &'static str,
}

/// A running prewarm. Dropping the handle cancels and joins every worker, so a
/// bootstrap error cannot leave detached readers behind.
pub struct Prewarm {
    pub(super) cancel: Arc<AtomicBool>,
    /// Set by whichever worker crosses `PROBE_BYTES` and finds the payload
    /// already resident. Distinct from `cancel`, which the BOOT sets — the
    /// report has to be able to say which of the two ended the prewarm.
    pub(super) resident: Arc<AtomicBool>,
    pub(super) workers: Vec<thread::JoinHandle<()>>,
    pub(super) files: Arc<AtomicUsize>,
    pub(super) bytes: Arc<AtomicU64>,
    /// Highest read-phase elapsed time any worker recorded after a read. The
    /// workers stop at different moments, so the last completed read closes the
    /// worker-phase interval without charging discovery to `reading_ms`.
    pub(super) read_micros: Arc<AtomicU64>,
    pub(super) started: Instant,
    pub(super) collection_ms: u64,
    pub(super) discovered_files: usize,
    pub(super) candidate_bytes: u64,
    pub(super) collection_entries: usize,
    pub(super) collection_path_bytes: usize,
    pub(super) collection_peak_memory_bytes: usize,
    pub(super) collection_truncated: bool,
    pub(super) rejected_links: usize,
    pub(super) rejected_handles: usize,
    pub(super) rejected_directories: usize,
    pub(super) worker_rejected_handles: Arc<AtomicUsize>,
    pub(super) finish_wait: Duration,
    pub(super) continuation: Arc<continuation::Continuation>,
}

pub struct FinishedPrewarm {
    pub report: PrewarmReport,
    pub cleanup: PrewarmCleanup,
}

impl std::ops::Deref for FinishedPrewarm {
    type Target = PrewarmReport;

    fn deref(&self) -> &Self::Target {
        &self.report
    }
}

impl Prewarm {
    /// Whether the queue has drained on its own.
    ///
    /// The boot never asks: it calls `finish` the moment readiness lands and
    /// takes whatever was warmed by then, which is the whole point. This exists
    /// because "warmed everything" and "was cut short" are different outcomes
    /// and the report distinguishes them, so something has to be able to
    /// observe the difference.
    pub fn is_idle(&self) -> bool {
        self.workers.iter().all(|worker| worker.is_finished())
    }

    /// Stop the workers and collect what they managed to warm.
    ///
    /// For a failed boot, or a prewarm with nothing left to read; a ready cold
    /// boot goes through `finish_after_readiness` instead (#150).
    pub fn finish(mut self) -> FinishedPrewarm {
        let already_done = self.workers.iter().all(|worker| worker.is_finished());
        self.cancel.store(true, Ordering::Release);
        let cancel_io = cancel_pending_worker_io(&self.workers);
        let deadline = Instant::now() + self.finish_wait;
        while Instant::now() < deadline && self.workers.iter().any(|worker| !worker.is_finished()) {
            thread::sleep(Duration::from_millis(1));
        }
        let mut deferred = Vec::new();
        for worker in self.workers.drain(..) {
            if worker.is_finished() {
                let _ = worker.join();
            } else {
                deferred.push(worker);
            }
        }
        let deferred_workers = deferred.len();
        let rejected_handles = self
            .rejected_handles
            .saturating_add(self.worker_rejected_handles.load(Ordering::Acquire));
        let reason = if deferred_workers > 0 {
            FinishReason::CleanupPending
        } else if self.rejected_links > 0 || rejected_handles > 0 || self.rejected_directories > 0 {
            FinishReason::Rejected
        } else if self.collection_truncated {
            FinishReason::Partial
        // Resident still precedes `already_done`: a prewarm that stopped itself
        // has finished, but only a complete, rejection-free collection may
        // classify that finish as a resident cache.
        } else if self.resident.load(Ordering::Acquire) {
            FinishReason::Resident
        } else if self.discovered_files == 0 {
            FinishReason::NoCandidates
        } else if already_done {
            FinishReason::Drained
        } else {
            FinishReason::Readiness
        };
        let report = self.report_now(deferred_workers, cancel_io, !already_done, reason.as_str());
        FinishedPrewarm {
            report,
            cleanup: PrewarmCleanup {
                workers: deferred,
                cancel: None,
                starters: Vec::new(),
            },
        }
    }

    pub(super) fn cancel_and_join(&mut self) {
        self.cancel.store(true, Ordering::Release);
        let _cancel_io = cancel_pending_worker_io(&self.workers);
        for worker in self.workers.drain(..) {
            let _ = worker.join();
        }
    }
}

impl Drop for Prewarm {
    fn drop(&mut self) {
        self.cancel_and_join();
    }
}

/// Interrupt a filesystem call that was already inside the Windows kernel when
/// readiness published cancellation. The atomic check in `warm_reader` bounds
/// portable cancellation to one chunk; the shipping Windows target also asks
/// the OS to abort that one outstanding synchronous request before joining.
#[derive(Debug, Default, Clone, Copy)]
pub(super) struct CancelIoResult {
    pub(super) requests: usize,
    pub(super) confirmed: usize,
}

#[cfg(windows)]
pub(super) fn cancel_pending_worker_io<T>(workers: &[thread::JoinHandle<T>]) -> CancelIoResult {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CancelSynchronousIo(thread: *mut c_void) -> i32;
    }

    let mut result = CancelIoResult::default();
    for worker in workers.iter().filter(|worker| !worker.is_finished()) {
        result.requests += 1;
        // SAFETY: the raw handle is borrowed from a live JoinHandle and remains
        // valid until the immediately following drain/join. Failure means no
        // request was cancellable; the atomic chunk boundary remains in force.
        unsafe {
            result.confirmed += usize::from(CancelSynchronousIo(worker.as_raw_handle()) != 0);
        }
    }
    result
}

#[cfg(not(windows))]
pub(super) fn cancel_pending_worker_io<T>(_workers: &[thread::JoinHandle<T>]) -> CancelIoResult {
    CancelIoResult::default()
}

/// Start warming `<app_root>/.next/standalone` on a small pool of threads.
///
/// Returns `None` when the prewarm is disabled or there is nothing to warm; the
/// boot is unaffected either way. Never fails: every filesystem error here is a
/// file that simply does not get warmed, and the loader will read it the slow
/// way exactly as it does today.
pub fn start(app_root: &Path) -> Option<Prewarm> {
    start_with_options(
        app_root,
        Arc::new(OsCandidateOpener),
        DiscoveryLimits::production(),
        MAX_FINISH_WAIT,
    )
}

pub(super) fn start_with_options(
    app_root: &Path,
    opener: Arc<dyn CandidateOpener>,
    limits: DiscoveryLimits,
    finish_wait: Duration,
) -> Option<Prewarm> {
    start_with_io_options(
        app_root,
        opener,
        limits,
        finish_wait,
        &OsDirectoryEnumerator,
    )
}

pub(super) fn start_with_io_options(
    app_root: &Path,
    opener: Arc<dyn CandidateOpener>,
    limits: DiscoveryLimits,
    finish_wait: Duration,
    directories: &dyn DirectoryEnumerator,
) -> Option<Prewarm> {
    start_with_residency_rule(
        app_root,
        opener,
        limits,
        finish_wait,
        directories,
        measured_residency_rule(),
    )
}

/// Decides whether the payload was already resident, from the bytes read so far
/// and how long the READING phase (not the whole prewarm) has taken.
///
/// Injected rather than inlined because the production rule is a wall-clock
/// throughput measurement, and a test that needs the resident branch taken
/// otherwise has to out-run the host it is running on. On a loaded machine that
/// is not a property of the code under test: `AUDIT-TESTS-20260902` recorded
/// `prewarm.rs:1836` failing its own fixture precondition ("the immediate
/// reader did not exercise resident classification") for exactly that reason.
///
/// The rule itself is unchanged and still measured:
/// `the_resident_threshold_stays_above_every_cold_rate_ever_measured` pins the
/// constant against the recorded cold and resident rates, and
/// `the_shipped_residency_rule_is_the_measured_rate_comparison` pins this
/// function to that constant.
pub type ResidencyRule = Arc<dyn Fn(u64, Duration) -> bool + Send + Sync>;

/// The shipped rule: bytes per second over the reading phase, compared with
/// `RESIDENT_THRESHOLD_BYTES_PER_SEC`.
pub(super) fn measured_residency_rule() -> ResidencyRule {
    Arc::new(|total: u64, elapsed: Duration| {
        let micros = elapsed.as_micros().max(1) as u64;
        total.saturating_mul(1_000_000) / micros > RESIDENT_THRESHOLD_BYTES_PER_SEC
    })
}

pub(super) fn start_with_residency_rule(
    app_root: &Path,
    opener: Arc<dyn CandidateOpener>,
    limits: DiscoveryLimits,
    finish_wait: Duration,
    directories: &dyn DirectoryEnumerator,
    residency: ResidencyRule,
) -> Option<Prewarm> {
    start_with_residency_rule_scoped(
        app_root,
        opener,
        limits,
        finish_wait,
        directories,
        residency,
        None,
    )
}

pub(super) fn start_with_residency_rule_scoped(
    app_root: &Path,
    opener: Arc<dyn CandidateOpener>,
    limits: DiscoveryLimits,
    finish_wait: Duration,
    directories: &dyn DirectoryEnumerator,
    residency: ResidencyRule,
    scope: Option<Arc<PreparationScope>>,
) -> Option<Prewarm> {
    if scope.as_ref().is_some_and(|scope| scope.should_stop()) {
        return None;
    }
    if std::env::var(DISABLE_ENV).as_deref() == Ok("0") {
        return None;
    }
    // `elapsed_ms` begins before discovery. The old clock began after the full
    // walk, so a slow/cold tree could delay Node invisibly and still report a
    // tiny prewarm duration.
    let started = Instant::now();
    let standalone = app_root.join(".next").join("standalone");
    let mut elapsed = || started.elapsed();
    let discovery = collect_bounded_with_io_scoped(
        &standalone,
        limits,
        &mut elapsed,
        opener.as_ref(),
        directories,
        scope.as_deref(),
    );
    if scope.as_ref().is_some_and(|scope| scope.should_stop()) {
        return None;
    }
    if !discovery.root_present {
        return None;
    }
    let Discovery {
        root_present: _,
        queue,
        physical_root,
        entries: collection_entries,
        candidate_bytes,
        path_bytes: collection_path_bytes,
        collection_peak_memory_bytes,
        collection_ms,
        rejected_links,
        rejected_handles,
        rejected_directories,
        truncated: collection_truncated,
    } = discovery;
    let physical_root = physical_root.unwrap_or_else(|| standalone.clone());

    // Leave the machine room to actually start Node. Half the cores, at least
    // two so there is real concurrency, at most six because the win comes from
    // giving the device a queue rather than from thread count and past that the
    // AV filter becomes the wall.
    let threads = if queue.is_empty() {
        0
    } else {
        thread::available_parallelism()
            .map(|n| (n.get() / 2).clamp(2, 6))
            .unwrap_or(2)
    };

    let cancel = Arc::new(AtomicBool::new(false));
    let resident = Arc::new(AtomicBool::new(false));
    let files = Arc::new(AtomicUsize::new(0));
    let bytes = Arc::new(AtomicU64::new(0));
    let read_micros = Arc::new(AtomicU64::new(0));
    let worker_rejected_handles = Arc::new(AtomicUsize::new(0));
    let cursor = Arc::new(Mutex::new(0_usize));
    let queue = Arc::new(queue);
    // A second clock begins only after collection. Resident classification and
    // `reading_ms` compare bytes with the phase that actually read them.
    let reading_started = Instant::now();
    let discovered_files = queue.len();
    let continuation = Arc::new(continuation::Continuation::new(
        reading_started,
        threads,
        (&files, &bytes, &read_micros),
        (&cancel, &resident),
    ));
    #[cfg(test)]
    let test_worker_root = standalone.clone();

    let workers = (0..threads)
        .map(|_| {
            let cancel = cancel.clone();
            let resident = resident.clone();
            let files = files.clone();
            let bytes = bytes.clone();
            let read_micros = read_micros.clone();
            let worker_rejected_handles = worker_rejected_handles.clone();
            let cursor = cursor.clone();
            let queue = queue.clone();
            let opener = opener.clone();
            let residency = residency.clone();
            let physical_root = physical_root.clone();
            let exit = continuation::WorkerExit(continuation.clone());
            let scope = scope.clone();
            #[cfg(test)]
            let test_worker_root = test_worker_root.clone();
            thread::spawn(move || {
                #[cfg(test)]
                let _test_worker_guard = TestWorkerGuard::enter(test_worker_root);
                // FIRST, before a single read: see `enter_background_priority`.
                // A prewarm at normal priority competes with the boot instead
                // of filling in behind it, which was measured at ~700ms of
                // added readiness on a warm cache.
                enter_background_priority();
                let mut buffer = vec![0_u8; CHUNK];
                loop {
                    if scope.as_ref().is_some_and(|scope| scope.should_stop()) {
                        cancel.store(true, Ordering::Release);
                        return;
                    }
                    if cancel.load(Ordering::Acquire) || exit.past_deadline() {
                        return;
                    }
                    if bytes.load(Ordering::Acquire) >= MAX_TOTAL_BYTES {
                        return;
                    }
                    // Index handout rather than a per-thread slice: the files
                    // are ordered by how soon the loader wants them, so every
                    // thread has to advance through the SAME order. Slicing the
                    // list would put one thread on the modules Node needs first
                    // and five on modules it may never reach.
                    let index = {
                        let mut cursor = match cursor.lock() {
                            Ok(cursor) => cursor,
                            Err(poisoned) => poisoned.into_inner(),
                        };
                        let index = *cursor;
                        *cursor += 1;
                        index
                    };
                    let Some(candidate) = queue.get(index) else {
                        return;
                    };
                    match warm_candidate_scoped(
                        candidate,
                        &physical_root,
                        opener.as_ref(),
                        &mut buffer,
                        &cancel,
                        scope.as_deref(),
                    ) {
                        WarmOutcome::Cancelled => {
                            cancel.store(true, Ordering::Release);
                            return;
                        }
                        WarmOutcome::Rejected(_reason) => {
                            worker_rejected_handles.fetch_add(1, Ordering::AcqRel);
                        }
                        WarmOutcome::Read(read) => {
                            files.fetch_add(1, Ordering::AcqRel);
                            let total = bytes.fetch_add(read, Ordering::AcqRel) + read;
                            read_micros.fetch_max(
                                reading_started.elapsed().as_micros() as u64,
                                Ordering::AcqRel,
                            );

                            // IS THERE ANYTHING TO WARM? Once past the probe,
                            // the rate says whether bytes came from disk or RAM.
                            if total >= PROBE_BYTES
                                && !resident.load(Ordering::Acquire)
                                && residency(total, reading_started.elapsed())
                            {
                                resident.store(true, Ordering::Release);
                                cancel.store(true, Ordering::Release);
                                return;
                            }
                        }
                    }
                }
            })
        })
        .collect();

    Some(Prewarm {
        cancel,
        resident,
        workers,
        files,
        bytes,
        read_micros,
        started,
        collection_ms,
        discovered_files,
        candidate_bytes,
        collection_entries,
        collection_path_bytes,
        collection_peak_memory_bytes,
        collection_truncated,
        rejected_links,
        rejected_handles,
        rejected_directories,
        worker_rejected_handles,
        finish_wait,
        continuation,
    })
}

/// Drop the calling thread to background CPU **and I/O** priority.
///
/// MEASURED REGRESSION, and the reason this call exists (2026-08-31, live run
/// against the packaged payload with a warm page cache):
///
/// ```text
///   without background priority   spawn -> health   1532ms   prewarm 113MB in 1570ms
///   baseline, no prewarm at all   spawn -> health    837ms
/// ```
///
/// On a warm cache the prewarm has nothing to win and it was still reading
/// 113MB, so it took ~700ms of disk and AV-filter throughput away from the very
/// process it was supposed to be helping. A prewarm that can make the common
/// case slower is not a prewarm, it is a race.
///
/// `THREAD_MODE_BACKGROUND_BEGIN` is the mechanism Windows provides for exactly
/// this: it lowers the thread's scheduling priority AND puts its I/O requests
/// in the background queue, so they are served only when nothing at normal
/// priority is asking. Node's reads are normal priority. The prewarm therefore
/// fills idle device time on a cold boot — where the whole win is — and gets
/// out of the way on a warm one, where there was never anything to win.
///
/// No `THREAD_MODE_BACKGROUND_END`: the mode is per-thread and these threads
/// exist only to warm, so it ends when they do.
#[cfg(windows)]
pub(super) fn enter_background_priority() {
    use windows_sys::Win32::System::Threading::{
        GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN,
    };
    // SAFETY: `GetCurrentThread` returns a pseudo-handle to this thread that
    // needs no closing, and `SetThreadPriority` only reads it. A failure is a
    // prewarm that runs at normal priority, which is the behaviour that was
    // measured above — undesirable, never unsound — so the return is ignored
    // rather than propagated into a boot that must not fail over it.
    unsafe {
        SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}

/// Non-Windows builds get no background I/O class here.
///
/// macOS has an equivalent (`setiopolicy_np` with `IOPOL_THROTTLE`) and Linux
/// has `ioprio_set`, but the measurement that motivates this is Windows-only,
/// the shipping desktop target is Windows, and adding two more unsafe FFI calls
/// against platforms nobody has profiled would be guessing in three places
/// instead of knowing in one.
#[cfg(not(windows))]
pub(super) fn enter_background_priority() {}

impl PrewarmReport {
    /// The boot journal's details for one prewarm pass.
    pub fn event_details(&self) -> serde_json::Value {
        serde_json::json!({
            "files": self.files,
            "bytes": self.bytes,
            "elapsedMs": self.elapsed_ms,
            "collectionMs": self.collection_ms,
            "readingMs": self.reading_ms,
            "discoveredFiles": self.discovered_files,
            "candidateBytes": self.candidate_bytes,
            "collectionEntries": self.collection_entries,
            "collectionPathBytes": self.collection_path_bytes,
            "collectionPeakMemoryBytes": self.collection_peak_memory_bytes,
            "collectionTruncated": self.collection_truncated,
            "rejectedLinks": self.rejected_links,
            "rejectedHandles": self.rejected_handles,
            "rejectedDirectories": self.rejected_directories,
            "deferredWorkers": self.deferred_workers,
            "cancelIoRequests": self.cancel_io_requests,
            "cancelIoConfirmed": self.cancel_io_confirmed,
            "cancelled": self.cancelled,
            "reason": self.reason,
        })
    }
}
