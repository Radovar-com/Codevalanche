//! A kept content the cleanup cannot check is never deleted.
use super::tests::{blob_file, keep_set, open_store, payload, Scratch};
use super::*;

#[test]
fn prune_keeps_a_blob_it_is_not_allowed_to_verify() {
    let scratch = Scratch::new("prune-unverifiable");
    let store = open_store(&scratch);
    let big = payload(FsLimits::TINY.max_file_bytes as usize + 1);
    let digest = store.put_bytes(&big, &FsLimits::DEFAULT).expect("put");

    let mut stingy = FsLimits::TINY;
    stingy.max_walk_entries = FsLimits::DEFAULT.max_walk_entries;
    let report = store.prune(&keep_set(&[&digest]), &stingy).expect("prune");

    assert_eq!(report.kept, 1);
    assert_eq!(report.removed, 0);
    assert!(store.has(&digest), "prune deleted a pre-image it was not allowed to read");
}

/// One old content that cannot be read now must not refuse the next save.
#[test]
fn prune_keeps_a_blob_that_cannot_be_read_now() {
    let scratch = Scratch::new("prune-unreadable");
    let store = open_store(&scratch);
    let digest = store.put_bytes(b"old content", &FsLimits::DEFAULT).expect("put");
    #[cfg(windows)]
    let _held = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new().read(true).share_mode(0).open(blob_file(&store, &digest)).expect("hold")
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(blob_file(&store, &digest), fs::Permissions::from_mode(0)).expect("lock");
    }
    let report = store.prune(&keep_set(&[&digest]), &FsLimits::DEFAULT).expect("prune");
    assert_eq!((report.kept, report.removed), (1, 0));
}
