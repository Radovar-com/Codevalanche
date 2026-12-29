//! What one name of the folder holds now, and whether the folder spells it that way.
use super::{*, turn_tree::volatile::key};

/// What the folders asked about hold, each listed once.
pub(super) type Listings = BTreeMap<PathBuf, BTreeSet<std::ffi::OsString>>;

impl TurnStore {
    pub(super) fn current_node(&self, path: &Path) -> FsResult<Option<Node>> {
        Self::present(turn_tree::inspect_node(&self.filesystem, path, &self.limits))
    }
    /// `current_node` with a kept copy of the content, for a snapshot that will name it.
    pub(super) fn kept_node(&self, path: &Path) -> FsResult<Option<Node>> {
        Self::present(turn_tree::read_node(&self.filesystem, path, &self.blobs, &self.limits))
    }
    /// Re-adds baseline paths the new capture no longer sees (ignore rules
    /// changed); a path that is busy right now is excluded instead.
    pub(super) fn keep_baseline(
        &self, before: &Tree, ignored: &Volatile, after: &mut Tree, still_ignored: &Volatile, volatile: &mut Volatile,
    ) -> FsResult<()> {
        // Becoming visible is not evidence that the agent created a file.
        if !ignored.is_empty() {
            volatile.extend(capture::differing(before, after)
                .filter(|path| !before.contains_key(*path) && ignored.covers(path)).cloned());
        }
        let mut new_names = None;
        let mut listings = Listings::new();
        for path in before.keys() {
            if after.contains_key(path) || is_volatile(volatile, path) {
                continue;
            }
            match self.kept_node(path) {
                Ok(Some(node)) => {
                    // The same file under a name changed only in case is one file, not two.
                    let new_names = new_names.get_or_insert_with(|| {
                        after.keys().filter(|name| !before.contains_key(*name)).map(|name| (key(name), name.clone())).collect::<BTreeMap<_, _>>()
                    });
                    if let Some(other) = new_names.get(&key(path)) {
                        if !self.is_spelled(path, &mut listings)? {
                            after.remove(other);
                        }
                    }
                    after.insert(path.clone(), node);
                }
                Ok(None) => {}
                Err(error) if turn_tree::volatile_error(&error) => {
                    volatile.insert(path.clone());
                }
                Err(error) => return Err(error),
            }
        }
        // Moving a folder can reveal a child we never read. Keep that name
        // elsewhere unless the snapshot already accounts for it as a move.
        let mut missing = Volatile::new();
        missing.extend(ignored.iter()
            .filter(|path| !still_ignored.covers(path) && !after.contains_key(*path))
            .filter_map(|path| path.file_name().map(PathBuf::from)));
        if !missing.is_empty() {
            let uncertain = diff(before, after, volatile).into_iter()
                .filter(|change| change.kind == "created")
                .filter(|change| change.path.file_name().is_some_and(|name| missing.covers(Path::new(name))))
                .map(|change| change.path);
            volatile.extend(uncertain);
        }
        Ok(())
    }
    /// Names of `after` that are a file `before` and `after` already name, changed only in case. A
    /// turn kept by an older version holds both, and undoing one would take away the only file.
    pub(super) fn twins(&self, before: &Tree, after: &Tree) -> FsResult<BTreeSet<PathBuf>> {
        let mut twins = BTreeSet::new();
        let new_names: BTreeMap<_, _> = after.keys().filter(|name| !before.contains_key(*name)).map(|name| (key(name), name)).collect();
        if new_names.is_empty() {
            return Ok(twins);
        }
        let mut listings = Listings::new();
        for old in before.keys().filter(|name| after.contains_key(*name)) {
            let Some(new) = new_names.get(&key(old)) else { continue };
            // Two files where the folder holds both names; one where it answers to a name it does
            // not write.
            for name in [old, *new] {
                if self.filesystem.metadata(name)?.is_some() && !self.is_spelled(name, &mut listings)? {
                    twins.insert((*new).clone());
                }
            }
        }
        Ok(twins)
    }
    /// Whether every part of the name stands in its folder exactly as written.
    pub(super) fn is_spelled(&self, path: &Path, listings: &mut Listings) -> FsResult<bool> {
        // From the top: a renamed folder answers for everything in it without listing it.
        let parts: Vec<&Path> = path.ancestors().collect();
        for part in parts.into_iter().rev() {
            let Some(name) = part.file_name() else { continue };
            let folder = part.parent().unwrap_or(Path::new(""));
            if !listings.contains_key(folder) {
                listings.insert(folder.to_path_buf(), self.filesystem.names(folder)?.into_iter().collect());
            }
            if !listings.get(folder).is_some_and(|held| held.contains(name)) {
                return Ok(false);
            }
        }
        Ok(true)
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
}

#[cfg(test)]
#[path = "turn_nodes_tests.rs"]
mod tests;
