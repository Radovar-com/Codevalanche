//! What the retention and the turns under way need of a kept turn: its header and the copies it
//! names. Each turn that begins reads every kept one, and building both trees of a project of
//! 20,000 files took over 100 ms for each, up to 20 of them, while the person waited.
//!
//! Every field is still read as its own type, so a damaged manifest is refused as before; only
//! the trees are not built.
use super::*;
use serde::de::{Deserializer, Error, MapAccess, Visitor};
use std::fmt;
use std::sync::{atomic::{AtomicUsize, Ordering}, Mutex};

/// Manifests read at once: one of a large project takes 10 to 20 MB while it is read.
const READERS: usize = 4;

/// The copies named by a tree, without those of the app's own folders (`read_snapshot`).
struct Copies(Vec<String>);
/// Whether a path is one of the app's own, without keeping it.
struct Internal(bool);

impl<'de> Deserialize<'de> for Internal {
    fn deserialize<D: Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        struct Name;
        impl Visitor<'_> for Name {
            type Value = Internal;
            fn expecting(&self, out: &mut fmt::Formatter) -> fmt::Result {
                out.write_str("a path")
            }
            fn visit_str<E: Error>(self, path: &str) -> Result<Internal, E> {
                Ok(Internal(is_internal_path(Path::new(path))))
            }
        }
        from.deserialize_str(Name)
    }
}
impl<'de> Deserialize<'de> for Copies {
    fn deserialize<D: Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        struct Nodes;
        impl<'de> Visitor<'de> for Nodes {
            type Value = Copies;
            fn expecting(&self, out: &mut fmt::Formatter) -> fmt::Result {
                out.write_str("a tree")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut tree: A) -> Result<Copies, A::Error> {
                let mut copies = Vec::new();
                while let Some((path, node)) = tree.next_entry::<Internal, Node>()? {
                    if !path.0 {
                        copies.extend(node.blob);
                    }
                }
                Ok(Copies(copies))
            }
        }
        from.deserialize_map(Nodes)
    }
}

/// `Snapshot`, field by field.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Skimmed {
    record: TurnRecord,
    #[serde(default, rename = "ownerStart")]
    _owner_start: Option<String>,
    before: Copies,
    after: Option<Copies>,
    #[serde(default, rename = "rekeyedFrom")]
    _rekeyed_from: Option<String>,
    #[serde(default, rename = "volatile")]
    _volatile: Volatile,
    #[serde(default, rename = "shared")]
    _shared: bool,
    #[serde(default, rename = "outsideBefore")]
    _outside_before: Stamps,
    #[serde(default, rename = "outsideUnwatched")]
    _outside_unwatched: bool,
}

impl TurnStore {
    fn skim(&self, path: &Path) -> FsResult<RetentionEntry> {
        let turn: Skimmed = read_json(path, &self.limits)?;
        if self.manifest(&turn.record.id)?.as_os_str() != path.as_os_str() {
            return Err(corrupt("turn manifest identity mismatch"));
        }
        let has_after = turn.after.is_some();
        let mut blobs = turn.before.0;
        blobs.extend(turn.after.into_iter().flat_map(|copies| copies.0));
        blobs.sort_unstable();
        blobs.dedup();
        blobs.shrink_to_fit();
        Ok(RetentionEntry { record: turn.record.into(), has_after, blobs })
    }

    /// Every kept turn, in no order; the error of one that cannot be read refuses them all.
    pub(super) fn skim_all(&self) -> FsResult<Vec<RetentionEntry>> {
        let mut paths = Vec::new();
        for entry in fs::read_dir(self.state.join("turns")).map_err(io_error)? {
            let path = entry.map_err(io_error)?.path();
            if path.extension().and_then(|x| x.to_str()) == Some("json") {
                paths.push(path);
            }
        }
        let next = AtomicUsize::new(0);
        let read = Mutex::new(Vec::with_capacity(paths.len()));
        let work = || {
            while let Some(path) = paths.get(next.fetch_add(1, Ordering::Relaxed)) {
                let turn = self.skim(path);
                read.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(turn);
            }
        };
        std::thread::scope(|threads| {
            for _ in 1..READERS.min(paths.len()) {
                // A thread that cannot start leaves its turns to the others.
                let _ = std::thread::Builder::new().name("turn-history".into()).spawn_scoped(threads, work);
            }
            work();
        });
        read.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner()).into_iter().collect()
    }
}

#[cfg(test)]
#[path = "turn_skim_tests.rs"]
mod tests;
