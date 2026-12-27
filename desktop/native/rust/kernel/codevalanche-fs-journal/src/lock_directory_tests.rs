//! Directory lock tests: stale takeovers, releases and the races between them (split from
//! `lock.rs` to keep that file under its size cap).

use super::*;

#[path = "lock_reused_pid_tests.rs"]
mod reused_pid_tests;

/// A power cut (or a blue screen) while a native holder owns the lock:
/// delete-on-close never runs, so after the reboot the dead holder's
/// `.creator-native-lease` is still inside the stale directory. That file
/// is ours, not foreign evidence; refusing it wedged every later save of
/// settings, conversations and project files with `LockBroken`.
#[test]
fn a_lease_file_left_by_a_power_cut_does_not_wedge_the_lock_forever() {
    let scratch = Scratch::new("directory-stale-native-lease");
    let path = scratch.dir.join("shared.lock");
    fs::create_dir(&path).expect("create stale lock");
    fs::write(path.join(".creator-native-lease"), b"").expect("leftover lease");
    set_directory_modified_ms(&path, 1_000).expect("age stale lock");

    let guard = try_acquire_directory(&path, 40_000, 30_000)
        .expect("a dead holder's own lease is not foreign evidence")
        .expect("the stale lock is reclaimed");
    guard.release().expect("release reclaimer");
    assert!(!path.exists());

    // Beside anything else the stale lock still fails closed, erasing nothing.
    fs::create_dir(&path).expect("create nonempty stale lock");
    fs::write(path.join(".creator-native-lease"), b"").expect("leftover lease");
    fs::write(path.join("foreign-owner"), b"do not erase").expect("owner evidence");
    set_directory_modified_ms(&path, 1_000).expect("age nonempty lock");
    let error = try_acquire_directory(&path, 40_000, 30_000)
        .expect_err("foreign evidence must still fail closed");
    assert_eq!(error.code, FsErrorCode::LockBroken);
    assert!(path.join("foreign-owner").exists(), "foreign evidence was deleted");
    assert!(path.join(".creator-native-lease").exists(), "nothing was erased");
}

/// A live holder keeps its lease open: the stale-looking lock (an old
/// mtime) is not taken over and its lease is not deleted. Windows only:
/// that is where the holder's open handles deny the rename.
#[cfg(windows)]
#[test]
fn a_live_holders_lease_is_never_reclaimed_even_when_the_mtime_looks_stale() {
    let scratch = Scratch::new("directory-live-native-lease");
    let path = scratch.dir.join("shared.lock");
    let holder = try_acquire_directory(&path, 1_000, 30_000).expect("acquire").expect("holder");
    set_directory_modified_ms(&path, 1_000).expect("age held lock");
    let probe = try_acquire_directory(&path, 40_000, 30_000);
    assert!(
        matches!(probe, Ok(None)),
        "a held lock is busy, never reclaimed: {:?}",
        probe.as_ref().map(|g| g.is_some())
    );
    assert!(path.exists());
    holder.release().expect("the holder still owns and releases its lock");
}

#[test]
fn permanent_share_lease_marker_is_refused_before_stale_reclamation() {
    let scratch = Scratch::new("directory-permanent-share-lease");
    let path = scratch.dir.join("shared.lock");
    fs::create_dir(&path).expect("create permanent namespace");
    fs::write(path.join("anchor"), b"immutable-anchor\n").expect("write anchor");
    fs::write(
        path.join("protocol.json"),
        b"{\"schema\":\"codevalanche.share-lease/v1\",\"resource\":\"workspace-agent-tool-history\",\"targetPathSha256\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"anchorIdentitySha256\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\"}\n",
    )
    .expect("write protocol");
    set_directory_modified_ms(&path, 1_000).expect("age permanent namespace");

    let error = try_acquire_directory(&path, 40_000, 30_000)
        .expect_err("permanent namespace must never be reclaimed");
    assert_eq!(error.code, FsErrorCode::LockBroken);
    assert!(
        error.detail.contains("permanent share-lease namespace"),
        "typed permanent refusal missing: {}",
        error.detail,
    );
    assert!(path.join("protocol.json").is_file());
    assert_eq!(fs::read(path.join("anchor")).expect("anchor survives"), b"immutable-anchor\n");
    assert!(directory_sidelines(&scratch.dir, "shared.lock").is_empty());
}

#[test]
fn malformed_permanent_share_lease_marker_is_still_fail_closed() {
    let scratch = Scratch::new("directory-malformed-share-lease");
    let path = scratch.dir.join("shared.lock");
    fs::create_dir(&path).expect("create permanent namespace");
    fs::write(path.join("anchor"), b"immutable-anchor\n").expect("write anchor");
    fs::write(path.join("protocol.json"), b"{malformed\n").expect("write malformed protocol");
    set_directory_modified_ms(&path, 1_000).expect("age malformed namespace");

    let error = try_acquire_directory(&path, 40_000, 30_000)
        .expect_err("malformed permanent evidence cannot grant legacy recovery");
    assert_eq!(error.code, FsErrorCode::LockBroken);
    assert!(
        error.detail.contains("permanent share-lease namespace"),
        "typed permanent refusal missing: {}",
        error.detail,
    );
    assert_eq!(fs::read(path.join("protocol.json")).expect("marker survives"), b"{malformed\n");
    assert_eq!(fs::read(path.join("anchor")).expect("anchor survives"), b"immutable-anchor\n");
    assert!(directory_sidelines(&scratch.dir, "shared.lock").is_empty());
}

fn directory_sidelines(parent: &Path, lock_name: &str) -> Vec<PathBuf> {
    fs::read_dir(parent)
        .expect("read scratch")
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|candidate| {
            candidate.file_name().is_some_and(|name| {
                let name = name.to_string_lossy();
                name.starts_with(&format!("{lock_name}.stale-"))
                    || name.starts_with(&format!("{lock_name}.release-"))
            })
        })
        .collect()
}

#[test]
fn directory_lock_peer_release_between_collision_and_inspection_is_retryable() {
    let scratch = Scratch::new("directory-release-race");
    let path = scratch.dir.join("shared.lock");
    let owner = try_acquire_directory(&path, 1_000_000, 30_000)
        .expect("acquire").expect("owner");
    // Deterministically stop at the exact boundary after create_dir would
    // return AlreadyExists, then let the peer release before inspection.
    assert_eq!(fs::create_dir(&path).unwrap_err().kind(), io::ErrorKind::AlreadyExists);
    owner.release().expect("peer release");
    assert!(inspect_contended_directory_lock(&path, 1_001_000, 30_000)
        .expect("a released peer is contention progress, not an I/O failure").is_none());
    let next = try_acquire_directory(&path, 1_001_000, 30_000)
        .expect("retry").expect("next owner");
    next.release().expect("release next owner");
}

#[test]
fn directory_lock_inspection_does_not_remove_a_replacement_owner() {
    let scratch = Scratch::new("directory-replacement-race");
    let path = scratch.dir.join("shared.lock");
    let owner = try_acquire_directory(&path, 1_000_000, 30_000)
        .expect("acquire").expect("owner");
    owner.release().expect("release");
    let mut replacement = try_acquire_directory(&path, 1_001_000, 30_000)
        .expect("replacement acquire").expect("replacement owner");
    assert!(inspect_contended_directory_lock(&path, 1_002_000, 30_000)
        .expect("busy observation").is_none());
    replacement.heartbeat(1_003_000).expect("replacement still owns its lock");
    replacement.release().expect("replacement release");
}

#[test]
fn directory_lock_release_refuses_a_changed_owner_timestamp() {
    let scratch = Scratch::new("directory-changed");
    let path = scratch.dir.join("shared.lock");
    let guard =
        try_acquire_directory(&path, 1_000_000, 30_000).expect("acquire").expect("winner");

    set_directory_modified_ms(&path, 1_020_000).expect("replace ownership evidence");
    let error = guard.release().expect_err("changed lock must survive");
    assert_eq!(error.code, FsErrorCode::LockBroken);
    assert!(path.exists(), "release deleted a lock whose evidence changed");
}

#[cfg(windows)]
#[test]
fn windows_directory_lock_handle_blocks_live_stale_reclamation() {
    let scratch = Scratch::new("directory-winshare");
    let path = scratch.dir.join("shared.lock");
    let guard =
        try_acquire_directory(&path, 1_000_000, 30_000).expect("acquire").expect("winner");

    assert!(fs::remove_dir(&path).is_err(), "a live compatibility lock was removable");
    assert!(
        fs::rename(&path, path.with_extension("moved")).is_err(),
        "a live lock was movable"
    );
    guard.release().expect("release");
}

#[test]
fn a_missing_parent_directory_is_a_real_error_not_a_wait() {
    let scratch = Scratch::new("noparent");
    let path = scratch.dir.join("nope").join("root.lock");

    let started = Instant::now();
    let error = acquire(&path, "holder", 0, &FsLimits::TINY).expect_err("must fail");
    assert_eq!(error.code, FsErrorCode::NotFound);
    assert!(started.elapsed() < Duration::from_millis(200), "must not burn the wait budget");
    assert!(error.os_detail.is_some(), "the OS message is preserved for humans");
}
#[test]
fn classified_release_distinguishes_cleanup_from_compromise() {
    // n11697: its own scratch folder like every other lock test; it asked
    // for FN3_TEST_ROOT and failed on a PC without it (v27, lock.rs:1775).
    let scratch = Scratch::new("release-classification");
    let path = scratch.dir.join("lock");
    let mut held = try_acquire_directory(&path, wall_now_ms(), 30000).unwrap().unwrap();
    let result = held.release_inner_with(|_| Err(io::Error::new(io::ErrorKind::PermissionDenied, "injected cleanup failure")));
    assert!(matches!(result, Err(DirectoryReleaseError::CleanupOnly(_))));
    assert!(!path.exists());
    let path2 = scratch.dir.join("compromised");
    let held2 = try_acquire_directory(&path2, wall_now_ms(), 30000).unwrap().unwrap();
    fs::write(path2.join("foreign"), "evidence").unwrap();
    assert!(matches!(held2.release_classified(), Err(DirectoryReleaseError::Uncertain(_))));
    assert!(path2.join("foreign").exists());
}

/// n11697: on Windows a released lock's folder can stay busy for a moment
/// (an antivirus or the indexer still holds the lease file it saw being
/// made), and `waiting_acquirers_are_serialised_never_overlapped` failed
/// now and then on the PC. A cleanup that fails a few times and then
/// works is a release that worked; one that keeps failing is still
/// cleanup-only.
#[test]
fn n11697_a_cleanup_that_is_busy_for_a_moment_still_releases() {
    let scratch = Scratch::new("release-busy-moment");
    let path = scratch.dir.join("lock");
    let mut held = try_acquire_directory(&path, wall_now_ms(), 30000).unwrap().unwrap();
    let mut busy = 3;
    let result = held.release_inner_with(|aside| {
        if busy > 0 {
            busy -= 1;
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "held for a moment"));
        }
        fs::remove_dir(aside)
    });
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(busy, 0);
    assert!(!path.exists());
    assert_eq!(fs::read_dir(&scratch.dir).unwrap().count(), 0, "the sidelined folder is gone");
}

/// n11697: the lease file a release just closed may still be listed for a
/// moment; that is not foreign evidence. Anything else still is.
#[test]
fn n11697_a_lease_file_still_listed_for_a_moment_is_waited_for() {
    let scratch = Scratch::new("lease-drain");
    let folder = scratch.dir.join("lock");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join(NATIVE_LEASE_SENTINEL), b"").unwrap();
    let lease = folder.join(NATIVE_LEASE_SENTINEL);
    let remover = thread::spawn(move || {
        thread::sleep(Duration::from_millis(60));
        fs::remove_file(lease).unwrap();
    });
    assert!(!lock_folder_holds_more_than_a_closing_lease(&folder).unwrap());
    remover.join().unwrap();
    fs::write(folder.join("foreign"), b"evidence").unwrap();
    let started = Instant::now();
    assert!(lock_folder_holds_more_than_a_closing_lease(&folder).unwrap());
    assert!(started.elapsed() < Duration::from_millis(100), "foreign evidence is never waited for");
}

/// Execution 36, 1.1.78.6 pre2: four workers started within a second and one launch failed with
/// "could not inspect sidelined directory lock" (NotFound). A contender's takeover renamed the
/// released folder away from the holder's sideline before the holder inspected it. That folder
/// is already released; the release must succeed and the contender must still get the lock.
#[test]
fn a_released_folder_taken_by_a_contender_before_inspection_is_released() {
    let scratch = Scratch::new("release-sideline-vanished");
    let path = scratch.dir.join("lock");
    let mut held = try_acquire_directory(&path, wall_now_ms(), 30000).unwrap().unwrap();
    let taken = scratch.dir.join("lock.stale-contender");
    let mut removed = 0;
    let result = held.release_inner_hooked(
        |aside| {
            // The contender's rename lands on the object, wherever it now is.
            fs::rename(aside, &taken).unwrap();
        },
        |aside| {
            removed += 1;
            fs::remove_dir(aside)
        },
    );
    assert!(result.is_ok(), "{result:?}");
    assert_eq!(removed, 0, "nothing of ours is left to remove");
    assert!(taken.is_dir(), "the contender's folder is not touched");
    fs::remove_dir(&taken).unwrap();
    let next = try_acquire_directory(&path, wall_now_ms(), 30000).unwrap();
    assert!(next.is_some(), "the name is free for the next acquirer");
}

/// The same race seen from the cleanup: the sideline vanishes before removal.
#[test]
fn a_sideline_that_vanishes_before_cleanup_is_released() {
    let scratch = Scratch::new("release-cleanup-vanished");
    let path = scratch.dir.join("lock");
    let mut held = try_acquire_directory(&path, wall_now_ms(), 30000).unwrap().unwrap();
    let started = Instant::now();
    let result = held.release_inner_with(|aside| {
        let _ = fs::remove_dir(aside);
        Err(io::Error::from(io::ErrorKind::NotFound))
    });
    assert!(result.is_ok(), "{result:?}");
    assert!(started.elapsed() < RELEASE_SETTLE, "a vanished sideline is not waited for");
}

/// Windows gives a folder made again under the same name the creation time of the one before it.
#[test]
fn a_folder_made_again_under_the_same_name_is_another_folder() {
    let scratch = Scratch::new("identity-made-again");
    let (path, aside) = (scratch.dir.join("lock"), scratch.dir.join("aside"));
    fs::create_dir(&path).unwrap();
    let first = identity_at(&path).unwrap();
    fs::rename(&path, &aside).unwrap();
    fs::create_dir(&path).unwrap();
    assert_ne!(identity_at(&path).unwrap(), first);
    assert_eq!(identity_at(&aside).unwrap(), first, "a rename keeps it");
}

/// A FAT disk gives a folder another number when its name grows, so the folder is followed.
#[test]
fn a_folder_is_followed_through_a_rename_to_a_longer_name() {
    let scratch = Scratch::new("identity-followed");
    let (path, aside) = (scratch.dir.join("lock"), scratch.dir.join("lock.a-name-much-longer-than-the-first"));
    fs::create_dir(&path).unwrap();
    let followed = Followed::at(&path).unwrap();
    fs::rename(&path, &aside).unwrap();
    fs::create_dir(&path).unwrap();
    assert!(followed.is_at(&aside).unwrap());
    assert!(!followed.is_at(&path).unwrap());
}

/// Concurrent acquirers on one lock, as when several workers start at once: every attempt either
/// gets the lock or sees it held, and every release succeeds.
#[test]
fn concurrent_acquirers_never_fail_on_a_released_sideline() {
    let scratch = Scratch::new("release-concurrent");
    let path = Arc::new(scratch.dir.join("lock"));
    let workers: Vec<_> = (0..4)
        .map(|_| {
            let path = Arc::clone(&path);
            thread::spawn(move || {
                let mut taken = 0;
                for _ in 0..200 {
                    match try_acquire_directory(&path, wall_now_ms(), 30000) {
                        Ok(Some(guard)) => {
                            taken += 1;
                            guard.release_classified().expect("release");
                        }
                        Ok(None) => thread::yield_now(),
                        Err(error) => panic!("acquire failed: {error:?}"),
                    }
                }
                taken
            })
        })
        .collect();
    let taken: usize = workers.into_iter().map(|worker| worker.join().unwrap()).sum();
    assert!(taken > 0);
    // Two renames that meet may leave a folder nobody holds under the name: whoever comes next
    // takes it at once, however young it is, and its release frees the name.
    let next = try_acquire_directory(&path, wall_now_ms(), 30000).expect("acquire").expect("nobody holds it");
    next.release_classified().expect("release");
    assert!(!path.exists());
}
