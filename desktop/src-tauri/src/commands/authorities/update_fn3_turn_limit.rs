//! L3b: what a run does when its folder is too large to snapshot, as Node
//! did it (`lib/desktop/agentTurnJournalLifecycle.ts`, `tooLargeRoots`).
//! The kernel stops the opening capture after 15 s with `limit_exceeded`
//! (`codevalanche-fs-journal` `turn_capture.rs`). The run then goes on without
//! undo: no turn is recorded, the process is still launched under custody and
//! proved closed like any other, and the trace says `turn_snapshot.unavailable`
//! `{phase:"begin"}`. A folder another run of this app holds (`lock_busy`, e.g.
//! the Coordinator's open turn while its worker starts) goes on the same way,
//! without marking the folder. Every other begin failure still refuses the spawn.
//!
//! VITEZA 1 (8 Nov 2026). Node kept the "too large" mark for 30 minutes and
//! in memory only, so the first message in a big folder waited the whole 15 s
//! again after every restart of the app and every half hour — the 10–18 s
//! Codex stall the owner saw. The mark now lasts `TOO_LARGE_RETRY` (one day)
//! and is mirrored in the profile (`TOO_LARGE_FILE`), so a restart keeps it.
//! A folder that has since become small gets its undo back once the day is
//! over; nothing is ever lost that the 15 s wait would have kept, because a
//! folder that timed out never had undo in the first place.
use codevalanche_agent_runtime::AgentResult;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// How long a folder that timed out is skipped before it is tried again.
pub(super) const TOO_LARGE_RETRY: Duration = Duration::from_secs(24 * 60 * 60);
/// `FsError::limit_exceeded`'s code.
pub(super) const LIMIT_EXCEEDED: &str = "limit_exceeded";
pub(super) const FOLDER_BUSY: &str = "lock_busy";
/// The profile file that keeps the marks across restarts.
pub(super) const TOO_LARGE_FILE: &str = "fn3-too-large-roots.json";
const TOO_LARGE_SCHEMA: &str = "codevalanche.fn3-too-large-roots@1";
/// A profile file larger than this is not ours to parse; it is ignored.
const TOO_LARGE_FILE_MAX_BYTES: u64 = 256 * 1024;
/// More marks than this means something is wrong; the oldest are dropped.
const TOO_LARGE_MAX_MARKS: usize = 256;

#[derive(Default)]
struct Marks {
    until: HashMap<PathBuf, SystemTime>,
    /// Profile files already merged into `until`, so each is read once.
    loaded: HashSet<PathBuf>,
}

/// The folders the kernel refused as too large, with the moment each may be
/// tried again. One per process; `remember`/`persist` mirror it on disk.
#[derive(Default)]
pub(super) struct TooLargeRoots(Mutex<Marks>);
impl TooLargeRoots {
    pub(super) fn shared() -> &'static Self {
        static ROOTS: OnceLock<TooLargeRoots> = OnceLock::new();
        ROOTS.get_or_init(Self::default)
    }
    fn marks(&self) -> std::sync::MutexGuard<'_, Marks> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
    /// Whether `root` is still marked at `now`, or is a new copy of a
    /// repository another copy of which was too large (`sibling_copies`).
    pub(super) fn skips(&self, root: &Path, now: SystemTime) -> bool {
        let mut marks = self.marks();
        marks.until.retain(|_, until| *until > now);
        if marks.until.contains_key(root) {
            return true;
        }
        let Some(family) = sibling_copies(root) else { return false };
        // 1.1.73.6 (retest 23 Nov): the first copy still waited 15.3 s although
        // its repository, or the project folder holding it, was already marked.
        // A copy is a disposable checkout (discarding it is its undo).
        marks.until.contains_key(&family)
            || family_repository(&family).is_some_and(|repo| repo.ancestors().any(|folder| marks.until.contains_key(folder)))
    }
    /// Mark `root` until `now + TOO_LARGE_RETRY` (memory only), and with it
    /// every other copy of the same repository.
    pub(super) fn mark(&self, root: &Path, now: SystemTime) {
        let mut marks = self.marks();
        marks.until.insert(root.to_owned(), now + TOO_LARGE_RETRY);
        if let Some(family) = sibling_copies(root) {
            marks.until.insert(family, now + TOO_LARGE_RETRY);
        }
        if marks.until.len() > TOO_LARGE_MAX_MARKS {
            if let Some(oldest) = marks.until.iter().min_by_key(|(_, until)| **until).map(|(p, _)| p.clone()) {
                marks.until.remove(&oldest);
            }
        }
    }
    /// Merge the marks a profile file holds, once per file. A missing,
    /// unreadable or foreign file is simply nothing remembered.
    pub(super) fn remember(&self, file: &Path, now: SystemTime) {
        let mut marks = self.marks();
        if !marks.loaded.insert(file.to_owned()) {
            return;
        }
        for (root, until) in read_marks(file) {
            if until > now && until <= now + TOO_LARGE_RETRY {
                let entry = marks.until.entry(root).or_insert(until);
                if *entry < until {
                    *entry = until;
                }
            }
        }
    }
    /// Write the live marks to a profile file. Best effort: a failed write
    /// costs one more 15 s wait after the next restart, never the run.
    pub(super) fn persist(&self, file: &Path, now: SystemTime) {
        let body = {
            let mut marks = self.marks();
            marks.until.retain(|_, until| *until > now);
            let mut roots = marks
                .until
                .iter()
                .filter_map(|(root, until)| {
                    Some(json!({"root": root.to_str()?, "untilMs": unix_ms(*until)?}))
                })
                .collect::<Vec<_>>();
            roots.sort_by(|a, b| a["root"].as_str().cmp(&b["root"].as_str()));
            json!({"schema": TOO_LARGE_SCHEMA, "roots": roots})
        };
        let Ok(bytes) = serde_json::to_vec(&body) else { return };
        let Some(parent) = file.parent() else { return };
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
        let _ = codevalanche_fs_journal::atomic::write_atomic(
            file,
            &bytes,
            &codevalanche_fs_journal::atomic::AtomicWriteOptions::fast(),
            &codevalanche_fs_journal::FsLimits::default(),
        );
    }
}

/// 1.1.73.4 (Maintainer's probe, 22 Nov 2026): each agent's own copy of a large
/// repository waited the whole 15 s again, because every copy is a new
/// folder. For a linked copy (`.git` is a file naming
/// `<repo>/.git/worktrees/<name>`) this is the key all copies of that
/// repository share; `None` for any other folder, so the project folder
/// itself (often larger, with ignored files) never marks its copies when a
/// copy is too large; a marked repository or project folder does (`skips`).
pub(super) fn sibling_copies(root: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(root.join(".git")).ok()?;
    let gitdir = PathBuf::from(text.lines().next()?.strip_prefix("gitdir:")?.trim());
    let worktrees = gitdir.parent()?;
    let dot_git = worktrees.parent()?;
    if worktrees.file_name()? != "worktrees" || dot_git.file_name()? != ".git" {
        return None;
    }
    let repo = dot_git.parent()?;
    Some(PathBuf::from(format!("{}#worktrees", repo.to_str()?)))
}

/// The repository a `sibling_copies` key stands for.
fn family_repository(family: &Path) -> Option<PathBuf> {
    family.to_str()?.strip_suffix("#worktrees").map(PathBuf::from)
}

fn unix_ms(at: SystemTime) -> Option<u64> {
    at.duration_since(UNIX_EPOCH).ok().map(|d| d.as_millis() as u64)
}

fn read_marks(file: &Path) -> Vec<(PathBuf, SystemTime)> {
    let Ok(metadata) = std::fs::metadata(file) else { return Vec::new() };
    if !metadata.is_file() || metadata.len() > TOO_LARGE_FILE_MAX_BYTES {
        return Vec::new();
    }
    let Ok(bytes) = std::fs::read(file) else { return Vec::new() };
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else { return Vec::new() };
    if value["schema"] != TOO_LARGE_SCHEMA {
        return Vec::new();
    }
    value["roots"]
        .as_array()
        .map(|roots| {
            roots
                .iter()
                .take(TOO_LARGE_MAX_MARKS)
                .filter_map(|entry| {
                    let root = entry["root"].as_str().filter(|r| !r.is_empty())?;
                    let until = UNIX_EPOCH + Duration::from_millis(entry["untilMs"].as_u64()?);
                    Some((PathBuf::from(root), until))
                })
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Snapshot {
    /// The turn was recorded: the run has undo.
    Taken,
    /// No turn: the run goes on without undo (`unavailable("begin")`).
    Unavailable,
}

/// Node's `activate` for one root: skip while the folder is marked, else
/// begin; `limit_exceeded` marks the folder and the run goes on without a
/// turn. Any other failure is returned (the caller refuses the spawn).
/// `store`, when given, is the profile file the marks survive a restart in.
pub(super) fn begin_unless_too_large(
    roots: &TooLargeRoots,
    root: &Path,
    now: SystemTime,
    store: Option<&Path>,
    begin: impl FnOnce() -> AgentResult<()>,
) -> AgentResult<Snapshot> {
    if let Some(file) = store {
        roots.remember(file, now);
    }
    if roots.skips(root, now) {
        return Ok(Snapshot::Unavailable);
    }
    match begin() {
        Ok(()) => Ok(Snapshot::Taken),
        Err(error) if error.code == LIMIT_EXCEEDED => {
            roots.mark(root, now);
            if let Some(file) = store {
                roots.persist(file, now);
            }
            Ok(Snapshot::Unavailable)
        }
        // 1.1.67 real-app proof, 13 Nov 2026: a second agent in the same
        // folder (or one waking after its background command) was refused
        // with "no answer" because another agent's turn held the folder's
        // undo history. Agents share the project folder, so this run goes on
        // without its own undo; the folder is not marked.
        Err(error) if error.code == FOLDER_BUSY => Ok(Snapshot::Unavailable),
        Err(error) => Err(error),
    }
}

/// Runs writing in a folder without a turn of their own (a second agent
/// beside a held turn, a Missions wake), by reservation. While one is live,
/// a turn in that folder is marked shared (`TurnStore::share_active`), so its
/// undo never reverts that run's files (13 Nov 2026: undoing the Coordinator's
/// turn also reverted the files its task agent wrote meanwhile).
#[derive(Default)]
pub(super) struct TurnlessWriters(Mutex<HashMap<PathBuf, HashSet<usize>>>);
impl TurnlessWriters {
    pub(super) fn shared() -> &'static Self {
        static WRITERS: OnceLock<TurnlessWriters> = OnceLock::new();
        WRITERS.get_or_init(Self::default)
    }
    fn writers(&self) -> std::sync::MutexGuard<'_, HashMap<PathBuf, HashSet<usize>>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
    pub(super) fn enter(&self, root: &Path, writer: usize) {
        self.writers().entry(root.to_path_buf()).or_default().insert(writer);
    }
    /// Forgets `writer` in every folder; a no-op for one never entered.
    pub(super) fn leave(&self, writer: usize) {
        self.writers().retain(|_, live| {
            live.remove(&writer);
            !live.is_empty()
        });
    }
    pub(super) fn any(&self, root: &Path) -> bool {
        self.writers().get(root).is_some_and(|live| !live.is_empty())
    }
}

/// n10 H3.4: why a run's turn has no snapshot (no Undo), kept for the
/// agent's card (`missions_list_agents`, the agent window). The newest
/// `NO_UNDO_KEPT` runs only; a run not here has its Undo or is unknown.
pub(super) const FOLDER_TOO_LARGE: &str = "folder_too_large";
pub(super) const FOLDER_HELD: &str = "folder_held_by_another_turn";
const NO_UNDO_KEPT: usize = 512;
fn no_undo_runs() -> std::sync::MutexGuard<'static, std::collections::VecDeque<(String, &'static str)>> {
    static RUNS: Mutex<std::collections::VecDeque<(String, &'static str)>> = Mutex::new(std::collections::VecDeque::new());
    RUNS.lock().unwrap_or_else(|p| p.into_inner())
}
pub(super) fn note_no_undo(run_id: &str, reason: &'static str) {
    let mut runs = no_undo_runs();
    runs.retain(|(id, _)| id != run_id);
    if runs.len() >= NO_UNDO_KEPT {
        runs.pop_front();
    }
    runs.push_back((run_id.to_owned(), reason));
}
/// n11696: the run got its Undo after all (its zone alone).
pub(super) fn forget_no_undo(run_id: &str) {
    no_undo_runs().retain(|(id, _)| id != run_id);
}
/// n11696: after a begin left the run without a turn, a run with a zone tries
/// once more with its zone alone (`TurnStore::begin_zone_alone`). Any failure
/// keeps it without Undo, exactly as before; a taken turn stays taken.
pub(super) fn zone_alone_after(
    snapshot: Snapshot,
    zoned: bool,
    begin_zone: impl FnOnce() -> AgentResult<()>,
) -> Snapshot {
    if snapshot == Snapshot::Taken || !zoned {
        return snapshot;
    }
    match begin_zone() {
        Ok(()) => Snapshot::Taken,
        Err(_) => Snapshot::Unavailable,
    }
}
pub(super) fn no_undo_reason(run_id: &str) -> Option<&'static str> {
    no_undo_runs().iter().rev().find(|(id, _)| id == run_id).map(|(_, reason)| *reason)
}

/// `traceCodevalancheRun(runId, "turn_snapshot.unavailable", { phase })`.
pub(super) fn trace_unavailable(run_id: &str, phase: &str) {
    codevalanche_agent_runtime::runtime::run_trace::trace(
        run_id,
        "turn_snapshot.unavailable",
        serde_json::json!({ "phase": phase }),
    );
}

#[cfg(test)]
#[path = "update_fn3_turn_limit_tests.rs"]
mod tests;
