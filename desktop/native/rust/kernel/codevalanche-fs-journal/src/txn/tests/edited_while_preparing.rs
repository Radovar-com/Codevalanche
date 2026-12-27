//! What someone saves after the files were read and before they are replaced is
//! in no pre-image. Nothing may be written over it.
use super::*;

fn prepared(fixture: &Fixture, ops: Vec<FileOp>) -> Transaction {
    let mut transaction =
        Transaction::begin(fixture.context(), plan(fixture, "t1", ops), 1_000).expect("begin");
    transaction.prepare(1_001).expect("prepare");
    transaction
}

fn hashed(bytes: &[u8]) -> Precondition {
    Precondition::ContentHash { sha256: hash_bytes(bytes) }
}

/// The operation gives back the file it already replaced and keeps the later save.
fn refused(fixture: &Fixture, mut transaction: Transaction, saved: &str) {
    fixture.seed(saved, b"the person's own text");
    let receipt = transaction.commit(1_002).expect("receipt");
    assert_eq!(receipt.state, TransactionState::RolledBack);
    let stale = |outcome: &OpOutcome| {
        matches!(outcome, OpOutcome::Refused { code: FsErrorCode::StaleBaseline, .. })
    };
    assert!(receipt.outcomes.iter().any(stale), "{:?}", receipt.outcomes);
    assert_eq!(fixture.read("a.txt"), b"a");
    assert_eq!(fixture.read(saved), b"the person's own text");
}

#[test]
fn a_file_saved_after_it_was_read_is_not_overwritten() {
    let fixture = Fixture::new("saved-while-preparing");
    fixture.seed("a.txt", b"a");
    fixture.seed("b.txt", b"b");
    let ops = vec![write("a.txt", b"agent a"), write_if("b.txt", b"agent b", hashed(b"b"))];
    refused(&fixture, prepared(&fixture, ops), "b.txt");
}

#[test]
fn a_file_saved_after_it_was_read_is_not_deleted() {
    let fixture = Fixture::new("saved-while-deleting");
    fixture.seed("a.txt", b"a");
    fixture.seed("b.txt", b"b");
    let delete = FileOp::DeleteFile { path: "b.txt".into(), precondition: hashed(b"b") };
    refused(&fixture, prepared(&fixture, vec![write("a.txt", b"agent a"), delete]), "b.txt");
}

#[test]
fn a_file_made_meanwhile_under_a_new_name_is_not_overwritten() {
    let fixture = Fixture::new("made-while-preparing");
    fixture.seed("a.txt", b"a");
    let ops = vec![write("a.txt", b"agent a"), write_if("new.txt", b"agent", Precondition::Absent)];
    refused(&fixture, prepared(&fixture, ops), "new.txt");
}

#[test]
fn a_file_saved_again_with_the_same_text_does_not_stop_the_operation() {
    let fixture = Fixture::new("same-text-while-preparing");
    fixture.seed("a.txt", b"a");
    let mut transaction = prepared(&fixture, vec![write("a.txt", b"agent a")]);
    fixture.seed("a.txt", b"a");
    let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
    let saved = fs::File::options().write(true).open(fixture.at("a.txt")).expect("open");
    saved.set_modified(later).expect("a later save");
    drop(saved);
    assert_eq!(transaction.commit(1_002).expect("receipt").state, TransactionState::Committed);
    assert_eq!(fixture.read("a.txt"), b"agent a");
}

#[test]
fn a_file_made_meanwhile_in_a_folder_the_operation_also_makes_is_not_overwritten() {
    let fixture = Fixture::new("made-in-new-folder");
    let ops = vec![
        write_if("n/one.txt", b"agent", Precondition::Absent),
        write_if("n/two.txt", b"agent", Precondition::Absent),
    ];
    let mut transaction = prepared(&fixture, ops);
    fixture.seed("n/two.txt", b"the person's own text");
    let receipt = transaction.commit(1_002).expect("receipt");
    assert_eq!(receipt.state, TransactionState::RolledBack);
    assert_eq!(fixture.read("n/two.txt"), b"the person's own text");
    assert!(!fixture.at("n/one.txt").exists());
}

#[test]
fn a_new_folder_with_only_the_operations_files_goes_away_again() {
    let fixture = Fixture::new("new-folder-undone");
    let ops = ["n/one.txt", "n/m/two.txt", "three.txt"].map(|path| write_if(path, b"agent", Precondition::Absent));
    let mut transaction = prepared(&fixture, ops.to_vec());
    fixture.seed("three.txt", b"the person's own text");
    assert_eq!(transaction.commit(1_002).expect("receipt").state, TransactionState::RolledBack);
    assert!(!fixture.at("n").exists());
}

#[test]
fn a_file_written_into_a_folder_the_same_operation_moved_is_its_own_work() {
    let fixture = Fixture::new("moved-then-written");
    fixture.seed("old/a.txt", b"a");
    let moved = FileOp::Move { from: "old".into(), to: "new".into(), overwrite: false, precondition: Precondition::None };
    let mut transaction = prepared(&fixture, vec![moved, write("new/a.txt", b"agent")]);
    assert_eq!(transaction.commit(1_002).expect("receipt").state, TransactionState::Committed);
    assert_eq!(fixture.read("new/a.txt"), b"agent");
}
