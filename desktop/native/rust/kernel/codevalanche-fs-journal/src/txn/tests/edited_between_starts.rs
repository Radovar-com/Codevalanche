//! What a person does with a file between a crash and the next start is judged
//! by what the transaction could have done to that very file, not to another.

use super::*;
use crate::recovery::recover;

const X: &[u8] = b"what the transaction writes to a.txt";
const Y: &[u8] = b"what it would have written to b.txt";

/// The process dies right after the operations before `reached` were recorded.
fn dies_after(fixture: &Fixture, ops: Vec<FileOp>, reached: usize) {
    let mut transaction =
        Transaction::begin(fixture.context(), plan(fixture, "t1", ops), 1_000).expect("begin");
    transaction.prepare(1_001).expect("prepare");
    transaction.fail_commit_before_op(reached);
    transaction.commit_inner(1_002).expect_err("stopped");
    transaction.lock.take().expect("lock").release().expect("release");
    std::mem::forget(transaction);
}

fn next_start(fixture: &Fixture) {
    let report =
        recover(&fixture.root(), &fixture.state(), 2_000, &FsLimits::DEFAULT).expect("recover");
    assert!(report.failed.is_empty(), "{:?}", report.failed);
    assert_eq!(report.rolled_back.len(), 1);
    let again = recover(&fixture.root(), &fixture.state(), 3_000, &FsLimits::DEFAULT);
    assert!(again.expect("recover again").is_clean());
}

#[test]
fn a_file_made_as_a_copy_of_a_published_one_is_not_deleted() {
    for theirs in [X, Y, b"their own text"] {
        let fixture = Fixture::new("copy-of-published");
        dies_after(&fixture, vec![write("a.txt", X), write("b.txt", Y)], 1);
        assert_eq!(fixture.read("a.txt"), X);
        fixture.seed("b.txt", theirs);

        next_start(&fixture);

        // With exactly the bytes the next operation was to write, nothing on the
        // disk tells the person's file from one that was just published.
        if theirs != Y {
            assert_eq!(fixture.read("b.txt"), theirs);
        }
        assert!(!fixture.exists("a.txt"));
    }
}

#[test]
fn a_file_changed_to_what_another_one_held_is_not_overwritten() {
    let fixture = Fixture::new("others-pre-image");
    fixture.seed("a.txt", b"old a");
    fixture.seed("b.txt", b"old b");
    dies_after(&fixture, vec![write("a.txt", X), write("b.txt", Y)], 1);
    fixture.seed("b.txt", b"old a");
    next_start(&fixture);
    assert_eq!(fixture.read("b.txt"), b"old a");
    assert_eq!(fixture.read("a.txt"), b"old a");
}

/// `c.txt` is two operations past the last one recorded: nothing touched it.
#[test]
fn a_file_whose_turn_never_came_stays_as_the_person_left_it() {
    let fixture = Fixture::new("never-reached");
    fixture.seed("d.txt", b"old d");
    let ops = vec![write("a.txt", X), write("b.txt", Y), write("c.txt", Y), write("d.txt", X)];
    dies_after(&fixture, ops, 1);
    fixture.seed("c.txt", Y);
    fs::remove_file(fixture.at("d.txt")).expect("the person deletes d.txt");
    next_start(&fixture);
    assert_eq!(fixture.read("c.txt"), Y);
    assert!(!fixture.exists("d.txt"));
    assert!(!fixture.exists("a.txt"));
}

#[test]
fn a_moved_file_still_goes_back_with_what_was_written_to_it_first() {
    let fixture = Fixture::new("moved-back");
    fixture.seed("from.txt", b"old");
    fixture.seed("to.txt", b"replaced");
    let ops = vec![
        FileOp::Move {
            from: "from.txt".into(),
            to: "to.txt".into(),
            overwrite: true,
            precondition: Precondition::Present,
        },
        write("z.txt", Y),
    ];
    dies_after(&fixture, ops, 1);
    assert_eq!(fixture.read("to.txt"), b"old");
    next_start(&fixture);
    assert_eq!(fixture.read("from.txt"), b"old");
    assert_eq!(fixture.read("to.txt"), b"replaced");
}

/// Both writes would make `made`; only the first got to.
#[test]
fn a_directory_two_writes_share_goes_with_the_one_that_was_reached() {
    for theirs in [false, true] {
        let fixture = Fixture::new("shared-directory");
        dies_after(&fixture, vec![write("made/a.txt", X), write("made/b.txt", Y)], 1);
        if theirs {
            fixture.seed("made/b.txt", X);
        }
        next_start(&fixture);
        assert!(!fixture.exists("made/a.txt"));
        assert_eq!(fixture.exists("made/b.txt"), theirs);
        assert_eq!(fixture.exists("made"), theirs);
    }
}

/// The marker up to 1.1.90.8: every digest, without saying of which file.
#[test]
fn a_marker_of_an_earlier_version_is_still_read() {
    let fixture = Fixture::new("earlier-marker");
    dies_after(&fixture, vec![write("a.txt", X), write("b.txt", Y)], 1);
    let marker = fixture.staging("t1").join(COMMIT_STARTED_FILE_NAME);
    fs::write(marker, format!("{}\n{}\ncomplete\n", hash_bytes(X), hash_bytes(Y))).unwrap();
    fixture.seed("b.txt", b"their own text");
    next_start(&fixture);
    assert_eq!(fixture.read("b.txt"), b"their own text");
    assert!(!fixture.exists("a.txt"));
}

/// After a crash the journal has no recursive pre-image for a directory move.
/// A later recovery must leave its contents where the person can reach them
/// and report that the transaction still needs attention, on both starts.
#[test]
fn a_whole_directory_moved_before_a_crash_keeps_edits_between_starts() {
    for case in ["unchanged", "edited", "added", "both-ends"] {
        let fixture = Fixture::new("moved-tree");
        fixture.seed("from/nested/text.txt", b"before the move");
        fixture.seed("from/untouched.bin", &[0, 1, 255]);
        let ops = vec![
            FileOp::Move {
                from: "from".into(),
                to: "to".into(),
                overwrite: false,
                precondition: Precondition::Present,
            },
            write("last.txt", Y),
        ];
        dies_after(&fixture, ops, 1);
        assert!(!fixture.exists("from"));
        assert_eq!(fixture.read("to/nested/text.txt"), b"before the move");
        let edited = matches!(case, "edited" | "both-ends");
        let added = matches!(case, "added" | "both-ends");
        if edited {
            fixture.seed("to/nested/text.txt", b"edited after the crash");
        }
        if added {
            fixture.seed("to/new/notes.txt", b"another new file");
        }
        if case == "both-ends" {
            fixture.seed("from/nested/text.txt", b"a new tree at the old name");
        }
        for start in [2_000, 3_000] {
            let report = recover(&fixture.root(), &fixture.state(), start, &FsLimits::DEFAULT)
                .expect("read the interrupted transaction");
            let wanted: &[u8] = if edited { b"edited after the crash" } else { b"before the move" };
            assert_eq!(fixture.read("to/nested/text.txt"), wanted);
            assert_eq!(fixture.read("to/untouched.bin"), [0, 1, 255]);
            if added {
                assert_eq!(fixture.read("to/new/notes.txt"), b"another new file");
            }
            if case == "both-ends" {
                assert_eq!(fixture.read("from/nested/text.txt"), b"a new tree at the old name");
            }
            assert!(!fixture.exists("last.txt"));
            assert!(report.rolled_back.is_empty(), "{case} {start}: {report:?}");
            assert!(report.completed.is_empty());
            assert_eq!(report.failed.len(), 1, "{case} {start}: {report:?}");
            let (transaction, error) = &report.failed[0];
            assert_eq!(*transaction, id("t1"));
            assert_eq!(error.path.as_deref().map(Path::new), Some(fixture.at("to").as_path()));
            assert_eq!(error.code, FsErrorCode::Io);
            assert_eq!(report.staging_removed, 0);
            assert!(fixture.staging("t1").is_dir());
        }
    }
}
