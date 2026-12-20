//! Busy work folders: files that change while a snapshot is taken, and
//! sockets or pipes, are left out of undo instead of failing the turn.
use codevalanche_fs_journal::turn::{TurnObserver, TurnPolicy, TurnStatus, TurnStore};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn fixture() -> (PathBuf, PathBuf) {
    let p = std::env::temp_dir().join(format!(
        "turn-volatile-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    fs::create_dir_all(p.join("root")).unwrap();
    (p.join("root"), p.join("state"))
}
/// Runs `edit` once, between the two capture passes of the next snapshot.
fn between_passes(s: &mut TurnStore, root: &Path, edit: fn(&Path)) {
    let armed = Arc::new(AtomicBool::new(true));
    let root = root.to_path_buf();
    s.set_observer(Some(TurnObserver::new(move |point| {
        if point == "capture:first-pass" && armed.swap(false, Ordering::SeqCst) {
            edit(&root);
        }
    })));
}

#[test]
fn a_file_changed_or_created_during_the_opening_snapshot_is_excluded_not_fatal() {
    let (root, state) = fixture();
    fs::write(root.join("busy.log"), b"line 1\n").unwrap();
    fs::write(root.join("a.txt"), b"before").unwrap();
    let mut s = TurnStore::open(&root, &state).unwrap();
    between_passes(&mut s, &root, |root| {
        fs::write(root.join("busy.log"), b"line 1\nline 2 longer\n").unwrap();
        fs::write(root.join("appeared.log"), b"server started").unwrap();
    });
    s.begin("t", 1).expect("a busy file must not fail the snapshot");
    s.set_observer(None);
    fs::write(root.join("a.txt"), b"agent").unwrap();
    fs::write(root.join("busy.log"), b"line 1\nline 2 longer\nline 3\n").unwrap();
    let record = s.finish("t", 2).unwrap();
    assert_eq!(record.status, TurnStatus::Complete);
    let changed: Vec<_> = record.changes.iter().map(|c| c.path.clone()).collect();
    assert_eq!(changed, vec![PathBuf::from("a.txt")], "busy paths are not reported as changes");
    s.undo("t", 3).unwrap();
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"before");
    // Absent from the before image, yet undo must not delete it.
    assert_eq!(fs::read(root.join("appeared.log")).unwrap(), b"server started");
    // Its before image was unreliable, so undo must not overwrite it either.
    assert_eq!(fs::read(root.join("busy.log")).unwrap(), b"line 1\nline 2 longer\nline 3\n");
    s.redo("t", 4).unwrap();
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"agent");
    assert!(root.join("appeared.log").exists());
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}

#[test]
fn a_file_changed_during_the_closing_snapshot_is_never_overwritten_by_undo() {
    let (root, state) = fixture();
    fs::write(root.join("busy.log"), b"old").unwrap();
    fs::write(root.join("gone.tmp"), b"present before").unwrap();
    fs::write(root.join("a.txt"), b"before").unwrap();
    let mut s = TurnStore::open(&root, &state).unwrap();
    s.begin("t", 1).unwrap();
    fs::write(root.join("a.txt"), b"agent").unwrap();
    between_passes(&mut s, &root, |root| {
        fs::write(root.join("busy.log"), b"written while finishing").unwrap();
        fs::remove_file(root.join("gone.tmp")).unwrap();
    });
    let record = s.finish("t", 2).unwrap();
    s.set_observer(None);
    assert_eq!(record.status, TurnStatus::Complete);
    assert_eq!(record.changes.len(), 1);
    s.undo("t", 3).unwrap();
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"before");
    assert_eq!(fs::read(root.join("busy.log")).unwrap(), b"written while finishing");
    assert!(!root.join("gone.tmp").exists(), "undo must not resurrect a path it left out");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}

#[cfg(unix)]
#[test]
fn a_socket_in_the_work_folder_is_excluded_and_undo_still_works() {
    let (root, state) = fixture();
    fs::create_dir(root.join("run")).unwrap();
    let _listener = std::os::unix::net::UnixListener::bind(root.join("run/dev.sock")).unwrap();
    fs::write(root.join("a.txt"), b"before").unwrap();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin("t", 1).expect("a socket must not fail the snapshot");
    fs::write(root.join("a.txt"), b"agent").unwrap();
    s.finish("t", 2).unwrap();
    s.undo("t", 3).unwrap();
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"before");
    assert!(root.join("run/dev.sock").exists());
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}

#[test]
fn default_policy_is_one_gigabyte_and_twenty_turns() {
    let policy = TurnPolicy::default();
    assert_eq!(policy.max_bytes, 1024 * 1024 * 1024);
    assert_eq!(policy.max_turns, 20);
}

#[test]
fn only_the_newest_twenty_turns_are_kept() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    for n in 0..25i64 {
        let id = format!("turn{n:02}");
        s.begin(&id, 10 + n * 2).unwrap();
        fs::write(root.join("a.txt"), format!("version {n}")).unwrap();
        s.finish(&id, 11 + n * 2).unwrap();
    }
    let ids: Vec<_> = s.list().unwrap().into_iter().map(|r| r.id).collect();
    assert_eq!(ids.len(), 20);
    assert_eq!(ids.first().map(String::as_str), Some("turn05"));
    assert_eq!(ids.last().map(String::as_str), Some("turn24"));
    s.undo("turn24", 100).unwrap();
    assert_eq!(fs::read(root.join("a.txt")).unwrap(), b"version 23");
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}

#[test]
fn an_oversize_store_shrinks_on_the_next_turn_instead_of_failing() {
    let (root, state) = fixture();
    let mut s = TurnStore::open(&root, &state).unwrap();
    s.set_policy(TurnPolicy { max_turns: 100, max_age_ms: i64::MAX, max_bytes: 1 << 30 });
    for n in 0..6u8 {
        let id = format!("big{n}");
        s.begin(&id, 10 + n as i64 * 2).unwrap();
        fs::write(root.join("big.bin"), vec![n; 64 * 1024]).unwrap();
        s.finish(&id, 11 + n as i64 * 2).unwrap();
    }
    // A store written under the old, larger budget.
    s.set_policy(TurnPolicy { max_turns: 100, max_age_ms: i64::MAX, max_bytes: 200 * 1024 });
    s.begin("next", 100).expect("the next turn retires old history instead of failing");
    fs::write(root.join("big.bin"), b"small").unwrap();
    s.finish("next", 101).unwrap();
    let report = s.sweep(102).unwrap();
    assert!(report.retained_bytes <= 200 * 1024, "store still {} bytes", report.retained_bytes);
    let ids: Vec<_> = s.list().unwrap().into_iter().map(|r| r.id).collect();
    assert!(!ids.contains(&"big0".to_owned()), "the oldest turn must be retired first: {ids:?}");
    assert_eq!(ids.last().map(String::as_str), Some("next"));
    s.undo("next", 103).unwrap();
    assert_eq!(fs::read(root.join("big.bin")).unwrap(), vec![5u8; 64 * 1024]);
    drop(s); // Release the retained root capability before fixture cleanup on Windows.
    fs::remove_dir_all(root.parent().unwrap()).unwrap();
}
