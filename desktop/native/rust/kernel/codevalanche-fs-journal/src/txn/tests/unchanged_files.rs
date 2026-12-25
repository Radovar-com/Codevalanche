//! A rollback leaves a file alone when it already holds its pre-image, and
//! writes every other one back.

use super::*;

/// Old and new contents have one length, so only reading a file tells them apart.
fn prepared(test: &str, ops: Vec<FileOp>) -> (Fixture, Transaction) {
    let fixture = Fixture::new(test);
    fixture.seed("a.txt", b"old a");
    fixture.seed("b.txt", b"old b");
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 1_000).expect("begin");
    transaction.prepare(1_001).expect("prepare");
    (fixture, transaction)
}

fn endings(fixture: &Fixture) -> Vec<&'static str> {
    let mut labels = fixture.labels();
    labels.retain(|label| matches!(*label, "commit" | "rollback" | "abandoned"));
    labels
}

fn recovery_failures(fixture: &Fixture) -> usize {
    crate::recovery::recover(&fixture.root(), &fixture.state(), 2_000, &FsLimits::DEFAULT)
        .expect("recover")
        .failed
        .len()
}

/// The staged file disappears, so the rename fails and the target is untouched.
/// Without the pre-image the target could not be written back either. Only Unix
/// lets the test remove a staged file that is still open.
#[cfg(unix)]
#[test]
fn a_file_the_failed_operation_never_changed_is_not_written_back() {
    let (fixture, mut transaction) = prepared("same-unix", vec![write("a.txt", b"new a")]);
    for name in fixture.root_entries() {
        if name.starts_with(crate::atomic::DEFAULT_TEMP_PREFIX) {
            fs::remove_file(fixture.at(&name)).expect("remove the staged file");
        }
    }
    let digest = hash_bytes(b"old a");
    fs::remove_file(fixture.state().join(BLOB_DIR_NAME).join(&digest[..2]).join(&digest[2..]))
        .expect("remove the pre-image");

    let receipt = transaction.commit(1_002).expect("nothing changed, so this is a receipt");
    assert_eq!(receipt.state, TransactionState::RolledBack);
    assert_eq!(fixture.read("a.txt"), b"old a");
    assert_eq!(endings(&fixture), ["rollback"]);
    assert_eq!(recovery_failures(&fixture), 0);
}

#[test]
fn a_file_with_its_old_content_and_new_permissions_is_not_taken_for_unchanged() {
    let ops = vec![
        FileOp::SetPermissions { path: "a.txt".into(), read_only: true, executable: false },
        write("b.txt", b"new b"),
    ];
    let (fixture, mut transaction) = prepared("same-permissions", ops);
    transaction.fail_commit_before_op(1);
    transaction.commit(1_002).expect("receipt");
    assert!(!FileMeta::read(&fixture.at("a.txt")).expect("meta").read_only);
    assert_eq!(fixture.read("a.txt"), b"old a");
}

/// Holds a file the way another program does: `share` is what it lets others do.
#[cfg(windows)]
fn hold(fixture: &Fixture, rel: &str, share: u32) -> fs::File {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new().read(true).share_mode(share).open(fixture.at(rel)).expect("hold")
}

#[cfg(windows)]
#[test]
fn a_written_file_is_put_back_and_the_held_one_after_it_is_left_alone() {
    let ops = vec![write("a.txt", b"new a"), write("b.txt", b"new b")];
    let (fixture, mut transaction) = prepared("same-held", ops);
    let held = hold(&fixture, "b.txt", 1);
    let receipt = transaction.commit(1_002).expect("b.txt never changed, so this is a receipt");
    assert_eq!(receipt.state, TransactionState::RolledBack);
    assert_eq!(fixture.labels(), ["begin", "undo", "undo", "applied", "rollback"]);
    assert_eq!(fixture.read("a.txt"), b"old a");
    assert_eq!(fixture.read("b.txt"), b"old b");
    drop(held);

    assert_eq!(recovery_failures(&fixture), 0);
    let next = plan(&fixture, "t2", vec![write("a.txt", b"new a"), write("b.txt", b"new b")]);
    assert!(execute(fixture.context(), next, 3_000).expect("the next one").is_success());
    assert_eq!(recovery_failures(&fixture), 0);
    assert_eq!(fixture.read("b.txt"), b"new b");
}

#[cfg(windows)]
#[test]
fn a_held_file_that_cannot_be_read_ends_abandoned() {
    let (fixture, mut transaction) = prepared("same-unreadable", vec![write("a.txt", b"new a")]);
    let held = hold(&fixture, "a.txt", 0);
    let error = transaction.commit(1_002).expect_err("nothing proves what a.txt holds");
    assert_eq!(error.code, FsErrorCode::RecoveryImpossible);
    drop(transaction);
    drop(held);
    assert_eq!(fixture.labels(), ["begin", "undo", "abandoned"]);
    assert_eq!(fixture.read("a.txt"), b"old a");
}
