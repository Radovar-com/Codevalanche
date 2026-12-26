//! Agent-turn snapshots for external writers. Bytes, atomic publication and
//! process locks come from the same durable-write kernel as normal file writes.
//! A durable restore intent is retained until the complete tree is restored;
//! restart recovery repeats that intent instead of accepting a partial tree.
#[path = "turn_handoff.rs"] mod handoff;
#[path = "turn_contents.rs"] pub mod contents;
#[path = "turn_capture.rs"] mod capture;
#[path = "turn_liveness.rs"] mod liveness;
#[path = "turn_retire.rs"] mod retire;
#[path = "turn_folder.rs"] mod folder;
#[path = "turn_prepare.rs"] mod prepare;
#[path = "turn_history.rs"] mod history;
#[path = "turn_selection.rs"] mod selection;
#[path = "turn_versions.rs"] mod versions;
pub use versions::FileVersion;
pub use selection::UndoChoices;
use history::{blob_refs, RetentionEntry};
#[path = "turn_recovery.rs"] mod turn_recovery;
#[path = "turn_remove.rs"] mod turn_remove;
#[path = "turn_crashed.rs"] mod crashed;
pub use retire::{old_turns_reclaimable, retire_old_turns, set_aside, set_unfinished_aside, TurnRetireReport};
pub use prepare::{discard_unused_preparations, UndoPreparation};
use liveness::process_alive;

use crate::{
    atomic::{self, AtomicWriteOptions},
    blobs::BlobStore,
    error::{FsError, FsErrorCode, FsResult},
    limits::FsLimits,
    lock,
    meta::{hash_bytes, FileKind, FileMeta},
    ops::TransactionId,
    paths::SafeRelPath,
    recovery::replay,
    turn_tree::{self, is_internal_path, is_volatile, Node, NodeKind, Stamps, Tree, Volatile},
};
/// n10-G2b: whether a path is inside a zone, and whether two zones overlap (empty is the whole folder).
pub use crate::turn_tree::{in_scope, scopes_overlap};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnStatus {
    Active,
    Complete,
    Undone,
    Interrupted,
    Unavailable,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnChange {
    pub path: PathBuf,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_path: Option<PathBuf>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecord {
    pub id: String,
    pub status: TurnStatus,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub owner_pid: u32,
    pub changes: Vec<TurnChange>,
    /// n10-G2b: the turn's zone, folders or files relative to the workspace;
    /// empty is the whole folder. Older manifests read as the whole folder.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scope: Vec<PathBuf>,
    /// n10-G2b: for a zone turn, what changed in the rest of the folder while
    /// it was active (by the agent or by anyone else; the journal cannot tell).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outside_changes: Vec<PathBuf>,
    /// Nonempty only between a selective Undo and its corresponding Redo.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub undone_selection: BTreeSet<PathBuf>,
    /// The app was killed during the turn: files changed too late, or too unclearly, to be
    /// called the agent's. They are not in `changes`, and no Undo touches them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kept: Vec<PathBuf>,
    /// Only in the answer to an Undo or Redo: what the person saved while it ran, and it left alone.
    #[serde(skip)]
    pub changed_meanwhile: Vec<PathBuf>,
}

/// n10-G2b.6, G2b.7: the answer of [`TurnStore::restore_path`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathRestore {
    /// The path is back as it was before the turn; the record is the restore's own turn.
    Restored(TurnRecord),
    /// The path changed after that turn: nothing was touched.
    ChangedSince,
    /// No snapshot of that path for that turn.
    NoSnapshot,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    record: TurnRecord,
    /// The start of the process `owner_pid` names: a crash frees that number for a stranger.
    /// Missing in older manifests.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    owner_start: Option<String>,
    before: Tree,
    after: Option<Tree>,
    #[serde(default)]
    rekeyed_from: Option<String>,
    // Busy paths left out of either side; undo and redo never touch them.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    volatile: Volatile,
    // Another run wrote in this folder during the interval. Its changes cannot
    // be told apart from this turn's, so the turn finishes with no undo.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) shared: bool,
    /// n10-G2b: a zone turn's stamps of the rest of the folder at its start.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(crate) outside_before: Stamps,
    /// n11696: a zone turn begun with `begin_zone_alone` walks only its zone
    /// and the folders above it, at every capture, and reports nothing outside.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) outside_unwatched: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreIntent {
    // Compact undo manifests omit unchanged siblings. A matching name already
    // present before staging belongs to the workspace, even after a restart.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    existing_stages: BTreeSet<PathBuf>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    selection: BTreeSet<PathBuf>,
    id: String,
    source: Tree,
    target: Tree,
    paths: BTreeSet<PathBuf>,
    status: TurnStatus,
    at_ms: i64,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    volatile: Volatile,
}
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPolicy {
    pub max_turns: usize,
    pub max_age_ms: i64,
    pub max_bytes: u64,
}
impl Default for TurnPolicy {
    fn default() -> Self {
        Self {
            max_turns: 20,
            max_age_ms: 30 * 24 * 60 * 60 * 1000,
            max_bytes: 1024 * 1024 * 1024,
        }
    }
}
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnSweepReport {
    pub removed_turns: Vec<String>,
    pub freed_bytes: u64,
    pub retained_bytes: u64,
    pub retained_turns: usize,
}
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecoveryReport {
    pub interrupted: Vec<String>,
    pub completed: Vec<String>,
    pub active: Vec<String>,
}
#[derive(Clone)]
pub struct TurnObserver(Arc<dyn Fn(&str) + Send + Sync>);
impl TurnObserver {
    pub fn new(f: impl Fn(&str) + Send + Sync + 'static) -> Self {
        Self(Arc::new(f))
    }
}

pub struct TurnStore {
    root: PathBuf,
    filesystem: crate::capability::WorkspaceFs,
    state: PathBuf,
    blobs: BlobStore,
    limits: FsLimits,
    policy: TurnPolicy,
    observer: Option<TurnObserver>,
}
impl TurnStore {
    pub fn open(root: &Path, state_base: &Path) -> FsResult<Self> {
        let root = fs::canonicalize(root)
            .map_err(|e| FsError::from_io(&e, Some(root), "cannot open turn workspace"))?;
        if !root.is_dir() {
            return Err(FsError::new(FsErrorCode::WrongKind, "turn workspace must be a directory"));
        }
        fs::create_dir_all(state_base)
            .map_err(|e| FsError::from_io(&e, Some(state_base), "cannot create turn state"))?;
        let base = fs::canonicalize(state_base)
            .map_err(|e| FsError::from_io(&e, Some(state_base), "cannot resolve turn state"))?;
        if base.starts_with(&root) {
            return Err(FsError::new(
                FsErrorCode::PathEscape,
                "turn state must be outside workspace",
            ));
        }
        let limits = Self::limits();
        let filesystem = crate::capability::WorkspaceFs::open(&root)?;
        let place = base.join("agent-turns").join(retire::state_key(&root));
        let state = folder::state_of(place, &filesystem.folder_identity()?, &limits)?;
        fs::create_dir_all(state.join("turns"))
            .map_err(|e| FsError::from_io(&e, Some(&state), "cannot create turn manifests"))?;
        let blobs = BlobStore::open(&state.join("blobs"))?;
        let store = Self {
            root,
            filesystem,
            state,
            blobs,
            limits,
            policy: TurnPolicy::default(),
            observer: None,
        };
        store.recover_handoff_metadata(clock_ms())?;
        Ok(store)
    }
    fn limits() -> FsLimits {
        FsLimits {
            max_file_bytes: 2 * 1024 * 1024 * 1024,
            max_transaction_bytes: 1024 * 1024 * 1024,
            max_journal_record_bytes: 128 * 1024 * 1024,
            max_blob_store_bytes: 1024 * 1024 * 1024,
            lock_stale_ms: 0,
            ..FsLimits::DEFAULT
        }
    }
    pub fn set_observer(&mut self, observer: Option<TurnObserver>) {
        self.observer = observer;
    }
    pub fn set_policy(&mut self, policy: TurnPolicy) {
        self.limits.max_blob_store_bytes = policy.max_bytes;
        self.policy = policy;
    }
    fn event(&self, point: impl AsRef<str>) {
        if let Some(f) = &self.observer {
            (f.0)(point.as_ref());
        }
    }
    fn guard(&self, _now_ms: i64) -> FsResult<lock::LockGuard> {
        // History/retention clocks do not describe the physical lock owner.
        // A simulated future sweep must remain recoverable after its process dies.
        lock::acquire(&self.state.join("turn.lock"), "agent turn snapshots", clock_ms(), &self.limits)
    }
    fn manifest(&self, id: &str) -> FsResult<PathBuf> {
        if TransactionId::parse(id).is_none() {
            return Err(FsError::new(FsErrorCode::InvalidPath, "invalid turn identifier"));
        }
        Ok(self.state.join("turns").join(format!("{id}.json")))
    }
    fn read(&self, id: &str) -> FsResult<Snapshot> {
        self.read_snapshot(&self.manifest(id)?)
    }
    fn read_snapshot(&self, path: &Path) -> FsResult<Snapshot> {
        let mut snapshot: Snapshot = read_json(path, &self.limits)?;
        // Refuse a copied or misnamed manifest before a sweep can retire
        // another interval or Undo can change files under the wrong identity.
        if self.manifest(&snapshot.record.id)?.as_os_str() != path.as_os_str() {
            return Err(corrupt("turn manifest identity mismatch"));
        }
        // Older versions captured delegated worktrees. Filter their manifests
        // in memory, including public records, without changing the format.
        let before_len = snapshot.before.len();
        snapshot.before.retain(|path, _| !is_internal_path(path));
        let mut removed = before_len != snapshot.before.len();
        if let Some(after) = &mut snapshot.after {
            let after_len = after.len();
            after.retain(|path, _| !is_internal_path(path));
            removed |= after_len != after.len();
        }
        let changes_len = snapshot.record.changes.len();
        snapshot.record.changes.retain(|change| {
            !is_internal_path(&change.path)
                && !change.from_path.as_ref().is_some_and(|path| is_internal_path(path))
        });
        if removed || changes_len != snapshot.record.changes.len() {
            if let Some(after) = &snapshot.after {
                // A legacy rename crossing the boundary still represents a
                // genuine creation or deletion on the user's side.
                snapshot.record.changes = diff(&snapshot.before, after, &snapshot.volatile);
            }
        }
        Ok(snapshot)
    }
    fn save(&self, snapshot: &Snapshot) -> FsResult<()> {
        self.write_json(&self.manifest(&snapshot.record.id)?, snapshot)
    }
    fn write_json(&self, path: &Path, value: &impl Serialize) -> FsResult<()> {
        let bytes = serde_json::to_vec(value).map_err(|e| corrupt(e.to_string()))?;
        if bytes.len() > self.limits.max_journal_record_bytes {
            return Err(FsError::limit_exceeded("turn manifest exceeds 128 MiB"));
        }
        atomic::write_atomic(
            path,
            &bytes,
            &AtomicWriteOptions { create_parents: true, ..AtomicWriteOptions::durable() },
            &self.limits,
        )?;
        Ok(())
    }
    /// One journal card needs one manifest, never the before/after trees of
    /// every other turn. Keep the same lock, legacy filtering and size limit.
    pub fn record(&self, id: &str) -> FsResult<Option<TurnRecord>> {
        Ok(self.record_with_overlap(id)?.map(|(record, _)| record))
    }
    /// Read the whole-folder sharing flag under the same lock as the record.
    pub fn record_with_overlap(&self, id: &str) -> FsResult<Option<(TurnRecord, bool)>> {
        let _guard = self.guard(clock_ms())?;
        match self.read(id) {
            Ok(snapshot) => {
                let overlap = snapshot.shared && snapshot.record.scope.is_empty();
                Ok(Some((snapshot.record, overlap)))
            }
            Err(error) if error.code == FsErrorCode::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn collect_snapshots<T>(&self, project: impl Fn(Snapshot) -> T) -> FsResult<Vec<T>> {
        let (out, damaged) = self.readable_snapshots(project)?;
        damaged.map_or(Ok(out), Err)
    }
    pub fn list(&self) -> FsResult<Vec<TurnRecord>> {
        let _guard = self.guard(clock_ms())?;
        // Drop the trees as each record is extracted, before reading the next.
        let mut records = self.collect_snapshots(|s| s.record)?;
        records.sort_by(|a, b| (a.created_at_ms, &a.id).cmp(&(b.created_at_ms, &b.id)));
        Ok(records)
    }
    pub fn begin(&self, id: &str, now_ms: i64) -> FsResult<TurnRecord> {
        self.begin_with_owner(id, now_ms, std::process::id())
    }
    /// Starts a turn owned by `owner_pid`. An existing active turn of the same
    /// owner is returned; a completed one resumes.
    pub fn begin_with_owner(&self, id: &str, now_ms: i64, owner_pid: u32) -> FsResult<TurnRecord> {
        self.begin_inner(id, now_ms, owner_pid, Vec::new(), true)
    }
    /// n10-G2b: a turn on `scope` only (folders or files relative to the
    /// work folder). Several turns are active in one folder when their zones
    /// do not overlap (G2b.2); an overlapping one is `LockBusy`, as for two
    /// whole-folder turns, and its writer goes on without a turn of its own.
    /// The turn keeps the zone's contents (undo, restore) and, for the rest
    /// of the folder, only what changed. An empty scope is `begin_with_owner`.
    pub fn begin_scoped(&self, id: &str, now_ms: i64, owner_pid: u32, scope: &[PathBuf]) -> FsResult<TurnRecord> {
        let zone = normalized_zone(scope)?;
        self.begin_inner(id, now_ms, owner_pid, zone, true)
    }
    /// n11696: a zone turn for a folder too large to stamp as a whole (the
    /// Creator folder). Only the zone and the folders above it are walked,
    /// now and when the turn ends, so Undo of the zone works in any folder;
    /// writes outside the zone are not reported. An empty zone is refused.
    pub fn begin_zone_alone(&self, id: &str, now_ms: i64, owner_pid: u32, scope: &[PathBuf]) -> FsResult<TurnRecord> {
        if scope.is_empty() {
            return Err(FsError::invalid_path(Path::new(""), "a zone turn needs a zone"));
        }
        let zone = normalized_zone(scope)?;
        self.begin_inner(id, now_ms, owner_pid, zone, false)
    }
    fn begin_inner(&self, id: &str, now_ms: i64, owner_pid: u32, scope: Vec<PathBuf>, watch_outside: bool) -> FsResult<TurnRecord> {
        let _beginning = prepare::Beginning::of(&self.state);
        let _guard = self.guard(now_ms)?;
        let path = self.manifest(id)?;
        if path.exists() {
            let mut prior = self.read(id)?;
            match prior.record.status {
                TurnStatus::Active => {
                    if prior.record.owner_pid != owner_pid {
                        return Err(FsError::new(
                            FsErrorCode::LockBusy,
                            "turn is owned by another process",
                        ));
                    }
                    // The app came back under the number it had: this process owns the turn
                    // now, and recovery must not take it for a stranger's.
                    let start = crate::process_start::fingerprint(owner_pid);
                    if start.is_some() && prior.owner_start != start {
                        prior.owner_start = start;
                        self.save(&prior)?;
                    }
                    return Ok(prior.record);
                }
                TurnStatus::Complete => {
                    // Read again: the restore just ended may have undone this turn.
                    if self.settle_restore()?.is_some() {
                        prior = self.read(id)?;
                        if prior.record.status != TurnStatus::Complete {
                            return Err(state_error("cannot resume an undone or interrupted turn"));
                        }
                    }
                    if self.owners()?.iter().any(|s| {
                        s.id != id && scopes_overlap(&s.scope, &prior.record.scope)
                    }) {
                        return Err(FsError::new(
                            FsErrorCode::LockBusy,
                            "another turn is active in this work folder",
                        ));
                    }
                    prior.record.status = TurnStatus::Active;
                    prior.record.owner_pid = owner_pid;
                    prior.owner_start = crate::process_start::fingerprint(owner_pid);
                    prior.record.updated_at_ms = now_ms;
                    self.save(&prior)?;
                    self.event("begin:resumed-durable");
                    return Ok(prior.record);
                }
                _ => return Err(state_error("cannot resume an undone or interrupted turn")),
            }
        }
        self.settle_restore()?;
        let history = self.snapshots()?;
        if history.iter().any(|s| s.record.status == TurnStatus::Active && scopes_overlap(&s.record.scope, &scope)) {
            return Err(FsError::new(
                FsErrorCode::LockBusy,
                "another turn is active in this work folder",
            ));
        }
        // Copies made ahead have no turn yet: the sweep would delete them now.
        let prepared = history.is_empty() && self.take_prepared();
        if !prepared {
            self.sweep_index(now_ms, history)?;
        }
        let started = std::time::Instant::now();
        let (before, volatile, outside_before) = match self.begin_capture_in(&scope, watch_outside) {
            // Prepared copies that are damaged, or that fill the room the changed files need,
            // cost the time they saved, never the turn. Out of time, there is no second try.
            Err(error) if prepared && (error.code != FsErrorCode::LimitExceeded
                || started.elapsed() < turn_tree::turn_begin_capture_limit() / 2) => {
                self.sweep_index(now_ms, Vec::new())?;
                self.begin_capture_in(&scope, watch_outside)?
            }
            captured => captured?,
        };
        self.check_quota()?;
        let record = TurnRecord {
            id: id.into(),
            status: TurnStatus::Active,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
            owner_pid,
            changes: Vec::new(),
            scope,
            outside_changes: Vec::new(),
            undone_selection: BTreeSet::new(),
            kept: Vec::new(),
            changed_meanwhile: Vec::new(),
        };
        self.save(&Snapshot {
            record: record.clone(),
            owner_start: crate::process_start::fingerprint(owner_pid),
            before,
            after: None,
            rekeyed_from: None,
            volatile,
            shared: false,
            outside_before,
            outside_unwatched: !watch_outside,
        })?;
        self.event("begin:durable");
        Ok(record)
    }
    pub fn finish(&self, id: &str, now_ms: i64) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        self.finish_locked(id, now_ms, None)
    }
    /// A native closure proof covers one exact observed interval, never a
    /// subsequently resumed or replaced writer with the same logical id.
    fn finish_locked(&self, id: &str, now_ms: i64, crashed: Option<crashed::Crashed<'_>>) -> FsResult<TurnRecord> {
        let expected = crashed.as_ref().map(|crashed| crashed.expected);
        // The dead owner may have been putting this turn's files back: that ends
        // first, and the turn it closed is not captured again.
        if expected.is_some() && self.settle_restore()?.is_some_and(|restored| restored == id) {
            return Ok(self.read(id)?.record);
        }
        self.require_no_pending()?;
        let mut snapshot = self.read(id)?;
        if expected.is_some_and(|expected| expected != &snapshot.record) {
            return Err(FsError::new(FsErrorCode::StaleBaseline, "native turn interval changed after closure proof"));
        }
        if snapshot.record.status != TurnStatus::Active {
            return Err(state_error("only active turns can finish"));
        }
        let scope = snapshot.record.scope.clone();
        let captured = (|| -> FsResult<(Tree, Stamps)> {
            let (mut after, volatile, outside) = self.stable_capture_in(&scope, !snapshot.outside_unwatched)?;
            snapshot.volatile.extend(volatile);
            // A turn cannot hide already-captured files by editing ignore rules.
            self.keep_baseline(&snapshot.before, &mut after, &mut snapshot.volatile)?;
            self.check_quota()?;
            Ok((after, outside))
        })();
        let (after, outside_after) = match captured {
            Ok(captured) => captured,
            Err(error) => {
                if crashed.as_ref().is_none_or(|crashed| crashed.or_lost) {
                    self.abandon_snapshot(&mut snapshot, now_ms)?;
                }
                return Err(error);
            }
        };
        snapshot.record.status = TurnStatus::Complete;
        snapshot.record.updated_at_ms = now_ms;
        if !scope.is_empty() {
            snapshot.record.outside_changes = stamp_changes(&snapshot.outside_before, &outside_after);
        }
        if snapshot.shared && scope.is_empty() {
            // Undo would also revert the other run's files: offer none.
            snapshot.record.changes.clear();
            snapshot.after = None;
        } else {
            if let Some(crashed) = crashed {
                self.set_later_aside(&mut snapshot, &after, crashed.last_sign_ms)?;
            }
            snapshot.record.changes = diff(&snapshot.before, &after, &snapshot.volatile);
            snapshot.after = Some(after);
        }
        self.save(&snapshot)?;
        self.event("finish:durable");
        // Keep only the newest history now, not at the next turn; best effort.
        if let Err(error) = self.sweep_locked(now_ms) {
            self.event(format!("finish:cleanup-deferred:{}", error.code.as_str()));
        }
        Ok(snapshot.record)
    }
    fn current_node(&self, path: &Path) -> FsResult<Option<Node>> {
        Self::present(turn_tree::inspect_node(&self.filesystem, path, &self.limits))
    }
    /// `current_node` with a kept copy of the content, for a snapshot that will name it.
    fn kept_node(&self, path: &Path) -> FsResult<Option<Node>> {
        Self::present(turn_tree::read_node(&self.filesystem, path, &self.blobs, &self.limits))
    }
    fn present(node: FsResult<Option<Node>>) -> FsResult<Option<Node>> {
        match node {
            Err(error)
                if matches!(
                    error.code,
                    FsErrorCode::NotFound | FsErrorCode::WrongKind | FsErrorCode::UnexpectedLink
                ) =>
            {
                Ok(None)
            }
            value => value,
        }
    }
    /// Re-adds baseline paths the new capture no longer sees (ignore rules
    /// changed); a path that is busy right now is excluded instead.
    fn keep_baseline(&self, before: &Tree, after: &mut Tree, volatile: &mut Volatile) -> FsResult<()> {
        for path in before.keys() {
            if after.contains_key(path) || is_volatile(volatile, path) {
                continue;
            }
            match self.kept_node(path) {
                Ok(Some(node)) => {
                    after.insert(path.clone(), node);
                }
                Ok(None) => {}
                Err(error) if turn_tree::volatile_error(&error) => {
                    volatile.insert(path.clone());
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }
    /// Another run starts writing in this folder without its own turn (a
    /// second agent, a Missions wake). The active turn, if any, can no longer
    /// tell its changes from that run's, so it will finish without undo.
    /// Returns whether a turn was marked.
    pub fn share_active(&self, now_ms: i64) -> FsResult<bool> {
        let _guard = self.guard(now_ms)?;
        // n10-G2b: a zone turn keeps its snapshot; another writer's files
        // outside the zone are not in it, and in it they are said as changes.
        let Some(owner) = self.owners()?.into_iter().find(|s| s.scope.is_empty())
        else {
            return Ok(false);
        };
        let mut snapshot = self.read(&owner.id)?;
        if !snapshot.shared {
            snapshot.shared = true;
            self.save(&snapshot)?;
            self.event("share:durable");
        }
        Ok(true)
    }
    pub fn undo(&self, id: &str, now_ms: i64) -> FsResult<TurnRecord> {
        self.transition(id, TurnStatus::Complete, TurnStatus::Undone, now_ms, None)
    }
    pub fn redo(&self, id: &str, now_ms: i64) -> FsResult<TurnRecord> {
        self.transition(id, TurnStatus::Undone, TurnStatus::Complete, now_ms, None)
    }
    fn transition(
        &self,
        id: &str,
        expected: TurnStatus,
        next: TurnStatus,
        now_ms: i64,
        requested: Option<(&str, &[usize])>,
    ) -> FsResult<TurnRecord> {
        let _guard = self.guard(now_ms)?;
        self.transition_locked(id, expected, next, now_ms, requested)
    }
    fn transition_locked(
        &self,
        id: &str,
        expected: TurnStatus,
        next: TurnStatus,
        now_ms: i64,
        requested: Option<(&str, &[usize])>,
    ) -> FsResult<TurnRecord> {
        // Asked again after a crash, the same Undo is the one just finished.
        let resumed = self.settle_restore()?.is_some_and(|resumed| resumed == id);
        let snapshot = self.read(id)?;
        if resumed && requested.is_none() {
            return Ok(snapshot.record);
        }
        // n10-G2b: only a turn active where this one changed files waits.
        if self.owners()?.iter().any(|s| {
            s.id != snapshot.record.id && scopes_overlap(&s.scope, &snapshot.record.scope)
        }) {
            return Err(FsError::new(
                FsErrorCode::LockBusy,
                "a turn is still editing this work folder",
            ));
        }
        if snapshot.record.status != expected {
            return Err(state_error("turn is not in the requested undo or redo state"));
        }
        let selected = self.select_paths(&snapshot, requested)?;
        let paths = if selected.is_empty() {
            let after = snapshot.after.as_ref().ok_or_else(|| state_error("turn has no completed snapshot"))?;
            restore_paths(&snapshot.before, after, &snapshot.volatile)
        } else {
            selection::selected_restore_paths(&snapshot, &selected)?
        };
        let after = snapshot.after.ok_or_else(|| state_error("turn has no completed snapshot"))?;
        let (mut source, mut target) = if next == TurnStatus::Undone {
            (after, snapshot.before)
        } else {
            (snapshot.before, after)
        };
        self.preflight(&source, &target, &paths)?;
        self.verify_tree_blobs(&target, &paths)?;
        // Check the full baseline above. Undo/Redo replay only reads these
        // paths (including both rename ends and all required parents).
        // Interrupted external turns still need the complete source tree.
        source.retain(|p, _| paths.contains(p));
        target.retain(|p, _| paths.contains(p));
        let intent = RestoreIntent {
            existing_stages: BTreeSet::new(),
            id: id.into(),
            source,
            target,
            paths,
            status: next,
            selection: if next == TurnStatus::Undone { selected } else { BTreeSet::new() },
            at_ms: now_ms,
            volatile: Volatile::new(),
        };
        let intent = self.persist_restore(intent)?;
        self.event("restore:intent-durable");
        self.apply_intent(&intent).or_else(|error| {
            // The person saved one of the files meanwhile, and keeps it. The others were already
            // taken away: they go to their end now, not at the next request.
            if !matches!(error.code, FsErrorCode::StaleBaseline | FsErrorCode::AlreadyExists) {
                return Err(error);
            }
            if let Err(later) = self.settle_restore() {
                self.event(format!("restore:left-pending:{}", later.code.as_str()));
                return Err(error);
            }
            let mut record = self.read(id)?.record;
            if record.status != next {
                return Err(error);
            }
            for path in &intent.paths {
                let now = self.current_node(path)?;
                if now.as_ref() != intent.target.get(path) && now.is_none_or(|node| node.kind != NodeKind::Directory) {
                    record.changed_meanwhile.push(path.clone());
                }
            }
            Ok(record)
        })
    }
    fn check_quota(&self) -> FsResult<()> {
        if self.blobs.size_bytes()? > self.policy.max_bytes {
            self.blobs.prune(&blob_refs(&self.snapshots()?), &self.limits)?;
            return Err(FsError::limit_exceeded(format!(
                "agent turn snapshot budget is {} bytes",
                self.policy.max_bytes
            )));
        }
        Ok(())
    }
    fn require_no_pending(&self) -> FsResult<()> {
        if self.state.join("rekey.json").exists() {
            return Err(state_error("recover interrupted native turn identity before continuing"));
        }
        if self.state.join("handoff.json").exists() {
            return Err(state_error("recover interrupted turn handoff before continuing"));
        }
        if self.state.join("restore.json").exists() {
            return Err(state_error("recover interrupted restore before continuing"));
        }
        Ok(())
    }
    fn checked_path(&self, path: &Path) -> FsResult<PathBuf> {
        Ok(self.root.join(SafeRelPath::parse(path)?.as_path()))
    }
    fn preflight(&self, source: &Tree, target: &Tree, paths: &BTreeSet<PathBuf>) -> FsResult<()> {
        let mut conflicts = Vec::new();
        for path in paths {
            let actual = self.current_node(path)?;
            if actual.as_ref() != source.get(path) {
                conflicts.push(path.to_string_lossy().into_owned());
            }
        }
        // Removing a directory must never recursively remove later human files.
        for path in paths {
            if source.get(path).is_some_and(|n| n.kind == NodeKind::Directory)
                && !target.get(path).is_some_and(|n| n.kind == NodeKind::Directory)
            {
                if self.filesystem.metadata(path)?.is_some_and(|metadata| metadata.is_dir()) {
                    for name in self.filesystem.names(path)? {
                        let rel = path.join(name);
                        if !source.contains_key(&rel) {
                            conflicts.push(rel.to_string_lossy().into_owned());
                        }
                    }
                }
            }
        }
        if !conflicts.is_empty() {
            return Err(FsError::new(
                FsErrorCode::StaleBaseline,
                format!("turn conflicts: {}", conflicts.join(", ")),
            )
            .with_path(&conflicts[0]));
        }
        Ok(())
    }
    fn verify_tree_blobs(&self, tree: &Tree, paths: &BTreeSet<PathBuf>) -> FsResult<()> {
        for path in paths {
            SafeRelPath::parse(path)?;
            for parent in path.ancestors().skip(1).filter(|p| !p.as_os_str().is_empty()) {
                if tree.contains_key(path)
                    && tree.get(parent).is_some_and(|n| n.kind == NodeKind::Symlink)
                {
                    return Err(corrupt("turn target has descendant of symbolic link"));
                }
            }
            if let Some(node) = tree.get(path) {
                if let Some(blob) = &node.blob {
                    if !self.blobs.verify(blob, &self.limits)? {
                        return Err(corrupt("turn snapshot blob failed verification"));
                    }
                }
            }
        }
        Ok(())
    }
    fn apply_intent(&self, intent: &RestoreIntent) -> FsResult<TurnRecord> {
        // An offline human edit is a conflict, never permission to overwrite.
        // Absence is allowed because an earlier attempt may have removed a name.
        for path in &intent.paths {
            let actual = self.current_node(path)?;
            if actual.is_some()
                && !node_matches_replay(actual.as_ref(), intent.source.get(path))
                && !node_matches_replay(actual.as_ref(), intent.target.get(path))
            {
                return Err(FsError::new(
                    FsErrorCode::StaleBaseline,
                    "file changed after restore was interrupted",
                )
                .with_path(path));
            }
        }
        // Make known directories traversable for replay. Their exact prior or
        // target mode remains in the durable intent and is restored at the end.
        for path in &intent.paths {
            if let Some(node) = self.current_node(path)?.filter(|n| n.kind == NodeKind::Directory) {
                let operational = operational_directory(&node);
                replay::restore_permissions(
                    &self.filesystem,
                    &self.checked_path(path)?,
                    &node_meta(&operational),
                    operational.unix_mode,
                )?;
                self.event(format!("restore:writable:{}", path.display()));
            }
        }
        // A retry leaves alone what already reached its target.
        let mut published = BTreeSet::new();
        // Both passes are idempotent. A process killed anywhere leaves the durable
        // target intact; recovery repeats until every included name has that state.
        for path in intent.paths.iter().rev() {
            let Some(meta) = (match self.filesystem.metadata(path) {
                Err(error)
                    if matches!(
                        error.code,
                        FsErrorCode::NotFound
                            | FsErrorCode::WrongKind
                            | FsErrorCode::UnexpectedLink
                    ) =>
                {
                    None
                }
                value => value?,
            }) else {
                continue;
            };
            let absolute = self.checked_path(path)?;
            let target = intent.target.get(path);
            let keep_dir = meta.is_dir() && target.is_some_and(|n| n.kind == NodeKind::Directory);
            if !keep_dir {
                // Read again: the check above is as old as the files removed since.
                let Some(current) = self.current_node(path)? else { continue };
                if Some(&current) == target {
                    published.insert(path);
                    continue;
                }
                if !node_matches_replay(Some(&current), intent.source.get(path)) {
                    return Err(FsError::stale_baseline(path, "file changed during restore"));
                }
                self.remove_verified(path, &absolute, &current)?;
                self.event(format!("restore:remove:{}", path.display()));
            }
        }
        for path in &intent.paths {
            let Some(node) = intent.target.get(path) else { continue };
            // Where case does not count, removing the other name took this one too.
            if published.contains(path) && self.filesystem.metadata(path)?.is_some() {
                continue;
            }
            let absolute = self.checked_path(path)?;
            match node.kind {
                NodeKind::Directory => {
                    let operational = operational_directory(node);
                    replay::create_dir_with_permissions(
                        &self.filesystem,
                        &absolute,
                        &node_meta(&operational),
                        operational.unix_mode,
                        &self.stage_prefix(intent),
                    )?;
                }
                NodeKind::File => {
                    replay::restore_file(
                        &self.filesystem,
                        &self.blobs,
                        node.blob.as_ref().ok_or_else(|| corrupt("file snapshot has no blob"))?,
                        &absolute,
                        &node_meta(node),
                        node.unix_mode,
                        &self.limits,
                        Some(&self.stage_prefix(intent)),
                    )?;
                }
                NodeKind::Symlink => {
                    replay::create_symlink(
                        &self.filesystem,
                        node.target
                            .as_ref()
                            .ok_or_else(|| corrupt("link snapshot has no target"))?,
                        &absolute,
                        node.symlink_directory,
                    )?;
                }
            }
            self.event(format!("restore:publish:{}", path.display()));
        }
        // Directory permissions follow all child publication so a read-only
        // directory does not prevent restoring its own contents.
        for path in intent.paths.iter().rev() {
            if let Some(node) = intent.target.get(path).filter(|n| n.kind == NodeKind::Directory) {
                replay::restore_permissions(
                    &self.filesystem,
                    &self.checked_path(path)?,
                    &node_meta(node),
                    node.unix_mode,
                )?;
            }
        }
        let mut snapshot = self.read(&intent.id)?;
        snapshot.record.status = intent.status;
        snapshot.record.undone_selection = intent.selection.clone();
        snapshot.record.updated_at_ms = intent.at_ms;
        if intent.status == TurnStatus::Interrupted {
            snapshot.volatile.extend(intent.volatile.iter().cloned());
            snapshot.record.changes = diff(&snapshot.before, &intent.source, &snapshot.volatile);
            snapshot.after = Some(intent.source.clone());
        }
        self.save(&snapshot)?;
        self.event("restore:manifest-durable");
        self.forget_restore()?;
        self.event("restore:complete");
        Ok(snapshot.record)
    }
    fn stage_prefix(&self, intent: &RestoreIntent) -> String {
        format!(".creator-turn-{}-", &hash_bytes(intent.id.as_bytes())[..32])
    }
    fn persist_restore(&self, mut intent: RestoreIntent) -> FsResult<RestoreIntent> {
        intent.existing_stages = self.restore_stage_names(&intent)?;
        self.write_json(&self.state.join("restore.json"), &intent)?;
        Ok(intent)
    }
    fn restore_stage_names(&self, intent: &RestoreIntent) -> FsResult<BTreeSet<PathBuf>> {
        let mut stages = BTreeSet::new();
        let prefix = self.stage_prefix(intent);
        let parents: BTreeSet<_> = intent
            .paths
            .iter()
            .filter(|p| {
                intent.target.get(*p).is_some_and(|n| {
                    matches!(n.kind, NodeKind::File | NodeKind::Directory)
                })
            })
            .filter_map(|p| p.parent().map(Path::to_path_buf))
            .collect();
        for parent in parents {
            let names = match self.filesystem.names(&parent) {
                Ok(names) => names,
                Err(error)
                    if matches!(
                        error.code,
                        FsErrorCode::NotFound
                            | FsErrorCode::WrongKind
                            | FsErrorCode::UnexpectedLink
                    ) =>
                {
                    continue
                }
                Err(error) => return Err(error),
            };
            for name in names {
                let Some(text) = name.to_str() else { continue };
                let relative = parent.join(&name);
                if intent.source.contains_key(&relative) || intent.target.contains_key(&relative) {
                    continue;
                }
                let Some(suffix) = text.strip_prefix(&prefix) else { continue };
                let Some((pid, serial)) = suffix.split_once('-') else { continue };
                if pid.is_empty()
                    || serial.is_empty()
                    || !pid.bytes().chain(serial.bytes()).all(|b| b.is_ascii_digit())
                {
                    continue;
                }
                stages.insert(relative);
            }
        }
        Ok(stages)
    }
    fn cleanup_restore_stages(&self, intent: &RestoreIntent) -> FsResult<()> {
        let stages = self.restore_stage_names(intent)?;
        if stages.is_subset(&intent.existing_stages) {
            return Ok(());
        }
        // Older, compact restore intents have no list of preexisting names.
        // The full turn manifest still records the original siblings.
        let snapshot = self.read(&intent.id)?;
        for path in stages.difference(&intent.existing_stages) {
            if snapshot.before.contains_key(path)
                || snapshot.after.as_ref().is_some_and(|tree| tree.contains_key(path))
            {
                continue;
            }
            if self.filesystem.metadata(path)?.is_some_and(|m| m.is_file() || m.is_dir()) {
                replay::delete_exact(&self.filesystem, path)?;
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                self.event(format!("restore:sweep-stage:{name}"));
            }
        }
        Ok(())
    }
    fn cleanup_state_stages(&self) -> FsResult<u64> {
        let mut freed = 0u64;
        for directory in [&self.state, &self.state.join("turns")] {
            for entry in fs::read_dir(directory).map_err(io_error)? {
                let entry = entry.map_err(io_error)?;
                let name = entry.file_name();
                let Some(name) = name.to_str() else { continue };
                let Some(suffix) = name.strip_prefix(".creator-tmp-") else { continue };
                let Some((pid, serial)) = suffix.split_once('-') else { continue };
                if pid.is_empty()
                    || serial.is_empty()
                    || !pid.bytes().chain(serial.bytes()).all(|b| b.is_ascii_digit())
                {
                    continue;
                }
                if entry.file_type().map_err(io_error)?.is_file() {
                    let size = entry.metadata().map_err(io_error)?.len();
                    atomic::remove_file_idempotent(&entry.path())?;
                    atomic::sync_dir(directory)?;
                    freed = freed.saturating_add(size);
                }
            }
        }
        Ok(freed)
    }
    pub fn sweep(&self, now_ms: i64) -> FsResult<TurnSweepReport> {
        let _guard = self.guard(now_ms)?;
        self.sweep_locked(now_ms)
    }
    fn sweep_locked(&self, now_ms: i64) -> FsResult<TurnSweepReport> {
        self.require_no_pending()?;
        self.sweep_index(now_ms, self.snapshots()?)
    }

    fn sweep_index(&self, now_ms: i64, mut snapshots: Vec<RetentionEntry>) -> FsResult<TurnSweepReport> {
        let stage_freed = self.cleanup_state_stages()?;
        let before_bytes = self.blobs.size_bytes()?;
        let mut report = TurnSweepReport::default();
        let mut eligible = snapshots.iter().filter(|s| !retention_protected(s)).count();
        let mut retained: BTreeSet<_> = snapshots.iter().map(|s| s.record.id.clone()).collect();
        for snapshot in &snapshots {
            if retention_protected(snapshot) {
                continue;
            }
            if eligible > self.policy.max_turns
                || now_ms.saturating_sub(snapshot.record.updated_at_ms) > self.policy.max_age_ms
            {
                atomic::remove_file_idempotent(&self.manifest(&snapshot.record.id)?)?;
                atomic::sync_dir(&self.state.join("turns"))?;
                retained.remove(&snapshot.record.id);
                eligible -= 1;
                report.removed_turns.push(snapshot.record.id.clone());
                self.event(format!("sweep:retire:{}", snapshot.record.id));
            }
        }
        snapshots.retain(|s| retained.contains(&s.record.id));
        let keep = blob_refs(&snapshots);
        self.blobs.prune(&keep, &self.limits)?;
        self.event("sweep:prune");
        // Quota pressure retires oldest completed history, never an active pre-image.
        while self.blobs.size_bytes()? > self.policy.max_bytes {
            let Some(index) = snapshots.iter().position(|s| !retention_protected(s)) else {
                break;
            };
            let old = snapshots.remove(index);
            atomic::remove_file_idempotent(&self.manifest(&old.record.id)?)?;
            atomic::sync_dir(&self.state.join("turns"))?;
            report.removed_turns.push(old.record.id.clone());
            self.event(format!("sweep:retire:{}", old.record.id));
            self.blobs.prune(&blob_refs(&snapshots), &self.limits)?;
            self.event("sweep:prune");
        }
        report.retained_bytes = self.blobs.size_bytes()?;
        report.freed_bytes =
            before_bytes.saturating_sub(report.retained_bytes).saturating_add(stage_freed);
        report.retained_turns = snapshots.len();
        Ok(report)
    }
}
/// Only the current active pre-image is kept past the history limits.
fn retention_protected(snapshot: &RetentionEntry) -> bool {
    snapshot.record.status == TurnStatus::Active
}
fn read_json<T: serde::de::DeserializeOwned>(path: &Path, limits: &FsLimits) -> FsResult<T> {
    let size = fs::metadata(path)
        .map_err(|e| FsError::from_io(&e, Some(path), "cannot read turn manifest"))?
        .len();
    if size > limits.max_journal_record_bytes as u64 {
        return Err(FsError::limit_exceeded("turn manifest too large"));
    }
    serde_json::from_slice(&fs::read(path).map_err(io_error)?).map_err(|e| corrupt(e.to_string()))
}
fn state_error(detail: &str) -> FsError {
    FsError::new(FsErrorCode::TransactionState, detail)
}
fn corrupt(detail: impl Into<String>) -> FsError {
    FsError::new(FsErrorCode::JournalCorrupt, detail)
}
fn io_error(e: std::io::Error) -> FsError {
    FsError::from_io(&e, None, "agent turn filesystem operation failed")
}
fn clock_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|x| x.as_millis() as i64)
        .unwrap_or(0)
}
/// n10-G2b: the files whose size or time differ between two stamp lists,
/// made or removed included.
fn stamp_changes(before: &Stamps, after: &Stamps) -> Vec<PathBuf> {
    before.keys().chain(after.keys())
        .filter(|p| before.get(*p) != after.get(*p))
        .cloned()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}
fn changed_paths(a: &Tree, b: &Tree, volatile: &Volatile) -> BTreeSet<PathBuf> {
    a.keys()
        .chain(b.keys())
        .filter(|p| a.get(*p) != b.get(*p) && !is_volatile(volatile, p))
        .cloned()
        .collect()
}
fn restore_paths(a: &Tree, b: &Tree, volatile: &Volatile) -> BTreeSet<PathBuf> {
    let mut paths = changed_paths(a, b, volatile);
    for path in paths.clone() {
        for parent in path.ancestors().skip(1).filter(|p| !p.as_os_str().is_empty()) {
            if a.get(parent)
                .or_else(|| b.get(parent))
                .is_some_and(|n| n.kind == NodeKind::Directory)
            {
                paths.insert(parent.to_path_buf());
            }
        }
    }
    paths
}
fn operational_directory(node: &Node) -> Node {
    let mut operational = node.clone();
    operational.read_only = false;
    if let Some(mode) = operational.unix_mode {
        operational.unix_mode = Some(mode | 0o700);
        operational.executable = true;
    }
    operational
}
fn node_matches_replay(actual: Option<&Node>, expected: Option<&Node>) -> bool {
    if actual == expected {
        return true;
    }
    if let Some(expected) = expected.filter(|n| n.kind == NodeKind::Directory) {
        return actual == Some(&operational_directory(expected));
    }
    false
}
fn diff(before: &Tree, after: &Tree, volatile: &Volatile) -> Vec<TurnChange> {
    use std::collections::{HashMap, VecDeque};
    let paths = changed_paths(before, after, volatile);
    let mut out = Vec::new();
    let mut destinations: HashMap<&Node, VecDeque<&PathBuf>> = HashMap::new();
    // The paths are ordered. Pair each deleted file with at most one
    // identical creation. A second copy must still appear as a creation.
    for path in &paths {
        if !before.contains_key(path) {
            if let Some(node) = after.get(path).filter(|n| n.kind != NodeKind::Directory) {
                destinations.entry(node).or_default().push_back(path);
            }
        }
    }
    let mut paired = BTreeSet::new();
    for path in &paths {
        let kind = match (before.get(path), after.get(path)) {
            (Some(old), None) => {
                if let Some(to) = destinations.get_mut(old).and_then(VecDeque::pop_front) {
                    paired.insert(to);
                    out.push(TurnChange {
                        path: to.clone(),
                        kind: "renamed".into(),
                        from_path: Some(path.clone()),
                    });
                    continue;
                }
                "deleted"
            }
            (None, Some(_)) => continue,
            _ => "modified",
        };
        out.push(TurnChange { path: path.clone(), kind: kind.into(), from_path: None });
    }
    for path in &paths {
        if !before.contains_key(path) && !paired.contains(path) {
            out.push(TurnChange { path: path.clone(), kind: "created".into(), from_path: None });
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

fn node_meta(node: &Node) -> FileMeta {
    FileMeta {
        kind: match node.kind {
            NodeKind::File => FileKind::File,
            NodeKind::Directory => FileKind::Directory,
            NodeKind::Symlink => FileKind::Symlink,
        },
        size: 0,
        modified_ms: None,
        read_only: node.read_only,
        executable: node.executable,
    }
}

/// A zone as a turn keeps it: relative, never the app's own folder, no path
/// inside another, sorted.
fn normalized_zone(scope: &[PathBuf]) -> FsResult<Vec<PathBuf>> {
    let mut zone: Vec<PathBuf> = Vec::new();
    for path in scope {
        let path = SafeRelPath::parse(path)?.as_path().to_path_buf();
        if is_internal_path(&path) {
        return Err(FsError::invalid_path(&path, "a zone cannot be the app's own folder"));
        }
        if !zone.iter().any(|kept| turn_tree::path_starts_with(&path, kept)) {
        zone.retain(|kept| !turn_tree::path_starts_with(kept, &path));
        zone.push(path);
        }
    }
    zone.sort();
    Ok(zone)
}
