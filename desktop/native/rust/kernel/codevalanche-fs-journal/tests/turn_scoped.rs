//! n10-G2b: turns with a zone. Agents working at once in one folder, each in
//! its own zone, each keep a turn of their own: the zone's files with their
//! contents, and what changed outside it. The journal only records; it never
//! refuses or slows a writer (native rule): a turn that cannot be scoped is
//! the caller's "no snapshot", never a stopped agent.
use codevalanche_fs_journal::turn::{PathRestore, TurnStatus, TurnStore};
use codevalanche_fs_journal::FsErrorCode;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};
static NEXT: AtomicU64 = AtomicU64::new(0);
fn fixture() -> (PathBuf, PathBuf) {
    let p = std::env::temp_dir().join(format!("turn-scoped-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::SeqCst)));
    fs::create_dir_all(p.join("root/docs")).unwrap();
    fs::create_dir_all(p.join("root/src/a")).unwrap();
    fs::write(p.join("root/docs/guide.md"), "guide v1\n").unwrap();
    fs::write(p.join("root/src/a/lib.rs"), "lib v1\n").unwrap();
    fs::write(p.join("root/a.txt"), "a v1\n").unwrap();
    (p.join("root"), p.join("state"))
}
fn zone(paths: &[&str]) -> Vec<PathBuf> {
    paths.iter().map(PathBuf::from).collect()
}
fn cleanup(store: TurnStore, root: &Path) {
    drop(store);
    let _ = fs::remove_dir_all(root.parent().unwrap());
}
const PID: u32 = 7;

#[test]
fn n10_g2b_k01_disjoint_zones_hold_turns_at_once() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    let docs = s.begin_scoped("t-docs", 1, PID, &zone(&["docs"])).unwrap();
    let src = s.begin_scoped("t-src", 2, PID, &zone(&["src"])).unwrap();
    assert_eq!((docs.status, src.status), (TurnStatus::Active, TurnStatus::Active));
    assert_eq!(docs.scope, zone(&["docs"]));
    // A zone inside another, or the whole folder, overlaps: the journal says so
    // and the caller runs that writer without a turn of its own.
    let inner = s.begin_scoped("t-inner", 3, PID, &zone(&["SRC/a"])).unwrap_err();
    assert_eq!(inner.code, FsErrorCode::LockBusy);
    assert_eq!(s.begin_with_owner("t-all", 4, PID).unwrap_err().code, FsErrorCode::LockBusy);
    s.finish("t-docs", 5).unwrap();
    s.finish("t-src", 6).unwrap();
    // A whole-folder turn and a zone also do not share the folder.
    s.begin_with_owner("t-all2", 7, PID).unwrap();
    assert_eq!(s.begin_scoped("t-z", 8, PID, &zone(&["docs"])).unwrap_err().code, FsErrorCode::LockBusy);
    cleanup(s, &root);
}

#[test]
fn n10_g2b_k02_zone_changes_and_outside_changes() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin_scoped("t-docs", 1, PID, &zone(&["docs"])).unwrap();
    fs::write(root.join("docs/guide.md"), "guide v2\n").unwrap();
    fs::write(root.join("docs/new.md"), "new\n").unwrap();
    fs::write(root.join("src/x.rs"), "outside\n").unwrap();
    fs::write(root.join("a.txt"), "a v2 longer\n").unwrap();
    let done = s.finish("t-docs", 2).unwrap();
    let mut inside: Vec<_> = done.changes.iter().map(|c| c.path.clone()).collect();
    inside.sort();
    assert_eq!(inside, zone(&["docs/guide.md", "docs/new.md"]));
    let mut outside = done.outside_changes.clone();
    outside.sort();
    assert_eq!(outside, zone(&["a.txt", "src/x.rs"]));
    // Undo puts back only the zone; the outside files stay as they are.
    s.undo("t-docs", 3).unwrap();
    assert_eq!(fs::read_to_string(root.join("docs/guide.md")).unwrap(), "guide v1\n");
    assert!(!root.join("docs/new.md").exists());
    assert_eq!(fs::read_to_string(root.join("src/x.rs")).unwrap(), "outside\n");
    cleanup(s, &root);
}

#[test]
fn n10_g2b_k03_shared_folder_keeps_zone_turns() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin_scoped("t-docs", 1, PID, &zone(&["docs"])).unwrap();
    // A writer without a turn of its own (a Coordinator wake) starts here.
    s.share_active(2).unwrap();
    fs::write(root.join("docs/guide.md"), "guide v2\n").unwrap();
    let done = s.finish("t-docs", 3).unwrap();
    assert_eq!(done.changes.len(), 1, "a zone turn keeps its changes: {done:?}");
    cleanup(s, &root);
}

#[test]
fn n10_g2b_k04_restore_one_path() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin_with_owner("t1", 1, PID).unwrap();
    fs::write(root.join("a.txt"), "a v2\n").unwrap();
    fs::write(root.join("docs/guide.md"), "guide v2\n").unwrap();
    s.finish("t1", 2).unwrap();
    // Only that file goes back to its content before the turn.
    let PathRestore::Restored(restore) = s.restore_path("t1", "t1-restore-a", Path::new("a.txt"), 3).unwrap() else { panic!("restored") };
    assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "a v1\n");
    assert_eq!(fs::read_to_string(root.join("docs/guide.md")).unwrap(), "guide v2\n");
    // The restore is a turn in the journal: its undo brings back the turn's content.
    assert_eq!(restore.status, TurnStatus::Complete);
    assert_eq!(restore.changes.len(), 1);
    s.undo("t1-restore-a", 4).unwrap();
    assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "a v2\n");
    // Changed since the turn: refused, nothing touched.
    fs::write(root.join("docs/guide.md"), "guide v3 by someone\n").unwrap();
    assert_eq!(s.restore_path("t1", "t1-restore-g", Path::new("docs/guide.md"), 5).unwrap(), PathRestore::ChangedSince);
    assert_eq!(fs::read_to_string(root.join("docs/guide.md")).unwrap(), "guide v3 by someone\n");
    // A file the turn created goes away again.
    s.begin_with_owner("t2", 6, PID).unwrap();
    fs::write(root.join("made.txt"), "made\n").unwrap();
    s.finish("t2", 7).unwrap();
    assert!(matches!(s.restore_path("t2", "t2-restore", Path::new("made.txt"), 8).unwrap(), PathRestore::Restored(_)));
    assert!(!root.join("made.txt").exists());
    cleanup(s, &root);
}

#[test]
fn n10_g2b_k05_restore_without_snapshot() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    // A whole-folder turn shared with another writer finishes without a snapshot.
    s.begin_with_owner("t1", 1, PID).unwrap();
    s.share_active(2).unwrap();
    fs::write(root.join("a.txt"), "a v2\n").unwrap();
    s.finish("t1", 3).unwrap();
    assert_eq!(s.restore_path("t1", "t1-r", Path::new("a.txt"), 4).unwrap(), PathRestore::NoSnapshot);
    // A turn the journal does not know (swept, or never taken).
    assert_eq!(s.restore_path("gone", "gone-r", Path::new("a.txt"), 5).unwrap(), PathRestore::NoSnapshot);
    assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "a v2\n");
    // Outside a zone turn's zone, it has no snapshot of that file either.
    s.begin_scoped("t-docs", 6, PID, &zone(&["docs"])).unwrap();
    fs::write(root.join("a.txt"), "a v3\n").unwrap();
    s.finish("t-docs", 7).unwrap();
    assert_eq!(s.restore_path("t-docs", "t-docs-r", Path::new("a.txt"), 8).unwrap(), PathRestore::NoSnapshot);
    cleanup(s, &root);
}

#[test]
fn n10_g2b_k06_undo_waits_only_for_overlapping_turns() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin_scoped("t-docs", 1, PID, &zone(&["docs"])).unwrap();
    fs::write(root.join("docs/guide.md"), "guide v2\n").unwrap();
    s.finish("t-docs", 2).unwrap();
    s.begin_scoped("t-src", 3, PID, &zone(&["src"])).unwrap();
    // Another agent works in src: the owner's undo in docs still works.
    s.undo("t-docs", 4).unwrap();
    assert_eq!(fs::read_to_string(root.join("docs/guide.md")).unwrap(), "guide v1\n");
    cleanup(s, &root);
}

#[test]
fn n10_g2b_k07_recovery_of_a_zone_turn_touches_only_its_zone() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    // Its owner died while it wrote; another agent wrote outside meanwhile.
    s.begin_scoped("t-docs", 1, u32::MAX - 3, &zone(&["docs"])).unwrap();
    fs::write(root.join("docs/guide.md"), "half written\n").unwrap();
    fs::write(root.join("src/a/lib.rs"), "the other agent's work\n").unwrap();
    fs::write(root.join("src/new.rs"), "new outside\n").unwrap();
    let report = s.recover_with_dead_owners(2, &[u32::MAX - 3]).unwrap();
    assert_eq!(report.interrupted, vec!["t-docs".to_owned()]);
    assert_eq!(fs::read_to_string(root.join("docs/guide.md")).unwrap(), "guide v1\n");
    assert_eq!(fs::read_to_string(root.join("src/a/lib.rs")).unwrap(), "the other agent's work\n", "outside the zone: untouched");
    assert_eq!(fs::read_to_string(root.join("src/new.rs")).unwrap(), "new outside\n");
    cleanup(s, &root);
}

#[test]
fn n10_g2b_k08_handoff_keeps_the_zone() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    s.begin_scoped("t1", 1, PID, &zone(&["docs"])).unwrap();
    fs::write(root.join("docs/guide.md"), "guide v2\n").unwrap();
    fs::write(root.join("a.txt"), "outside one\n").unwrap();
    let next = s.handoff("t1", "t2", 2, PID).unwrap();
    assert_eq!(next.scope, zone(&["docs"]));
    // The zone stays free for nobody else, the rest of the folder for anyone.
    assert_eq!(s.begin_scoped("t-other", 3, PID, &zone(&["docs/x"])).unwrap_err().code, FsErrorCode::LockBusy);
    s.begin_scoped("t-src", 3, PID, &zone(&["src"])).unwrap();
    let first = s.list().unwrap().into_iter().find(|t| t.id == "t1").unwrap();
    assert_eq!(first.changes.len(), 1);
    assert_eq!(first.outside_changes, zone(&["a.txt"]));
    fs::write(root.join("docs/more.md"), "more\n").unwrap();
    let second = s.finish("t2", 4).unwrap();
    assert_eq!(second.changes.len(), 1, "{second:?}");
    cleanup(s, &root);
}

#[test]
fn n10_g2b_k09_a_zone_never_names_the_app_folder_or_leaves_the_root() {
    let (root, state) = fixture();
    let s = TurnStore::open(&root, &state).unwrap();
    for bad in [".creator", "../x", "/etc"] {
        assert!(s.begin_scoped("t-bad", 1, PID, &zone(&[bad])).is_err(), "{bad}");
    }
    // Nested paths of one zone are one zone.
    let t = s.begin_scoped("t", 2, PID, &zone(&["docs/a", "docs", "src/a"])).unwrap();
    assert_eq!(t.scope, zone(&["docs", "src/a"]));
    cleanup(s, &root);
}

#[test]
fn explicit_restore_requires_a_dead_owner_and_the_unchanged_interval() {
    let (root, state) = fixture();
    let store = TurnStore::open(&root, &state).unwrap();
    let old = store.begin_with_owner("selected", 1, PID).unwrap();
    fs::write(root.join("a.txt"), "first change").unwrap();
    assert_eq!(store.recover_turn(&old, 2, false).unwrap_err().code, FsErrorCode::LockBusy);
    store.finish("selected", 3).unwrap();
    let resumed = store.begin_with_owner("selected", 4, PID).unwrap();
    fs::write(root.join("a.txt"), "resumed work").unwrap();
    assert_eq!(store.recover_turn(&old, 5, true).unwrap_err().code, FsErrorCode::LockBusy);
    assert_eq!(fs::read_to_string(root.join("a.txt")).unwrap(), "resumed work");
    assert_eq!(store.record("selected").unwrap(), Some(resumed));
    cleanup(store, &root);
}
