//! Read-only view of what a completed turn changed, with each side's content
//! taken from the turn's own snapshot (its blob store), never from the live
//! workspace. The native run diff reader is built on this.
use super::*;

const MISSING_AFTER: &str = "completed turn has no after snapshot";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TurnEntryKind {
    File,
    Directory,
    Symlink,
}
/// Which version of a path [`TurnContents::export`] writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageSide {
    Before,
    After,
}
/// One side of a changed entry. `bytes` is `None` for a directory, or for a
/// file larger than the caller's bound (named, never read).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnEntrySide {
    pub kind: TurnEntryKind,
    pub bytes: Option<Vec<u8>>,
    pub executable: bool,
    pub target: Option<PathBuf>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnChangeContents {
    pub change: TurnChange,
    pub before: Option<TurnEntrySide>,
    pub after: Option<TurnEntrySide>,
}

/// A manifest captured once. Writers do not wait while the caller renders
/// diffs. Blob reads still verify their digest. If retention retires a blob
/// during a read, the caller must discard the result as unavailable.
pub struct TurnContents<'a> {
    store: &'a TurnStore,
    snapshot: Snapshot,
    bounded: FsLimits,
}

impl TurnStore {
    pub fn open_contents(&self, id: &str, max_side_bytes: u64) -> FsResult<TurnContents<'_>> {
        let _guard = self.guard(clock_ms())?;
        self.contents_locked(id, max_side_bytes)
    }

    fn contents_locked(&self, id: &str, max_side_bytes: u64) -> FsResult<TurnContents<'_>> {
        let snapshot = self.read(id)?;
        // A resumed writer can still have an earlier after-image. Check
        // status first, then distinguish a completed turn with no final image.
        if snapshot.record.status != TurnStatus::Complete {
            return Err(state_error("only completed turns have change contents"));
        }
        if snapshot.after.is_none() {
            return Err(state_error(MISSING_AFTER));
        }
        let bounded = FsLimits { max_file_bytes: max_side_bytes, ..self.limits };
        Ok(TurnContents { store: self, snapshot, bounded })
    }

    /// The original eager API retains its lock through the full collection.
    pub fn change_contents(
        &self,
        id: &str,
        max_side_bytes: u64,
    ) -> FsResult<Vec<TurnChangeContents>> {
        let _guard = self.guard(clock_ms())?;
        self.contents_locked(id, max_side_bytes)?.entries().collect()
    }
}

impl TurnContents<'_> {
    /// Check the final image without capturing new blobs. Include unchanged
    /// inputs selected by the caller, since they too can change after a run.
    pub fn matches_workspace(
        &self,
        record: &TurnRecord,
        include: impl Fn(&Path) -> bool,
    ) -> Option<(bool, Option<i64>)> {
        let image = &self.snapshot;
        if record != &image.record || image.shared || !image.volatile.is_empty() {
            return None;
        }
        let after = image.after.as_ref()?;
        let mut paths = BTreeSet::new();
        for change in &record.changes {
            paths.insert(&change.path);
            paths.extend(change.from_path.iter());
        }
        for path in after.keys().filter(|path| include(path)) {
            paths.insert(path);
            if paths.len() > self.bounded.max_transaction_ops {
                return None;
            }
        }
        let fs = &self.store.filesystem;
        let mut latest = None;
        let mut remaining = self.bounded.max_file_bytes;
        for path in paths {
            SafeRelPath::parse(path).ok()?;
            let stat = || {
                fs.metadata(path).ok().map(|m| m.as_ref().map(crate::capability::file_meta))
            };
            let live = stat()?;
            let Some(saved) = after.get(path) else {
                if live.is_some() {
                    return Some((false, None));
                }
                continue;
            };
            let Some(meta) = live else { return Some((false, None)) };
            if saved.kind == NodeKind::Directory && meta.kind == FileKind::Directory {
                continue;
            }
            if saved.kind != NodeKind::File || meta.kind != FileKind::File
                || meta.read_only != saved.read_only || meta.executable != saved.executable {
                return Some((false, None));
            }
            remaining = remaining.checked_sub(meta.size)?;
            latest = latest.max(Some(meta.modified_ms?));
            if &fs.hash_file(path, &self.bounded).ok()? != saved.blob.as_ref()? || stat()? != Some(meta) {
                return Some((false, None));
            }
        }
        Some((true, latest))
    }

    /// Write one image of the project into the new folder `dest`, never into
    /// the workspace. `side` picks the turn's before or after version of each
    /// path, or leaves it out. A link or an image over the limits is refused.
    pub fn export(
        &self,
        dest: &Path,
        max_files: usize,
        max_bytes: u64,
        side: impl Fn(&Path) -> Option<ImageSide>,
    ) -> FsResult<()> {
        if self.snapshot.shared || !self.snapshot.volatile.is_empty() {
            return Err(state_error("the turn has no complete image"));
        }
        let after = self.snapshot.after.as_ref().ok_or_else(|| state_error(MISSING_AFTER))?;
        let before = &self.snapshot.before;
        fs::create_dir(dest)
            .map_err(|e| FsError::from_io(&e, Some(dest), "cannot create the image folder"))?;
        let (mut files, mut bytes) = (0usize, 0u64);
        let paths: BTreeSet<&PathBuf> = before.keys().chain(after.keys()).collect();
        for path in paths {
            let node = match side(path) {
                Some(ImageSide::Before) => before.get(path),
                Some(ImageSide::After) => after.get(path),
                None => None,
            };
            let Some(node) = node else { continue };
            SafeRelPath::parse(path)?;
            let target = dest.join(path);
            if node.kind == NodeKind::Directory {
                fs::create_dir_all(&target).map_err(io_error)?;
                continue;
            }
            let (NodeKind::File, Some(digest)) = (node.kind, &node.blob) else {
                return Err(state_error("the image has a link").with_path(path));
            };
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(io_error)?;
            }
            files += 1;
            if files > max_files {
                return Err(FsError::limit_exceeded("the image has too many files"));
            }
            let mut file = atomic::create_new_handle(&target).map_err(io_error)?;
            self.store.blobs.copy_verified_to(digest, &mut file, &self.bounded)?;
            bytes = bytes.saturating_add(file.metadata().map_err(io_error)?.len());
            if bytes > max_bytes {
                return Err(FsError::limit_exceeded("the image is too large"));
            }
        }
        Ok(())
    }

    /// Each yielded change owns only its own sides. The iterator retains
    /// the manifest but no file contents from previous changes.
    pub fn entries(&self) -> impl Iterator<Item = FsResult<TurnChangeContents>> + '_ {
        self.snapshot.record.changes.iter().map(|change| self.entry(change, true))
    }

    /// Undo needs ordering by portable paths before it can spend its text
    /// budget. No blob is opened until the caller selects a before side.
    pub fn descriptions(&self) -> FsResult<Vec<TurnChangeContents>> {
        self.snapshot.record.changes.iter().map(|change| self.entry(change, false)).collect()
    }

    pub fn before(&self, index: usize) -> FsResult<Option<TurnEntrySide>> {
        let change =
            self.snapshot.record.changes.get(index).ok_or_else(|| state_error("unknown change"))?;
        self.side(self.snapshot.before.get(change.from_path.as_ref().unwrap_or(&change.path)), true)
    }

    /// The digest of the file as the turn left it, whatever its size, with the kept copy verified.
    /// The project is never read: what is there now can be the person's.
    pub fn after_digest(&self, index: usize) -> FsResult<Option<&str>> {
        let change = self.snapshot.record.changes.get(index).ok_or_else(|| state_error("unknown change"))?;
        let after = self.snapshot.after.as_ref().ok_or_else(|| state_error(MISSING_AFTER))?;
        let Some(node) = after.get(&change.path) else { return Ok(None) };
        let (NodeKind::File, Some(digest)) = (node.kind, node.blob.as_deref()) else {
            return Err(state_error("turn entry is not a file"));
        };
        if !self.store.blobs.verify(digest, &self.store.limits)? {
            return Err(corrupt("turn snapshot blob failed verification"));
        }
        Ok(Some(digest))
    }

    pub fn after(&self, index: usize) -> FsResult<Option<TurnEntrySide>> {
        let change =
            self.snapshot.record.changes.get(index).ok_or_else(|| state_error("unknown change"))?;
        let after = self.snapshot.after.as_ref().ok_or_else(|| state_error(MISSING_AFTER))?;
        self.side(after.get(&change.path), true)
    }

    fn entry(&self, change: &TurnChange, load: bool) -> FsResult<TurnChangeContents> {
        let after = self
            .snapshot
            .after
            .as_ref()
            .ok_or_else(|| state_error(MISSING_AFTER))?;
        let from = change.from_path.as_ref().unwrap_or(&change.path);
        Ok(TurnChangeContents {
            change: change.clone(),
            before: self.side(self.snapshot.before.get(from), load)?,
            after: self.side(after.get(&change.path), load)?,
        })
    }

    fn side(&self, node: Option<&Node>, load: bool) -> FsResult<Option<TurnEntrySide>> {
        let Some(node) = node else { return Ok(None) };
        let kind = match node.kind {
            NodeKind::File => TurnEntryKind::File,
            NodeKind::Directory => TurnEntryKind::Directory,
            NodeKind::Symlink => TurnEntryKind::Symlink,
        };
        let bytes = match (&node.blob, kind) {
            (Some(digest), TurnEntryKind::File) if load => {
                match self.store.blobs.get_bytes(digest, &self.bounded) {
                    Ok(bytes) => Some(bytes),
                    Err(error) if error.code == FsErrorCode::LimitExceeded => None,
                    Err(error) => return Err(error),
                }
            }
            (None, TurnEntryKind::File) => {
                return Err(state_error("turn file entry has no content"))
            }
            _ => None,
        };
        Ok(Some(TurnEntrySide {
            kind,
            bytes,
            executable: node.executable,
            target: node.target.clone(),
        }))
    }
}
