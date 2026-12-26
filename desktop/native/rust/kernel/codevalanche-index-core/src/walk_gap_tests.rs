//! Entries the walk could not read are named, and the walk goes on.
use super::tests::{bare, paths, TempTree};
use super::*;

#[cfg(target_os = "linux")]
#[test]
fn a_name_that_is_not_unicode_is_named_and_the_walk_continues() {
    use std::os::unix::ffi::OsStrExt;

    let tree = TempTree::new("odd-name");
    tree.file("sub/zzz.txt", "x");
    let odd = std::ffi::OsStr::from_bytes(b"odd\xff.txt");
    fs::write(tree.root.join(odd), "x").expect("write");
    fs::write(tree.path("sub").join(odd), "x").expect("write");

    let report = walk(&tree.root, &bare(false), &IndexLimits::DEFAULT).expect("walk");
    assert_eq!(paths(&report.catalog), ["sub/zzz.txt"]);
    assert_eq!(report.unstated, ["odd\u{fffd}.txt", "sub/odd\u{fffd}.txt"]);
    assert_eq!(report.errors.len(), 2, "{:?}", report.errors);
    assert_eq!(
        report.errors[1],
        "sub: entry `odd\u{fffd}.txt` is not valid Unicode and has no catalog path"
    );
}

#[cfg(unix)]
#[test]
fn an_entry_that_cannot_be_stated_is_named_and_the_walk_continues() {
    use std::os::unix::fs::PermissionsExt;

    let tree = TempTree::new("half");
    tree.file("aaa.txt", "x");
    tree.file("half/in.txt", "x");
    tree.file("zzz.txt", "x");
    // Its names can be listed, but nothing below it can be reached.
    let half = tree.path("half");
    fs::set_permissions(&half, fs::Permissions::from_mode(0o444)).expect("chmod");
    let closed = fs::symlink_metadata(half.join("in.txt")).is_err();
    let report = walk(&tree.root, &bare(false), &IndexLimits::DEFAULT);
    // Restore before any assertion can unwind past the cleanup.
    fs::set_permissions(&half, fs::Permissions::from_mode(0o755)).expect("restore");
    if !closed {
        eprintln!("SKIPPED, NOT PROVEN: this account opens entries without permission (root?)");
        return;
    }
    let report = report.expect("one entry is not a failed walk");
    assert_eq!(paths(&report.catalog), ["aaa.txt", "zzz.txt"]);
    assert_eq!(report.unstated, ["half/in.txt"]);
    assert!(report.unlisted_dirs.is_empty());
    assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
    assert!(report.errors[0].contains("cannot be stat'ed"), "{:?}", report.errors);
}

#[cfg(unix)]
#[test]
fn an_unreadable_directory_is_recorded_and_the_walk_continues() {
    use std::os::unix::fs::PermissionsExt;

    let tree = TempTree::new("perm");
    tree.file("aaa.txt", "x");
    let locked = tree.dir("locked");
    fs::write(locked.join("hidden.txt"), "x").expect("write");
    tree.file("zzz.txt", "x");
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o000)).expect("chmod");
    if fs::read_dir(&locked).is_ok() {
        // Root ignores the mode bits, so there is nothing to prove on this
        // host. Skipped rather than faked.
        fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).expect("restore");
        return;
    }

    let report = walk(&tree.root, &bare(true), &IndexLimits::DEFAULT);
    // Restore before any assertion can unwind past the cleanup.
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).expect("restore");
    let report = report.expect("an unreadable directory is not a failed walk");

    assert_eq!(paths(&report.catalog), ["aaa.txt", "zzz.txt"]);
    assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
    assert!(report.errors[0].starts_with("locked: "), "{}", report.errors[0]);
}

#[cfg(windows)]
#[test]
fn a_locked_file_is_recorded_and_the_walk_continues() {
    // The Windows shape of "unreadable": an exclusive share mode, which is
    // what an editor or a scanner holding a file looks like. Unix gets the
    // same guarantee through a directory with no permissions; neither
    // platform can express the other's case, so each tests its own.
    use std::os::windows::fs::OpenOptionsExt;

    let tree = TempTree::new("locked");
    tree.file("aaa.txt", "x");
    let target = tree.file("locked.bin", "secret");
    tree.file("zzz.txt", "x");

    let handle = fs::OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&target)
        .expect("exclusive handle");

    let report = walk(&tree.root, &bare(true), &IndexLimits::DEFAULT)
        .expect("a locked file is not a failed walk");
    drop(handle);

    assert!(report.catalog.get("aaa.txt").expect("aaa").identity.sha256.is_some());
    assert!(report.catalog.get("zzz.txt").is_some(), "the walk got past the lock");
    assert_eq!(report.errors.len(), 1, "{:?}", report.errors);
    assert!(report.errors[0].starts_with("locked.bin: "), "{}", report.errors[0]);
    // Whether the stat succeeded is up to the platform; the digest is not.
    if let Some(entry) = report.catalog.get("locked.bin") {
        assert_eq!(entry.identity.sha256, None);
        assert!(entry.content_skipped);
    }
}
