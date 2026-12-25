//! The turns of a place (a path) belong to the folder that stood there when they were captured. When
//! another folder comes to the same place (a project moved into the place of another one), an Undo or a
//! turn cut off in the first folder must never go on over the files of the second.
//!
//! `folder.txt` in the turn state names its folder. Any other folder at that place gets a state of its
//! own beside it, so nothing is moved: the first folder, put back, finds its turns and ends its Undo.
use super::*;

const FOLDER: &str = "folder.txt";

/// The turn state of `place` for the folder that is there now. A state from an older version names no
/// folder and is taken by the first one that opens it; [`set_unfinished_aside`] runs before that where
/// the folder is known to have come from elsewhere.
pub(super) fn state_of(place: PathBuf, folder: &str, limits: &FsLimits) -> FsResult<PathBuf> {
    match named(&place)? {
        Some(owner) if owner == folder => Ok(place),
        Some(_) => Ok(beside(&place, folder)),
        None => {
            let options = AtomicWriteOptions { create_parents: true, ..AtomicWriteOptions::durable() };
            atomic::write_atomic(&place.join(FOLDER), folder.as_bytes(), &options, limits)?;
            Ok(place)
        }
    }
}

fn beside(place: &Path, folder: &str) -> PathBuf {
    place.with_extension(format!("folder-{}", &hash_bytes(folder.as_bytes())[..16]))
}

/// The folder a state belongs to. One whose name cannot be understood belongs to no folder that asks.
pub(super) fn named(state: &Path) -> FsResult<Option<String>> {
    match fs::read(state.join(FOLDER)) {
        Ok(name) => Ok(Some(String::from_utf8_lossy(&name).into_owned())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_error(error)),
    }
}

/// Whether something in this state would still be finished over the files of its place.
pub(super) fn unfinished(state: &Path) -> FsResult<bool> {
    for pending in ["restore.json", "rekey.json", "handoff.json"] {
        if state.join(pending).try_exists().map_err(io_error)? {
            return Ok(true);
        }
    }
    let store = TurnStore::state_only(state)?;
    let files = fs::read_dir(state.join("turns")).map_err(io_error)?;
    // What cannot be read cannot be finished either.
    let open = files.flatten().filter_map(|file| store.read_snapshot(&file.path()).ok())
        .any(|turn| turn.record.status == TurnStatus::Active);
    Ok(open)
}
