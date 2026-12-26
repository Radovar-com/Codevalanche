//! Taking back the lock file of a holder that is gone, and saying that one still runs.
use super::*;

/// Moves a stale lock aside so the name can be claimed again.
///
/// The rename, not the delete, is what makes concurrent reclamation safe. Two
/// reclaimers can both decide a lock is stale; only one of them can rename it,
/// and even if both somehow reach the `create_new` that follows, that call is
/// the real arbiter and exactly one of them wins it. Deleting in place would
/// give both a clear field and let both create their own lock in sequence.
///
/// Two further hazards are closed here:
///
/// * **Stomping a fresh lock.** A reclaimer that judged the file stale, then
///   paused while the holder released and a third process took the lock, would
///   rename away a brand-new lock. So the moved file is compared against the
///   bytes that were actually judged, and put back if they differ.
/// * **A live holder on Windows.** The holder's own handle denies delete
///   sharing, so the rename fails with a sharing violation and this returns
///   `false`. That is the strongest liveness evidence available to this crate
///   on the platform where [`is_process_alive`] is blind, and it is enforced by
///   the kernel rather than inferred.
///
/// Returns `true` when the name is now free to race for.
pub(super) fn reclaim(lock_path: &Path, seen: &Sighting) -> bool {
    let judged = seen.raw.as_slice();
    // Unix renames a live holder's file, and one that another waiter has just created. The rename
    // is therefore made only by who holds the judged file itself, and only while the name is its.
    #[cfg(unix)]
    let _held = {
        use std::os::unix::fs::MetadataExt as _;
        let Ok(mut file) = File::open(lock_path) else { return !lock_path.exists() };
        if is_held(&file) {
            return false;
        }
        let same = file.metadata().is_ok_and(|held| {
            fs::symlink_metadata(lock_path).is_ok_and(|named| held.dev() == named.dev() && held.ino() == named.ino())
        });
        // Judged by its bytes; a file with none, by its time: a
        // waiter's new one is empty too until its record is written.
        let mut bytes = Vec::new();
        let read = (&mut file).take(LOCK_RECORD_MAX_BYTES).read_to_end(&mut bytes).is_ok();
        let another = seen.record.is_none()
            && file.metadata().ok().and_then(|held| system_time_to_millis(held.modified().ok()?)) != Some(seen.heartbeat_ms);
        if !same || !read || bytes != judged || another {
            return false;
        }
        file
    };
    let aside = stale_sibling(lock_path);
    match crate::atomic::move_entry(lock_path, &aside) {
        Ok(()) => {}
        // Someone else already cleared it; the name is free either way.
        Err(error) if error.kind() == io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    }

    let moved = match fs::read(&aside) {
        Ok(bytes) => bytes,
        Err(_) => {
            restore(&aside, lock_path);
            return false;
        }
    };
    if moved != judged {
        restore(&aside, lock_path);
        return false;
    }

    // Best effort: the sideline copy is evidence, not state. A leftover
    // `.stale` file is overwritten by the next reclaim and never consulted.
    let _ = fs::remove_file(&aside);
    true
}

fn restore(aside: &Path, lock_path: &Path) {
    if crate::atomic::move_entry(aside, lock_path).is_err() {
        // Someone claimed the name while we held the file aside. Their lock is
        // the live one; ours is a copy of a corpse.
        let _ = fs::remove_file(aside);
    }
}

pub(super) fn stale_sibling(lock_path: &Path) -> PathBuf {
    let mut name = lock_path.file_name().unwrap_or_default().to_os_string();
    name.push(STALE_SUFFIX);
    lock_path.with_file_name(name)
}

/// Says that the holder of this lock file runs, for as long as the file is open here: the kernel
/// drops it with the process. A process number says nothing in another container. Best effort: what
/// the file says of its holder still counts where this cannot be had. Windows has share modes, and
/// this lock would hide the file from its readers there.
pub fn say_held(file: &File) {
    #[cfg(unix)]
    for _ in 0..50 {
        // A waiter that looks at the file may have it for an instant.
        if !matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock)) {
            break;
        }
        thread::sleep(Duration::from_millis(1));
    }
    #[cfg(not(unix))]
    let _ = file;
}

/// Whether a running holder keeps this lock file ([`say_held`]).
pub fn is_held(file: &File) -> bool {
    cfg!(unix) && matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock))
}
