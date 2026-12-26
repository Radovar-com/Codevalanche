//! A copy read back once needs no second reading while the same turn begins or ends.
//!
//! A capture reads every file twice, to see what changes meanwhile. The copy a file points to
//! is ours and nobody writes it: read whole at the first reading, at the second it is enough
//! that it is still there with its size. In a project of 20,000 files the copies were read
//! three times for each turn that began and three for each that ended.
use super::*;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Default)]
pub(super) struct Checked(Option<Arc<Mutex<BTreeSet<String>>>>);

impl Checked {
    fn set(&self) -> Option<std::sync::MutexGuard<'_, BTreeSet<String>>> {
        self.0.as_ref().map(|set| set.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
    }
    pub(super) fn has(&self, digest: &str) -> bool {
        self.set().is_some_and(|set| set.contains(digest))
    }
    fn add(&self, digest: &str) {
        if let Some(mut set) = self.set() {
            set.insert(digest.to_owned());
        }
    }
}

impl BlobStore {
    /// The same store, which remembers the copies it has read back. For one turn that begins or
    /// ends, under the folder's lock: never kept for the next one, which reads them again.
    pub(crate) fn remembering(&self) -> Self {
        Self { root: self.root.clone(), checked: Checked(Some(Arc::default())) }
    }

    /// Whether `target` holds the copy of `size` bytes named `digest`. It is read whole unless
    /// this store already did; one written a moment ago was not read back yet.
    pub(super) fn holds(&self, digest: &str, size: u64, target: &Path, limits: &FsLimits) -> FsResult<bool> {
        let found = match FileMeta::read(target) {
            Ok(meta) if meta.kind.is_regular_file() => meta,
            _ => return Ok(false),
        };
        if found.size == size && self.checked.has(digest) {
            return Ok(true);
        }
        limits.check_file_bytes(found.size)?;
        let mut copy = fs::File::open(target)
            .map_err(|error| FsError::from_io(&error, Some(target), "could not open file for hashing"))?;
        let actual = stream_hashed(&mut copy, None, limits, target)?;
        if actual != digest {
            return Err(corruption(digest, &actual, target));
        }
        self.checked.add(digest);
        Ok(true)
    }

    /// `prune`; without `check` the copies kept are not read again, because what comes next
    /// under the same lock reads those it uses.
    pub(crate) fn prune_checking(&self, keep: &BTreeSet<String>, limits: &FsLimits, check: bool) -> FsResult<PruneReport> {
        let mut entries: Vec<(PathBuf, Option<String>, u64)> = Vec::new();
        let mut visited: usize = 0;
        for (dir, shard) in self.shard_dirs()? {
            visited += 1;
            for entry in read_dir_entries(&dir)? {
                visited += 1;
                if visited > limits.max_walk_entries {
                    return Err(FsError::limit_exceeded(format!(
                        "blob store holds more than {} entries; raise maxWalkEntries to prune it",
                        limits.max_walk_entries
                    )));
                }
                let Ok(meta) = entry.metadata() else {
                    continue; // vanished under us; there is nothing to collect
                };
                // Directories inside a shard are none of the store's business:
                // it only ever created files there.
                if !meta.is_file() {
                    continue;
                }
                let digest =
                    entry.file_name().to_str().and_then(|name| shard_member_digest(&shard, name));
                entries.push((entry.path(), digest, meta.len()));
            }
        }

        let mut report = PruneReport { removed: 0, freed_bytes: 0, kept: 0, corrupt: Vec::new() };
        for (path, digest, size) in entries {
            if let Some(digest) = digest.as_ref().filter(|digest| keep.contains(*digest)) {
                if !check || self.checked.has(digest) {
                    report.kept += 1;
                    continue;
                }
                match self.verify(digest, limits) {
                    Ok(true) => {
                        report.kept += 1;
                        continue;
                    }
                    Ok(false) => report.corrupt.push(digest.clone()),
                    // Already gone: another prune, or the same one re-run.
                    Err(error) if error.code == FsErrorCode::NotFound => continue,
                    // Too large to hash under this envelope, or unreadable now.
                    // Not grounds for deleting somebody's only copy of their old
                    // file, nor for refusing the save that asked for this prune.
                    Err(_) => {
                        report.kept += 1;
                        continue;
                    }
                }
            }
            if let Ok(true) = remove_file_idempotent(&path) {
                report.removed += 1;
                report.freed_bytes = report.freed_bytes.saturating_add(size);
            }
        }
        Ok(report)
    }
}
