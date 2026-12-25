//! Records of one id in an order that is damaged, or that is a second use.
use super::*;

#[test]
fn a_record_before_its_begin_is_impossible() {
    let scratch = Scratch::new("beforebegin");
    scratch.journal(&[applied("tx1", 0, "a.txt"), begin("tx1", &scratch.root(), 1)], &limits());
    let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
    let TransactionVerdict::Impossible { reason, .. } = verdict_for(&plan, "tx1") else {
        panic!("expected Impossible");
    };
    assert!(reason.contains("precedes the `begin` record"), "{reason}");
}

#[test]
fn two_begins_for_one_id_are_impossible() {
    let scratch = Scratch::new("twobegins");
    scratch.journal(
        &[begin("tx1", &scratch.root(), 1), begin("tx1", &scratch.root(), 1)],
        &limits(),
    );
    let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
    let TransactionVerdict::Impossible { reason, .. } = verdict_for(&plan, "tx1") else {
        panic!("expected Impossible");
    };
    assert!(reason.contains("two `begin` records"), "{reason}");
}

#[test]
fn closed_transactions_that_share_an_id_are_separate() {
    let scratch = Scratch::new("sharedid");
    let digest = scratch.put_blob(b"before", &limits());
    let first = [
        begin("tx1", &scratch.root(), 1),
        undo("tx1", "a.txt", Some(&digest), file_meta(6)),
        applied("tx1", 0, "a.txt"),
        commit("tx1", 1),
    ];
    let undone = [
        begin("tx1", &scratch.root(), 1),
        undo("tx1", "b.txt", None, FileMeta::ABSENT),
        applied("tx1", 0, "b.txt"),
        rollback("tx1"),
    ];
    scratch.journal(&[&first[..], &undone[..], &first[..]].concat(), &limits());
    scratch.file("a.txt", b"after");
    scratch.file("b.txt", b"mine");
    let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
    assert!(report.failed.is_empty(), "{:?}", report.failed);
    assert_eq!(report.left_alone, vec![id("tx1")]);
    assert_eq!(report.blobs_pruned, 1);
    assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"after");
    assert_eq!(fs::read(scratch.root().join("b.txt")).expect("read"), b"mine");
    assert!(recover(&scratch.root(), &scratch.state(), 6_000, &limits()).expect("again").is_clean());
}

#[test]
fn a_shared_id_keeps_the_old_content_of_a_use_that_was_rolled_back() {
    for last_is_undone in [false, true] {
        let scratch = Scratch::new(if last_is_undone { "undonelast" } else { "undonefirst" });
        let saved = scratch.put_blob(b"before a.txt", &limits());
        let undone = scratch.put_blob(b"before b.txt", &limits());
        let commit_use = [
            begin("tx1", &scratch.root(), 1),
            undo("tx1", "a.txt", Some(&saved), file_meta(12)),
            applied("tx1", 0, "a.txt"),
            commit("tx1", 1),
        ];
        let undone_use = [
            begin("tx1", &scratch.root(), 1),
            undo("tx1", "b.txt", Some(&undone), file_meta(12)),
            applied("tx1", 0, "b.txt"),
            rollback("tx1"),
        ];
        let uses =
            if last_is_undone { [commit_use, undone_use] } else { [undone_use, commit_use] };
        scratch.journal(&uses.concat(), &limits());
        // The app stopped before the rollback put this file back.
        scratch.file("b.txt", b"half");
        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        assert_eq!(report.blobs_pruned, 1, "only the committed use's content goes");
        let store = BlobStore::open(&scratch.state().join(BLOB_DIR_NAME)).expect("store");
        assert_eq!(store.get_bytes(&undone, &limits()).expect("kept"), b"before b.txt");
        assert!(store.get_bytes(&saved, &limits()).is_err());
        assert_eq!(fs::read(scratch.root().join("b.txt")).expect("read"), b"half");
        let again = recover(&scratch.root(), &scratch.state(), 6_000, &limits()).expect("again");
        assert!(again.is_clean());
    }
}

#[test]
fn an_app_that_stopped_before_noting_a_replaced_file_keeps_its_old_content() {
    let scratch = Scratch::new("unnoted");
    let old = scratch.put_blob(b"before", &limits());
    let undone = scratch.put_blob(b"put back", &limits());
    scratch.journal(
        &[
            begin("tx0", &scratch.root(), 1),
            undo("tx0", "b.txt", Some(&undone), file_meta(8)),
            applied("tx0", 0, "b.txt"),
            rollback("tx0"),
            begin("tx1", &scratch.root(), 1),
            undo("tx1", "a.txt", Some(&old), file_meta(6)),
        ],
        &limits(),
    );
    scratch.file("a.txt", b"half");
    for start in 0..3 {
        let report = recover(&scratch.root(), &scratch.state(), 5_000 + start, &limits()).expect("recover");
        assert!(report.failed.is_empty(), "{:?}", report.failed);
        let store = BlobStore::open(&scratch.state().join(BLOB_DIR_NAME)).expect("store");
        assert_eq!(store.get_bytes(&old, &limits()).expect("kept"), b"before", "start {start}");
        assert!(!store.has(&undone), "a finished rollback leaves nothing behind");
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"half");
    }
}

#[test]
fn a_shared_id_is_refused_while_one_use_is_open_or_damaged() {
    let abandoned = JournalRecord::Abandoned { id: id("tx1"), detail: "x".to_owned(), at_ms: 1_003 };
    let root = PathBuf::from("root");
    let (b, a, c) = (begin("tx1", &root, 1), applied("tx1", 0, "a.txt"), commit("tx1", 1));
    for (name, records) in [
        ("begun", vec![&b, &a, &c, &b]),
        ("applied", vec![&b, &a, &c, &b, &a]),
        ("openfirst", vec![&b, &a, &b, &a, &c]),
        ("lostbegin", vec![&b, &a, &c, &a, &c, &b, &a, &c]),
        ("abandoned", vec![&b, &a, &abandoned, &b, &a, &c]),
    ] {
        let scratch = Scratch::new(name);
        let digest = scratch.put_blob(b"before", &limits());
        let mut all = vec![begin("tx1", &root, 1), undo("tx1", "a.txt", Some(&digest), file_meta(6)), c.clone()];
        all.extend(records.into_iter().cloned());
        scratch.journal(&all, &limits());
        scratch.file("a.txt", b"after");
        let report = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
        assert_eq!(report.failed.len(), 1, "{name}");
        assert!(report.rolled_back.is_empty() && report.left_alone.is_empty(), "{name}");
        assert_eq!(report.blobs_pruned, 0, "{name}: the evidence stays");
        assert_eq!(fs::read(scratch.root().join("a.txt")).expect("read"), b"after", "{name}");
    }
}

#[test]
fn a_record_after_the_commit_is_impossible() {
    let scratch = Scratch::new("aftercommit");
    scratch.journal(
        &[begin("tx1", &scratch.root(), 1), commit("tx1", 1), applied("tx1", 0, "a.txt")],
        &limits(),
    );
    let plan = plan_recovery(&scratch.state(), &limits()).expect("plan");
    let TransactionVerdict::Impossible { reason, .. } = verdict_for(&plan, "tx1") else {
        panic!("expected Impossible, got {:?}", verdict_for(&plan, "tx1"));
    };
    assert!(reason.contains("follows the `commit` record"), "{reason}");
}

#[test]
fn an_abandoned_transaction_stays_impossible_forever() {
    let scratch = Scratch::new("abandoned");
    scratch.journal(
        &[
            begin("tx1", &scratch.root(), 1),
            applied("tx1", 0, "a.txt"),
            JournalRecord::Abandoned {
                id: id("tx1"),
                detail: "operator stopped here".to_owned(),
                at_ms: 1_004,
            },
        ],
        &limits(),
    );
    let staging = scratch.staging("tx1");

    let first = recover(&scratch.root(), &scratch.state(), 5_000, &limits()).expect("recover");
    assert_eq!(first.failed.len(), 1);
    assert!(first.failed[0].1.detail.contains("operator stopped here"));
    assert!(staging.exists(), "an abandoned transaction keeps its evidence");

    let second = recover(&scratch.root(), &scratch.state(), 6_000, &limits()).expect("recover");
    assert_eq!(second.failed.len(), 1, "the refusal repeats rather than fading away");
    assert_eq!(second.staging_removed, 0);
    assert_eq!(second.blobs_pruned, 0);
}
