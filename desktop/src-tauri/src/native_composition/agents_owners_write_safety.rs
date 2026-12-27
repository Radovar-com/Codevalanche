//! FN-3's workspace write-safety guard: the native port of
//! `createCodevalancheDesktopWorkspaceWriteSafetyGuard`
//! (`lib/desktop/codevalancheDesktopWorkspaceWriteSafety.ts`).
//!
//! A git baseline is taken before the CLI can write (`begin`: repository
//! anchor, HEAD, one `git status --porcelain=v1 -z --untracked-files=all
//! --ignored=matching`, and the size/mtime stamps of every untracked and
//! dirty tracked path) and compared at closure (`finish`): files the run
//! created, rewrote, emptied or deleted, whether HEAD moved, and the ignored
//! directories git would not enumerate. A tracked file that was clean before
//! the turn and is 0 bytes after it is put back from the index
//! while it is still that empty file; what was saved meanwhile stays.
//!
//! The guard is total, like the incumbent's: every failure, and a workspace
//! that is not inside a git repository (or is ignored by it), degrades to the
//! unobserved report (`baselineCaptured: false`), never to "no changes".
//!
//! Baselines are held per run id in this process; the run host captures one
//! while the CLI is prepared. The native process stays suspended until the
//! baseline is available. The artifact owner consumes it at turn closure.
use super::agents_owners_artifacts::unobserved_write_safety;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, UNIX_EPOCH},
};

/// `createNodeGitRun`'s default inspection timeout (`_runtimeProcess.ts`).
const GIT_TIMEOUT: Duration = Duration::from_secs(60);
/// `CODEVALANCHE_PRETURN_GIT_STATUS_ARGS` (`codevalancheDesktopPreturnGitStatus.ts`).
const STATUS_ARGS: [&str; 5] = [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--ignored=matching",
];
/// Baselines held at once; a run that never closes cannot grow this forever.
const MAX_HELD_BASELINES: usize = 256;

/// What one `stat` of a worktree file answers (`...WriteSafetyFileStamp`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FileStamp {
    pub size: u64,
    /// Modification time, compared for equality only; None when the platform
    /// reported none.
    pub mtime_ns: Option<u128>,
}

/// `fileStamp` in `_externalHarnessRuntime.ts`: a regular file's size and
/// mtime, None when it is missing (or not a file); unreadable is an error.
fn file_stamp(path: &Path) -> std::io::Result<Option<FileStamp>> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => Ok(Some(FileStamp {
            size: meta.len(),
            mtime_ns: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos()),
        })),
        Ok(_) => Ok(None),
        // `isMissingFsError`: ENOENT or ENOTDIR is gone; anything else fails.
        other => other.map(|_| None).or_else(|error| {
            matches!(error.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory)
                .then_some(None)
                .ok_or(error)
        }),
    }
}

fn git(root: &Path, args: &[&str]) -> Option<String> {
    codevalanche_projects::git::run_with_timeout(root, args, GIT_TIMEOUT).ok()
}

/// `RepositoryAnchor`: where the repository starts and the workspace's
/// repo-relative prefix ("" or ending in "/").
#[derive(Clone, Debug)]
struct Anchor {
    repository_root: String,
    prefix: String,
}
impl Anchor {
    fn to_workspace_relative(&self, path: &str) -> String {
        if !self.prefix.is_empty() && path.starts_with(&self.prefix) {
            path[self.prefix.len()..].to_string()
        } else {
            path.to_string()
        }
    }
    fn join(&self, path: &str) -> PathBuf {
        Path::new(&self.repository_root).join(path)
    }
}

fn normalize_directory_path(value: &str) -> String {
    let path = value.trim().replace('\\', "/");
    // Windows canonicalize uses verbatim paths; Git reports ordinary drive/UNC paths.
    let path = if let Some(unc) = path.strip_prefix("//?/UNC/") {
        format!("//{unc}")
    } else if let Some(drive) = path.strip_prefix("//?/").filter(|drive| {
        let bytes = drive.as_bytes();
        bytes.get(1) == Some(&b':')
            && bytes.get(2) == Some(&b'/')
            && bytes[0].is_ascii_alphabetic()
    }) {
        drive.to_string()
    } else {
        path
    };
    path.trim_end_matches('/').to_string()
}

/// `describeRepoRelativePrefix`: the workspace's path inside the repository,
/// "" when they are the same directory, None when it is not inside it.
pub fn describe_repo_relative_prefix(repository_root: &str, workspace_root: &str) -> Option<String> {
    let repository = normalize_directory_path(repository_root);
    let workspace = normalize_directory_path(workspace_root);
    if repository.is_empty() || workspace.is_empty() {
        return None;
    }
    let (repo_lower, ws_lower) = (repository.to_lowercase(), workspace.to_lowercase());
    if repo_lower == ws_lower {
        return Some(String::new());
    }
    if !ws_lower.starts_with(&format!("{repo_lower}/")) {
        return None;
    }
    Some(format!("{}/", &workspace[repository.len() + 1..]))
}

fn anchor_from_toplevel(workspace_root: &Path, top: &str) -> Option<Anchor> {
    let repository_root = top.trim().to_string();
    if repository_root.is_empty() {
        return None;
    }
    let prefix = describe_repo_relative_prefix(&repository_root, &workspace_root.to_string_lossy())?;
    Some(Anchor {
        repository_root,
        prefix,
    })
}

/// Read the ordinary committed case through one secured Git wrapper call.
/// Revisions-only output leaves out an unresolved HEAD in an unborn repo.
fn resolve_anchor_and_head(workspace_root: &Path) -> Option<(Anchor, Option<String>)> {
    if !workspace_root.to_string_lossy().contains(['\r', '\n']) {
        let output = git(workspace_root, &["rev-parse", "--show-toplevel", "--revs-only", "HEAD"])?;
        let output = output.trim_end_matches(['\r', '\n']);
        match output.split_once('\n') {
            Some((top, head)) if matches!(head.len(), 40 | 64)
                && head.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
            {
                return Some((anchor_from_toplevel(workspace_root, top)?, Some(head.to_owned())));
            }
            None => {
                let anchor = anchor_from_toplevel(workspace_root, output)?;
                // Preserve the original HEAD lookup, including its handling
                // of a worktree file named HEAD when the branch is unborn.
                let head = read_head(&anchor.repository_root);
                return Some((anchor, head));
            }
            _ => {}
        }
    }

    // Worktree paths can contain line breaks on Unix. Keep the two outputs
    // separate when joining them would make their boundaries ambiguous.
    let top = git(workspace_root, &["rev-parse", "--show-toplevel"])?;
    let anchor = anchor_from_toplevel(workspace_root, &top)?;
    let head = read_head(&anchor.repository_root);
    Some((anchor, head))
}

/// `readHead`: the revision or path returned by the existing HEAD lookup.
fn read_head(repository_root: &str) -> Option<String> {
    let head = git(Path::new(repository_root), &["rev-parse", "HEAD"])?;
    let head = head.trim();
    (!head.is_empty()).then(|| head.to_string())
}

/// `parseCodevalancheGitPorcelainZ`: porcelain v1 `-z` records; a rename or
/// copy's second (original path) field is consumed, not read as an entry.
pub fn parse_porcelain_z(stdout: &str) -> Vec<(String, String)> {
    let fields: Vec<&str> = stdout.split('\0').collect();
    let mut entries = Vec::new();
    let mut index = 0;
    while index < fields.len() {
        let field = fields[index];
        // The status and separator are ASCII, so `field.length < 4` is "no
        // path character" whichever unit the length counts.
        let chars: Vec<char> = field.chars().collect();
        if chars.len() >= 4 {
            let status: String = chars.iter().take(2).collect();
            let path: String = chars.iter().skip(3).collect();
            if !path.is_empty() {
                let renamed = status.contains('R') || status.contains('C');
                entries.push((status, path));
                if renamed {
                    index += 1;
                }
            }
        }
        index += 1;
    }
    entries
}

/// `WorkspaceState`.
#[derive(Clone, Debug, Default)]
struct WorkspaceState {
    untracked: Vec<String>,
    dirty_tracked: Vec<String>,
    unobserved_ignored: Vec<String>,
    workspace_is_ignored: bool,
}

/// `readWorkspaceState`.
fn read_workspace_state(anchor: &Anchor) -> Option<WorkspaceState> {
    let stdout = git(Path::new(&anchor.repository_root), &STATUS_ARGS)?;
    let mut state = WorkspaceState::default();
    for (status, path) in parse_porcelain_z(&stdout) {
        if status == "!!" {
            if path.ends_with('/') && anchor.prefix.starts_with(&path) {
                state.workspace_is_ignored = true;
                continue;
            }
            if !anchor.prefix.is_empty() && !path.starts_with(&anchor.prefix) {
                continue;
            }
            if path.ends_with('/') {
                state.unobserved_ignored.push(path);
            } else {
                state.untracked.push(path);
            }
            continue;
        }
        if !anchor.prefix.is_empty() && !path.starts_with(&anchor.prefix) {
            continue;
        }
        if status == "??" {
            state.untracked.push(path);
        } else {
            state.dirty_tracked.push(path);
        }
    }
    Some(state)
}

/// `readStamps`: stamps of the paths git reported, missing ones left out;
/// an unreadable one fails the whole reading.
fn read_stamps(anchor: &Anchor, paths: &[String]) -> Option<Vec<(String, FileStamp)>> {
    let mut stamps: Vec<(String, FileStamp)> = Vec::new();
    for path in paths {
        if let Some(stamp) = file_stamp(&anchor.join(path)).ok()? {
            // A Map keeps the first insertion position for a repeated key.
            if let Some(slot) = stamps.iter_mut().find(|(p, _)| p == path) {
                slot.1 = stamp;
            } else {
                stamps.push((path.clone(), stamp));
            }
        }
    }
    Some(stamps)
}

/// `stampMoved`.
fn stamp_moved(before: &FileStamp, after: &FileStamp) -> bool {
    if before.size != after.size {
        return true;
    }
    match (before.mtime_ns, after.mtime_ns) {
        (Some(a), Some(b)) => a != b,
        _ => false,
    }
}

/// `readIndexedSize`.
fn read_indexed_size(repository_root: &str, path: &str) -> Option<u64> {
    let out = git(Path::new(repository_root), &["cat-file", "-s", &format!(":{path}")])?;
    out.trim().parse::<u64>().ok()
}

/// Git holds the content, and putting it back is left to the person.
const LEFT_TO_GIT: &str = "left_to_git";

/// Whether the file goes through a filter by the attributes of the folder, of
/// the index or of the commit before the turn. None is in doubt: Git did not
/// answer, or the repository's own attributes file takes a filter away.
fn uses_filter(anchor: &Anchor, path: &str, head_before: Option<&str>) -> Option<bool> {
    let old = git(Path::new(&anchor.repository_root), &["version"]).is_some_and(|version| too_old(&version));
    // Before the first commit, a file with that name answers `HEAD`.
    uses_filter_since(anchor, path, head_before.filter(|head| *head != "HEAD" && !old))
}

/// `git check-attr --source` came with 2.40.
fn too_old(version: &str) -> bool {
    let mut parts = version.trim_start_matches("git version ").split('.').map(|part| part.parse().unwrap_or(u32::MAX));
    (parts.next().unwrap_or(u32::MAX), parts.next().unwrap_or(u32::MAX)) < (2, 40)
}

/// Without a commit to ask about, a project that names a filter is in doubt.
fn uses_filter_since(anchor: &Anchor, path: &str, commit: Option<&str>) -> Option<bool> {
    let root = Path::new(&anchor.repository_root);
    let asks = |from: Option<&str>| {
        codevalanche_projects::git::filter_of(root, path, from, GIT_TIMEOUT).ok().map(|name| name.is_some())
    };
    if asks(None)? || asks(Some("--cached"))? || commit.map_or(Some(false), |id| asks(Some(&format!("--source={id}"))))? {
        return Some(true);
    }
    if commit.is_none() && git(root, &["config", "--includes", "--name-only", "--null", "--list"])?.split('\0').any(|key| key.starts_with("filter.")) {
        return None;
    }
    let own = git(root, &["rev-parse", "--git-path", "info/attributes"])?;
    match std::fs::read_to_string(root.join(own.trim_end_matches(['\r', '\n']))) {
        Ok(text) => !text.contains("-filter") && !text.contains("!filter"),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }.then_some(false)
}

/// `restoreFromIndex`: bytes put back, None when it was not.
fn restore_from_index(
    anchor: &Anchor, path: &str, head_before: Option<&str>, observed: &std::fs::File, modified: std::time::SystemTime,
) -> Option<u64> {
    if uses_filter(anchor, path, head_before)? {
        return None;
    }
    #[cfg(test)]
    tests::AFTER_FILTER_CHECK.with_borrow(|act| act.iter().for_each(|act| act()));
    fill::from_index(anchor, path, observed, modified)
}

/// The baseline `begin` captured; `finish` consumes it.
#[derive(Clone, Debug)]
pub struct WriteSafetyBaseline {
    anchor: Anchor,
    head_before: Option<String>,
    before: WorkspaceState,
    untracked_stamps_before: Vec<(String, FileStamp)>,
    dirty_tracked_present_before: HashSet<String>,
}

/// `guard.begin(workspaceRoot)`: None is the incumbent's
/// `{ finish: async () => UNOBSERVED }`.
pub fn begin(workspace_root: &Path) -> Option<WriteSafetyBaseline> {
    let (anchor, head_before) = resolve_anchor_and_head(workspace_root)?;
    let before = read_workspace_state(&anchor)?;
    if before.workspace_is_ignored {
        return None;
    }
    let untracked_stamps_before = read_stamps(&anchor, &before.untracked)?;
    let dirty_tracked_stamps_before = read_stamps(&anchor, &before.dirty_tracked)?;
    Some(WriteSafetyBaseline {
        dirty_tracked_present_before: dirty_tracked_stamps_before.into_iter().map(|(p, _)| p).collect(),
        anchor,
        head_before,
        before,
        untracked_stamps_before,
    })
}

/// `session.finish()`: the report, or the unobserved one on any failure.
pub fn finish(baseline: &WriteSafetyBaseline) -> Value {
    try_finish(baseline).unwrap_or_else(unobserved_write_safety)
}

fn try_finish(b: &WriteSafetyBaseline) -> Option<Value> {
    let anchor = &b.anchor;
    let after = read_workspace_state(anchor)?;
    if after.workspace_is_ignored {
        return None;
    }
    let head_after = read_head(&anchor.repository_root);
    let rel = |p: &str| anchor.to_workspace_relative(p);
    let head_before = b.head_before.as_deref();
    let git_holds = |p: &str| read_indexed_size(&anchor.repository_root, p).is_some_and(|size| size > 0);
    let mut created = Vec::new();
    let mut rewritten = Vec::new();
    let mut deleted = Vec::new();
    let mut deleted_tracked = Vec::new();
    let mut consumed = HashSet::new();
    let mut restored = Vec::new();
    let mut unrestored = Vec::new();
    let untracked_before: HashSet<&str> = b.before.untracked.iter().map(String::as_str).collect();
    let dirty_tracked_before: HashSet<&str> = b.before.dirty_tracked.iter().map(String::as_str).collect();
    let dirty_tracked_after: HashSet<&str> = after.dirty_tracked.iter().map(String::as_str).collect();
    for candidate in &after.untracked {
        if !untracked_before.contains(candidate.as_str()) {
            created.push(rel(candidate));
        }
    }
    for (candidate, stamp_before) in &b.untracked_stamps_before {
        let stamp_after = file_stamp(&anchor.join(candidate)).ok()?;
        let Some(stamp_after) = stamp_after else {
            if stamp_before.size > 0 {
                deleted.push(rel(candidate));
                consumed.insert(candidate.as_str());
            }
            continue;
        };
        if stamp_after.size > 0 && stamp_moved(stamp_before, &stamp_after) {
            rewritten.push(rel(candidate));
        }
        if stamp_before.size == 0 || dirty_tracked_after.contains(candidate.as_str()) || stamp_after.size > 0 {
            continue;
        }
        unrestored.push(json!({"path": rel(candidate), "reason": "never_committed"}));
    }
    for candidate in &after.dirty_tracked {
        if consumed.contains(candidate.as_str()) {
            continue;
        }
        let size_after = file_stamp(&anchor.join(candidate)).ok()?.map(|s| s.size);
        let Some(size_after) = size_after else {
            if dirty_tracked_before.contains(candidate.as_str())
                && !b.dirty_tracked_present_before.contains(candidate)
            {
                continue;
            }
            if untracked_before.contains(candidate.as_str()) {
                deleted.push(rel(candidate));
            } else {
                deleted_tracked.push(rel(candidate));
            }
            continue;
        };
        if dirty_tracked_before.contains(candidate.as_str()) {
            if size_after == 0 {
                unrestored.push(json!({"path": rel(candidate), "reason": "unsaved_changes_before_run"}));
            }
            continue;
        }
        if size_after != 0 {
            continue;
        }
        // Opened before Git is asked anything, and empty here too: what changes from now on is not
        // the turn's.
        let seen = fill::observe(&anchor.join(candidate)).filter(|(_, meta)| meta.len() == 0);
        let held = git_holds(candidate);
        let put_back = seen.filter(|_| held).and_then(|(file, meta)| {
            restore_from_index(anchor, candidate, head_before, &file, meta.modified().ok()?)
        });
        // The person saved it meanwhile: it is not empty, and not the turn's.
        if put_back.is_none() && file_stamp(&anchor.join(candidate)).ok()?.is_some_and(|now| now.size > 0) {
            continue;
        }
        match put_back {
            Some(bytes) => restored.push(json!({"path": rel(candidate), "restoredBytes": bytes})),
            None if held => unrestored.push(json!({"path": rel(candidate), "reason": LEFT_TO_GIT})),
            None => unrestored.push(json!({
                "path": rel(candidate),
                "reason": if untracked_before.contains(candidate.as_str()) { "never_committed" } else { "unsaved_changes_before_run" },
            })),
        }
    }
    // `describeUnobservedIgnoredPaths`: both readings, deduped in first-seen order.
    let mut ignored: Vec<String> = Vec::new();
    for path in b.before.unobserved_ignored.iter().chain(after.unobserved_ignored.iter()) {
        let path = rel(path);
        if !ignored.contains(&path) {
            ignored.push(path);
        }
    }
    Some(json!({
        "format": "codevalanche.external_agent.workspace_write_safety.v1",
        "baselineCaptured": true,
        "headMovedDuringRun": b.head_before != head_after,
        "createdPaths": created,
        "rewrittenPaths": rewritten,
        "restoredEmptiedPaths": restored,
        "unrestoredEmptiedPaths": unrestored,
        "deletedPaths": deleted,
        "deletedTrackedPaths": deleted_tracked,
        "unobservedIgnoredPaths": ignored,
    }))
}

#[derive(Default)]
struct BaselineCapture {
    baseline: Mutex<Option<Option<WriteSafetyBaseline>>>,
    changed: Condvar,
    already_started: bool,
}

impl BaselineCapture {
    fn complete(&self, baseline: Option<WriteSafetyBaseline>) {
        *self.baseline.lock().unwrap_or_else(|e| e.into_inner()) = Some(baseline);
        self.changed.notify_all();
    }

    fn wait(&self, cancelled: impl Fn() -> bool) -> bool {
        let mut baseline = self.baseline.lock().unwrap_or_else(|e| e.into_inner());
        while baseline.is_none() && !cancelled() {
            baseline = self.changed.wait_timeout(baseline, Duration::from_millis(50))
                .unwrap_or_else(|e| e.into_inner()).0;
        }
        baseline.is_some()
    }
}

type HeldBaselines = BTreeMap<u64, (String, Arc<BaselineCapture>)>;

fn held() -> &'static Mutex<HeldBaselines> {
    static HELD: Mutex<HeldBaselines> = Mutex::new(BTreeMap::new());
    &HELD
}
fn next_sequence() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    SEQUENCE.fetch_add(1, Ordering::Relaxed)
}

fn insert_capture(map: &mut HeldBaselines, run_id: &str, capture: Arc<BaselineCapture>) {
    while map.len() >= MAX_HELD_BASELINES {
        let oldest_ready = map.iter().find_map(|(key, (_, capture))| {
            if capture.already_started {
                return None;
            }
            capture.baseline.try_lock().ok()?.is_some().then_some(*key)
        });
        let Some(oldest_ready) = oldest_ready else { break };
        map.remove(&oldest_ready);
    }
    map.insert(next_sequence(), (run_id.to_owned(), capture));
}

/// A retained CLI can start its turn while parked. A scan during adoption
/// cannot authorize restoration, and a later helper must not replace this
/// unobserved decision with another late scan.
pub(crate) fn keep_unobserved_for_started_turn(run_id: &str) {
    let capture = Arc::new(BaselineCapture {
        baseline: Mutex::new(Some(None)),
        already_started: true,
        ..BaselineCapture::default()
    });
    let mut map = held().lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, previous)) = map.values_mut().find(|(id, _)| id == run_id) {
        *previous = capture;
    } else {
        insert_capture(&mut map, run_id, capture);
    }
    drop(map);
    codevalanche_agent_runtime::runtime::turn_start_trace::run_step(run_id, "git_baseline_unavailable");
}

/// Starts the baseline alongside process creation. The first launch for a
/// run owns the capture, including any later helper launch in that run.
pub fn capture_for_run(run_id: &str, workspace_root: &Path) -> bool {
    let path = workspace_root.to_path_buf();
    capture_for_run_with(run_id, move || codevalanche_projects::read_scope::git_baseline(|| begin(&path)))
}

fn capture_for_run_with(run_id: &str, capture: impl FnOnce() -> Option<WriteSafetyBaseline> + Send + 'static) -> bool {
    let pending = {
        let mut map = held().lock().unwrap_or_else(|e| e.into_inner());
        if map.values().any(|(id, _)| id == run_id) {
            return false;
        }
        let pending = Arc::new(BaselineCapture::default());
        insert_capture(&mut map, run_id, pending.clone());
        pending
    };
    codevalanche_agent_runtime::runtime::turn_start_trace::run_step(run_id, "git_baseline_started");
    let worker = pending.clone();
    let worker_run = run_id.to_owned();
    if std::thread::Builder::new().name("codevalanche-git-baseline".into()).spawn(move || {
        let baseline = std::panic::catch_unwind(std::panic::AssertUnwindSafe(capture)).ok().flatten();
        codevalanche_agent_runtime::runtime::turn_start_trace::run_step(&worker_run, "git_baseline_scan_complete");
        worker.complete(baseline);
    }).is_err() {
        pending.complete(None);
    }
    true
}

pub(crate) fn discard_failed_launch(run_id: &str) {
    held().lock().unwrap_or_else(|e| e.into_inner()).retain(|_, (id, _)| id != run_id);
}

/// Readiness is checked before resuming the suspended child, or before
/// handing the next prompt to an existing child. The update lock stays free.
pub(crate) fn wait_before_first_write(run_id: &str, cancelled: impl Fn() -> bool) -> bool {
    let capture = held().lock().unwrap_or_else(|e| e.into_inner())
        .values().find(|(id, _)| id == run_id).map(|(_, capture)| capture.clone());
    let Some(capture) = capture else { return !cancelled() };
    codevalanche_agent_runtime::runtime::turn_start_trace::run_step(run_id, "git_baseline_wait_begun");
    if !capture.wait(&cancelled) || cancelled() {
        return false;
    }
    let captured = capture.baseline.lock().unwrap_or_else(|e| e.into_inner())
        .as_ref().is_some_and(Option::is_some);
    codevalanche_agent_runtime::runtime::turn_start_trace::run_step(run_id,
        if captured { "git_baseline_captured" } else { "git_baseline_unavailable" });
    true
}

/// The run's report after its turn closed; consumes the baseline. A run with
/// no baseline here answers unobserved.
pub fn finish_for_run(run_id: &str) -> Value {
    let capture = held().lock().ok().and_then(|mut map| {
        let key = map.iter().find(|(_, (id, _))| id == run_id).map(|(k, _)| *k)?;
        map.remove(&key).map(|(_, capture)| capture)
    });
    let taken = capture.and_then(|capture| {
        capture.wait(|| false);
        capture.baseline.lock().unwrap_or_else(|e| e.into_inner()).take().flatten()
    });
    taken.as_ref().map(finish).unwrap_or_else(unobserved_write_safety)
}

#[cfg(test)]
pub(crate) fn hold_for_test(run_id: &str, until: std::sync::mpsc::Receiver<()>) {
    hold_for_test_for(run_id, until, Duration::from_secs(8));
}

#[cfg(test)]
pub(crate) fn hold_for_test_for(run_id: &str, until: std::sync::mpsc::Receiver<()>, limit: Duration) {
    assert!(capture_for_run_with(run_id, move || {
        let _ = until.recv_timeout(limit);
        None
    }));
}

#[path = "agents_owners_write_safety_fill.rs"]
mod fill;
#[cfg(test)]
#[path = "agents_owners_write_safety_tests.rs"]
mod tests;
