use super::*;

use crate::journal;
use crate::meta::hash_bytes;

mod edited_between_starts;
mod edited_while_preparing;
mod lifecycle_and_limits;
mod rollback_crashes;
mod unchanged_files;


/// A scratch workspace that removes itself even when a test fails, and can
/// remove read-only files, which Windows otherwise refuses to delete.
struct Fixture {
    dir: PathBuf,
}

impl Fixture {
    fn new(test: &str) -> Self {
        let dir =
            std::env::temp_dir().join(format!("codevalanche-fs-txn-{test}-{}", std::process::id()));
        let _ = force_remove_tree(&dir);
        fs::create_dir_all(dir.join("root")).expect("create root");
        fs::create_dir_all(dir.join("state")).expect("create state dir");
        Self { dir }
    }

    fn root(&self) -> PathBuf {
        self.dir.join("root")
    }

    fn state(&self) -> PathBuf {
        self.dir.join("state")
    }

    fn context(&self) -> TransactionContext {
        TransactionContext {
            root: self.root(),
            state_dir: self.state(),
            limits: FsLimits::DEFAULT,
            commit_observer: None,
        }
    }

    fn at(&self, rel: &str) -> PathBuf {
        let mut path = self.root();
        for component in rel.split('/') {
            path.push(component);
        }
        path
    }

    fn seed(&self, rel: &str, bytes: &[u8]) {
        let path = self.at(rel);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parents");
        }
        fs::write(&path, bytes).expect("seed file");
    }

    fn read(&self, rel: &str) -> Vec<u8> {
        fs::read(self.at(rel)).unwrap_or_else(|error| panic!("read {rel}: {error}"))
    }

    fn exists(&self, rel: &str) -> bool {
        self.at(rel).symlink_metadata().is_ok()
    }

    fn records(&self) -> Vec<JournalRecord> {
        journal::read_dir(&self.state().join(JOURNAL_DIR_NAME), &FsLimits::DEFAULT)
            .expect("read journal")
            .records
    }

    fn labels(&self) -> Vec<&'static str> {
        self.records().iter().map(JournalRecord::label).collect()
    }

    fn staging(&self, id: &str) -> PathBuf {
        self.state().join(STAGING_DIR_NAME).join(id)
    }

    /// Root entries that are not staging litter.
    ///
    /// A prepared write beside an *existing* target leaves a
    /// `.creator-tmp-*` file by design — it is a hidden sibling, not a
    /// change to anything the caller named, and it is what lets the
    /// publishing step be a single rename. "Prepare changed nothing" is a
    /// claim about the named paths.
    fn published_root_entries(&self) -> Vec<String> {
        self.root_entries()
            .into_iter()
            .filter(|name| !name.starts_with(crate::atomic::DEFAULT_TEMP_PREFIX))
            .collect()
    }

    /// Files directly under the root, so a test can assert that a refusal
    /// left no staging litter behind.
    fn root_entries(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(self.root())
            .expect("list root")
            .map(|entry| entry.expect("entry").file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = force_remove_tree(&self.dir);
    }
}

/// Clears read-only on every file under `root` with an explicit stack, then
/// removes the tree.
fn force_remove_tree(root: &Path) -> std::io::Result<()> {
    if fs::symlink_metadata(root).is_err() {
        return Ok(());
    }
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(listing) = fs::read_dir(&dir) else { continue };
        for entry in listing.flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => stack.push(path),
                Ok(_) => {
                    if let Ok(metadata) = fs::metadata(&path) {
                        let mut permissions = metadata.permissions();
                        if permissions.readonly() {
                            #[allow(clippy::permissions_set_readonly_false)]
                            permissions.set_readonly(false);
                            let _ = fs::set_permissions(&path, permissions);
                        }
                    }
                }
                Err(_) => {}
            }
        }
    }
    fs::remove_dir_all(root)
}

fn id(raw: &str) -> TransactionId {
    TransactionId::parse(raw).expect("transaction id")
}

fn plan(fixture: &Fixture, raw_id: &str, ops: Vec<FileOp>) -> TransactionPlan {
    TransactionPlan {
        id: id(raw_id),
        root: fixture.root(),
        ops,
        summary: format!("test plan {raw_id}"),
    }
}

fn write(path: &str, content: &[u8]) -> FileOp {
    FileOp::WriteFile {
        path: PathBuf::from(path),
        content: content.to_vec(),
        precondition: Precondition::None,
        create_parents: true,
    }
}

fn write_if(path: &str, content: &[u8], precondition: Precondition) -> FileOp {
    FileOp::WriteFile {
        path: PathBuf::from(path),
        content: content.to_vec(),
        precondition,
        create_parents: true,
    }
}

#[test]
fn a_corrupt_existing_preimage_refuses_prepare_before_user_files_change() {
    let fixture = Fixture::new("corrupt-existing-preimage");
    let original = b"the only intact copy of the user's source";
    fixture.seed("source.txt", original);
    let store = BlobStore::open(&fixture.state().join(BLOB_DIR_NAME)).expect("blob store");
    let digest = store.put_file(&fixture.at("source.txt"), &FsLimits::DEFAULT)
        .expect("capture the initial preimage");
    let corrupt_path = store.root().join(&digest[..2]).join(&digest[2..]);
    fs::write(corrupt_path, b"truncated prior backup").expect("simulate stored corruption");

    let mut transaction = Transaction::begin(
        fixture.context(),
        plan(&fixture, "rewrite", vec![
            write("source.txt", b"replacement"),
            write("trigger.txt", b"later operation"),
        ]),
        1_000,
    ).expect("begin transaction");
    let preparation = transaction.prepare(1_001);
    // On the defective path, actually attempt the write and rollback: this
    // demonstrates why checking the preimage only at restore time is late.
    let rollback = if preparation.is_ok() {
        transaction.fail_commit_before_op(1);
        Some(transaction.commit(1_002))
    } else {
        None
    };
    assert_eq!(fixture.read("source.txt"), original,
        "corrupt undo admission lost the original; rollback={rollback:?}");
    let error = preparation.expect_err("a corrupt preimage must refuse before commit");
    assert_eq!(error.code, FsErrorCode::JournalCorrupt);
    assert_eq!(transaction.state(), TransactionState::Failed);
    assert!(!fixture.exists("trigger.txt"));
    assert!(!fixture.labels().contains(&"commit"));
}

fn custodied_fixture_plan(fixture: &Fixture, raw_id: &str) -> TransactionPlan {
    plan(
        fixture,
        raw_id,
        vec![
            FileOp::Move {
                from: PathBuf::from("pending.slot"),
                to: PathBuf::from("final.slot"),
                overwrite: false,
                precondition: Precondition::ContentHash { sha256: hash_bytes(b"pending") },
            },
            FileOp::CustodiedReplace {
                staging: PathBuf::from("index.pending"),
                target: PathBuf::from("index.json"),
                replaced: PathBuf::from("index.replaced"),
                content: b"new-index".to_vec(),
                precondition: Precondition::ContentHash { sha256: hash_bytes(b"old-index") },
            },
            FileOp::DeleteFile {
                path: PathBuf::from("old.slot"),
                precondition: Precondition::ContentHash { sha256: hash_bytes(b"old-slot") },
            },
        ],
    )
}

#[test]
fn custodied_executor_records_one_common_durable_transaction() {
    let fixture = Fixture::new("custodied-commit");
    fixture.seed("pending.slot", b"pending");
    fixture.seed("index.json", b"old-index");
    fixture.seed("old.slot", b"old-slot");
    let transaction_id = id("custodied-commit");
    let mut transaction = Transaction::begin(
        fixture.context(),
        custodied_fixture_plan(&fixture, transaction_id.as_str()),
        1_000,
    )
    .expect("begin");
    transaction.prepare(1_001).expect("prepare");
    transaction.arm_custodied(1_001).expect("arm");
    for index in 0..3 {
        transaction
            .apply_custodied(index, 1_002 + index as i64, |operation| {
                let io = |error: std::io::Error| FsError::new(FsErrorCode::Io, error.to_string());
                match operation {
                    FileOp::Move { from, to, .. } => {
                        fs::rename(
                            fixture.at(from.to_str().unwrap()),
                            fixture.at(to.to_str().unwrap()),
                        )
                        .map_err(io)?;
                    }
                    FileOp::CustodiedReplace { staging, target, content, .. } => {
                        fs::write(fixture.at(staging.to_str().unwrap()), content).map_err(io)?;
                        fs::remove_file(fixture.at(target.to_str().unwrap())).map_err(io)?;
                        fs::rename(
                            fixture.at(staging.to_str().unwrap()),
                            fixture.at(target.to_str().unwrap()),
                        )
                        .map_err(io)?;
                    }
                    FileOp::DeleteFile { path, .. } => {
                        fs::remove_file(fixture.at(path.to_str().unwrap())).map_err(io)?;
                    }
                    other => panic!("unexpected custodied op {other:?}"),
                }
                Ok(())
            })
            .expect("apply custodied op");
    }
    let receipt = transaction.commit_custodied(1_010).expect("commit");
    assert!(receipt.is_success());
    assert_eq!(receipt.applied, 3);
    assert_eq!(fixture.read("final.slot"), b"pending");
    assert_eq!(fixture.read("index.json"), b"new-index");
    assert!(!fixture.exists("old.slot"));
    assert!(matches!(
            crate::recovery::transaction_verdict(
                &fixture.state(),
                &transaction_id,
                &FsLimits::DEFAULT,
            )
            .unwrap(),
            Some(crate::recovery::TransactionVerdict::Complete { applied: 3, .. })
        ));
}

#[test]
fn deferred_custodied_failure_is_rolled_back_from_durable_preimages() {
    let fixture = Fixture::new("custodied-recovery");
    fixture.seed("pending.slot", b"pending");
    fixture.seed("index.json", b"old-index");
    fixture.seed("old.slot", b"old-slot");
    let mut transaction = Transaction::begin(
        fixture.context(),
        custodied_fixture_plan(&fixture, "custodied-recovery"),
        2_000,
    )
    .expect("begin");
    transaction.prepare(2_001).expect("prepare");
    transaction.arm_custodied(2_001).expect("arm");
    transaction
        .apply_custodied(0, 2_002, |operation| {
            let FileOp::Move { from, to, .. } = operation else { panic!("first op was not move") };
            fs::rename(fixture.at(from.to_str().unwrap()), fixture.at(to.to_str().unwrap()))
                .map_err(|error| FsError::new(FsErrorCode::Io, error.to_string()))
        })
        .expect("apply slot move");
    transaction.defer_custodied_recovery();
    drop(transaction);

    let report =
        crate::recovery::recover(&fixture.root(), &fixture.state(), 3_000, &FsLimits::DEFAULT)
            .expect("recover");
    assert_eq!(report.rolled_back, vec![id("custodied-recovery")]);
    assert_eq!(fixture.read("pending.slot"), b"pending");
    assert!(!fixture.exists("final.slot"));
    assert_eq!(fixture.read("index.json"), b"old-index");
    assert_eq!(fixture.read("old.slot"), b"old-slot");
}

#[test]
fn five_writes_commit_and_every_file_holds_exactly_the_intended_bytes() {
    let fixture = Fixture::new("five-writes");
    fixture.seed("existing.txt", b"the old content");

    let payloads: [(&str, &[u8]); 5] = [
        ("existing.txt", b"replaced"),
        ("fresh.txt", b"brand new"),
        ("nested/deep/file.rs", b"fn main() {}"),
        ("empty.bin", b""),
        ("binary.bin", &[0_u8, 1, 2, 255, 254]),
    ];
    let ops: Vec<FileOp> = payloads.iter().map(|(path, bytes)| write(path, bytes)).collect();

    let receipt = execute(fixture.context(), plan(&fixture, "t1", ops), 1_000)
        .expect("transaction must commit");

    assert!(receipt.is_success(), "{receipt:?}");
    assert_eq!(receipt.state, TransactionState::Committed);
    assert_eq!(receipt.applied, 5);
    assert_eq!(receipt.refused, 0);
    assert_eq!(receipt.started_ms, 1_000);
    assert_eq!(receipt.finished_ms, 1_000);
    assert_eq!(receipt.id, id("t1"));

    for (path, bytes) in payloads {
        assert_eq!(fixture.read(path), bytes, "wrong content at {path}");
    }
    // Exactly one pre-image existed, so exactly one blob is referenced.
    assert_eq!(
        receipt.undo_blobs.get("existing.txt"),
        Some(&hash_bytes(b"the old content")),
        "{:?}",
        receipt.undo_blobs
    );
    assert_eq!(receipt.undo_blobs.len(), 1);
    assert!(!fixture.staging("t1").exists(), "the staging area must be removed");
}

#[test]
fn a_precondition_failure_on_the_fourth_op_leaves_zero_of_the_five_changes_visible() {
    let fixture = Fixture::new("precondition-op4");
    fixture.seed("a.txt", b"a");
    fixture.seed("b.txt", b"b");
    fixture.seed("guarded.txt", b"what the caller last read");

    let stale = hash_bytes(b"what the caller thinks is there");
    let ops = vec![
        write("a.txt", b"new a"),
        write("b.txt", b"new b"),
        write("c.txt", b"new c"),
        write_if("guarded.txt", b"new guarded", Precondition::ContentHash { sha256: stale }),
        write("e.txt", b"new e"),
    ];

    let error = execute(fixture.context(), plan(&fixture, "t1", ops), 2_000)
        .expect_err("a stale baseline must refuse the whole transaction");
    assert_eq!(error.code, FsErrorCode::StaleBaseline);
    assert_eq!(error.path.as_deref(), Some("guarded.txt"));
    assert!(error.detail.contains("expected content"), "{}", error.detail);
    assert!(error.detail.contains("found"), "{}", error.detail);

    assert_eq!(fixture.read("a.txt"), b"a");
    assert_eq!(fixture.read("b.txt"), b"b");
    assert!(!fixture.exists("c.txt"));
    assert_eq!(fixture.read("guarded.txt"), b"what the caller last read");
    assert!(!fixture.exists("e.txt"));
    assert_eq!(
        fixture.root_entries(),
        vec!["a.txt".to_owned(), "b.txt".to_owned(), "guarded.txt".to_owned()],
        "a refusal must not leave staged temp files behind"
    );

    // Nothing was captured, because nothing had been reached.
    assert_eq!(fixture.labels(), vec!["begin", "rollback"]);
}

#[test]
fn a_failure_during_commit_restores_the_earlier_ops_byte_for_byte() {
    let fixture = Fixture::new("commit-failure");
    let originals: [(&str, &[u8]); 3] = [
        ("one.txt", b"original one"),
        ("two.bin", &[9_u8; 4096]),
        ("three.txt", b"original three"),
    ];
    for (path, bytes) in originals {
        fixture.seed(path, bytes);
    }

    let ops = vec![
        write("one.txt", b"rewritten one"),
        write("two.bin", &[7_u8; 8192]),
        write("three.txt", b"rewritten three"),
    ];
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 3_000).expect("begin");
    transaction.prepare(3_001).expect("prepare");
    transaction.fail_commit_before_op(2);

    let receipt = transaction.commit(3_002).expect("a rollback is a receipt, not an error");
    assert_eq!(receipt.state, TransactionState::RolledBack);
    assert!(!receipt.is_success());
    assert_eq!(receipt.applied, 0, "nothing survived, so nothing is reported as applied");
    assert_eq!(receipt.refused, 3, "two undone plus the one that failed");

    for (path, bytes) in originals {
        assert_eq!(fixture.read(path), bytes, "{path} was not restored byte for byte");
    }
    assert_eq!(
        fixture.root_entries(),
        vec!["one.txt".to_owned(), "three.txt".to_owned(), "two.bin".to_owned()]
    );
    assert_eq!(transaction.state(), TransactionState::RolledBack);
}

#[test]
fn delete_and_recreate_in_one_transaction_is_conflicting_ops() {
    let fixture = Fixture::new("conflicting");
    fixture.seed("a.txt", b"a");

    let ops = vec![
        FileOp::DeleteFile { path: PathBuf::from("a.txt"), precondition: Precondition::Present },
        write("a.txt", b"recreated"),
    ];
    let error = execute(fixture.context(), plan(&fixture, "t1", ops), 4_000)
        .expect_err("two operations on one path must refuse");

    assert_eq!(error.code, FsErrorCode::ConflictingOps);
    assert_eq!(error.path.as_deref(), Some("a.txt"));
    assert!(error.detail.contains("operation 0 (deleteFile)"), "{}", error.detail);
    assert!(error.detail.contains("operation 1 (writeFile)"), "{}", error.detail);
    assert_eq!(fixture.read("a.txt"), b"a");
    // Refused before anything was created, including the lock.
    assert!(!fixture.state().join(LOCK_FILE_NAME).exists());
}

#[test]
fn case_only_differences_still_count_as_the_same_path() {
    let fixture = Fixture::new("case-conflict");
    let ops = vec![write("Src/Main.rs", b"one"), write("src/main.rs", b"two")];
    let error = execute(fixture.context(), plan(&fixture, "t1", ops), 4_100)
        .expect_err("one file cannot be written by two operations");
    assert_eq!(error.code, FsErrorCode::ConflictingOps);
}

#[test]
fn one_operation_naming_the_same_path_twice_is_conflicting_ops() {
    let fixture = Fixture::new("self-copy");
    fixture.seed("a.txt", b"a");
    let ops = vec![FileOp::Copy {
        from: PathBuf::from("a.txt"),
        to: PathBuf::from("A.TXT"),
        overwrite: true,
    }];
    let error = execute(fixture.context(), plan(&fixture, "t1", ops), 4_200).unwrap_err();
    assert_eq!(error.code, FsErrorCode::ConflictingOps);
    assert!(
        error.detail.contains("both its source and its destination"),
        "a single operation must not be reported as conflicting with itself: {}",
        error.detail
    );
    assert_eq!(fixture.read("a.txt"), b"a");
}

#[test]
fn a_move_into_its_own_subtree_is_refused() {
    let fixture = Fixture::new("move-into-self");
    fixture.seed("tree/file.txt", b"x");

    // The last pair is the one a byte-exact containment check would miss:
    // on Windows `TREE/inner` is inside `tree`.
    for (from, to) in [
        ("tree", "tree/inner"),
        ("tree", "tree"),
        ("tree", "TREE/inner"),
        ("tree", "tree/a/b/c.txt"),
    ] {
        let ops = vec![FileOp::Move {
            from: PathBuf::from(from),
            to: PathBuf::from(to),
            overwrite: false,
            precondition: Precondition::Present,
        }];
        let error = execute(fixture.context(), plan(&fixture, "t1", ops), 5_000).unwrap_err();
        assert_eq!(error.code, FsErrorCode::InvalidPath, "`{from}` -> `{to}`: {error}");
        assert!(error.detail.contains("inside itself"), "{}", error.detail);
        assert!(error.detail.contains(from), "detail must name the source: {}", error.detail);
    }
    assert_eq!(fixture.read("tree/file.txt"), b"x");
    assert!(!fixture.state().join(LOCK_FILE_NAME).exists(), "refused before the lock");
}

#[test]
fn the_journal_of_a_commit_reads_begin_undos_applieds_commit() {
    let fixture = Fixture::new("journal-commit");
    fixture.seed("a.txt", b"a");
    fixture.seed("b.txt", b"b");
    fixture.seed("c.txt", b"c");

    let ops = vec![write("a.txt", b"A"), write("b.txt", b"B"), write("c.txt", b"C")];
    execute(fixture.context(), plan(&fixture, "t1", ops), 6_000).expect("commit");

    assert_eq!(
        fixture.labels(),
        vec!["begin", "undo", "undo", "undo", "applied", "applied", "applied", "commit"]
    );

    let records = fixture.records();
    match &records[0] {
        JournalRecord::Begin { id: recorded, op_count, summary, .. } => {
            assert_eq!(recorded, &id("t1"));
            assert_eq!(*op_count, 3);
            assert_eq!(summary, "test plan t1");
        }
        other => panic!("first record is {other:?}"),
    }
    // Undo records carry the pre-image, in plan order, as root-relative
    // paths so a replay on another host resolves them the same way.
    let undo_paths: Vec<String> = records
        .iter()
        .filter_map(|record| match record {
            JournalRecord::Undo { path, blob, prior, .. } => {
                assert!(blob.is_some(), "an existing file must have a blob");
                assert_eq!(prior.kind, FileKind::File);
                Some(path.to_string_lossy().into_owned())
            }
            _ => None,
        })
        .collect();
    assert_eq!(undo_paths, vec!["a.txt", "b.txt", "c.txt"]);
    match records.last().expect("last") {
        JournalRecord::Commit { applied, .. } => assert_eq!(*applied, 3),
        other => panic!("last record is {other:?}"),
    }
}

#[test]
fn the_journal_of_a_rollback_has_undos_a_rollback_and_no_commit() {
    let fixture = Fixture::new("journal-rollback");
    fixture.seed("a.txt", b"a");
    fixture.seed("b.txt", b"b");
    fixture.seed("c.txt", b"c");

    let ops = vec![write("a.txt", b"A"), write("b.txt", b"B"), write("c.txt", b"C")];
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 7_000).expect("begin");
    transaction.prepare(7_001).expect("prepare");
    transaction.fail_commit_before_op(2);
    transaction.commit(7_002).expect("receipt");

    let labels = fixture.labels();
    assert_eq!(labels.first(), Some(&"begin"));
    assert_eq!(labels.last(), Some(&"rollback"));
    assert!(!labels.contains(&"commit"), "a rolled-back transaction must never claim a commit");
    assert_eq!(labels.iter().filter(|label| **label == "undo").count(), 3);
    assert_eq!(labels.iter().filter(|label| **label == "applied").count(), 2);

    match fixture.records().last().expect("last") {
        JournalRecord::Rollback { reason, id: recorded, .. } => {
            assert_eq!(recorded, &id("t1"));
            assert!(reason.contains("injected failure"), "{reason}");
        }
        other => panic!("last record is {other:?}"),
    }
}

#[test]
fn a_second_begin_while_the_lock_is_held_is_lock_busy() {
    let fixture = Fixture::new("lock-busy");
    let mut context = fixture.context();
    context.limits = FsLimits::TINY;

    let first = Transaction::begin(
        context.clone(),
        plan(&fixture, "first", vec![write("a.txt", b"a")]),
        8_000,
    )
    .expect("first transaction takes the root");

    let error = Transaction::begin(
        context.clone(),
        plan(&fixture, "second", vec![write("b.txt", b"b")]),
        8_000,
    )
    .expect_err("a second writer on one root must be refused");
    assert_eq!(error.code, FsErrorCode::LockBusy);
    assert!(error.detail.contains("transaction first"), "{}", error.detail);

    drop(first);
    // The root is free again the moment the first transaction lets go.
    let third =
        Transaction::begin(context, plan(&fixture, "third", vec![write("c.txt", b"c")]), 8_100)
            .expect("the lock was released");
    drop(third);
}

#[test]
fn nine_ops_under_tiny_limits_is_limit_exceeded_before_anything_is_touched() {
    let fixture = Fixture::new("limit-ops");
    let _ = fs::remove_dir_all(fixture.state());

    let ops: Vec<FileOp> = (0..9).map(|index| write(&format!("f{index}.txt"), b"x")).collect();
    assert_eq!(FsLimits::TINY.max_transaction_ops, 8);

    let mut context = fixture.context();
    context.limits = FsLimits::TINY;
    let error = execute(context, plan(&fixture, "t1", ops), 9_000)
        .expect_err("nine operations must exceed a limit of eight");

    assert_eq!(error.code, FsErrorCode::LimitExceeded);
    assert!(error.detail.contains("9 operations"), "{}", error.detail);
    assert!(
        !fixture.state().exists(),
        "a refused plan must not create the state directory, the lock, or the journal"
    );
    assert!(fixture.root_entries().is_empty());

    // Exactly eight is allowed: the boundary is inclusive.
    let mut context = fixture.context();
    context.limits = FsLimits::TINY;
    let ops: Vec<FileOp> = (0..8).map(|index| write(&format!("f{index}.txt"), b"x")).collect();
    execute(context, plan(&fixture, "t2", ops), 9_100).expect("eight operations must pass");
}

#[test]
fn every_precondition_names_what_it_expected_and_what_it_found() {
    let fixture = Fixture::new("preconditions");
    fixture.seed("present.txt", b"content");

    let cases: Vec<(&str, Precondition, FsErrorCode)> = vec![
        ("present.txt", Precondition::Absent, FsErrorCode::AlreadyExists),
        ("missing.txt", Precondition::Present, FsErrorCode::NotFound),
        (
            "missing.txt",
            Precondition::ContentHash { sha256: hash_bytes(b"content") },
            FsErrorCode::NotFound,
        ),
        (
            "present.txt",
            Precondition::ContentHash { sha256: hash_bytes(b"something else") },
            FsErrorCode::StaleBaseline,
        ),
        ("missing.txt", Precondition::Metadata { size: 7, modified_ms: 0 }, FsErrorCode::NotFound),
        (
            "present.txt",
            Precondition::Metadata { size: 999, modified_ms: 0 },
            FsErrorCode::StaleBaseline,
        ),
    ];

    for (path, precondition, code) in cases {
        let ops = vec![write_if(path, b"new", precondition.clone())];
        let error = execute(fixture.context(), plan(&fixture, "t1", ops), 10_000).unwrap_err();
        assert_eq!(error.code, code, "for {path} with {precondition:?}: {error}");
        assert_eq!(error.path.as_deref(), Some(path));
        assert!(error.detail.contains("expected"), "{}", error.detail);
    }

    // And the satisfiable forms all pass. Each baseline is taken
    // immediately before its own transaction: the previous case rewrote
    // the file, and a baseline captured up front would be stale by the time
    // its turn came — which is the very staleness these guards detect.
    let run = |raw_id: &str, path: &str, precondition: Precondition| {
        let ops = vec![write_if(path, b"satisfied", precondition.clone())];
        execute(fixture.context(), plan(&fixture, raw_id, ops), 10_100)
            .unwrap_or_else(|error| panic!("{path} with {precondition:?}: {error}"));
        assert_eq!(fixture.read(path), b"satisfied");
    };
    run("ok0", "present.txt", Precondition::None);
    run("ok1", "present.txt", Precondition::Present);
    run("ok2", "present.txt", Precondition::ContentHash { sha256: hash_bytes(b"satisfied") });
    let fresh = FileMeta::read(&fixture.at("present.txt")).expect("meta");
    run(
        "ok3",
        "present.txt",
        Precondition::Metadata { size: fresh.size, modified_ms: fresh.modified_ms.expect("mtime") },
    );
    run("ok4", "brand-new.txt", Precondition::Absent);
}

#[test]
fn directories_moves_copies_and_permissions_all_apply() {
    let fixture = Fixture::new("op-vocabulary");
    fixture.seed("source.txt", b"payload");
    fixture.seed("doomed/leaf.txt", b"leaf");
    fixture.seed("empty-dir-parent/keep.txt", b"keep");
    fs::create_dir_all(fixture.at("bare")).expect("mkdir");
    fixture.seed("perm.txt", b"perm");

    let ops = vec![
        FileOp::CreateDir { path: PathBuf::from("made/deep"), create_parents: true },
        FileOp::DeleteDir { path: PathBuf::from("bare"), recursive: false },
        FileOp::DeleteDir { path: PathBuf::from("doomed"), recursive: true },
        FileOp::Move {
            from: PathBuf::from("source.txt"),
            to: PathBuf::from("moved.txt"),
            overwrite: false,
            precondition: Precondition::Present,
        },
        FileOp::Copy {
            from: PathBuf::from("empty-dir-parent/keep.txt"),
            to: PathBuf::from("copied.txt"),
            overwrite: false,
        },
        FileOp::SetPermissions {
            path: PathBuf::from("perm.txt"),
            read_only: true,
            executable: false,
        },
    ];

    let receipt = execute(fixture.context(), plan(&fixture, "t1", ops), 11_000)
        .expect("every operation kind must apply");
    assert!(receipt.is_success(), "{receipt:?}");
    assert_eq!(receipt.applied, 6);

    assert!(fixture.at("made/deep").is_dir());
    assert!(!fixture.exists("bare"));
    assert!(!fixture.exists("doomed"));
    assert!(!fixture.exists("source.txt"));
    assert_eq!(fixture.read("moved.txt"), b"payload");
    assert_eq!(fixture.read("copied.txt"), b"keep");
    assert_eq!(fixture.read("empty-dir-parent/keep.txt"), b"keep", "a copy leaves the source");
    assert!(fs::metadata(fixture.at("perm.txt")).expect("meta").permissions().readonly());
}

#[test]
fn a_rolled_back_recursive_delete_puts_the_whole_tree_back() {
    let fixture = Fixture::new("rollback-tree");
    let tree: [(&str, &[u8]); 4] = [
        ("tree/a.txt", b"a"),
        ("tree/sub/b.txt", b"b"),
        ("tree/sub/deeper/c.bin", &[3_u8; 2048]),
        ("keep.txt", b"untouched"),
    ];
    for (path, bytes) in tree {
        fixture.seed(path, bytes);
    }

    let ops = vec![
        FileOp::DeleteDir { path: PathBuf::from("tree"), recursive: true },
        write("after.txt", b"never lands"),
    ];
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 12_000).expect("begin");
    transaction.prepare(12_001).expect("prepare");
    transaction.fail_commit_before_op(1);
    let receipt = transaction.commit(12_002).expect("receipt");

    assert_eq!(receipt.state, TransactionState::RolledBack);
    for (path, bytes) in tree {
        assert_eq!(fixture.read(path), bytes, "{path} did not come back");
    }
    assert!(fixture.at("tree/sub/deeper").is_dir());
    assert!(!fixture.exists("after.txt"));
}

#[test]
fn a_rolled_back_overwriting_move_restores_both_endpoints() {
    let fixture = Fixture::new("rollback-move");
    fixture.seed("from.txt", b"the source");
    fixture.seed("to.txt", b"the destination that got clobbered");

    let ops = vec![
        FileOp::Move {
            from: PathBuf::from("from.txt"),
            to: PathBuf::from("to.txt"),
            overwrite: true,
            precondition: Precondition::Present,
        },
        write("trigger.txt", b"never lands"),
    ];
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 13_000).expect("begin");
    transaction.prepare(13_001).expect("prepare");
    transaction.fail_commit_before_op(1);
    let receipt = transaction.commit(13_002).expect("receipt");

    assert_eq!(receipt.state, TransactionState::RolledBack);
    assert_eq!(fixture.read("from.txt"), b"the source");
    assert_eq!(fixture.read("to.txt"), b"the destination that got clobbered");
    assert!(!fixture.exists("trigger.txt"));
}

#[test]
fn a_rollback_removes_the_directories_the_transaction_created() {
    let fixture = Fixture::new("rollback-dirs");
    let ops = vec![write("brand/new/tree/file.txt", b"x"), write("second.txt", b"y")];
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 14_000).expect("begin");
    transaction.prepare(14_001).expect("prepare");
    assert!(
        fixture.published_root_entries().is_empty(),
        "prepare must create nothing named, not even a parent directory: {:?}",
        fixture.published_root_entries()
    );
    assert!(!fixture.exists("brand"), "the chain must wait for commit");

    // Fail on the second operation, so the first has genuinely created the
    // chain and written the file before the rollback has to take it away.
    transaction.fail_commit_before_op(1);
    transaction.commit(14_002).expect("receipt");

    assert!(!fixture.exists("brand"), "the created chain must be removed");
    assert!(fixture.root_entries().is_empty(), "{:?}", fixture.root_entries());
}

/// The invariant `recovery` classifies against: no `Applied` record can
/// only mean nothing changed, so prepare must not leave a directory behind
/// when it refuses.
#[test]
fn a_prepare_refusal_leaves_nothing_visible_behind() {
    let fixture = Fixture::new("prepare-refusal-dirs");
    // The second write cannot be staged at all: its target is a directory,
    // which `AtomicWrite` refuses.
    fs::create_dir_all(fixture.at("blocked")).expect("mkdir");
    let ops = vec![write("fresh/tree/file.txt", b"x"), write("blocked", b"y")];

    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 15_000).expect("begin");
    let error = transaction.prepare(15_001).expect_err("staging over a directory must refuse");
    assert_eq!(error.code, FsErrorCode::WrongKind);
    assert_eq!(transaction.state(), TransactionState::Failed);
    assert!(!fixture.exists("fresh"), "prepare must not have created a chain");
    assert!(fixture.at("blocked").is_dir());
    assert!(!fixture.staging("t1").exists());
    assert_eq!(fixture.root_entries(), vec!["blocked".to_owned()]);
}

/// The same invariant, asserted where it actually bites: a process killed
/// during prepare, with the journal read by `recovery` rather than by this
/// module's own eyes.
#[test]
fn a_crash_during_prepare_is_classified_as_never_started() {
    let fixture = Fixture::new("crash-never-started");
    fixture.seed("beside.txt", b"an existing target, so this one really is staged");
    let ops = vec![write("brand/new/tree/file.txt", b"x"), write("beside.txt", b"replacement")];
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, "t1", ops), 15_500).expect("begin");
    transaction.prepare(15_501).expect("prepare");

    let held_after_the_crash = transaction.lock.take();
    std::mem::forget(transaction);

    assert_eq!(
        fixture.published_root_entries(),
        vec!["beside.txt".to_owned()],
        "a crash in prepare must leave every named path as it was"
    );
    assert_eq!(fixture.read("beside.txt"), b"an existing target, so this one really is staged");
    assert!(!fixture.exists("brand"));
    let recovery_plan =
        crate::recovery::plan_recovery(&fixture.state(), &FsLimits::DEFAULT).expect("plan");
    assert_eq!(recovery_plan.verdicts.len(), 1);
    assert!(
        matches!(
            &recovery_plan.verdicts[0],
            crate::recovery::TransactionVerdict::NeverStarted { id: seen } if seen == &id("t1")
        ),
        "recovery must agree nothing started: {:?}",
        recovery_plan.verdicts[0]
    );
    drop(held_after_the_crash);
}

/// The other half of the cross-module contract: a committed transaction is
/// one recovery rolls forward and leaves alone.
#[test]
fn a_committed_transaction_is_classified_as_complete() {
    let fixture = Fixture::new("recovery-complete");
    fixture.seed("a.txt", b"before");
    execute(fixture.context(), plan(&fixture, "t1", vec![write("a.txt", b"after")]), 15_700)
        .expect("commit");

    let recovery_plan =
        crate::recovery::plan_recovery(&fixture.state(), &FsLimits::DEFAULT).expect("plan");
    assert!(
        matches!(
            &recovery_plan.verdicts[0],
            crate::recovery::TransactionVerdict::Complete {
                id: seen,
                applied: 1,
                committed_at_ms: 15_700,
            }
                if seen == &id("t1")
        ),
        "{:?}",
        recovery_plan.verdicts[0]
    );
    assert!(!recovery_plan.journal_truncated);
    assert_eq!(recovery_plan.corrupt_records, 0);
    assert_eq!(fixture.read("a.txt"), b"after");
}
