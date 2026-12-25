//! A refused or interrupted Undo is pressed again, and the project must stay
//! writable after it. Each step asserts what a person gets: the answer, its
//! message, and the files on disk.
use super::undo_file_limit::{contents, finished_turn, offered, reviewed, RUN};
use super::*;
use codevalanche_fs_journal::{
    journal::{read_dir, Journal, JournalRecord},
    ops::Precondition,
    txn::TransactionContext,
    FileMeta, FileOp, FsLimits, OpOutcome, Transaction, TransactionId, TransactionPlan,
};
use codevalanche_projects::{files, studio};
use sha2::{Digest, Sha256};
use std::path::Path;

const REFUSED: &str = "the Rust mutation engine refused the transaction";

fn sha(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
/// The files of a turn of three, and the user's own: the turn changed the first
/// and the last and created the one between.
fn after_the_turn() -> BTreeMap<String, Vec<u8>> {
    [("mine.txt", "mine"), ("many/f0000.txt", "after 0"), ("many/f0001.txt", "after 1"), ("many/f0002.txt", "after 2")]
        .into_iter().map(|(path, text)| (path.to_owned(), text.as_bytes().to_vec())).collect()
}
fn before_the_turn() -> BTreeMap<String, Vec<u8>> {
    [("mine.txt", "mine"), ("many/f0000.txt", "before 0"), ("many/f0002.txt", "before 2")]
        .into_iter().map(|(path, text)| (path.to_owned(), text.as_bytes().to_vec())).collect()
}
fn labels(root: &Path) -> Vec<&'static str> {
    let read = read_dir(&root.join(".creator/mutations/journal"), &FsLimits::default()).unwrap();
    read.records.iter().map(JournalRecord::label).collect()
}
/// The card reads the plan and sends it: status and message of the answer.
fn press(c: &ProjectsContext, m: &Value) -> (u16, String) {
    let body = reviewed(m, &offered(c, m, 3));
    let answer = runtime(Arc::new(Owners::default())).dispatch(c, request(m, "POST", "agent-undo", body));
    (answer.status, answer.body["error"].as_str().unwrap_or("").to_owned())
}
/// The second press, then the editor saves a file the turn never touched.
fn second_press_then_an_ordinary_save(c: &ProjectsContext, m: &Value) {
    let root = c.root(m).unwrap();
    assert_eq!(press(c, m), (200, String::new()), "the second Undo");
    assert_eq!(contents(&root), before_the_turn(), "the second Undo");
    println!("journal after the second Undo: {:?}", labels(&root));

    let body = json!({"path": "mine.txt", "content": "mine, edited", "expectedPreviousContentSha256": sha(b"mine")});
    let saved = match files::handle(c, m, "PUT", "files", &BTreeMap::new(), &body) {
        Ok(_) => (200, String::new()),
        Err(error) => (error.status, error.message),
    };
    assert_eq!(saved, (200, String::new()), "the ordinary save");
    let mut expected = before_the_turn();
    expected.insert("mine.txt".into(), b"mine, edited".to_vec());
    assert_eq!(contents(&root), expected, "the ordinary save");
}

/// The engine cannot store the pre-image of the last file: a file stands where
/// its folder belongs. It refuses after its `begin`, on every system and for
/// every user, the way it does when something holds a file.
#[test]
fn an_undo_refused_halfway_can_be_repeated_and_the_project_stays_writable() {
    let (_t, c, m) = finished_turn(3);
    let root = c.root(&m).unwrap();
    let blobs = root.join(".creator/mutations/blobs");
    std::fs::create_dir_all(&blobs).unwrap();
    let obstacle = blobs.join(&sha(b"after 2")[..2]);
    std::fs::write(&obstacle, "in the way").unwrap();

    let (status, message) = press(&c, &m);
    assert_eq!(status, 500, "{message}");
    assert!(message.starts_with(REFUSED), "{message}");
    assert_eq!(contents(&root), after_the_turn(), "the refused Undo");
    let refused = labels(&root);
    assert_eq!((refused.first(), refused.last()), (Some(&"begin"), Some(&"rollback")), "{refused:?}");

    std::fs::remove_file(&obstacle).unwrap();
    second_press_then_an_ordinary_save(&c, &m);
}

/// The same with the turn's own file held by another program, which also stops
/// the engine from writing that file back. Only Windows refuses to replace a
/// file that is merely open.
#[cfg(windows)]
#[test]
fn an_undo_refused_by_a_locked_file_can_be_repeated_and_the_project_stays_writable() {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_SHARE_READ: u32 = 1;
    let (_t, c, m) = finished_turn(3);
    let root = c.root(&m).unwrap();
    let held = std::fs::OpenOptions::new().read(true).share_mode(FILE_SHARE_READ)
        .open(root.join("many/f0002.txt")).unwrap();

    let (status, message) = press(&c, &m);
    assert_eq!(status, 500, "{message}");
    assert!(message.starts_with(REFUSED), "{message}");
    assert_eq!(contents(&root), after_the_turn(), "the refused Undo");

    drop(held);
    second_press_then_an_ordinary_save(&c, &m);
}

/// The application stopped after the first of three files. The engine writes the
/// journal up to there; the attempt is named as 1.1.90 names it.
#[test]
fn an_undo_after_an_interrupted_one_leaves_the_project_writable() {
    let (_t, c, m) = finished_turn(3);
    let root = c.root(&m).unwrap();
    let state = root.join(".creator/mutations");
    let id = TransactionId::parse(&files::mutation_transaction_id(RUN)).unwrap();
    let write = |n: usize| FileOp::WriteFile {
        path: format!("many/f{n:04}.txt").into(),
        content: format!("before {n}").into_bytes(),
        precondition: Precondition::None,
        create_parents: true,
    };
    let ops = vec![write(0), FileOp::DeleteFile { path: "many/f0001.txt".into(), precondition: Precondition::None }, write(2)];
    let context = TransactionContext { root: root.clone(), state_dir: state.clone(), limits: FsLimits::default(), commit_observer: None };
    let plan = TransactionPlan { id: id.clone(), root: root.clone(), ops, summary: "Undid".into() };
    let mut interrupted = Transaction::begin(context, plan, 1).unwrap();
    interrupted.prepare(1).unwrap();
    // Lets go of the journal and the lock without an ending, as a stopped process does.
    interrupted.defer_custodied_recovery();
    drop(interrupted);
    let first = root.join("many/f0000.txt");
    std::fs::write(&first, "before 0").unwrap();
    let mut journal = Journal::open(&state.join("journal"), &FsLimits::default()).unwrap();
    journal.append(&JournalRecord::Applied {
        id,
        index: 0,
        outcome: OpOutcome::Applied { path: "many/f0000.txt".into(), after: FileMeta::read(&first).unwrap(), undo_blob: Some(sha(b"after 0")) },
        at_ms: 1,
    }).unwrap();
    drop(journal);
    assert_eq!(labels(&root), ["begin", "undo", "undo", "undo", "applied"]);

    // The next start of the application puts the first file back.
    let recovery = studio::durability(&c, &m).unwrap()["rustRecovery"].clone();
    assert_eq!((&recovery["rolledBack"], &recovery["failed"]), (&json!([RUN]), &json!([])), "{recovery}");
    assert_eq!(contents(&root), after_the_turn(), "the recovered Undo");

    second_press_then_an_ordinary_save(&c, &m);
}
