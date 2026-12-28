//! One file by itself: its versions as the kept turns hold them, and putting
//! one back. Nothing is copied for this: a version is a blob the turns already
//! keep, and it goes when retention retires its last turn.
use super::*;

/// One content a file had, newest first in [`TurnStore::file_versions`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileVersion {
    /// The content's digest: the same bytes are the same version.
    pub digest: String,
    /// When it was first seen, by the clock of its turn.
    pub at_ms: i64,
    /// The turn that wrote it; `None` when it was there before a turn began
    /// (the original, or a change made outside any turn).
    pub turn: Option<String>,
}

impl TurnStore {
    /// Every kept version of `path`, newest first, and the digest of the file
    /// as it is now (`None` when it is gone, or was always too large to keep).
    /// A damaged turn leaves only its own versions out; an error means the
    /// history could not be read, never that there is none.
    pub fn file_versions(&self, path: &Path) -> FsResult<(Vec<FileVersion>, Option<String>)> {
        let rel = SafeRelPath::parse(path)?.as_path().to_path_buf();
        let _guard = self.guard(clock_ms())?;
        let (mut turns, damaged) = self.readable_snapshots(|snapshot| {
            let blob = |tree: &Tree| tree.get(&rel).filter(|node| node.kind == NodeKind::File).and_then(|node| node.blob.clone());
            let wrote = snapshot.record.changes.iter().any(|change| change.path == rel);
            (snapshot.record.created_at_ms, snapshot.record.updated_at_ms, blob(&snapshot.before), snapshot.after.as_ref().and_then(blob), wrote, snapshot.record.id)
        })?;
        turns.sort_by(|a, b| (a.0, &a.5).cmp(&(b.0, &b.5)));
        let mut versions: Vec<FileVersion> = Vec::new();
        let mut add = |digest: Option<String>, at_ms: i64, turn: Option<String>| {
            let Some(digest) = digest else { return };
            if versions.last().is_none_or(|last| last.digest != digest) {
                versions.push(FileVersion { digest, at_ms, turn });
            }
        };
        for (began, ended, before, after, wrote, id) in turns {
            add(before, began, None);
            add(after, ended, wrote.then_some(id));
        }
        versions.reverse();
        if let Some(error) = damaged.filter(|_| versions.is_empty()) {
            return Err(error);
        }
        // Asked first: opening a link in the file's place is an error of its own on Unix.
        let digest = self.filesystem.metadata(&rel).and_then(|meta| match meta {
            Some(meta) if meta.is_file() => self.filesystem.hash_file(&rel, &self.limits).map(Some),
            _ => Ok(None),
        });
        let now = match digest {
            Ok(digest) => digest,
            Err(error) if error.code == FsErrorCode::LimitExceeded && versions.is_empty() => None,
            Err(error) if matches!(error.code, FsErrorCode::NotFound | FsErrorCode::WrongKind | FsErrorCode::UnexpectedLink) => None,
            Err(error) => return Err(error),
        };
        Ok((versions, now))
    }

    /// The bytes of one version of `path`; `None` when no kept turn holds that
    /// content for that path, or it is over `max_bytes`.
    pub fn file_version(&self, path: &Path, digest: &str, max_bytes: u64) -> FsResult<Option<Vec<u8>>> {
        let rel = SafeRelPath::parse(path)?.as_path().to_path_buf();
        let _guard = self.guard(clock_ms())?;
        if self.version_node(&rel, digest)?.is_none() {
            return Ok(None);
        }
        match self.blobs.get_bytes(digest, &FsLimits { max_file_bytes: max_bytes, ..self.limits }) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error) if error.code == FsErrorCode::LimitExceeded => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Puts version `digest` of `path` back. Only over `seen`, the content the
    /// person had in front of them (`None`: the file was gone); anything newer
    /// answers `ChangedSince` and stays. The restore is a turn of its own, so
    /// the content it replaced is a version too.
    pub fn restore_version(&self, path: &Path, digest: &str, seen: Option<&str>, restore_id: &str, now_ms: i64) -> FsResult<PathRestore> {
        let rel = SafeRelPath::parse(path)?.as_path().to_path_buf();
        let _guard = self.guard(now_ms)?;
        self.require_no_pending()?;
        if self.manifest(restore_id)?.exists() {
            return Err(state_error("that restore turn already exists"));
        }
        if is_internal_path(&rel) {
            return Ok(PathRestore::NoSnapshot);
        }
        let Some((node, folders)) = self.version_node(&rel, digest)? else { return Ok(PathRestore::NoSnapshot) };
        self.no_writer_on(&rel)?;
        let current = self.kept_node(&rel)?;
        // A folder or a link took the file's place: the person saw the file as gone.
        let not_a_file = current.as_ref().is_some_and(|node| node.kind != NodeKind::File);
        if not_a_file || current.as_ref().and_then(|node| node.blob.as_deref()) != seen {
            return Ok(PathRestore::ChangedSince);
        }
        self.put_back(rel, current, Some(&node), &folders, restore_id, now_ms)
    }

    /// Every turn that can be read, and the reason of one whose manifest is damaged.
    pub(super) fn readable_snapshots<T>(&self, project: impl Fn(Snapshot) -> T) -> FsResult<(Vec<T>, Option<FsError>)> {
        let (mut out, mut damaged) = (Vec::new(), None);
        for entry in fs::read_dir(self.state.join("turns")).map_err(io_error)? {
            let path = entry.map_err(io_error)?.path();
            if path.extension().and_then(|x| x.to_str()) == Some("json") {
                match self.read_snapshot(&path) {
                    Ok(snapshot) => out.push(project(snapshot)),
                    Err(error) if error.code == FsErrorCode::JournalCorrupt => damaged = Some(error),
                    Err(error) => return Err(error),
                }
            }
        }
        Ok((out, damaged))
    }

    /// The newest kept record of `rel` with that content, and the folders above it.
    fn version_node(&self, rel: &Path, digest: &str) -> FsResult<Option<(Node, Tree)>> {
        let (found, damaged) = self.readable_snapshots(|snapshot| {
            snapshot.after.iter().chain(std::iter::once(&snapshot.before)).find_map(|tree| {
                let node = tree.get(rel).filter(|node| node.kind == NodeKind::File && node.blob.as_deref() == Some(digest))?;
                let folders = rel.ancestors().skip(1).filter_map(|p| tree.get(p).map(|n| (p.to_path_buf(), n.clone()))).collect();
                Some((snapshot.record.created_at_ms, node.clone(), folders))
            })
        })?;
        match (found.into_iter().flatten().max_by_key(|(at, ..)| *at), damaged) {
            (Some((_, node, folders)), _) => Ok(Some((node, folders))),
            (None, Some(error)) => Err(error),
            (None, None) => Ok(None),
        }
    }

    fn no_writer_on(&self, rel: &Path) -> FsResult<()> {
        if self.owners()?.iter().any(|s| in_scope(rel, &s.scope)) {
            return Err(FsError::new(FsErrorCode::LockBusy, "a turn is still editing this file"));
        }
        Ok(())
    }

    /// n10-G2b.6, G2b.7: one path back to its content before turn `id`.
    /// Only when the path is now exactly as that turn left it (else
    /// `ChangedSince`, nothing touched), and only from a snapshot that holds
    /// it (else `NoSnapshot`). The restore is itself a completed turn,
    /// `restore_id`, so its undo brings the turn's content back.
    pub fn restore_path(&self, id: &str, restore_id: &str, path: &Path, now_ms: i64) -> FsResult<PathRestore> {
        let rel = SafeRelPath::parse(path)?.as_path().to_path_buf();
        let _guard = self.guard(now_ms)?;
        self.require_no_pending()?;
        if !self.manifest(id)?.exists() {
            return Ok(PathRestore::NoSnapshot);
        }
        if self.manifest(restore_id)?.exists() {
            return Err(state_error("that restore turn already exists"));
        }
        let snapshot = self.read(id)?;
        let Some(after) = snapshot.after.as_ref().filter(|_| matches!(snapshot.record.status, TurnStatus::Complete | TurnStatus::Undone)) else {
            return Ok(PathRestore::NoSnapshot);
        };
        if is_internal_path(&rel) || !in_scope(&rel, &snapshot.record.scope) || is_volatile(&snapshot.volatile, &rel) {
            return Ok(PathRestore::NoSnapshot);
        }
        if [snapshot.before.get(&rel), after.get(&rel)].iter().flatten().any(|node| node.kind == NodeKind::Directory) {
            return Err(FsError::new(FsErrorCode::WrongKind, "restore one file at a time").with_path(&rel));
        }
        self.no_writer_on(&rel)?;
        let current = self.kept_node(&rel)?;
        if current.as_ref() != after.get(&rel) {
            return Ok(PathRestore::ChangedSince);
        }
        let node = snapshot.before.get(&rel).cloned();
        // Removing the new name of a move alone would lose the file. Only a
        // recorded creation can be undone by removing just this one name.
        if node.is_none() && current.is_some()
            && !snapshot.record.changes.iter().any(|change| change.path == rel && change.kind == "created" && change.from_path.is_none())
        {
            return Ok(PathRestore::NoSnapshot);
        }
        self.put_back(rel, current, node.as_ref(), &snapshot.before, restore_id, now_ms)
    }

    fn put_back(&self, rel: PathBuf, current: Option<Node>, node: Option<&Node>, folders: &Tree, restore_id: &str, now_ms: i64) -> FsResult<PathRestore> {
        // The file and the folders it needs that are gone now.
        let mut source = Tree::new();
        let mut target = Tree::new();
        let mut paths = BTreeSet::new();
        if let Some(node) = &current {
            source.insert(rel.clone(), node.clone());
        }
        if let Some(node) = node {
            target.insert(rel.clone(), node.clone());
            for parent in rel.ancestors().skip(1).filter(|p| !p.as_os_str().is_empty()) {
                match self.current_node(parent)? {
                    Some(node) if node.kind == NodeKind::Directory => break,
                    // A file or a link took the folder's place: nothing is written through it.
                    Some(_) => return Ok(PathRestore::ChangedSince),
                    None => {
                        let folder = folders.get(parent).cloned().ok_or_else(|| corrupt("restore parent folder is not in the snapshot"))?;
                        target.insert(parent.to_path_buf(), folder);
                        paths.insert(parent.to_path_buf());
                    }
                }
            }
        }
        paths.insert(rel.clone());
        self.verify_tree_blobs(&target, &paths)?;
        let record = TurnRecord {
            id: restore_id.into(),
            status: TurnStatus::Active,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
            owner_pid: std::process::id(),
            changes: diff(&source, &target, &Volatile::new()),
            scope: vec![rel],
            outside_changes: Vec::new(),
            undone_selection: BTreeSet::new(),
            kept: Vec::new(),
            changed_meanwhile: Vec::new(),
        };
        self.save(&Snapshot {
            record,
            owner_start: crate::process_start::own_fingerprint(),
            before: source.clone(),
            after: Some(target.clone()),
            rekeyed_from: None,
            volatile: Volatile::new(),
            ignored: Volatile::new(),
            shared: false,
            outside_before: Stamps::new(),
            outside_unwatched: false,
        })?;
        let intent = RestoreIntent {
            existing_stages: BTreeSet::new(), selection: BTreeSet::new(), id: restore_id.into(),
            source, target, paths, status: TurnStatus::Complete, at_ms: now_ms, volatile: Volatile::new(),
        };
        let intent = self.persist_restore(intent)?;
        self.event("restore-path:intent-durable");
        self.apply_intent(&intent).map(PathRestore::Restored).map_err(|error| {
            // The person is told it failed: what changed nothing is not finished later.
            if let Err(kept) = self.forget_untouched(&intent) {
                return FsError::new(error.code, format!("{error}; its journal stays: {kept}"));
            }
            error
        })
    }

    /// Drops the journal and the turn of a failed restore that left every path as it was.
    fn forget_untouched(&self, intent: &RestoreIntent) -> FsResult<()> {
        self.cleanup_restore_stages(intent)?;
        for path in &intent.paths {
            if self.current_node(path)?.as_ref() != intent.source.get(path) {
                return Ok(());
            }
        }
        atomic::remove_file_idempotent(&self.state.join("restore.json"))?;
        atomic::sync_dir(&self.state)?;
        atomic::remove_file_idempotent(&self.manifest(&intent.id)?)?;
        atomic::sync_dir(&self.state.join("turns"))
    }
}
