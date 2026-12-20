//! Warming the OS file cache for the sidecar payload, in parallel, underneath
//! the boot that is about to need it.
//!
//! ## The measurement this exists for
//!
//! Five packaged launches on the reference system
//! (`%APPDATA%/creator-desktop/logs/main.log`, `boot-timeline@1`):
//!
//! ```text
//!   sidecar.spawn -> sidecar.health    8177ms  10413ms  8555ms  9610ms  |  837ms
//! ```
//!
//! That last one is the same binary, the same payload, the same machine, taken
//! minutes after the previous launch. Booting the packaged standalone server
//! directly with a warm page cache reproduces it: `/api/health` answers in
//! 884-1317ms across six runs.
//!
//! So Next is not slow. Roughly **eight seconds of a cold boot is the operating
//! system fetching `.next/standalone` off disk**, 122MB across 3677 files, with
//! Defender's real-time filter in the path of every one of them
//! (`Get-MpComputerStatus` on this machine: `RealTimeProtectionEnabled: True`,
//! `OnAccessProtectionEnabled: True`).
//!
//! ## Why reading the same bytes twice is faster than reading them once
//!
//! Node's module loader is synchronous. `require`/`import` is a blocking
//! `readFileSync` per module, so the payload is pulled in at **queue depth 1**:
//! open, read, parse, and only then ask the device for the next file. A storage
//! device answering small reads one at a time is the slowest thing it can be
//! asked to do, and each of those reads also serializes an on-access AV scan.
//!
//! This module asks for the same files from several threads at once, before and
//! while Node walks them. Nothing is parsed and nothing is kept — the bytes are
//! read and dropped, and the only lasting effect is that they are now in the
//! page cache (and their AV verdicts cached) by the time the loader asks. Where
//! the prewarm gets there first, Node's read is a memory copy. Where Node gets
//! there first, the prewarm's later read is the cheap one. Neither order can
//! lose: this reads, it never writes, and it holds no lock the loader wants.
//!
//! ## What IS measured, and what is still not
//!
//! The premise — that reading these files concurrently beats reading them one
//! at a time on a COLD cache — is measured directly. Two `node_modules` trees
//! on this machine that nothing had opened, each split into two interleaved
//! halves so both halves are equally cold and have the same size distribution:
//!
//! ```text
//!   tree A   serial, 1 reader    3500 files  35.0MB   702ms   =  50 MB/s
//!   tree A   parallel, 6 readers 3500 files  33.3MB   249ms   = 134 MB/s
//!   tree B   parallel, 6 readers 3500 files  18.0MB   247ms   =  73 MB/s
//!   tree B   serial, 1 reader    3500 files  18.7MB   649ms   =  29 MB/s
//! ```
//!
//! ~2.7x, and tree B ran the PARALLEL half first, so the win is not the second
//! half inheriting warmed directory metadata from the first.
//!
//! What is NOT measured is the end-to-end effect on a genuinely cold launch of
//! the real app, because evicting the Windows page cache needs a reboot or
//! administrator tooling and neither belongs in a test run. That is why
//! `PrewarmReport` goes to the boot timeline: every launch records what it
//! warmed, how long it read for, and why it stopped, next to the
//! `sidecar.readiness-wait` it was trying to shorten. The first cold launch
//! after a reboot settles it from the log rather than from this comment.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// #150: a ready COLD boot lets the prewarm finish in the background.
mod continuation;
mod reader;
mod starter;
#[cfg(test)]
use reader::{warm_candidate, warm_one, warm_reader};
use reader::{warm_candidate_scoped, WarmOutcome};
use starter::PreparationScope;
pub use starter::{PrewarmCleanup, PrewarmStarter};

#[cfg(test)]
#[derive(Default)]
struct TestWorkerActivity {
    active: usize,
    started: usize,
}

#[cfg(test)]
fn test_worker_activity() -> &'static Mutex<std::collections::BTreeMap<PathBuf, TestWorkerActivity>>
{
    static ACTIVITY: std::sync::OnceLock<
        Mutex<std::collections::BTreeMap<PathBuf, TestWorkerActivity>>,
    > = std::sync::OnceLock::new();
    ACTIVITY.get_or_init(|| Mutex::new(std::collections::BTreeMap::new()))
}

#[cfg(test)]
struct TestWorkerGuard {
    root: PathBuf,
}

#[cfg(test)]
impl TestWorkerGuard {
    fn enter(root: PathBuf) -> Self {
        let mut activity = test_worker_activity()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let state = activity.entry(root.clone()).or_default();
        state.active += 1;
        state.started += 1;
        Self { root }
    }
}

#[cfg(test)]
impl Drop for TestWorkerGuard {
    fn drop(&mut self) {
        let mut activity = test_worker_activity()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(state) = activity.get_mut(&self.root) {
            state.active = state.active.saturating_sub(1);
        }
    }
}

#[cfg(test)]
pub(crate) fn worker_activity_for_test(app_root: &Path) -> (usize, usize) {
    let root = app_root.join(".next").join("standalone");
    let activity = test_worker_activity()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    activity
        .get(&root)
        .map(|state| (state.active, state.started))
        .unwrap_or_default()
}

/// Set to `0` to skip the prewarm entirely. Any other value, or an absent
/// variable, leaves it on — a field diagnosis has to be able to turn it off
/// without a rebuild, and the default has to be the fast path.
pub const DISABLE_ENV: &str = "CODEVALANCHE_DESKTOP_DISABLE_PAYLOAD_PREWARM";

/// Bytes per read. Large enough that a whole small module lands in one call
/// (the overwhelming majority of the 3677 files), small enough that the
/// per-thread buffer stays off the boot's memory budget.
const CHUNK: usize = 256 * 1024;

/// Files bigger than this are read only up to this point.
///
/// The purpose is a warm cache for the module loader, not a copy of the
/// payload. A handful of source maps and prebuilt binaries run to tens of
/// megabytes and are either never read at boot or read lazily; pulling all of
/// them in would spend the boot's I/O budget on bytes nobody asked for.
const MAX_BYTES_PER_FILE: u64 = 4 * 1024 * 1024;

/// Upper bound on what the prewarm will pull in total. A payload that grows
/// unexpectedly must not turn this into an unbounded read.
const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;

/// How many priority tiers the queue is assembled from. See the seed table in
/// `collect_bounded_with_io` for what each one is and for the traced boot the
/// order comes from.
const TIERS: usize = 5;

/// Discovery is bounded so that a cold or hostile tree yields a partial queue
/// rather than an unbounded directory walk.
///
/// ## Why the time budget is no longer 75 ms
///
/// It was 75 ms because discovery ran ON THE BOOT THREAD, in front of
/// `resolve_node_executable`, the version gate and the sidecar spawn — every
/// millisecond it took was a millisecond the sidecar started later. Two things
/// changed and both are measured:
///
/// 1. The walk no longer opens a handle per candidate (see
///    [`DirectoryEntryFacts`]), so the same budget covers vastly more of the
///    payload: on a freshly copied 4,843-file payload the old walk reached
///    `discoveredFiles` 14-20, and the walk is now metadata the enumeration
///    already produced.
/// 2. `bootstrap::start` runs the whole prewarm on its own thread, so
///    collection is concurrent with the boot instead of in front of it.
///
/// The budget is still a budget: it is what stops a pathological tree from
/// keeping a background thread walking for the whole session. It is generous
/// because nothing waits on it and stingy enough that it cannot outlive a boot.
const MAX_COLLECTION_TIME: Duration = Duration::from_millis(2_000);
const MAX_COLLECTION_DEPTH: usize = 32;
const MAX_COLLECTION_ENTRIES: usize = 48_000;
const MAX_COLLECTION_FILES: usize = 32_768;
const MAX_COLLECTION_PATH_BYTES: usize = 16 * 1024 * 1024;
const MAX_FINISH_WAIT: Duration = Duration::from_millis(75);

/// How much is read before the prewarm decides whether it is needed at all.
const PROBE_BYTES: u64 = 12 * 1024 * 1024;

/// Above this aggregate throughput the payload is already in RAM and the
/// prewarm stops.
///
/// ## This constant was wrong once. The mistake is worth keeping written down.
///
/// It was first set to 40MB/s by comparing the owner's *effective* cold boot
/// rate — 113MB over an 8-10s `spawn -> health` — against a warm prewarm. But
/// that 14MB/s is not a read rate: it is reading INTERLEAVED WITH V8 parsing
/// the modules, and the device is idle for much of it. The number this constant
/// is actually compared against is the PREWARM's own rate, and the prewarm does
/// nothing but read, from several threads at once. Those are not the same
/// quantity, and using one as a proxy for the other put the threshold under the
/// cold case instead of over it: the prewarm would have measured its own
/// healthy cold throughput, called the payload resident, and switched itself
/// off on exactly the boots it exists for.
///
/// MEASURED PROPERLY, on this machine, against the quantity that is actually
/// tested — the prewarm's own read rate:
///
/// ```text
///   cold, 6 readers, 3500 small files   249ms / 33.3MB   =  134 MB/s
///   cold, 6 readers, second tree        247ms / 18.0MB   =   73 MB/s
///   fully resident (live boot run)       14ms / 14.5MB   = 1035 MB/s
/// ```
///
/// (Same trees read serially took 702ms and 649ms — the 2.7x that justifies
/// the parallel read in the first place. The reversed-order run rules out the
/// first half having warmed anything for the second.)
///
/// So the real gap is ~8x, between 134 and 1035, and the threshold belongs in
/// the middle of THAT. Getting it wrong stays asymmetric: a cold payload
/// misjudged as warm loses the optimization having warmed only `PROBE_BYTES`; a
/// warm payload misjudged as cold reads 113MB nobody needed. But the first
/// mistake is the one that silently does nothing, which is why it went
/// unnoticed, so the threshold now sits well clear of every cold rate measured.
const RESIDENT_THRESHOLD_BYTES_PER_SEC: u64 = 400 * 1024 * 1024;

#[path = "prewarm/filesystem.rs"]
mod filesystem;
#[path = "prewarm/worker.rs"]
mod worker;
use filesystem::*;
#[path = "prewarm/discovery.rs"]
mod discovery;
use discovery::*;
#[cfg(test)]
#[path = "prewarm/checks.rs"]
mod checks;

pub use worker::*;
