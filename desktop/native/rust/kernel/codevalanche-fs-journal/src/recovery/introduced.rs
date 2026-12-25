//! What an interrupted transaction could have written, so that recovery can tell
//! its bytes from a person's.
//!
//! The app can stay closed for days after a crash. A file edited meanwhile holds
//! bytes that are neither a pre-image nor anything the transaction staged, and
//! putting the pre-image over them would destroy the only copy of that edit.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::{apply_undo, replay, UndoEntry, COMMIT_STARTED_FILE_NAME, STAGING_DIR_NAME};
use crate::blobs::BlobStore;
use crate::capability::{file_meta, WorkspaceFs};
use crate::error::{FsError, FsResult};
use crate::limits::FsLimits;
use crate::meta::FileKind;
use crate::ops::TransactionId;

/// Last line of a marker that reached the disk whole. One without it was cut
/// before commit was allowed to change anything.
const COMPLETE: &str = "complete";

/// One path of the transaction.
#[derive(Debug, Serialize, Deserialize)]
struct Place {
    /// The first operation that changes it.
    op: usize,
    /// Every content it can hold because of the transaction, by digest: its own
    /// pre-image and what is written or moved there. What another path holds
    /// says nothing about this one, because people copy files.
    contents: BTreeSet<String>,
}

/// What commit may do, path by path.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub(crate) struct Places(BTreeMap<String, Place>);

fn key(path: &Path) -> String {
    let name = path.to_string_lossy();
    if cfg!(windows) {
        name.to_lowercase()
    } else {
        name.into_owned()
    }
}

impl Places {
    /// Operation `op` changes `path`, which may then hold `digest`.
    pub(crate) fn note(&mut self, op: usize, path: &Path, digest: Option<&str>) {
        let place =
            self.0.entry(key(path)).or_insert_with(|| Place { op, contents: BTreeSet::new() });
        place.contents.extend(digest.map(str::to_owned));
    }

    /// Operation `op` moves whatever is at `from` to `to`.
    pub(crate) fn note_move(&mut self, op: usize, from: &Path, to: &Path) {
        let carried = self.0.get(&key(from)).map(|place| place.contents.clone());
        for digest in carried.unwrap_or_default() {
            self.note(op, to, Some(&digest));
        }
    }

    /// The marker's whole text.
    pub(crate) fn marker_text(&self) -> serde_json::Result<String> {
        Ok(format!("{}\n{COMPLETE}\n", serde_json::to_string(self)?))
    }
}

/// What a marker says.
enum Introduced {
    Places(Places),
    /// Up to 1.1.90.8: the digests written anywhere, without their paths.
    Anywhere(BTreeSet<String>),
}

/// Whether commit was allowed to change anything. No for a transaction of a
/// version that wrote no marker, which `Applied` records alone tell of.
pub(super) fn commit_started(state_dir: &Path, id: &TransactionId) -> FsResult<bool> {
    Ok(introduced(state_dir, id)?.is_some())
}

fn introduced(state_dir: &Path, id: &TransactionId) -> FsResult<Option<Introduced>> {
    let marker = state_dir.join(STAGING_DIR_NAME).join(id.as_str()).join(COMMIT_STARTED_FILE_NAME);
    let text = match fs::read(&marker) {
        Ok(bytes) => String::from_utf8_lossy(&bytes).into_owned(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(FsError::from_io(&error, Some(&marker), "could not read the commit marker"))
        }
    };
    let Some(noted) = text.strip_suffix(&format!("\n{COMPLETE}\n")) else { return Ok(None) };
    Ok(Some(match serde_json::from_str(noted) {
        Ok(places) => Introduced::Places(places),
        Err(_) => Introduced::Anywhere(noted.lines().map(str::to_owned).collect()),
    }))
}

/// Applies one transaction's undo entries in the order given.
///
/// Stops at the first failure and reports it. Continuing would keep writing
/// pre-images into a tree whose earlier restore already failed, producing a
/// half-undone state that no verdict describes.
///
/// `reached` is the last operation that may have changed anything. A path that
/// only later ones change, and a file edited since the crash, stay as they
/// are, with the directories holding them; how many stayed is returned.
pub(super) fn roll_back(
    root: &Path,
    state_dir: &Path,
    id: &TransactionId,
    (undo, reached): (&[UndoEntry], usize),
    store: Option<&BlobStore>,
    limits: &FsLimits,
) -> FsResult<usize> {
    let introduced = introduced(state_dir, id)?;
    let filesystem = WorkspaceFs::open(root)?;
    let mut present: Vec<&Path> = Vec::new();
    let mut left = 0;
    for (index, entry) in undo.iter().enumerate() {
        // A directory that several operations would have made goes once, with
        // the first of them: until then it still holds what the others made.
        let absent_before = entry.prior.kind == FileKind::Absent;
        if absent_before && undo[index + 1..].iter().any(|earlier| earlier.path == entry.path) {
            continue;
        }
        // A custodied entry names itself what may be there.
        if let Some(introduced) =
            introduced.as_ref().filter(|_| entry.allowed_current_sha256.is_empty())
        {
            let target = replay::checked_path(root, &entry.path)?;
            let never_reached = matches!(introduced, Introduced::Places(places)
                if places.0.get(&key(&entry.path)).is_some_and(|place| place.op > reached));
            if never_reached
                || present.iter().any(|path| path.starts_with(&entry.path))
                || is_foreign(&filesystem, &target, entry, undo, introduced, limits)?
            {
                left += 1;
                if filesystem.metadata(&target)?.is_some() {
                    present.push(&entry.path);
                }
                continue;
            }
        }
        apply_undo(root, entry, store, limits)?;
    }
    Ok(left)
}

/// Whether the file at `target` holds bytes this transaction neither found
/// there nor could have written there.
fn is_foreign(
    filesystem: &WorkspaceFs,
    target: &Path,
    entry: &UndoEntry,
    undo: &[UndoEntry],
    introduced: &Introduced,
    limits: &FsLimits,
) -> FsResult<bool> {
    let Some(current) = filesystem.metadata(target)?.map(|metadata| file_meta(&metadata)) else {
        return Ok(false);
    };
    if current.kind != FileKind::File {
        return Ok(false);
    }
    // Too large for this transaction to have read or written.
    if limits.check_file_bytes(current.size).is_err() {
        return Ok(true);
    }
    let digest = filesystem.hash_file(target, limits)?;
    Ok(match introduced {
        Introduced::Places(places) => {
            !places.0.get(&key(&entry.path)).is_some_and(|place| place.contents.contains(&digest))
        }
        Introduced::Anywhere(digests) => {
            !digests.contains(&digest)
                && !undo.iter().any(|entry| entry.blob.as_deref() == Some(digest.as_str()))
        }
    })
}
