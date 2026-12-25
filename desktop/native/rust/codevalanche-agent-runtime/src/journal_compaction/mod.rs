//! L3b: the journal's archive compaction, native
//! (`codevalancheAgentDurableEventLogCompaction.ts` and its companions), for
//! when this process owns the journal. Same thresholds, same files, same
//! bytes a reader checks: Node can open what this writes and the other way.
//!
//! THE ORDER IS THE SAFETY, as in Node:
//!   1. a snapshot of the committed head, between two appends, on the writer's
//!      own thread (`WriterClient::exclusive`) under the two journal locks;
//!   2. a verified walk of that prefix plans which lines of which runs move;
//!   3. free space for backup + new journal + archive, or refuse;
//!   4. BACKUP, verified by reading it back;
//!   5. new journal and archive to temp files (no lock: appends only add after
//!      the snapshot, and nobody waits for this);
//!   6. verify both;
//!   7. back on the writer thread, under the two locks: the lines appended
//!      since the snapshot are checked and carried over verbatim, then the swap
//!      (`swap.rs`), then the writer goes on from the file step 6 verified, as
//!      long as it is still that file, and the store takes over the runs that
//!      changed (`store_staged_replay.rs`). Any doubt: the writer walks the live
//!      journal and the store rebuilds from that before any request reads it;
//!   8. the swapped journal is walked whole by the writer's own verification,
//!      off its thread: people read and send meanwhile;
//!   9. clean, the backup goes (it holds what the pass masked).
//! A kill before 7 leaves the original untouched; a kill during 7 is finished
//! or rolled back by the next open (`store_archive::recover`), which also
//! walks the journal a kill during 8 left unread.
pub(crate) mod archive;
mod appended;
use codevalanche_fs_journal::io_scope;
mod compact;
mod cost;
mod cost_pacing;
mod expiry;
mod expiry_checkpoint;
mod expiry_policy;
pub(crate) mod forget;
mod expiry_stream;
mod expiry_pacing;
pub(crate) use expiry_pacing::ExpiryCheck;
#[cfg(test)]
pub(crate) use expiry::stream_tests::archive_fixture_at_cutoff;
#[cfg(test)]
mod expiry_steps_tests;
#[cfg(test)]
mod expiry_pacing_tests;
#[cfg(test)]
mod tipar17_fixture;
pub(crate) mod ledger;
pub(crate) mod line;
mod backup_recovery;
mod plan;
pub mod schedule;
pub(crate) use cost_pacing::{debit_stamp,has_live_debit};
mod source_version;
pub(crate) mod swap;
pub(crate) mod walk;
// Replay and crash tests: tests/journal_compaction*.rs.

pub use compact::compact;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

pub(crate) type CResult<T> = Result<T, String>;

pub(crate) fn fail<T>(code: &str) -> CResult<T> {
    Err(code.to_owned())
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(crate) fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// `new Date(ms).toISOString()`.
pub(crate) fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// `Date.parse` of the ISO stamps the journal writes; None when unreadable.
pub(crate) fn parse_iso(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text).ok().map(|d| d.timestamp_millis())
}

/// `randomUUID().slice(0, 8)`.
pub(crate) fn uuid8() -> String {
    format!("{:08x}", rand::random::<u32>())
}

/// `containedUnderJournalRoot`: a path under the journal root whose every
/// existing component is a real directory (never a link), parents created.
pub(crate) fn contained(root: &Path, path: &Path) -> CResult<PathBuf> {
    let relative = path.strip_prefix(root).map_err(|_| "codevalanche_agent_journal_path_outside_root".to_owned())?;
    let mut current = root.to_owned();
    let components: Vec<_> = relative.components().collect();
    if components.is_empty() {
        return fail("codevalanche_agent_journal_path_outside_root");
    }
    for (i, component) in components.iter().enumerate() {
        let Component::Normal(name) = component else {
            return fail("codevalanche_agent_journal_path_outside_root");
        };
        current.push(name);
        match io_scope::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => return fail("codevalanche_agent_journal_path_link_refused"),
            Ok(meta) if i + 1 < components.len() && !meta.is_dir() => {
                return fail("codevalanche_agent_journal_path_outside_root")
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if i + 1 < components.len() {
                    fs::create_dir(&current).map_err(|e| e.to_string())?;
                }
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(current)
}

/// A new private file (`"wx", 0o600`) under the root.
pub(crate) fn create_new_under(root: &Path, path: &Path) -> CResult<io_scope::File> {
    let target = contained(root, path)?;
    io_scope::operation("open");
    codevalanche_fs_journal::atomic::create_new_private_handle(&target).map(|file| io_scope::Tracked::new(file, &target, 0)).map_err(|e| e.to_string())
}

/// `writeDurably`: temp name, fsync, rename, as the head is written.
pub(crate) fn write_durably(root: &Path, path: &Path, bytes: &[u8]) -> CResult<()> {
    let target = contained(root, path)?;
    codevalanche_projects::fs::write_atomic(
        &target,
        codevalanche_projects::fs::private_stream(|file| Ok(file.write_all(bytes)?)),
    )
    .map_err(|e| e.message)
}

/// Logical file lengths under this journal and its own external signed head anchor.
pub(crate) fn journal_bytes(root: &Path) -> std::io::Result<u64> {
    inventory(root, |_, _| {})
}
pub(super) fn inventory(root: &Path, mut visit: impl FnMut(&Path, u64)) -> std::io::Result<u64> {
    let mut dirs = vec![root.to_owned()];
    let mut bytes = 0;
    while let Some(dir) = dirs.pop() {
        let entries = match io_scope::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        for entry in entries {
            let entry = entry?;
            io_scope::operation("stat");
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                // Appends can retire their atomic write temporaries during a measurement.
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            #[cfg(windows)]
            if std::os::windows::fs::MetadataExt::file_attributes(&meta) & 0x400 != 0 {
                continue; // Junctions can lead outside this journal.
            }
            if meta.is_file() {
                visit(&entry.path(), meta.len());
                bytes += meta.len();
            } else if meta.is_dir() {
                dirs.push(entry.path());
            }
        }
    }
    if root.try_exists()? {
        let anchor = codevalanche_agent_durable_writer::Journal::anchor_for_root(root)
            .map_err(std::io::Error::other)?;
        match io_scope::symlink_metadata(&anchor) {
            Ok(meta) if meta.is_file() => { visit(&anchor, meta.len()); bytes += meta.len(); },
            Ok(_) => return Err(std::io::Error::other("journal_anchor_not_a_file")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(bytes)
}

pub(crate) fn file_size(path: &Path) -> u64 {
    io_scope::metadata(path).map(|m| m.len()).unwrap_or(0)
}

/// A file lock of the cooperative protocol, waited for a moment as Node's
/// `withCodevalancheFileLock` does; `held` is the refusal when it stays held.
pub(crate) fn take_lock(path: PathBuf, wait: Duration, held: &str) -> CResult<codevalanche_agent_durable_writer::FileLock> {
    let deadline = std::time::Instant::now() + wait;
    loop {
        match codevalanche_agent_durable_writer::FileLock::take(path.clone()) {
            Ok(lock) => return Ok(lock),
            Err(e) if e == "journal_lock_held" && std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) if e == "journal_lock_held" => return Err(held.to_owned()),
            Err(e) => return Err(e),
        }
    }
}

pub(crate) const JOURNAL_BUSY: &str = "codevalanche_agent_event_log_lock_held";

/// `withJournalLocks`: `initialize.lock`, then `events.append.lock`.
pub(crate) fn journal_locks(root: &Path) -> CResult<[codevalanche_agent_durable_writer::FileLock; 2]> {
    let wait = Duration::from_secs(5);
    let initialize = take_lock(root.join("initialize.lock"), wait, JOURNAL_BUSY)?;
    let append = take_lock(root.join("events.append.lock"), wait, JOURNAL_BUSY)?;
    Ok([initialize, append])
}

/// The pass's test seam: `hook(step)` true simulates a kill there. Like a real
/// kill it leaves every file as it lies for the next open.
pub type FaultHook = Arc<dyn Fn(&str) -> bool + Send + Sync>;

#[derive(Default)]
pub(crate) struct Fault {
    hook: Option<FaultHook>,
    killed: AtomicBool,
}
impl Fault {
    pub fn new(hook: Option<FaultHook>) -> Self {
        Self { hook, killed: AtomicBool::new(false) }
    }
    pub fn at(&self, step: &str) -> CResult<()> {
        if self.hook.as_ref().is_some_and(|hook| hook(step)) {
            self.killed.store(true, Ordering::SeqCst);
            return Err(format!("{KILLED}{step}"));
        }
        Ok(())
    }
    pub fn killed(&self) -> bool {
        self.killed.load(Ordering::SeqCst)
    }
}
pub const KILLED: &str = "codevalanche_agent_journal_compaction_killed_at:";

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const PRESSURE_BYTES: u64 = 256 * 1024 * 1024;

/// `CODEVALANCHE_AGENT_JOURNAL_COMPACTION_DEFAULTS` and the input's seams.
#[derive(Clone)]
pub struct CompactionOptions {
    pub now_ms: Option<i64>,
    pub retain_ms: i64,
    /// Ș1 (28 Nov 2026, variant A): once the live journal (events + audit)
    /// passes `pressure_bytes`, only the last `pressure_retain_ms` stay whole
    /// in it; older finished runs move to the archive, still readable. Open
    /// and waiting runs are never moved. Archive details keep their 7 days.
    pub pressure_bytes: u64,
    pub pressure_retain_ms: i64,
    pub threshold_bytes: u64,
    pub min_archivable_bytes: u64,
    pub min_archivable_fraction: f64,
    pub margin_bytes: u64,
    /// Target compressed input per background slice. A member is the smallest durable boundary.
    pub archive_slice_bytes: u64,
    pub recheck_growth_bytes: u64,
    pub recheck_after_ms: i64,
    /// Ignore the size threshold and the re-check pacing.
    pub force: bool,
    /// Free bytes on the journal's volume; default: the volume's own answer.
    pub free_bytes: Option<Arc<dyn Fn(&Path) -> Option<u64> + Send + Sync>>,
    pub fault: Option<FaultHook>,
}
impl CompactionOptions {
    /// The retention this pass applies to a live journal of `live_bytes`.
    pub fn effective_retain_ms(&self, live_bytes: u64) -> i64 {
        if live_bytes > self.pressure_bytes {
            self.retain_ms.min(self.pressure_retain_ms)
        } else {
            self.retain_ms
        }
    }
}
impl Default for CompactionOptions {
    fn default() -> Self {
        Self {
            now_ms: None,
            retain_ms: 7 * DAY_MS,
            pressure_bytes: PRESSURE_BYTES,
            pressure_retain_ms: 2 * DAY_MS,
            threshold_bytes: 200 * 1024 * 1024,
            min_archivable_bytes: 8 * 1024 * 1024,
            min_archivable_fraction: 0.0,
            margin_bytes: 256 * 1024 * 1024,
            archive_slice_bytes: 16 * 1024 * 1024,
            recheck_growth_bytes: 8 * 1024 * 1024,
            recheck_after_ms: DAY_MS,
            force: false,
            free_bytes: None,
            fault: None,
        }
    }
}

/// `CodevalancheAgentJournalCompactionHeldRuns`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct HeldRuns {
    pub open: u64,
    pub awaiting_user: u64,
    pub recent: u64,
    pub held: u64,
}

/// `CodevalancheAgentJournalCompactionResult`.
#[derive(Clone, Debug, PartialEq)]
pub struct CompactionResult {
    pub outcome: &'static str,
    pub reason: String,
    pub before_bytes: u64,
    pub total_before_bytes: u64,
    pub total_after_bytes: u64,
    pub budget_bytes: u64,
    pub after_bytes: Option<u64>,
    pub eligible_runs: u64,
    pub archived_events: u64,
    pub masked_events: u64,
    pub archived_bytes: u64,
    pub backup_dir: Option<PathBuf>,
    pub backup_removed: bool,
    pub removed_backups: u64,
    pub archive_path: Option<PathBuf>,
    pub archive_bytes: Option<u64>,
    pub required_bytes: Option<u64>,
    pub free_bytes: Option<u64>,
    pub estimated_saved_bytes: Option<u64>,
    /// Savings budget, distinct from the disk-space budget in `required_bytes`.
    pub minimum_saved_bytes: Option<u64>,
    pub caught_up_events: u64,
    pub held_runs: Option<HeldRuns>,
    pub duration_ms: u64,
}
impl CompactionResult {
    fn new(before_bytes: u64, total_before_bytes: u64, budget_bytes: u64) -> Self {
        Self {
            outcome: "skipped",
            reason: String::new(),
            before_bytes,
            total_before_bytes,
            total_after_bytes: total_before_bytes,
            budget_bytes,
            after_bytes: None,
            eligible_runs: 0,
            archived_events: 0,
            masked_events: 0,
            archived_bytes: 0,
            backup_dir: None,
            backup_removed: false,
            removed_backups: 0,
            archive_path: None,
            archive_bytes: None,
            required_bytes: None,
            free_bytes: None,
            estimated_saved_bytes: None,
            minimum_saved_bytes: None,
            caught_up_events: 0,
            held_runs: None,
            duration_ms: 0,
        }
    }
    /// Node's field names, for the one log line an attempt writes.
    pub fn to_json(&self) -> Value {
        let path = |p: &Option<PathBuf>| p.as_ref().map(|p| p.to_string_lossy().into_owned());
        json!({
            "outcome": self.outcome, "reason": self.reason, "beforeBytes": self.before_bytes, "afterBytes": self.after_bytes,
            "totalBeforeBytes": self.total_before_bytes, "totalAfterBytes": self.total_after_bytes,
            "budgetBytes": self.budget_bytes, "overBudgetBytes": self.total_after_bytes.saturating_sub(self.budget_bytes),
            "eligibleRuns": self.eligible_runs, "archivedEvents": self.archived_events, "maskedEvents": self.masked_events,
            "archivedBytes": self.archived_bytes, "backupDir": path(&self.backup_dir), "backupRemoved": self.backup_removed,
            "removedBackups": self.removed_backups, "archivePath": path(&self.archive_path), "archiveBytes": self.archive_bytes,
            "requiredBytes": self.required_bytes, "freeBytes": self.free_bytes, "estimatedSavedBytes": self.estimated_saved_bytes,
            "minimumSavedBytes": self.minimum_saved_bytes,
            "caughtUpEvents": self.caught_up_events,
            "heldRuns": self.held_runs.map(|h| json!({"open": h.open, "awaitingUser": h.awaiting_user, "recent": h.recent, "held": h.held})),
            "durationMs": self.duration_ms,
        })
    }
}

/// `retireCodevalancheAgentJournalCompactionBackups` (#182): once the journal
/// opened clean, a committed backup a pass killed after its swap left goes.
pub fn retire_committed_backups(root: &Path) -> u64 {
    if !root.join(swap::BACKUPS_DIR).exists() {
        return 0;
    }
    match take_lock(root.join(swap::COMPACTION_LOCK), Duration::from_millis(250), "held") {
        Ok(_lock) => swap::remove_committed_backups(root),
        Err(_) => 0,
    }
}

/// n10 H2.5 (Settings > Disk space, journals row): what can go from a
/// journal folder without losing any history. Never the live journal, its
/// audit chain, the ledger or the archive (old history reads from it): only
/// committed backups a pass did not mark to keep, and the temporary files of
/// attempts that never reached their swap. Read only.
pub fn reclaimable_bytes(root: &Path) -> u64 {
    leftovers(root).iter().map(|(_, bytes)| bytes).sum()
}

/// n10 H2.5: on the owner's second press of "Delete" only. Under the
/// compaction lock (a running pass keeps everything); returns the bytes freed.
pub fn reclaim(root: &Path) -> u64 {
    let Ok(_lock) = take_lock(root.join(swap::COMPACTION_LOCK), Duration::from_millis(250), "held") else {
        return 0;
    };
    let before = reclaimable_bytes(root);
    swap::remove_committed_backups(root);
    swap::remove_temp_journals(root);
    swap::remove_orphan_archive_temps(root);
    before.saturating_sub(reclaimable_bytes(root))
}

fn leftovers(root: &Path) -> Vec<(PathBuf, u64)> {
    let mut out = Vec::new();
    if !root.join(swap::TRANSACTION).exists() {
        for entry in io_scope::read_dir(root.join(swap::BACKUPS_DIR)).into_iter().flatten().flatten() {
            let dir = entry.path();
            if io_scope::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
                if let Ok(backup) = swap::read_backup(&dir) {
                    if backup["state"] == "committed" && backup.get("retained").is_none_or(Value::is_null) {
                        out.push((dir.clone(), folder_bytes(&dir)));
                    }
                }
            }
        }
    }
    let temp = regex::Regex::new(r"^events\.jsonl\.(?:compacting|restoring)-[A-Za-z0-9-]+$").expect("static pattern");
    for entry in io_scope::read_dir(root).into_iter().flatten().flatten() {
        if entry.file_name().to_str().is_some_and(|n| temp.is_match(n)) {
            out.push((entry.path(), file_size(&entry.path())));
        }
    }
    for entry in io_scope::read_dir(root.join(archive::ARCHIVE_DIR)).into_iter().flatten().flatten() {
        if entry.file_name().to_str().is_some_and(|n| n.ends_with(".jsonl.gz.tmp")) {
            out.push((entry.path(), file_size(&entry.path())));
        }
    }
    out
}

fn folder_bytes(dir: &Path) -> u64 {
    io_scope::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
        .map(|e| file_size(&e.path()))
        .sum()
}
