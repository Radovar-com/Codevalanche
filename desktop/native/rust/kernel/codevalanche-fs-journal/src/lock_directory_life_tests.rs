//! A crashed holder's directory lock on Linux: taken over at once, and never from a live holder,
//! this version's or an older one's.
use super::*;
use std::sync::atomic::Ordering as AtomicOrdering;
use std::os::unix::fs::PermissionsExt as _;

const NOW: i64 = 1_000_000;

/// The holder dies: the kernel closes its handle, and nothing is released.
fn dies(mut guard: DirectoryLockGuard) {
    drop(guard.handle.take());
    std::mem::forget(guard);
}

#[test]
fn a_crashed_holder_s_young_lock_is_taken_over_at_once() {
    let scratch = Scratch::new("directory-crashed-holder");
    let path = scratch.dir.join("shared.lock");
    dies(try_acquire_directory(&path, NOW, 30_000).expect("acquire").expect("holder"));
    assert!(path.is_dir(), "the crash leaves the lock behind");

    // Same clock: nothing has aged.
    let next = try_acquire_directory(&path, NOW, 30_000).expect("inspect").expect("taken over");
    assert!(try_acquire_directory(&path, NOW, 30_000).expect("inspect").is_none(), "held again");
    next.release().expect("release");
    assert_eq!(fs::read_dir(&scratch.dir).unwrap().count(), 0, "nothing is left beside it");
}

#[test]
fn a_running_holder_s_young_lock_is_not_taken_over() {
    let scratch = Scratch::new("directory-running-holder");
    let path = scratch.dir.join("shared.lock");
    let mut holder = try_acquire_directory(&path, NOW, 30_000).expect("acquire").expect("holder");
    for later in 0..20 {
        assert!(try_acquire_directory(&path, NOW + later, 30_000).expect("inspect").is_none());
    }
    holder.heartbeat(NOW + 20).expect("the holder still owns its lock");
    holder.release().expect("release");
}

/// An older version that still runs creates a plain folder and holds nothing on it: only its age
/// may give it away, as before.
#[test]
fn an_older_version_s_young_lock_is_left_alone_until_it_ages() {
    let scratch = Scratch::new("directory-older-version");
    let path = scratch.dir.join("shared.lock");
    fs::create_dir(&path).expect("an older version's lock");
    set_directory_modified_ms(&path, NOW).expect("its heartbeat");
    let before = directory_identity(&fs::symlink_metadata(&path).unwrap());

    assert!(try_acquire_directory(&path, NOW + 29_999, 30_000).expect("inspect").is_none());
    assert_eq!(directory_identity(&fs::symlink_metadata(&path).unwrap()), before, "untouched");
    let aged = try_acquire_directory(&path, NOW + 30_000, 30_000).expect("inspect");
    aged.expect("its age still gives it away").release().expect("release");
}

/// The dead holder's folder goes away between the look and the hold, and an older version's takes
/// its place under the same number: alive, it holds nothing that a contender could feel.
#[test]
fn a_reused_folder_number_does_not_give_an_older_version_s_lock_away() {
    let scratch = Scratch::new("directory-reused-number");
    let path = scratch.dir.join("shared.lock");
    dies(try_acquire_directory(&path, NOW, 30_000).expect("acquire").expect("holder"));
    let judged = fs::symlink_metadata(&path).unwrap();
    assert!(matches!(directory_life::ask(&path, &judged), directory_life::Life::Gone(_)), "a dead holder's");
    // The very same folder without the mark: what a reused number looks like to the contender.
    fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(!matches!(directory_life::ask(&path, &judged), directory_life::Life::Gone(_)), "an older version's");
}

/// `/proc` stands for any disk that is not a plain one of this machine.
#[test]
fn only_a_disk_of_this_machine_is_asked_who_holds_a_folder() {
    let scratch = Scratch::new("directory-which-disk");
    let answers = |folder: &Path| directory_life::only_this_machine_s(rustix::fs::statfs(folder).unwrap());
    assert!(answers(&scratch.dir));
    assert!(!answers(Path::new("/proc")));
}

/// A holder killed before it took the folder it had just made leaves no doubt either.
#[test]
fn a_folder_nobody_took_is_free_at_once() {
    let scratch = Scratch::new("directory-never-held");
    let path = scratch.dir.join("shared.lock");
    assert!(directory_life::create(&path).unwrap(), "a disk of this machine");
    let later = NOW.max(modified_millis(&fs::symlink_metadata(&path).unwrap(), &path).unwrap());
    let next = try_acquire_directory(&path, later, 30_000).expect("inspect").expect("free");
    next.release().expect("release");
}

/// Between making the folder and opening it, someone else's may have come to its name.
#[test]
fn a_folder_someone_else_put_there_is_not_taken_for_its_own() {
    let scratch = Scratch::new("directory-opened-another");
    let path = scratch.dir.join("shared.lock");
    let holder = try_acquire_directory(&path, NOW, 30_000).expect("acquire").expect("holder");
    let opened = open_directory_handle(&path).unwrap();
    assert!(!directory_life::hold(&opened, &path, true).unwrap(), "its holder runs");
    holder.release().expect("release");
    assert!(!directory_life::hold(&opened, &path, true).unwrap(), "no longer at that name");
    fs::create_dir(&path).unwrap();
    let older = open_directory_handle(&path).unwrap();
    assert!(!directory_life::hold(&older, &path, true).unwrap(), "an older version's");
}

/// An attempt that fails after making its folder removes nothing by name: by then the name may be
/// another holder's.
#[test]
fn a_failed_attempt_leaves_a_lock_that_the_next_one_takes() {
    let scratch = Scratch::new("directory-failed-attempt");
    let path = scratch.dir.join("shared.lock");
    assert!(create_directory_guard(&path, -1).is_err(), "no such time");
    assert!(path.is_dir(), "left as it was");
    let later = NOW.max(modified_millis(&fs::symlink_metadata(&path).unwrap(), &path).unwrap());
    try_acquire_directory(&path, later, 30_000).expect("inspect").expect("free").release().expect("release");
}

/// The older version's way of taking over (rename, compare, remove an empty folder) still works on
/// a folder this version left.
#[test]
fn an_older_version_still_reads_this_version_s_lock() {
    let scratch = Scratch::new("directory-read-by-older");
    let path = scratch.dir.join("shared.lock");
    let holder = try_acquire_directory(&path, NOW, 30_000).expect("acquire").expect("holder");
    let seen = fs::symlink_metadata(&path).unwrap();
    assert!(seen.is_dir() && fs::read_dir(&path).unwrap().next().is_none(), "an empty folder");
    assert_eq!(modified_millis(&seen, &path).unwrap(), NOW, "its time is the heartbeat");
    assert_ne!(seen.permissions().mode() & 0o1000, 0, "the holder says it can be asked");
    dies(holder);
    let aside = scratch.dir.join("aside");
    fs::rename(&path, &aside).expect("rename");
    fs::remove_dir(&aside).expect("remove");
}

/// Releases, crashes and takeovers all at once: one holder at a time, and nobody is told that a
/// lock it holds was broken.
#[test]
fn only_one_holds_it_while_others_release_crash_and_take_over() {
    let scratch = Scratch::new("directory-takeover-race");
    let path = scratch.dir.join("shared.lock");
    let deadline = Instant::now() + Duration::from_secs(30);
    let (inside, turns) = (AtomicUsize::new(0), AtomicUsize::new(0));
    thread::scope(|scope| {
        for _ in 0..6 {
            let (path, inside, turns) = (&path, &inside, &turns);
            scope.spawn(move || {
                while turns.load(AtomicOrdering::SeqCst) < 2_000 {
                    assert!(Instant::now() < deadline, "the lock stopped changing hands");
                    let Some(mut guard) = try_acquire_directory(path, NOW, 30_000).expect("inspect") else { continue };
                    assert_eq!(inside.fetch_add(1, AtomicOrdering::SeqCst), 0, "two holders at once");
                    guard.heartbeat(NOW).expect("the holder still owns its lock");
                    let turn = turns.fetch_add(1, AtomicOrdering::SeqCst);
                    inside.fetch_sub(1, AtomicOrdering::SeqCst);
                    if turn % 3 == 0 {
                        dies(guard);
                    } else {
                        guard.release().expect("release");
                    }
                }
            });
        }
    });
    // The lock survives it all: whoever comes next gets it, crashed or released before.
    try_acquire_directory(&path, NOW, 30_000).expect("inspect").expect("free").release().expect("release");
}

/// A computer that slept, or a clock that was moved, makes a live holder's folder look old.
#[test]
fn a_running_holder_keeps_a_folder_that_looks_old() {
    let scratch = Scratch::new("looks-old");
    let path = scratch.lock_path();
    let mut held = try_acquire_directory(&path, 1_000, 30_000).expect("acquire").expect("held");
    assert!(try_acquire_directory(&path, 3_600_000, 30_000).expect("look").is_none(), "its holder runs");
    held.heartbeat(3_601_000).expect("still its own");
    held.release().expect("release");
    assert!(try_acquire_directory(&path, 3_602_000, 30_000).expect("next").is_some());
}
