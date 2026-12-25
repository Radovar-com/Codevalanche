//! What a confirmed reset still has to delete, written down before the first
//! deletion, so that no stop in between leaves half a reset.
//!
//! The journal's move is the point of no return. Until it, a stopped reset has
//! deleted nothing and the next start forgets it. After it, the next start ends
//! the reset before the app opens anything: also what no program can delete
//! while the app runs, and what the app wrote again while it closed.
use super::{
    absolute_lexical, confirmed, fingerprint_metadata, is_reparse_or_symlink, is_within,
    normalize_comparable, removal, PathIdentity, ResetError, ResetTarget,
};
use codevalanche_fs_atomic::atomic::{move_entry_no_replace, replace_private_file};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

const RECORD: &str = ".safe-reset-pending.json";
/// Digest of the exact pending record whose journal has moved.
const MOVED: &str = ".safe-reset-journal-moved";
const PREFIX: &str = "codevalanche-reset-moved-v1:";
/// What the next start took out of the app's way, until it is deleted.
const ASIDE: &str = ".safe-reset-removing";

/// Which reset the Studio window has to follow in its own storage, where only
/// the page can delete. The page does it once per id, so the file may stay.
/// The id, then a line for each thing that could not be deleted.
const WINDOW_RECORD: &str = ".safe-reset-window";

/// The last reset that ended, as digits.
pub fn window_reset_id(state_root: &Path) -> Option<String> {
    let record = fs::read_to_string(state_root.join(WINDOW_RECORD)).ok()?;
    let id = record.lines().next()?.to_owned();
    let digits = (1..=40).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_digit());
    digits.then_some(id)
}

/// What the last reset could not delete even at the next start, by name.
pub fn window_reset_kept(state_root: &Path) -> Vec<String> {
    let record = fs::read_to_string(state_root.join(WINDOW_RECORD)).unwrap_or_default();
    record.lines().skip(1).map(str::to_owned).collect()
}

/// As the person finds it: inside the app's folder, or in full.
fn shown_name(state_root: &Path, target: &Path) -> String {
    let name = target.strip_prefix(state_root).unwrap_or(target);
    name.to_string_lossy().replace(['\n', '\r'], " ")
}

fn now() -> u128 {
    std::time::UNIX_EPOCH
        .elapsed()
        .map_or(0, |time| time.as_nanos())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pending {
    schema_version: u8,
    /// The profile it was written for: a copy of the folder is another one.
    state_root: PathBuf,
    /// The plan leaves the journal where it is: its presence says nothing.
    journal_stays: bool,
    targets: Vec<PendingTarget>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PendingTarget {
    path: PathBuf,
    kind: String,
    /// Of a folder. Records up to 1.1.90.8 have none, and name only the path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    identity: Option<PathIdentity>,
    /// The reset deletes it itself, so what stands there later was made since.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    made_again: bool,
}

/// What a start did with an unfinished reset.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct FinishedReset {
    pub removed: usize,
    /// Still in place: held by another program, or no longer what was confirmed.
    pub kept: usize,
}

/// Writes the record. While the returned file is open, a second start of the
/// app leaves the reset alone (`being_applied`).
pub(super) fn write(
    state_root: &Path,
    targets: &[ResetTarget],
    journal_stays: bool,
) -> Result<(fs::File, String), ResetError> {
    let refused = |detail: String| ResetError::new("reset_record_unavailable", detail);
    let described = targets.iter().map(|target| {
        Ok(PendingTarget {
            path: target.path.clone(),
            kind: target.kind.clone(),
            identity: confirmed::of(target)?,
            made_again: !target.at_next_start,
        })
    });
    let record = Pending {
        schema_version: 1,
        state_root: state_root.to_path_buf(),
        journal_stays,
        targets: described
            .collect::<io::Result<_>>()
            .map_err(|error| refused(error.to_string()))?,
    };
    let bytes = serde_json::to_vec(&record).map_err(|error| refused(error.to_string()))?;
    let path = state_root.join(RECORD);
    clear_move(state_root).map_err(|error| refused(error.to_string()))?;
    replace_private_file(&path, &bytes).map_err(|error| refused(error.to_string()))?;
    let file = fs::File::open(&path).map_err(|error| refused(error.to_string()))?;
    #[cfg(not(windows))]
    file.lock().map_err(|error| refused(error.to_string()))?;
    Ok((file, super::hex_sha256(&bytes)))
}

fn move_digest(root: &Path) -> io::Result<Option<String>> {
    let path = root.join(MOVED);
    let meta = match fs::symlink_metadata(&path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    let invalid = || io::Error::other("invalid reset witness");
    if !meta.is_file() || is_reparse_or_symlink(&meta) || meta.len() != PREFIX.len() as u64 + 64 {
        return Err(invalid());
    }
    let value = fs::read_to_string(path)?;
    let digest = value.strip_prefix(PREFIX).ok_or_else(invalid)?;
    if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    Ok(Some(digest.to_owned()))
}

fn clear_move(root: &Path) -> io::Result<()> {
    if move_digest(root)?.is_some() {
        fs::remove_file(root.join(MOVED))?;
    }
    Ok(())
}

/// Keep the original record locked and its modification time unchanged.
/// If publication fails, the moved directory itself still proves the move.
pub(super) fn finish_move(root: &Path, digest: &str) -> Result<(), String> {
    let proof = format!("{PREFIX}{digest}");
    replace_private_file(&root.join(MOVED), proof.as_bytes()).map_err(|e| e.to_string())?;
    fs::remove_dir_all(root.join(removal::REMOVING)).map_err(|e| e.to_string())
}

fn moved(root: &Path, journal: &Path, pending: &Pending, bytes: &[u8]) -> bool {
    let Some(original) = pending
        .targets
        .iter()
        .find(|t| t.path == journal && t.kind == "directory" && t.made_again)
        .and_then(|t| t.identity.as_ref())
    else {
        return false;
    };
    if super::capture_path_identity(journal).is_err() || !removal::closing_residue(journal) {
        return false;
    }
    // A conflicting or unreadable witness cannot prove this particular reset.
    match move_digest(root) {
        Ok(Some(hash)) => return hash == super::hex_sha256(bytes),
        Err(_) => return false,
        Ok(None) => {}
    }
    // A stop between the rename and the publication leaves the same
    // physical folder at its temporary name. Path alone is never proof.
    let mut expected = original.clone();
    expected.real_path = root.join(removal::REMOVING);
    super::capture_path_identity(&expected.real_path)
        .is_ok_and(|found| super::identities_equal(&expected, &found))
}

/// Whether the program that deletes still works through the record. On Windows
/// the app itself lets no second start get this far.
fn being_applied(record: &Path) -> bool {
    #[cfg(not(windows))]
    return fs::File::open(record)
        .is_ok_and(|file| matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock)));
    #[cfg(windows)]
    {
        let _ = record;
        false
    }
}

/// The reset was refused with everything in place.
pub(super) fn withdraw(state_root: &Path) {
    let _ = clear_move(state_root);
    let _ = fs::remove_file(state_root.join(RECORD));
}

/// Ends a reset that a previous run of the app confirmed. Call it before
/// anything opens the profile, and only in the one app that owns it. `None`
/// when there was nothing to end.
pub fn finish_at_start(state_root: &Path) -> Option<FinishedReset> {
    let state_root = absolute_lexical(state_root, "invalid_state_root").ok()?;
    let record = state_root.join(RECORD);
    let bytes = fs::read(&record).ok()?;
    if being_applied(&record) {
        return None;
    }
    let journal = state_root.join(removal::JOURNAL);
    let pending = serde_json::from_slice::<Pending>(&bytes)
        .ok()
        .filter(|pending| {
            pending.schema_version == 1
                && normalize_comparable(&pending.state_root) == normalize_comparable(&state_root)
        });
    let Some(pending) = pending.filter(|pending| {
        pending.journal_stays
            || fs::symlink_metadata(&journal).is_err()
            || moved(&state_root, &journal, pending, &bytes)
    }) else {
        // Stopped before the point of no return, or agents worked again since.
        removal::put_anchor_back(&journal);
        withdraw(&state_root);
        return None;
    };
    let mut finished = FinishedReset::default();
    let mut window_record = now().to_string();
    let leftover = PendingTarget {
        path: state_root.join(removal::REMOVING),
        kind: "directory".into(),
        identity: None,
        made_again: true,
    };
    for (index, target) in pending.targets.iter().chain([&leftover]).enumerate() {
        match take_away(&state_root, target, index) {
            Ok(true) => finished.removed += 1,
            Ok(false) => {}
            Err(_) => {
                finished.kept += 1;
                window_record.push('\n');
                window_record.push_str(&shown_name(&state_root, &target.path));
            }
        }
    }
    let window = state_root.join(WINDOW_RECORD);
    if replace_private_file(&window, window_record.as_bytes()).is_err() {
        finished.kept += 1;
    }
    // One pass: later starts would find what the person made since.
    withdraw(&state_root);
    Some(finished)
}

/// Deletes what `finish_at_start` took away. It can be large: the app need not
/// wait for it, and a start that is stopped meanwhile leaves the rest to the next.
pub fn delete_taken_away(state_root: &Path) -> io::Result<()> {
    match fs::remove_dir_all(state_root.join(ASIDE)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Whether something was there. It leaves the app's sight in one step.
fn take_away(state_root: &Path, target: &PendingTarget, index: usize) -> io::Result<bool> {
    let metadata = match fs::symlink_metadata(&target.path) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        other => other?,
    };
    let kind = if metadata.is_dir() {
        "directory"
    } else {
        "file"
    };
    let path = absolute_lexical(&target.path, "invalid_target").map_err(io::Error::other)?;
    let inside = is_within(state_root, &path)
        && normalize_comparable(state_root) != normalize_comparable(&path);
    if is_reparse_or_symlink(&metadata)
        || kind != target.kind
        || !(inside || is_legacy_settings(&path))
    {
        return Err(io::Error::other("not what was confirmed"));
    }
    // Refuses a path that goes through a link.
    fingerprint_metadata(&path, &metadata).map_err(io::Error::other)?;
    if let Some(identity) = &target.identity {
        let record = fs::metadata(state_root.join(RECORD))?;
        if !confirmed::may_go(&path, identity, target.made_again, &record)? {
            return Err(io::Error::other("another folder took its place"));
        }
    }
    if !inside {
        // Another folder, maybe another disk: one small file.
        return removal::patiently(|| fs::remove_file(&path)).map(|()| true);
    }
    let aside = state_root.join(ASIDE);
    fs::create_dir_all(&aside)?;
    let aside = aside.join(format!("{}-{index}", now()));
    let moved = removal::patiently(|| move_entry_no_replace(&path, &aside));
    if moved.is_err() && kind == "directory" {
        // One file that another program keeps open holds the whole folder back.
        let _ = take_what_is_free(&path, &aside);
    }
    moved.map(|()| true)
}

/// Moves what it can of a folder that cannot move as a whole. A link moves as
/// the link it is; what it leads to is never entered.
fn take_what_is_free(folder: &Path, aside: &Path) -> io::Result<()> {
    fs::create_dir_all(aside)?;
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let (from, to) = (entry.path(), aside.join(entry.file_name()));
        if move_entry_no_replace(&from, &to).is_err()
            && fs::symlink_metadata(&from)
                .is_ok_and(|found| found.is_dir() && !is_reparse_or_symlink(&found))
        {
            let _ = take_what_is_free(&from, &to);
        }
    }
    Ok(())
}

fn is_legacy_settings(path: &Path) -> bool {
    let named = |path: Option<&Path>, expected: &str| {
        path.and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case(expected))
    };
    named(Some(path), "settings.json") && named(path.parent(), "CodevalancheDesktop")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_that_cannot_leave_whole_gives_up_what_is_free() {
        let root = std::env::temp_dir().join(format!("safe-reset-free-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let (folder, aside) = (root.join("folder"), root.join("aside/0-1"));
        fs::create_dir_all(folder.join("inner")).unwrap();
        // As a folder already there, it cannot move and is entered.
        fs::create_dir_all(aside.join("inner")).unwrap();
        for name in ["one.jsonl", "inner/two.jsonl"] {
            fs::write(folder.join(name), "old").unwrap();
        }
        #[cfg(unix)]
        {
            fs::create_dir(root.join("mine")).unwrap();
            fs::write(root.join("mine/main.rs"), "mine").unwrap();
            std::os::unix::fs::symlink(root.join("mine"), folder.join("link")).unwrap();
            fs::create_dir(aside.join("link")).unwrap();
        }
        take_what_is_free(&folder, &aside).unwrap();
        for name in ["one.jsonl", "inner/two.jsonl"] {
            assert!(!folder.join(name).exists() && aside.join(name).exists());
        }
        #[cfg(unix)]
        assert!(root.join("mine/main.rs").exists());
        fs::remove_dir_all(root).unwrap();
    }
}
