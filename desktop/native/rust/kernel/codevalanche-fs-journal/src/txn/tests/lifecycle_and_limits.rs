//! Transaction tests: the state machine, refusals, budgets, receipts and concurrency.

use super::*;

#[test]
fn the_state_machine_refuses_out_of_order_calls() {
    let fixture = Fixture::new("state-machine");
    let mut transaction = Transaction::begin(
        fixture.context(),
        plan(&fixture, "t1", vec![write("a.txt", b"a")]),
        16_000,
    )
    .expect("begin");

    assert_eq!(transaction.state(), TransactionState::Open);
    assert_eq!(transaction.id(), &id("t1"));

    let error = transaction.commit(16_001).expect_err("commit before prepare must refuse");
    assert_eq!(error.code, FsErrorCode::TransactionState);
    assert!(error.detail.contains("must be prepared"), "{}", error.detail);

    transaction.prepare(16_002).expect("prepare");
    assert_eq!(transaction.state(), TransactionState::Prepared);
    let error = transaction.prepare(16_003).expect_err("a second prepare must refuse");
    assert_eq!(error.code, FsErrorCode::TransactionState);

    transaction.commit(16_004).expect("commit");
    assert_eq!(transaction.state(), TransactionState::Committed);
    assert_eq!(
        transaction.commit(16_005).expect_err("a second commit must refuse").code,
        FsErrorCode::TransactionState
    );
    assert_eq!(
        transaction.rollback("too late", 16_006).expect_err("rollback after commit").code,
        FsErrorCode::TransactionState
    );
    assert_eq!(fixture.read("a.txt"), b"a");
}

#[test]
fn an_explicit_rollback_before_commit_undoes_the_staging_and_frees_the_root() {
    let fixture = Fixture::new("explicit-rollback");
    fixture.seed("a.txt", b"original");

    let mut transaction = Transaction::begin(
        fixture.context(),
        plan(&fixture, "t1", vec![write("a.txt", b"replacement")]),
        17_000,
    )
    .expect("begin");
    transaction.prepare(17_001).expect("prepare");

    let receipt = transaction.rollback("the user changed their mind", 17_002).expect("receipt");
    assert_eq!(receipt.state, TransactionState::RolledBack);
    assert_eq!(receipt.applied, 0);
    assert_eq!(receipt.refused, 0);
    assert!(!receipt.is_success());
    assert_eq!(fixture.read("a.txt"), b"original");
    assert_eq!(fixture.root_entries(), vec!["a.txt".to_owned()]);
    assert!(!fixture.state().join(LOCK_FILE_NAME).exists(), "the root must be free");
    assert!(!fixture.staging("t1").exists());

    match fixture.records().last().expect("last") {
        JournalRecord::Rollback { reason, .. } => {
            assert_eq!(reason, "the user changed their mind")
        }
        other => panic!("last record is {other:?}"),
    }
}

/// A killed process runs no destructors. `mem::forget` reproduces that
/// exactly: nothing is committed, nothing is rolled back, and the only
/// evidence is what already reached the platter.
#[test]
fn a_process_killed_after_prepare_leaves_a_recoverable_in_flight_transaction() {
    let fixture = Fixture::new("crash-after-prepare");
    fixture.seed("a.txt", b"the content that must survive");
    fixture.seed("b.txt", b"and this one");

    let ops = vec![write("a.txt", b"replacement a"), write("b.txt", b"replacement b")];
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 18_000).expect("begin");
    transaction.prepare(18_001).expect("prepare");

    // The lock guard is lifted out and held by the test, then forgotten
    // along with everything else. Every assertion below runs while the lock
    // file is still open and held, exactly as it would be after a kill —
    // the guard is only kept in scope so the fixture can delete its own
    // directory at the end, which Windows refuses while the holder's handle
    // denies delete-sharing.
    let held_after_the_crash = transaction.lock.take();
    std::mem::forget(transaction);

    // The recoverable state: both targets untouched, the intent and both
    // pre-images durable, and no commit.
    assert_eq!(fixture.read("a.txt"), b"the content that must survive");
    assert_eq!(fixture.read("b.txt"), b"and this one");
    let labels = fixture.labels();
    assert_eq!(labels, vec!["begin", "undo", "undo"]);
    assert!(!labels.contains(&"commit"));

    // The pre-images are in the store under the digests the journal names,
    // so a later process can undo this without the files it is undoing.
    let store = BlobStore::open(&fixture.state().join(BLOB_DIR_NAME)).expect("open blobs");
    for record in fixture.records() {
        if let JournalRecord::Undo { blob: Some(digest), .. } = record {
            assert!(store.has(&digest), "pre-image {digest} is missing");
        }
    }
    // And the lock is still held, because nobody released it: the root
    // stays fenced off until a recovery pass reclaims it.
    assert!(fixture.state().join(LOCK_FILE_NAME).exists());
    assert!(held_after_the_crash.is_some(), "the crash left a live lock guard");
    drop(held_after_the_crash);
}

#[test]
fn dropping_a_prepared_transaction_marks_it_abandoned_and_frees_the_root() {
    let fixture = Fixture::new("drop-abandoned");
    fixture.seed("a.txt", b"original");

    {
        let mut transaction = Transaction::begin(
            fixture.context(),
            plan(&fixture, "t1", vec![write("a.txt", b"replacement")]),
            19_000,
        )
        .expect("begin");
        transaction.prepare(19_001).expect("prepare");
    }

    assert_eq!(fixture.read("a.txt"), b"original");
    assert_eq!(fixture.labels(), vec!["begin", "undo", "abandoned"]);
    assert!(!fixture.state().join(LOCK_FILE_NAME).exists(), "Drop must give the root back");
    assert!(!fixture.staging("t1").exists());
    assert_eq!(
        fixture.root_entries(),
        vec!["a.txt".to_owned()],
        "the staged temp must not survive the drop"
    );

    // The abandoned record is a hint; the missing commit is the guarantee.
    assert!(!fixture.labels().contains(&"commit"));
}

#[test]
fn an_operation_that_reaches_into_the_state_directory_is_refused() {
    let fixture = Fixture::new("state-dir-target");
    let mut context = fixture.context();
    context.state_dir = fixture.at(".creator");

    let ops = vec![write(".creator/journal/journal-000000.log", b"forged")];
    let error = Transaction::begin(context.clone(), plan(&fixture, "t1", ops), 20_000)
        .expect_err("a plan must not rewrite its own journal");
    assert_eq!(error.code, FsErrorCode::InvalidPath);
    assert!(error.detail.contains("state directory"), "{}", error.detail);

    // A path merely sharing a prefix is fine: `.creatorish` is not inside
    // `.creator`.
    let ops = vec![write(".creatorish/notes.txt", b"fine")];
    execute(context, plan(&fixture, "t2", ops), 20_100).expect("sibling prefix is not inside");
}

/// `TransactionId` is a public tuple struct, so nothing stops a caller from
/// building one that never went through `parse` — and the id becomes a
/// directory name.
#[test]
fn a_transaction_id_that_could_leave_the_staging_directory_is_refused() {
    let fixture = Fixture::new("bad-id");
    let long = "a".repeat(65);
    for raw in ["../../escape", "a/b", "a\\b", "", ".hidden", "..", long.as_str()] {
        let plan = TransactionPlan {
            id: TransactionId(raw.to_owned()),
            root: fixture.root(),
            ops: vec![write("a.txt", b"a")],
            summary: "forged id".to_owned(),
        };
        let error = validate_plan(&plan, &FsLimits::DEFAULT).unwrap_err();
        assert_eq!(error.code, FsErrorCode::InvalidPath, "id {raw:?} was accepted");
        assert!(error.detail.contains("staging directory"), "{}", error.detail);
    }

    // And a legitimate id still passes the same gate.
    let good = TransactionPlan {
        id: id("run-42_a.1"),
        root: fixture.root(),
        ops: vec![write("a.txt", b"a")],
        summary: "good id".to_owned(),
    };
    validate_plan(&good, &FsLimits::DEFAULT).expect("a parsed id must be accepted");
}

#[test]
fn paths_outside_the_root_and_disagreeing_roots_are_refused() {
    let fixture = Fixture::new("root-discipline");

    let escaping = vec![
        PathBuf::from("../outside.txt"),
        PathBuf::from("a/../../outside.txt"),
        fixture.dir.join("elsewhere.txt"),
    ];
    for path in escaping {
        let ops = vec![FileOp::WriteFile {
            path: path.clone(),
            content: b"x".to_vec(),
            precondition: Precondition::None,
            create_parents: true,
        }];
        let error = execute(fixture.context(), plan(&fixture, "t1", ops), 21_000).unwrap_err();
        assert_eq!(
            error.code,
            FsErrorCode::PathEscape,
            "{} was not refused as an escape: {error}",
            path.display()
        );
        assert!(!fixture.dir.join("outside.txt").exists());
        assert!(!fixture.dir.join("elsewhere.txt").exists());
    }

    // A plan whose root is a different directory than the context's.
    let mut mismatched = plan(&fixture, "t1", vec![write("a.txt", b"a")]);
    mismatched.root = fixture.at("sub");
    let error = Transaction::begin(fixture.context(), mismatched, 21_100)
        .expect_err("two roots must refuse");
    assert_eq!(error.code, FsErrorCode::InvalidPath);
    assert!(error.detail.contains("exactly one root"), "{}", error.detail);
}

#[test]
fn the_payload_budget_is_enforced_across_the_whole_transaction() {
    let fixture = Fixture::new("payload-budget");
    let mut context = fixture.context();
    context.limits = FsLimits::TINY;

    let chunk = vec![0_u8; (FsLimits::TINY.max_transaction_bytes / 4) as usize];
    let ops: Vec<FileOp> = (0..5).map(|index| write(&format!("f{index}.bin"), &chunk)).collect();
    let error = execute(context, plan(&fixture, "t1", ops), 22_000)
        .expect_err("five quarter-budget writes must exceed the budget");
    assert_eq!(error.code, FsErrorCode::LimitExceeded);
    assert!(error.detail.contains("transaction payload"), "{}", error.detail);
    assert!(fixture.root_entries().is_empty());
}

#[test]
fn a_single_file_over_the_file_budget_is_refused_before_the_lock() {
    let fixture = Fixture::new("file-budget");
    let mut context = fixture.context();
    context.limits = FsLimits::TINY;
    let oversize = vec![0_u8; (FsLimits::TINY.max_file_bytes + 1) as usize];

    let error = execute(context, plan(&fixture, "t1", vec![write("big.bin", &oversize)]), 23_000)
        .expect_err("an oversize payload must refuse");
    assert_eq!(error.code, FsErrorCode::LimitExceeded);
    assert!(!fixture.state().join(LOCK_FILE_NAME).exists());
}

#[test]
fn a_recursive_delete_over_the_walk_budget_refuses_before_it_deletes() {
    let fixture = Fixture::new("walk-budget");
    for index in 0..80 {
        fixture.seed(&format!("tree/f{index}.txt"), b"x");
    }
    let mut context = fixture.context();
    context.limits = FsLimits { max_walk_entries: 16, ..FsLimits::DEFAULT };

    let ops = vec![FileOp::DeleteDir { path: PathBuf::from("tree"), recursive: true }];
    let error = execute(context, plan(&fixture, "t1", ops), 24_000)
        .expect_err("the walk budget must refuse");
    assert_eq!(error.code, FsErrorCode::LimitExceeded);
    assert!(error.detail.contains("16 entries"), "{}", error.detail);
    assert_eq!(fixture.read("tree/f0.txt"), b"x", "a refused walk must delete nothing");
}

#[test]
fn a_receipt_round_trips_through_the_cockpit_wire_form() {
    let fixture = Fixture::new("receipt-wire");
    fixture.seed("a.txt", b"before");
    let receipt = execute(
        fixture.context(),
        plan(&fixture, "run-42", vec![write("a.txt", b"after")]),
        25_000,
    )
    .expect("commit");

    let json = serde_json::to_string(&receipt).expect("serialize");
    assert!(json.contains("\"state\":\"committed\""), "{json}");
    assert!(json.contains("\"undoBlobs\""), "{json}");
    assert!(json.contains("\"startedMs\":25000"), "{json}");
    assert!(json.contains("\"finishedMs\":25000"), "{json}");
    assert!(json.contains("\"id\":\"run-42\""), "{json}");

    let back: TransactionReceipt = serde_json::from_str(&json).expect("deserialize");
    assert_eq!(back, receipt);

    for (state, wire) in [
        (TransactionState::Open, "\"open\""),
        (TransactionState::Prepared, "\"prepared\""),
        (TransactionState::Committed, "\"committed\""),
        (TransactionState::RolledBack, "\"rolled_back\""),
        (TransactionState::Failed, "\"failed\""),
    ] {
        assert_eq!(serde_json::to_string(&state).expect("serialize"), wire);
        assert_eq!(state.as_str(), wire.trim_matches('"'));
    }
    assert!(TransactionState::Committed.is_terminal());
    assert!(!TransactionState::Prepared.is_terminal());
}

#[test]
fn a_delete_of_an_absent_file_is_a_no_op_not_a_failure() {
    let fixture = Fixture::new("delete-absent");
    let ops = vec![FileOp::DeleteFile {
        path: PathBuf::from("never-existed.txt"),
        precondition: Precondition::None,
    }];
    let receipt = execute(fixture.context(), plan(&fixture, "t1", ops), 26_000)
        .expect("a delete that races another delete succeeded either way");

    assert!(receipt.is_success());
    assert_eq!(receipt.applied, 0);
    assert_eq!(receipt.refused, 0);
    assert_eq!(receipt.outcomes.len(), 1);
    match &receipt.outcomes[0] {
        OpOutcome::NoOp { reason, path } => {
            assert!(reason.contains("already absent"), "{reason}");
            assert_eq!(path, &PathBuf::from("never-existed.txt"));
        }
        other => panic!("unexpected outcome {other:?}"),
    }
}

#[test]
fn a_move_onto_an_existing_file_needs_overwrite() {
    let fixture = Fixture::new("move-overwrite");
    fixture.seed("from.txt", b"source");
    fixture.seed("to.txt", b"destination");

    let refusing = vec![FileOp::Move {
        from: PathBuf::from("from.txt"),
        to: PathBuf::from("to.txt"),
        overwrite: false,
        precondition: Precondition::Present,
    }];
    let receipt = execute(fixture.context(), plan(&fixture, "t1", refusing), 27_000)
        .expect("a refusal during commit is a rolled-back receipt");
    assert_eq!(receipt.state, TransactionState::RolledBack);
    assert_eq!(receipt.refused, 1);
    assert_eq!(fixture.read("from.txt"), b"source");
    assert_eq!(fixture.read("to.txt"), b"destination");

    let allowing = vec![FileOp::Move {
        from: PathBuf::from("from.txt"),
        to: PathBuf::from("to.txt"),
        overwrite: true,
        precondition: Precondition::Present,
    }];
    let receipt = execute(fixture.context(), plan(&fixture, "t2", allowing), 27_100)
        .expect("overwrite permits the move");
    assert!(receipt.is_success());
    assert_eq!(fixture.read("to.txt"), b"source");
    assert!(!fixture.exists("from.txt"));
}

#[test]
fn a_read_only_file_is_replaced_and_its_flag_survives_a_rollback() {
    let fixture = Fixture::new("read-only");
    fixture.seed("locked.txt", b"protected content");
    let mut permissions = fs::metadata(fixture.at("locked.txt")).expect("meta").permissions();
    permissions.set_readonly(true);
    fs::set_permissions(fixture.at("locked.txt"), permissions).expect("chmod");

    let ops = vec![write("locked.txt", b"replacement"), write("trigger.txt", b"x")];
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 28_000).expect("begin");
    transaction.prepare(28_001).expect("prepare");
    transaction.fail_commit_before_op(1);
    transaction.commit(28_002).expect("receipt");

    assert_eq!(fixture.read("locked.txt"), b"protected content");
    assert!(
        fs::metadata(fixture.at("locked.txt")).expect("meta").permissions().readonly(),
        "a rollback must not leave the user's file less protected than it was"
    );
}

#[test]
fn concurrent_transactions_on_one_root_are_serialised_not_interleaved() {
    let fixture = Fixture::new("serialised");
    let context = TransactionContext {
        root: fixture.root(),
        state_dir: fixture.state(),
        limits: FsLimits { lock_wait_ms: 10_000, ..FsLimits::DEFAULT },
        commit_observer: None,
    };
    fixture.seed("shared.txt", b"seed");

    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..4_usize)
            .map(|worker| {
                let context = context.clone();
                let root = fixture.root();
                scope.spawn(move || {
                    for round in 0..3_usize {
                        let payload = format!("worker {worker} round {round}");
                        let plan = TransactionPlan {
                            id: id(&format!("w{worker}-r{round}")),
                            root: root.clone(),
                            ops: vec![write("shared.txt", payload.as_bytes())],
                            summary: payload.clone(),
                        };
                        let receipt = execute(context.clone(), plan, 29_000)
                            .expect("every transaction must get its turn");
                        assert!(receipt.is_success());
                    }
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("worker thread");
        }
    });

    // Whoever went last, the file is exactly one worker's payload — never a
    // mixture — and the journal is a clean sequence of complete
    // transactions.
    let final_content = String::from_utf8(fixture.read("shared.txt")).expect("utf8");
    assert!(final_content.starts_with("worker "), "{final_content}");

    let labels = fixture.labels();
    assert_eq!(labels.iter().filter(|label| **label == "begin").count(), 12);
    assert_eq!(labels.iter().filter(|label| **label == "commit").count(), 12);
    assert!(!labels.contains(&"rollback"));
    assert!(!fixture.state().join(LOCK_FILE_NAME).exists());
}

#[test]
fn subtree_containment_folds_case_but_never_matches_a_sibling_prefix() {
    let parse = |raw: &str| SafeRelPath::parse(Path::new(raw)).expect("safe path");
    assert!(is_at_or_under(&parse("work"), &parse("work")));
    assert!(is_at_or_under(&parse("work/a"), &parse("work")));
    assert!(is_at_or_under(&parse("WORK/a"), &parse("work")));
    assert!(is_at_or_under(&parse("work/a"), &parse("WORK")));
    assert!(is_at_or_under(&parse("anything"), &parse("")));
    // The trap this exists to close: a sweep of `work` reaching `workshop`.
    assert!(!is_at_or_under(&parse("workshop"), &parse("work")));
    assert!(!is_at_or_under(&parse("workshop/a"), &parse("work")));
    assert!(!is_at_or_under(&parse("w"), &parse("work")));
    assert!(!is_at_or_under(&parse("other/work"), &parse("work")));
}
