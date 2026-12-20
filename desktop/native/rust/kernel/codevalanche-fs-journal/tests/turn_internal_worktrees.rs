use codevalanche_fs_journal::{
    meta::hash_bytes,
    turn::{TurnStatus, TurnStore},
};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

static NEXT: AtomicU64 = AtomicU64::new(0);

struct Fixture {
    base: PathBuf,
    root: PathBuf,
    state: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let base = std::env::temp_dir().join(format!(
            "turn-internal-worktrees-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let root = base.join("root");
        fs::create_dir_all(&root).unwrap();
        Self { state: base.join("state"), base, root }
    }

    fn write(&self, path: &str, bytes: &[u8]) {
        let path = self.root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }

    fn private_state(&self) -> PathBuf {
        let root = fs::canonicalize(&self.root).unwrap();
        self.state.join("agent-turns").join(hash_bytes(root.to_string_lossy().as_bytes()))
    }

    fn manifest(&self) -> PathBuf {
        self.private_state().join("turns/legacy.json")
    }

    // Simulate the old serialized format: a real edit mixed with one newly
    // created worktree and another worktree whose file was modified.
    fn legacy_snapshot(&self, store: &TurnStore) -> Value {
        self.write("user.txt", b"before");
        store.begin("legacy", 1).unwrap();
        self.write("user.txt", b"after");
        store.finish("legacy", 2).unwrap();
        self.write(".creator-worktrees/task-a/file.txt", b"after");
        self.write(".creator-worktrees/task-b/file.txt", b"after");
        let mut snapshot: Value =
            serde_json::from_slice(&fs::read(self.manifest()).unwrap()).unwrap();
        let directory = json!({"kind":"directory", "blob":null, "target":null,
            "readOnly":false, "executable":false});
        for side in ["before", "after"] {
            snapshot[side][".creator-worktrees"] = directory.clone();
            snapshot[side][".creator-worktrees/task-b"] = directory.clone();
            snapshot[side][".creator-worktrees/task-b/file.txt"] =
                snapshot[side]["user.txt"].clone();
        }
        snapshot["after"][".creator-worktrees/task-a"] = directory;
        snapshot["after"][".creator-worktrees/task-a/file.txt"] =
            snapshot["after"]["user.txt"].clone();
        snapshot["record"]["changes"] = json!([
            {"path":"user.txt", "kind":"modified"},
            {"path":".creator-worktrees/task-a", "kind":"created"},
            {"path":".creator-worktrees/task-a/file.txt", "kind":"created"},
            {"path":".creator-worktrees/task-b/file.txt", "kind":"modified"}
        ]);
        fs::write(self.manifest(), serde_json::to_vec(&snapshot).unwrap()).unwrap();
        snapshot
    }

    fn assert_worktrees(&self, expected: &[u8]) {
        for task in ["task-a", "task-b"] {
            let path = self.root.join(format!(".creator-worktrees/{task}/file.txt"));
            assert!(path.exists(), "history deleted a delegated worktree: {}", path.display());
            assert_eq!(
                fs::read(path).unwrap(),
                expected,
                "history must not delete or overwrite a delegated worktree"
            );
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.base);
    }
}

#[test]
fn creating_two_internal_worktrees_during_a_read_only_turn_records_no_changes() {
    let fixture = Fixture::new();
    fixture.write("user.txt", b"unchanged");
    let store = TurnStore::open(&fixture.root, &fixture.state).unwrap();
    store.begin("read-only", 1).unwrap();
    for task in ["task-a", "task-b"] {
        fixture.write(&format!(".creator-worktrees/{task}/.git"), b"gitdir: elsewhere");
        fixture.write(&format!(".creator-worktrees/{task}/src/main.rs"), b"delegated source");
    }
    let record = store.finish("read-only", 2).unwrap();
    assert!(
        record.changes.is_empty(),
        "internal worktree creation was reported: {:?}",
        record.changes
    );
    assert!(store.change_contents("read-only", 1024).unwrap().is_empty());

    store.begin("real-edit", 3).unwrap();
    fixture.write("user.txt", b"genuine edit");
    fixture.write(".creator-worktrees/task-a/src/main.rs", b"independent delegated edit");
    let record = store.finish("real-edit", 4).unwrap();
    assert_eq!(record.changes.len(), 1);
    assert_eq!(record.changes[0].path, Path::new("user.txt"));
    store.undo("real-edit", 5).unwrap();
    assert_eq!(fs::read(fixture.root.join("user.txt")).unwrap(), b"unchanged");
    store.redo("real-edit", 6).unwrap();
    assert_eq!(fs::read(fixture.root.join("user.txt")).unwrap(), b"genuine edit");
    assert_eq!(
        fs::read(fixture.root.join(".creator-worktrees/task-a/src/main.rs")).unwrap(),
        b"independent delegated edit"
    );
}

#[test]
fn similarly_named_and_nested_worktree_folders_remain_normal_user_files() {
    let fixture = Fixture::new();
    let paths = [
        "nested/.creator-worktrees/file.txt",
        ".creator-worktrees-backup/file.txt",
        ".creator-worktree/file.txt",
    ];
    for path in paths {
        fixture.write(path, b"before");
    }
    let store = TurnStore::open(&fixture.root, &fixture.state).unwrap();
    store.begin("normal-files", 1).unwrap();
    for path in paths {
        fixture.write(path, b"after");
    }
    assert_eq!(store.finish("normal-files", 2).unwrap().changes.len(), 3);
    store.undo("normal-files", 3).unwrap();
    for path in paths {
        assert_eq!(fs::read(fixture.root.join(path)).unwrap(), b"before");
    }
    store.redo("normal-files", 4).unwrap();
    for path in paths {
        assert_eq!(fs::read(fixture.root.join(path)).unwrap(), b"after");
    }
}

#[test]
fn legacy_mixed_history_skips_worktrees_in_diff_undo_and_redo() {
    let fixture = Fixture::new();
    let store = TurnStore::open(&fixture.root, &fixture.state).unwrap();
    fixture.legacy_snapshot(&store);
    let record = &store.list().unwrap()[0];
    assert_eq!(record.changes.len(), 1, "legacy internal changes must leave the public diff");
    let contents = store.change_contents("legacy", 1024).unwrap();
    assert_eq!(contents.len(), 1);
    assert_eq!(contents[0].change.path, Path::new("user.txt"));
    store.undo("legacy", 3).unwrap();
    assert_eq!(fs::read(fixture.root.join("user.txt")).unwrap(), b"before");
    fixture.assert_worktrees(b"after");
    fixture.write(".creator-worktrees/task-a/file.txt", b"independent");
    fixture.write(".creator-worktrees/task-b/file.txt", b"independent");
    store.redo("legacy", 4).unwrap();
    assert_eq!(fs::read(fixture.root.join("user.txt")).unwrap(), b"after");
    fixture.assert_worktrees(b"independent");
}

#[test]
fn legacy_internal_only_history_returns_no_public_changes() {
    let fixture = Fixture::new();
    let store = TurnStore::open(&fixture.root, &fixture.state).unwrap();
    let mut snapshot = fixture.legacy_snapshot(&store);
    snapshot["before"]["user.txt"] = snapshot["after"]["user.txt"].clone();
    snapshot["record"]["changes"].as_array_mut().unwrap().remove(0);
    fs::write(fixture.manifest(), serde_json::to_vec(&snapshot).unwrap()).unwrap();
    assert!(store.list().unwrap()[0].changes.is_empty());
    assert!(store.change_contents("legacy", 1024).unwrap().is_empty());
}

#[test]
fn legacy_pending_restore_cannot_delete_or_overwrite_worktrees() {
    let fixture = Fixture::new();
    let store = TurnStore::open(&fixture.root, &fixture.state).unwrap();
    let snapshot = fixture.legacy_snapshot(&store);
    let paths: Vec<_> = snapshot["after"].as_object().unwrap().keys().cloned().collect();
    let intent = json!({
        "id":"legacy", "source":snapshot["after"], "target":snapshot["before"],
        "paths":paths, "status":"undone", "atMs":3
    });
    fs::write(fixture.private_state().join("restore.json"), serde_json::to_vec(&intent).unwrap())
        .unwrap();
    drop(store);
    let store = TurnStore::open(&fixture.root, &fixture.state).unwrap();
    assert_eq!(store.recover(4).unwrap().completed, ["legacy"]);
    assert_eq!(fs::read(fixture.root.join("user.txt")).unwrap(), b"before");
    fixture.assert_worktrees(b"after");
    assert_eq!(store.list().unwrap()[0].status, TurnStatus::Undone);
}

#[test]
fn legacy_interrupted_turn_preserves_worktrees_while_restoring_user_files() {
    let fixture = Fixture::new();
    let store = TurnStore::open(&fixture.root, &fixture.state).unwrap();
    let mut snapshot = fixture.legacy_snapshot(&store);
    snapshot["record"]["status"] = json!("active");
    snapshot["after"] = Value::Null;
    fs::write(fixture.manifest(), serde_json::to_vec(&snapshot).unwrap()).unwrap();
    let report = store.recover_with_dead_owners(3, &[std::process::id()]).unwrap();
    assert_eq!(report.interrupted, ["legacy"]);
    assert_eq!(fs::read(fixture.root.join("user.txt")).unwrap(), b"before");
    fixture.assert_worktrees(b"after");
    assert_eq!(store.list().unwrap()[0].changes.len(), 1);
}

#[test]
fn internal_worktree_symlink_is_never_followed_or_restored_from_legacy_history() {
    let fixture = Fixture::new();
    fixture.write("user.txt", b"before");
    let outside = fixture.base.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("precious.txt"), b"outside").unwrap();
    let link = fixture.root.join(".creator-worktrees");
    #[cfg(windows)]
    std::os::windows::fs::symlink_dir(&outside, &link).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&outside, &link).unwrap();
    let store = TurnStore::open(&fixture.root, &fixture.state).unwrap();
    store.begin("legacy", 1).unwrap();
    fixture.write("user.txt", b"after");
    assert_eq!(store.finish("legacy", 2).unwrap().changes.len(), 1);
    let mut snapshot: Value =
        serde_json::from_slice(&fs::read(fixture.manifest()).unwrap()).unwrap();
    snapshot["after"][".creator-worktrees"] = json!({"kind":"symlink", "blob":null,
        "target":outside, "readOnly":false, "executable":false, "symlinkDirectory":true});
    snapshot["before"].as_object_mut().unwrap().remove(".creator-worktrees");
    fs::write(fixture.manifest(), serde_json::to_vec(&snapshot).unwrap()).unwrap();
    store.undo("legacy", 3).unwrap();
    assert!(fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
    assert_eq!(fs::read(outside.join("precious.txt")).unwrap(), b"outside");
    assert_eq!(fs::read(fixture.root.join("user.txt")).unwrap(), b"before");
}
