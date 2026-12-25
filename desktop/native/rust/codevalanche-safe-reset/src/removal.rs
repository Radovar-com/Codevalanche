//! Removes one confirmed target. The agents' journal goes together with its
//! signed anchor, which lies outside its folder: the next start refuses either
//! of them without the other, as it would a history someone deleted.
use super::{
    absolute_lexical, io_error_code, make_target, normalize_comparable, ResetError,
    ResetPathReport, ResetTarget, TargetCategory,
};
use codevalanche_agent_durable_writer::{FileLock, Journal};
use codevalanche_fs_atomic::atomic::{move_entry, move_entry_no_replace};
use std::{fs, io, path::Path, thread, time::Duration};

pub(super) const JOURNAL: &str = "agent-events-v2";
/// Beside the journal: its folder after the one move that takes it away.
pub(super) const REMOVING: &str = ".agent-events-v2.removing";
/// Inside the journal: its anchor, from just before that move.
const CARRIED_ANCHOR: &str = "reset-anchor.head.json";
/// Far beyond the longest a holder keeps the journal's append lock.
const ABANDONED_LOCK: Duration = Duration::from_secs(60 * 60);

/// Deletes a confirmed target. For the journal, success means it moved:
/// the caller records that fact before deleting the moved folder.
pub(super) fn remove_unchanged(state_root: &Path, target: &ResetTarget) -> Result<(), String> {
    let evidence = target.fingerprint.split("|evidence:").nth(1);
    let current = make_target(
        &target.path,
        target.category,
        target.workspace_id.clone(),
        evidence,
    )
    .map_err(|error| error.code().to_string())?;
    if current.fingerprint != target.fingerprint {
        return Err("target_changed_after_preview".into());
    }
    remove(state_root, target)
}

/// The error is the reason the report gives for this target.
fn remove(state_root: &Path, target: &ResetTarget) -> Result<(), String> {
    if target.kind != "directory" {
        return patiently(|| gone(fs::remove_file(&target.path))).map_err(failed);
    }
    let state_root = absolute_lexical(state_root, "invalid_state_root").map_err(refused)?;
    if normalize_comparable(&target.path) == normalize_comparable(&state_root.join(JOURNAL)) {
        return remove_journal(&target.path);
    }
    patiently(|| gone(fs::remove_dir_all(&target.path))).map_err(failed)
}

/// The journal goes first (after one that an earlier reset moved and left,
/// which stands where it moves to): it moves away in one step or not at all, so what
/// holds it stops the reset with everything in place. The projects' own records
/// go last.
pub(super) fn in_order(targets: &[ResetTarget]) -> Vec<&ResetTarget> {
    let mut ordered: Vec<_> = targets.iter().collect();
    ordered.sort_by_key(|target| match target.category {
        TargetCategory::ProjectMetadata => 3,
        _ if target.path.ends_with(REMOVING) => 0,
        _ if target.path.ends_with(JOURNAL) => 1,
        _ => 2,
    });
    ordered
}

/// One of the app's files that another program keeps open: found before the
/// first deletion, so that nothing is deleted. Only Windows refuses these.
#[cfg(windows)]
pub(super) fn held_file(targets: &[ResetTarget]) -> Option<ResetPathReport> {
    use super::path_report;
    use std::os::windows::fs::OpenOptionsExt;
    const DELETE: u32 = 0x0001_0000;
    targets
        .iter()
        .filter(|target| target.kind != "directory")
        .find_map(|target| {
            let opened = patiently(|| {
                gone(
                    fs::OpenOptions::new()
                        .access_mode(DELETE)
                        .open(&target.path)
                        .map(drop),
                )
            });
            opened
                .err()
                .map(|error| path_report(target.path.clone(), Some(target.category), failed(error)))
        })
}
#[cfg(not(windows))]
pub(super) fn held_file(_: &[ResetTarget]) -> Option<ResetPathReport> {
    None
}

/// What was to be deleted and is not there is as good as deleted.
fn gone(result: io::Result<()>) -> io::Result<()> {
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        other => other,
    }
}

/// The anchor moves into the folder, the folder moves away in one step, and
/// only then are files deleted. A move that fails puts the anchor back, so the
/// journal opens as before. A process that dies between the two moves leaves a
/// whole journal without its anchor: refused at the next start, and removed by
/// the next reset. One that dies while deleting leaves the moved folder, which
/// the next reset lists by itself.
fn remove_journal(folder: &Path) -> Result<(), String> {
    let removing = folder.with_file_name(REMOVING);
    let anchor = Journal::anchor_for_root(folder)
        .map_err(io::Error::other)
        .map_err(failed)?;
    let carried = folder.join(CARRIED_ANCHOR);
    let _append = append_lock(folder)?;
    if exists(&anchor).map_err(failed)? {
        // The checks every target passes: a plain file, reached through no link.
        make_target(&anchor, TargetCategory::ConversationState, None, None).map_err(refused)?;
        move_entry(&anchor, &carried).map_err(failed)?;
    }
    if let Err(error) = patiently(|| move_entry_no_replace(folder, &removing)) {
        let put_back = patiently(|| match exists(&carried)? {
            true => move_entry_no_replace(&carried, &anchor),
            false => Ok(()),
        });
        return Err(put_back.map_or_else(
            |_| "delete_failed:journal_anchor_not_put_back".to_string(),
            |()| failed(error),
        ));
    }
    Ok(())
}

/// Accept only closing residue. A new anchor, a carried anchor, an
/// active lease or any other evidence of another journal stops recovery.
pub(super) fn closing_residue(folder: &Path) -> bool {
    let Ok(anchor) = Journal::anchor_for_root(folder) else {
        return false;
    };
    if !matches!(exists(&anchor), Ok(false)) {
        return false;
    }
    let Ok(mut entries) = fs::read_dir(folder) else {
        return false;
    };
    entries.all(|entry| {
        let Ok(entry) = entry else { return false };
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            return false;
        };
        if super::is_reparse_or_symlink(&meta) {
            return false;
        }
        match entry.file_name().to_str() {
            Some("events.jsonl") => meta.is_file(),
            Some("worker-leases") => {
                meta.is_dir() && fs::read_dir(path).is_ok_and(|mut d| d.next().is_none())
            }
            _ => false,
        }
    })
}

/// After a stop between the two moves: the journal is whole again.
pub(super) fn put_anchor_back(folder: &Path) {
    let carried = folder.join(CARRIED_ANCHOR);
    let Ok(anchor) = Journal::anchor_for_root(folder) else {
        return;
    };
    if matches!((exists(&carried), exists(&anchor)), (Ok(true), Ok(false))) {
        let _ = patiently(|| move_entry_no_replace(&carried, &anchor));
    }
}

fn failed(error: io::Error) -> String {
    format!("delete_failed:{}", io_error_code(&error))
}

fn refused(error: ResetError) -> String {
    error.code().to_string()
}

/// Keeps a running app from committing between the moves, which would write
/// the anchor again. While someone holds the lock the reset is refused, with
/// the journal and its anchor untouched. The lock itself takes over from a
/// process that is gone; one whose owner cannot be told is passed by its age.
fn append_lock(folder: &Path) -> Result<Option<FileLock>, String> {
    let lock = folder.join("events.append.lock");
    match patiently(|| FileLock::take_for_append(lock.clone()).map_err(io::Error::other)) {
        Ok(held) => Ok(Some(held)),
        Err(_) if abandoned(&lock) => Ok(None),
        Err(_) => Err("delete_failed:journal_in_use".to_string()),
    }
}

/// Holders keep the lock for one write or one check of the journal.
fn abandoned(lock: &Path) -> bool {
    fs::symlink_metadata(lock)
        .and_then(|entry| entry.modified())
        .is_ok_and(|taken| taken.elapsed().is_ok_and(|age| age >= ABANDONED_LOCK))
}

fn exists(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// Windows refuses to move a folder while a file in it is open, and the running
/// app opens these files for moments at a time: up to two seconds of tries.
pub(super) fn patiently<T>(mut attempt: impl FnMut() -> io::Result<T>) -> io::Result<T> {
    for _ in 0..20 {
        if let Ok(done) = attempt() {
            return Ok(done);
        }
        thread::sleep(Duration::from_millis(100));
    }
    attempt()
}
