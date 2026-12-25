//! A process that really dies at every step of a commit and of its rollback.
//!
//! Each case runs in a child process that exits at one numbered boundary, so no
//! destructor and no later line of the driver gets to tidy up. The parent then
//! recovers twice, the way two successive starts of the app would.

use super::*;
use crate::recovery::{recover, RecoveryReport};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

const CRASH_EXIT: i32 = 91;
const TX: &str = "turn-1";
static BOUNDARIES: AtomicUsize = AtomicUsize::new(0);

type Tree = BTreeMap<String, Option<Vec<u8>>>;

#[derive(Clone, Copy, Debug)]
struct Case {
    reversed: bool,
    /// The operation that fails and starts the rollback; past the end commits.
    fail_at: usize,
    /// An earlier, finished transaction already used this id.
    reused: bool,
}

fn seed_tree(fixture: &Fixture) {
    fixture.seed("overwritten.txt", b"the only copy of the old text");
    fixture.seed("deleted.txt", b"deleted by the agent");
    fixture.seed("from.txt", b"moved by the agent");
    fixture.seed("to.txt", b"replaced by the move");
    fixture.seed("gone/kept.txt", b"inside a removed directory");
    fs::create_dir_all(fixture.at("gone/empty")).expect("empty directory");
    fixture.seed("last.txt", b"restored last");
}

fn operations(reversed: bool) -> Vec<FileOp> {
    let mut ops = vec![
        write("overwritten.txt", b"new text"),
        write("made/by/agent.txt", b"new file in new directories"),
        FileOp::DeleteFile {
            path: PathBuf::from("deleted.txt"),
            precondition: Precondition::Present,
        },
        FileOp::Move {
            from: PathBuf::from("from.txt"),
            to: PathBuf::from("to.txt"),
            overwrite: true,
            precondition: Precondition::Present,
        },
        FileOp::DeleteDir { path: PathBuf::from("gone"), recursive: true },
        write("last.txt", b"new last"),
    ];
    if reversed {
        ops.reverse();
    }
    ops
}

/// Every named path and its bytes; `None` for a directory. Hidden staging
/// siblings are not a change to anything the plan named.
fn tree(root: &Path) -> Tree {
    let mut found = Tree::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).expect("list") {
            let path = entry.expect("entry").path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if name.starts_with(crate::atomic::DEFAULT_TEMP_PREFIX) {
                continue;
            }
            let rel = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            if path.is_dir() {
                found.insert(rel, None);
                stack.push(path);
            } else {
                found.insert(rel, Some(fs::read(&path).expect("read")));
            }
        }
    }
    found
}

fn at_boundary(name: &str) {
    if name == "everything restored" && std::env::var_os("CV_TXN_CHILD_FULL").is_some() {
        let pid = std::process::id().to_string();
        let full = Command::new("prlimit").args(["--pid", &pid, "--fsize=1"]).status();
        assert!(full.expect("prlimit").success());
    }
    let reached = BOUNDARIES.fetch_add(1, Ordering::SeqCst) + 1;
    let point: usize = std::env::var("CV_TXN_CHILD_POINT").unwrap().parse().unwrap();
    if point == 0 {
        println!("\nBOUNDARY {name}");
    } else if reached == point {
        std::process::exit(CRASH_EXIT);
    }
}

fn child() -> bool {
    let Some(dir) = std::env::var_os("CV_TXN_CHILD_DIR") else { return false };
    let fixture = std::mem::ManuallyDrop::new(Fixture { dir: PathBuf::from(dir) });
    let reversed = std::env::var("CV_TXN_CHILD_REVERSED").unwrap() == "true";
    let fail_at: usize = std::env::var("CV_TXN_CHILD_FAIL").unwrap().parse().unwrap();
    let mut transaction =
        Transaction::begin(fixture.context(), plan(&fixture, TX, operations(reversed)), 2_000)
            .expect("begin");
    transaction.prepare(2_001).expect("prepare");
    transaction.fail_commit_before_op(fail_at);
    transaction.boundary_observer = Some(at_boundary);
    transaction.commit(2_002).expect("receipt");
    true
}

fn run(fixture: &Fixture, case: Case, point: usize) -> std::process::Output {
    Command::new(std::env::current_exe().expect("test program"))
        .args(["--exact", std::thread::current().name().expect("test name"), "--nocapture"])
        .env("CV_TXN_CHILD_DIR", &fixture.dir)
        .env("CV_TXN_CHILD_REVERSED", case.reversed.to_string())
        .env("CV_TXN_CHILD_FAIL", case.fail_at.to_string())
        .env("CV_TXN_CHILD_POINT", point.to_string())
        .output()
        .expect("child")
}

fn prepared_fixture(case: Case) -> Fixture {
    static SERIAL: AtomicUsize = AtomicUsize::new(0);
    let serial = SERIAL.fetch_add(1, Ordering::SeqCst);
    let fixture = Fixture::new(&format!("rollback-crash-{serial}"));
    if case.reused {
        fixture.seed("earlier.txt", b"x");
        execute(fixture.context(), plan(&fixture, TX, vec![write("earlier.txt", b"y")]), 1_000)
            .expect("an earlier use of the id");
    }
    seed_tree(&fixture);
    fixture
}

fn restart(fixture: &Fixture, now_ms: i64) -> RecoveryReport {
    recover(&fixture.root(), &fixture.state(), now_ms, &FsLimits::DEFAULT).expect("recover")
}

/// Crashes at every boundary of every case and returns how many there were.
fn crash_everywhere(cases: &[Case], check: fn(Case, usize, &str, &Fixture, &Tree, &Tree)) -> usize {
    let mut total = 0;
    for &case in cases {
        let probe = prepared_fixture(case);
        let before = tree(&probe.root());
        let output = run(&probe, case, 0);
        assert!(output.status.success(), "{case:?}: {}", String::from_utf8_lossy(&output.stderr));
        let after = tree(&probe.root());
        let printed = String::from_utf8_lossy(&output.stdout).into_owned();
        let names: Vec<&str> =
            printed.lines().filter_map(|line| line.strip_prefix("BOUNDARY ")).collect();
        assert!(!names.is_empty(), "{case:?}: the child ran no transaction");
        let committed = case.fail_at >= operations(false).len();
        assert_eq!(after != before, committed, "{case:?}: an uninterrupted rollback is exact");
        drop(probe);
        for (index, name) in names.iter().enumerate() {
            let fixture = prepared_fixture(case);
            let status = run(&fixture, case, index + 1).status;
            assert_eq!(status.code(), Some(CRASH_EXIT), "{case:?} boundary {} {name}", index + 1);
            check(case, index + 1, name, &fixture, &before, &after);
        }
        total += names.len();
    }
    total
}

/// One interrupted transaction under an id nothing else used.
fn a_unique_id_ends_whole(
    case: Case,
    point: usize,
    name: &str,
    fixture: &Fixture,
    before: &Tree,
    _after: &Tree,
) {
    let at = format!("{case:?} boundary {point} ({name})");
    let first = restart(fixture, 500_000);
    assert!(first.failed.is_empty(), "{at}: {:?}", first.failed);
    assert_eq!(&tree(&fixture.root()), before, "{at}: a mixed tree");
    let second = restart(fixture, 600_000);
    assert!(second.is_clean(), "{at}: {second:?}");
    assert_eq!(&tree(&fixture.root()), before, "{at}: the second start changed files");
}

/// Under a reused id recovery may refuse, but it may not lose or claim anything.
fn a_reused_id_loses_nothing(
    case: Case,
    point: usize,
    name: &str,
    fixture: &Fixture,
    before: &Tree,
    _after: &Tree,
) {
    let at = format!("{case:?} boundary {point} ({name})");
    for now_ms in [500_000, 600_000] {
        let report = restart(fixture, now_ms);
        let now = tree(&fixture.root());
        if report.failed.is_empty() {
            assert_eq!(&now, before, "{at}: called finished over a mixed tree");
            continue;
        }
        assert!(report.rolled_back.is_empty() && report.completed.is_empty(), "{at}");
        let store = BlobStore::open(&fixture.state().join(BLOB_DIR_NAME)).expect("store");
        for (path, bytes) in before {
            let Some(bytes) = bytes else { continue };
            let live = now.get(path) == Some(&Some(bytes.clone()));
            let saved = store.get_bytes(&hash_bytes(bytes), &FsLimits::DEFAULT);
            assert!(live || saved.is_ok_and(|saved| &saved == bytes), "{at}: lost {path}");
        }
    }
}

fn rollbacks(reversed: bool, reused: bool) -> Vec<Case> {
    (0..operations(false).len()).map(|fail_at| Case { reversed, fail_at, reused }).collect()
}

#[test]
fn a_crash_at_any_point_of_a_rollback_ends_with_the_old_files() {
    if child() {
        return;
    }
    let points = crash_everywhere(&rollbacks(false, false), a_unique_id_ends_whole);
    eprintln!("rollback crash points, plan order: {points}");
}

#[test]
fn a_crash_at_any_point_of_a_rollback_in_the_other_order_ends_with_the_old_files() {
    if child() {
        return;
    }
    let points = crash_everywhere(&rollbacks(true, false), a_unique_id_ends_whole);
    eprintln!("rollback crash points, reversed order: {points}");
}

#[test]
fn a_crash_during_the_rollback_of_a_reused_id_loses_nothing() {
    if child() {
        return;
    }
    let points = crash_everywhere(&rollbacks(false, true), a_reused_id_loses_nothing);
    eprintln!("rollback crash points, reused id: {points}");
}

/// Every boundary here comes before the `Commit` record, so the only whole
/// state left to go to is the old one, the first operation included.
#[test]
fn a_crash_at_any_point_of_a_commit_ends_with_the_old_files() {
    if child() {
        return;
    }
    let all = operations(false).len();
    let cases = [false, true].map(|reversed| Case { reversed, fail_at: all, reused: false });
    let points = crash_everywhere(&cases, a_unique_id_ends_whole);
    eprintln!("commit crash points: {points}");
}

/// The pre-images outlive a start that cannot finish the job.
#[test]
fn a_restore_that_cannot_finish_keeps_its_copies_and_is_retried() {
    if child() {
        return;
    }
    let case = Case { reversed: false, fail_at: 2, reused: false };
    let fixture = prepared_fixture(case);
    let before = tree(&fixture.root());
    assert_eq!(run(&fixture, case, 6).status.code(), Some(CRASH_EXIT), "rollback started");
    // Someone put a file of their own in the directory the agent had made.
    fixture.seed("made/by/mine.txt", b"mine");
    for now_ms in [500_000, 600_000] {
        let report = restart(&fixture, now_ms);
        assert_eq!(report.failed.len(), 1, "{report:?}");
        assert_eq!(report.blobs_pruned, 0);
        assert_eq!(fixture.read("made/by/mine.txt"), b"mine");
    }
    fs::remove_file(fixture.at("made/by/mine.txt")).expect("remove");
    let report = restart(&fixture, 700_000);
    assert_eq!(report.rolled_back, vec![id(TX)], "{report:?}");
    assert_eq!(tree(&fixture.root()), before);
}

/// The person edits every file the transaction touches while the app is closed.
/// Whatever the crash point, the next start must not take one edit away.
fn an_edit_since_the_crash_stays(
    case: Case,
    point: usize,
    name: &str,
    fixture: &Fixture,
    before: &Tree,
    _after: &Tree,
) {
    let at = format!("{case:?} boundary {point} ({name})");
    let mut expected = before.clone();
    for path in ["overwritten.txt", "made/by/agent.txt", "to.txt", "last.txt"] {
        if fixture.at(path).exists() {
            fixture.seed(path, format!("my edit of {path}").as_bytes());
            expected.insert(path.to_owned(), Some(format!("my edit of {path}").into_bytes()));
        }
    }
    if expected.contains_key("made/by/agent.txt") {
        expected.insert("made".to_owned(), None);
        expected.insert("made/by".to_owned(), None);
    }
    for now_ms in [500_000, 600_000] {
        let report = restart(fixture, now_ms);
        assert!(report.failed.is_empty(), "{at}: {:?}", report.failed);
        assert_eq!(tree(&fixture.root()), expected, "{at}");
    }
}

#[test]
fn an_edit_made_after_the_crash_is_never_overwritten() {
    if child() {
        return;
    }
    let mut cases = rollbacks(false, false);
    let all = operations(false).len();
    cases.extend([false, true].map(|reversed| Case { reversed, fail_at: all, reused: false }));
    let points = crash_everywhere(&cases, an_edit_since_the_crash_stays);
    eprintln!("edited after the crash, points: {points}");
}

/// The disk is full: a save fails, its files go back, and the line that says so
/// cannot be written. The person works on in the same session. Starting the app
/// again must not put the old copies over that work.
#[cfg(target_os = "linux")]
#[test]
fn an_edit_after_a_rollback_that_could_not_be_recorded_stays() {
    if child() {
        return;
    }
    let case = Case { reversed: false, fail_at: 5, reused: false };
    let fixture = prepared_fixture(case);
    let output = Command::new("sh")
        .args(["-c", "trap '' XFSZ; exec \"$0\" \"$@\""])
        .arg(std::env::current_exe().expect("test program"))
        .args(["--exact", std::thread::current().name().expect("test name"), "--nocapture"])
        .env("CV_TXN_CHILD_DIR", &fixture.dir)
        .env("CV_TXN_CHILD_REVERSED", "false")
        .env("CV_TXN_CHILD_FAIL", case.fail_at.to_string())
        .env("CV_TXN_CHILD_POINT", "0")
        .env("CV_TXN_CHILD_FULL", "1")
        .output()
        .expect("child");
    assert!(output.status.success(), "{output:?}");
    fixture.seed("overwritten.txt", b"an hour of work");
    for now_ms in [500_000, 600_000] {
        let report = restart(&fixture, now_ms);
        assert!(report.failed.is_empty(), "{report:?}");
        assert_eq!(fixture.read("overwritten.txt"), b"an hour of work");
    }
}
