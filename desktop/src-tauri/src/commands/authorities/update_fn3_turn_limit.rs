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
//!
//! 23 Dec 2026 (Maintainer: 53 s before an agent started). Once a day the first
//! message in such a folder still waited the 15 s, to learn that it is still
//! too large. The day over, the folder is measured beside the run instead
//! (`recheck_when_due`); the mark goes only when a snapshot fits again.
//!
//! 23 Dec 2026 (Maintainer: Undo missing in a project of 2,522 files). One slow
//! moment is not a large folder: the first measuring beside a run comes after
//! `TOO_LARGE_FIRST_CHECK`, and only a folder that fails that too waits a day.
//! Marks made when the files were still copied one after another are not read.
//!
//! 29 Dec 2026 (Maintainer: a project of 771 MB never had its Undo). The copies such a folder's
//! first snapshot had made now stay, and go on while no agent works (`late_reason`,
//! `copies_settled`); the person is told once that Undo is not ready yet.
use codevalanche_agent_runtime::{actors::controls::LeftRunning, AgentResult};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// How long a folder that timed out is skipped before it is measured again.
pub(super) const TOO_LARGE_RETRY: Duration = Duration::from_secs(24 * 60 * 60);
/// How long after it first timed out a folder is measured beside a run.
pub(super) const TOO_LARGE_FIRST_CHECK: Duration = Duration::from_secs(10 * 60);
/// `FsError::limit_exceeded`'s code.
pub(super) const LIMIT_EXCEEDED: &str = "limit_exceeded";
pub(super) const FOLDER_BUSY: &str = "lock_busy";
/// The profile file that keeps the marks across restarts.
pub(super) const TOO_LARGE_FILE: &str = "fn3-too-large-roots.json";
const TOO_LARGE_SCHEMA: &str = "codevalanche.fn3-too-large-roots@2";
/// A profile file larger than this is not ours to parse; it is ignored.
const TOO_LARGE_FILE_MAX_BYTES: u64 = 256 * 1024;
/// More marks than this means something is wrong; the oldest are dropped.
const TOO_LARGE_MAX_MARKS: usize = 256;

#[derive(Default)]
struct Marks {
    until: HashMap<PathBuf, SystemTime>,
    /// Marked folders whose first copies went on: `true` once the person was told that they
    /// do, `false` once they were made and the snapshot still did not fit.
    copies: HashMap<PathBuf, bool>,
    /// Runs that would be the first to tell it, with their folder and profile file. One that
    /// changed nothing says nothing, and leaves it to the next.
    untold: std::collections::VecDeque<(String, PathBuf, PathBuf)>,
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
    /// Whether `root` is marked, or is a new copy of a repository another copy
    /// of which was too large (`sibling_copies`).
    pub(super) fn skips(&self, root: &Path) -> bool {
        marked_by(&self.marks(), root).is_some()
    }
    /// The day of the mark that leaves `root` without Undo is over: measure the
    /// folder on a thread of its own (`fits`), never before the run. The mark is
    /// renewed first, so one run a day measures it, and dropped when it fits.
    pub(super) fn recheck_when_due(
        &'static self,
        root: &Path,
        now: SystemTime,
        store: &Path,
        fits: impl FnOnce(&Path) -> bool + Send + 'static,
    ) -> Option<std::thread::JoinHandle<()>> {
        let mark = {
            let mut marks = self.marks();
            let mark = marked_by(&marks, root)?;
            let until = marks.until.get_mut(&mark)?;
            if *until > now {
                return None;
            }
            *until = now + TOO_LARGE_RETRY;
            mark
        };
        self.persist(store);
        // A copies' key is no folder: this copy speaks for them.
        let folder = if mark.is_dir() { mark.clone() } else { root.to_owned() };
        let store = store.to_owned();
        std::thread::Builder::new()
            .name("undo-recheck".into())
            .spawn(move || {
                if fits(&folder) {
                    self.unmark(&[&mark, &folder], &store);
                }
            })
            .ok()
    }
    fn unmark(&self, folders: &[&Path], store: &Path) {
        let mut marks = self.marks();
        for folder in folders {
            marks.until.remove(*folder);
            marks.copies.remove(*folder);
        }
        drop(marks);
        self.persist(store);
    }
    /// Why `run_id` in `root` has no snapshot. `begun`: whether the copies of a snapshot that ran
    /// out of time are kept; asked until they were made in vain. Copies that were told and are
    /// gone (the project was removed, or stayed unused) begin again, and are told again.
    pub(super) fn late_reason(&self, run_id: &str, root: &Path, store: &Path, begun: impl FnOnce() -> bool) -> &'static str {
        let (marked, copies) = {
            let marks = self.marks();
            (marked_by(&marks, root), marks.copies.get(root).copied())
        };
        match (marked, copies) {
            (None, _) => FOLDER_HELD,
            (Some(mark), told) if mark == root && told != Some(false) => match (begun(), told.is_some()) {
                (true, true) => COPIES_GOING_ON,
                (false, false) => FOLDER_TOO_LARGE,
                (_, told) => {
                    let mut marks = self.marks();
                    if told {
                        marks.copies.remove(root);
                    }
                    if marks.untold.len() >= NO_UNDO_KEPT {
                        marks.untold.pop_front();
                    }
                    marks.untold.push_back((run_id.to_owned(), root.to_owned(), store.to_owned()));
                    drop(marks);
                    if told {
                        self.persist(store);
                    }
                    COPIES_BEGUN
                }
            },
            _ => FOLDER_TOO_LARGE,
        }
    }
    /// The last event of `run_id` told the person that the copies go on.
    pub(super) fn told(&self, run_id: &str) {
        let mut marks = self.marks();
        let Some(at) = marks.untold.iter().position(|(run, ..)| run == run_id) else { return };
        let Some((_, root, store)) = marks.untold.remove(at) else { return };
        if !marks.until.contains_key(&root) {
            return;
        }
        marks.copies.entry(root).or_insert(true);
        drop(marks);
        self.persist(&store);
    }
    /// The first copies of `root` are made, or cannot be: a marked folder is measured now.
    /// Without `room` they were deleted, and may begin again when a snapshot leaves some.
    pub(super) fn copies_settled(&self, root: &Path, store: &Path, room: bool, fits: impl FnOnce(&Path) -> bool) {
        self.remember(store, SystemTime::now());
        // The same folder may be written another way there. Asked without the lock: a folder on
        // a drive that does not answer must not hold the turns of the others.
        let folders: Vec<PathBuf> = self.marks().until.keys().cloned().collect();
        let same = |mark: &PathBuf| mark.as_path() == root || std::fs::canonicalize(mark).is_ok_and(|mark| mark == root);
        let Some(mark) = folders.into_iter().find(same) else { return };
        let made_in_vain = {
            let mut marks = self.marks();
            marks.untold.retain(|(_, folder, _)| *folder != mark);
            marks.copies.get(&mark) == Some(&false)
        };
        if !room {
            self.marks().copies.remove(&mark);
            self.persist(store);
        } else if made_in_vain {
            // Measured already: once a day is enough (`recheck_when_due`).
        } else if fits(&mark) {
            self.unmark(&[&mark], store);
        } else {
            self.marks().copies.insert(mark, false);
            self.persist(store);
        }
    }
    /// Mark `root`, to be measured from `now + TOO_LARGE_FIRST_CHECK` (memory only), and with it
    /// every other copy of the same repository.
    pub(super) fn mark(&self, root: &Path, now: SystemTime) {
        let mut marks = self.marks();
        marks.until.insert(root.to_owned(), now + TOO_LARGE_FIRST_CHECK);
        if let Some(family) = sibling_copies(root) {
            marks.until.insert(family, now + TOO_LARGE_FIRST_CHECK);
        }
        if marks.until.len() > TOO_LARGE_MAX_MARKS {
            if let Some(oldest) = marks.until.iter().min_by_key(|(_, until)| **until).map(|(p, _)| p.clone()) {
                marks.until.remove(&oldest);
                marks.copies.remove(&oldest);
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
        for (root, until, copies) in read_marks(file) {
            if until <= now + TOO_LARGE_RETRY {
                if let Some(copies) = copies {
                    marks.copies.entry(root.clone()).or_insert(copies);
                }
                let entry = marks.until.entry(root).or_insert(until);
                if *entry < until {
                    *entry = until;
                }
            }
        }
    }
    /// Write the marks to a profile file. Best effort: a failed write
    /// costs one more 15 s wait after the next restart, never the run.
    pub(super) fn persist(&self, file: &Path) {
        let body = {
            let marks = self.marks();
            let mut roots = marks
                .until
                .iter()
                .filter_map(|(root, until)| {
                    let mut mark = json!({"root": root.to_str()?, "untilMs": unix_ms(*until)?});
                    if let Some(copies) = marks.copies.get(root) {
                        mark["copiesGoOn"] = json!(copies);
                    }
                    Some(mark)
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

/// The mark `root` is skipped for: its own, or that of its copies or repository.
fn marked_by(marks: &Marks, root: &Path) -> Option<PathBuf> {
    let marked = |folder: &Path| marks.until.contains_key(folder).then(|| folder.to_owned());
    marked(root).or_else(|| {
        let family = sibling_copies(root)?;
        // 1.1.73.6 (retest 23 Nov): the first copy still waited 15.3 s although
        // its repository, or the project folder holding it, was already marked.
        // A copy is a disposable checkout (discarding it is its undo).
        marked(&family).or_else(|| family_repository(&family)?.ancestors().find_map(marked))
    })
}

/// Whether an opening snapshot of `folder` fits its limit now: taken for real,
/// into a store of its own that is thrown away. One at a time.
///
/// 24 Dec 2026: an ordinary project without a kept turn is measured with its
/// copies made first, and they stay for its next turn. From zero on a busy disk
/// it failed again, and then waited a day.
pub(super) fn snapshot_fits(folder: &Path, user_data: &Path) -> bool {
    static ONE: Mutex<()> = Mutex::new(());
    let _one = ONE.lock().unwrap_or_else(|p| p.into_inner());
    let lower = codevalanche_agent_runtime::journal_compaction::schedule::lower_priority;
    let with_copies = codevalanche_fs_journal::turn::TurnStore::open(folder, user_data).ok().and_then(|turns| turns.fits_with_copies(&lower));
    if let Some(fits) = with_copies {
        return fits;
    }
    let scratch = user_data.join("fn3-undo-recheck");
    // What a closed app left behind.
    let _ = std::fs::remove_dir_all(&scratch);
    let fits = super::now_ms().is_ok_and(|now| {
        codevalanche_fs_journal::turn::TurnStore::open(folder, &scratch)
            .and_then(|turns| turns.begin("undo-recheck", now))
            .is_ok()
    });
    let _ = std::fs::remove_dir_all(&scratch);
    fits
}

/// Whether the copies of a first snapshot that ran out of time were kept, to go on later. An
/// agent's own checkout is thrown away with its work: its copies do not go on.
pub(super) fn copies_begun(folder: &Path, user_data: &Path) -> bool {
    sibling_copies(folder).is_none()
        && codevalanche_fs_journal::turn::TurnStore::open(folder, user_data).is_ok_and(|turns| turns.copies_ahead().is_some())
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

fn read_marks(file: &Path) -> Vec<(PathBuf, SystemTime, Option<bool>)> {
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
                    Some((PathBuf::from(root), until, entry["copiesGoOn"].as_bool()))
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
    if roots.skips(root) {
        return Ok(Snapshot::Unavailable);
    }
    match begin() {
        Ok(()) => Ok(Snapshot::Taken),
        Err(error) if error.code == LIMIT_EXCEEDED => {
            roots.mark(root, now);
            if let Some(file) = store {
                roots.persist(file);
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
/// turn also reverted the files its task agent wrote meanwhile). A run whose
/// turn ended counts while something it left running can still write.
#[derive(Default)]
pub(super) struct TurnlessWriters(Mutex<HashMap<PathBuf, HashMap<usize, Option<LeftRunning>>>>);
impl TurnlessWriters {
    pub(super) fn shared() -> &'static Self {
        static WRITERS: OnceLock<TurnlessWriters> = OnceLock::new();
        WRITERS.get_or_init(Self::default)
    }
    fn writers(&self) -> std::sync::MutexGuard<'_, HashMap<PathBuf, HashMap<usize, Option<LeftRunning>>>> {
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
    pub(super) fn enter(&self, root: &Path, writer: usize) {
        self.writers().entry(root.to_path_buf()).or_default().insert(writer, None);
    }
    /// The turn of `writer` ends and its process is kept: it counts while `left` says so.
    pub(super) fn keep(&self, writer: usize, left: LeftRunning) {
        for live in self.writers().values_mut() {
            if let Some(kept) = live.get_mut(&writer) {
                *kept = Some(left.clone());
            }
        }
    }
    /// Forgets `writer` in every folder; a no-op for one never entered.
    pub(super) fn leave(&self, writer: usize) {
        self.writers().retain(|_, live| {
            live.remove(&writer);
            !live.is_empty()
        });
    }
    pub(super) fn any(&self, root: &Path) -> bool {
        self.writers().get_mut(root).is_some_and(|live| {
            live.retain(|_, left| left.as_ref().is_none_or(|left| left()));
            !live.is_empty()
        })
    }
}

/// n10 H3.4: why a run's turn has no snapshot (no Undo), kept for the
/// agent's card (`missions_list_agents`, the agent window). The newest
/// `NO_UNDO_KEPT` runs only; a run not here has its Undo or is unknown.
pub(super) const FOLDER_TOO_LARGE: &str = "folder_too_large";
/// Its first copies stay and go on: told once, then only known.
pub(super) const COPIES_BEGUN: &str = "folder_copies_begun";
pub(super) const COPIES_GOING_ON: &str = "folder_copies_going_on";
pub(super) const FOLDER_HELD: &str = "folder_held_by_another_turn";
/// No snapshot was begun: a wake, or a message to an agent process whose own turn had none.
pub(super) const NOT_BEGUN: &str = "not_begun";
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
