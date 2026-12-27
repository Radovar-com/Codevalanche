//! The paths a turn leaves out of Undo. The names stay on disk exactly as they were read. Where
//! letter case does not tell two names apart, `Notes` that comes back as `notes` is still left out.
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct Volatile {
    names: BTreeSet<PathBuf>,
    #[serde(skip)]
    index: OnceLock<BTreeSet<PathBuf>>,
}

/// Windows; a test may ask for the same comparison elsewhere.
fn case_is_ignored() -> bool {
    #[cfg(test)]
    if CASE_IS_IGNORED.with(std::cell::Cell::get) {
        return true;
    }
    cfg!(windows)
}
#[cfg(test)]
thread_local! {
    static CASE_IS_IGNORED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// One name for every spelling the volume takes as the same. Only pairs of one UTF-16 unit that
/// turn into each other both ways: `ß` and `SS`, or `ς` and `Σ`, are different files.
pub(crate) fn key(path: &Path) -> PathBuf {
    fn fold(letter: char) -> char {
        let mut upper = letter.to_uppercase();
        match (upper.next(), upper.next()) {
            (Some(one), None)
                if letter.len_utf16() == 1 && one.len_utf16() == 1 && one.to_lowercase().eq([letter]) => one,
            _ => letter,
        }
    }
    // A name that is not text has no other spelling here; it must not become another one's.
    path.to_str().map_or_else(|| path.to_path_buf(), |text| text.chars().map(fold).collect::<String>().into())
}

impl Volatile {
    pub(crate) fn new() -> Self {
        Self::default()
    }
    /// Whether `path` or a folder above it is left out.
    pub(crate) fn covers(&self, path: &Path) -> bool {
        if self.names.is_empty() {
            return false;
        }
        if path.ancestors().any(|above| self.names.contains(above)) {
            return true;
        }
        case_is_ignored() && {
            let index = self.index.get_or_init(|| self.names.iter().map(|name| key(name)).collect());
            key(path).ancestors().any(|above| index.contains(above))
        }
    }
    pub(crate) fn insert(&mut self, path: PathBuf) {
        self.index.take();
        self.names.insert(path);
    }
    pub(crate) fn extend(&mut self, paths: impl IntoIterator<Item = PathBuf>) {
        self.index.take();
        self.names.extend(paths);
    }
}
impl std::ops::Deref for Volatile {
    type Target = BTreeSet<PathBuf>;
    fn deref(&self) -> &Self::Target {
        &self.names
    }
}
impl IntoIterator for Volatile {
    type Item = PathBuf;
    type IntoIter = std::collections::btree_set::IntoIter<PathBuf>;
    fn into_iter(self) -> Self::IntoIter {
        self.names.into_iter()
    }
}

#[cfg(test)]
#[path = "turn_volatile_tests.rs"]
mod tests;
