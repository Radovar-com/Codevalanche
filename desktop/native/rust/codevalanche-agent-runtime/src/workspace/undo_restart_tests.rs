use codevalanche_fs_journal::io_scope::{Observer, Scope};
use std::path::Path;
use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};

/// Perform the independent edit after the real journal has opened its stage.
struct ExternalEdit {
    writes: AtomicUsize,
    limit: usize,
}

impl Observer for ExternalEdit {
    fn transfer(&self, _: &str, _: &Path, _: u64, _: bool, n: usize,
        op: &mut dyn FnMut(usize) -> std::io::Result<usize>) -> std::io::Result<usize> {
        op(n)
    }
    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}
    fn stage(&self, _: &Path, target: &Path) {
        if target.ends_with(HISTORY) && self.writes.fetch_add(1, Ordering::SeqCst) < self.limit {
            let path = target.to_owned();
            std::thread::spawn(move || {
                let contents = std::fs::read_to_string(&path).unwrap();
                std::fs::write(path, contents.replace("before one", "edited one") + " ").unwrap();
            }).join().unwrap();
        }
    }
}

#[test]
fn concurrent_edit_during_history_publication_survives_append() {
    let (_t, c, m) = workspace();
    append(&c, &m, group(&m, "one", &["a"])).unwrap();
    let edit = Arc::new(ExternalEdit { writes: AtomicUsize::new(0), limit: 1 });
    Scope::run(Some(Scope::new(edit.clone(), "append")), || {
        append(&c, &m, group(&m, "two", &["b"])).unwrap();
    });
    assert!(edit.writes.load(Ordering::SeqCst) > 0);
    let doc = history(&c, &m).unwrap();
    assert!(doc["entries"][0]["inverseOperations"][0]["content"].as_str().unwrap().starts_with("edited one"));
    assert_eq!(doc["entries"][1]["operationRunId"], "two");
    assert_eq!(doc["entries"].as_array().unwrap().len(), 2);
}

fn prior_operations(m: &Value, size: usize) -> Vec<Value> {
    (0..size).map(|n| {
        let mut item = group(m, &format!("run_{n}"), &["file.txt"]).pop().unwrap();
        item["inverseOperations"][0]["content"] = json!("x".repeat(4096));
        item
    }).collect()
}

#[test]
fn restart_and_invalidation_at_fixed_history_sizes() {
    use std::time::Instant;
    let (_t, c, m) = workspace();
    let measure = std::env::var_os("UNDO_TIMINGS").is_some();
    for size in [1, if measure { 1000 } else { 20 }] {
        let seed = encode(&prior_operations(&m, size)).unwrap();
        let file = path(&c, &m);
        for _ in 0..if measure { 7 } else { 1 } {
            forget_written_history(&file);
            std::fs::write(&file, &seed).unwrap();
            let start = Instant::now();
            append(&c, &m, group(&m, "one", &["a"])).unwrap();
            let cold = start.elapsed();
            let start = Instant::now();
            append(&c, &m, group(&m, "two", &["b"])).unwrap();
            let warm = start.elapsed();
            let stamp = file.metadata().unwrap().modified().unwrap();
            let edited = std::fs::read_to_string(&file).unwrap().replace("before one", "edited one");
            std::fs::write(&file, edited).unwrap();
            std::fs::File::options().write(true).open(&file).unwrap().set_modified(stamp).unwrap();
            let start = Instant::now();
            append(&c, &m, group(&m, "three", &["c"])).unwrap();
            let invalid = start.elapsed();
            let start = Instant::now();
            let plan = crate::workspace::undo::plan(&c, &m, Some("one")).unwrap();
            let plan_time = start.elapsed();
            assert_eq!(plan["operationRunId"], "one");
            let doc = history(&c, &m).unwrap();
            assert_eq!(doc["entries"].as_array().unwrap().len(), size + 3);
            assert!(doc["entries"][size]["inverseOperations"][0]["content"].as_str().unwrap().starts_with("edited one"));
            assert_eq!(std::fs::read(&file).unwrap(), encode(doc["entries"].as_array().unwrap()).unwrap());
            if measure {
                eprintln!("size={size} bytes={} cold={} warm={} invalid={} plan={}", seed.len(), cold.as_micros(),
                    warm.as_micros(), invalid.as_micros(), plan_time.as_micros());
            }
        }
    }
}

/// The writer, Undo and reviewed Redo run in distinct processes. No retained
/// cache or in-memory manifest can supply the selected group or redo snapshot.
#[test]
fn large_history_survives_process_restarts_and_refuses_stale_redo() {
    use crate::workspace::undo;
    use sha2::{Digest, Sha256};
    const BASE: &str = "CV_UNDO_TEST_PROJECT";
    const ID: &str = "CV_UNDO_TEST_WORKSPACE";
    const REDO: &str = "CV_UNDO_TEST_REDO";
    if let Some(base) = std::env::var_os(BASE) {
        let c = context(Path::new(&base));
        let m = registry::read_manifest_raw(&c, &std::env::var(ID).unwrap()).unwrap();
        let root = c.root(&m).unwrap();
        let file = root.join("chosen.txt");
        if let Ok(redo) = std::env::var(REDO) {
            assert_eq!(undo::plan(&c, &m, Some("chosen")).unwrap()["code"], "operation_already_consumed");
            let mut request = json!({"restoreSnapshotId":redo});
            let conflict = undo::handle(&c, &m, &request).err().unwrap();
            assert_eq!(conflict.status, 409);
            request["reviewedConflictAuthority"] = conflict.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
            std::fs::write(&file, "user!!").unwrap();
            assert_eq!(undo::handle(&c, &m, &request).err().unwrap().status, 409);
            assert_eq!(std::fs::read(&file).unwrap(), b"user!!");
            std::fs::write(&file, "before").unwrap();
            assert_eq!(undo::handle(&c, &m, &request).unwrap().status, 200);
        } else {
            std::fs::write(&file, "after").unwrap();
            std::fs::write(root.join(".gitignore"), "private.log\n").unwrap();
            std::fs::write(root.join("private.log"), [0xff, 0x00]).unwrap();
            let mut entries = prior_operations(&m, 999);
            let mut chosen = group(&m, "chosen", &["chosen.txt"]).pop().unwrap();
            chosen["inverseOperations"][0]["content"] = json!("before");
            chosen["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest(b"after")));
            chosen["createdAt"] = json!("2026-12-19T00:00:00.000Z");
            entries.push(chosen);
            append(&c, &m, entries).unwrap();
        }
        return;
    }
    let (t, c, m) = workspace();
    let root = c.root(&m).unwrap();
    let child = |redo: Option<&str>| {
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", concat!(module_path!(), "::large_history_survives_process_restarts_and_refuses_stale_redo")
            .split_once("::").unwrap().1, "--nocapture"])
            .env(BASE, t.path()).env(ID, m["id"].as_str().unwrap()).env_remove(REDO);
        if let Some(id) = redo { command.env(REDO, id); }
        let result = command.output().unwrap();
        assert!(result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
            "{} {}", String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
    };
    child(None);
    std::fs::write(root.join("file.txt"), "mine").unwrap();
    assert_eq!(undo::plan(&c, &m, None).unwrap()["operationRunId"], "chosen");
    let done = undo::handle(&c, &m, &json!({})).unwrap();
    assert_eq!(done.status, 200, "{:?}", done.body);
    assert_eq!(std::fs::read(root.join("chosen.txt")).unwrap(), b"before");
    child(Some(done.body["redoSnapshotId"].as_str().unwrap()));
    assert_eq!(std::fs::read(root.join("chosen.txt")).unwrap(), b"after");
    assert_eq!(std::fs::read(root.join("file.txt")).unwrap(), b"mine");
    assert_eq!(std::fs::read(root.join("private.log")).unwrap(), [0xff, 0x00]);
    assert_eq!(history(&c, &m).unwrap()["entries"].as_array().unwrap().len(), 1000);
}

#[test]
fn continuous_history_changes_refuse_without_overwriting_or_poisoning_cache() {
    let (_t, c, m) = workspace();
    append(&c, &m, group(&m, "one", &["a"])).unwrap();
    let edit = Arc::new(ExternalEdit { writes: AtomicUsize::new(0), limit: usize::MAX });
    let err = Scope::run(Some(Scope::new(edit.clone(), "append")), || {
        append(&c, &m, group(&m, "two", &["b"]))
    }).unwrap_err();
    assert_eq!(err.status, 409);
    assert_eq!(edit.writes.load(Ordering::SeqCst), 3);
    let doc = history(&c, &m).unwrap();
    assert_eq!(doc["entries"].as_array().unwrap().len(), 1);
    assert!(doc["entries"][0]["inverseOperations"][0]["content"].as_str().unwrap().starts_with("edited one"));
    append(&c, &m, group(&m, "two", &["b"])).unwrap();
    assert_eq!(history(&c, &m).unwrap()["entries"].as_array().unwrap().len(), 2);
}

#[test]
fn consumption_retries_metadata_only_after_a_concurrent_unrelated_edit() {
    use crate::workspace::undo;
    use sha2::{Digest, Sha256};
    let (_t, c, m) = workspace();
    let file = c.root(&m).unwrap().join("b.txt");
    std::fs::write(&file, "after").unwrap();
    let mut entries = group(&m, "one", &["a"]);
    let mut second = group(&m, "two", &["b.txt"]).pop().unwrap();
    second["createdAt"] = json!("2026-12-19T00:00:00.000Z");
    second["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest(b"after")));
    entries.push(second);
    append(&c, &m, entries).unwrap();
    let edit = Arc::new(ExternalEdit { writes: AtomicUsize::new(0), limit: 1 });
    let done = Scope::run(Some(Scope::new(edit.clone(), "consume")), || {
        undo::handle(&c, &m, &json!({})).unwrap()
    });
    assert_eq!(done.status, 200, "{:?}", done.body);
    assert!(done.body["redoSnapshotId"].is_string());
    assert_eq!(edit.writes.load(Ordering::SeqCst), 2);
    assert!(std::fs::read_to_string(file).unwrap().starts_with("before two"));
    let doc = history(&c, &m).unwrap();
    assert!(doc["entries"][0]["inverseOperations"][0]["content"].as_str().unwrap().starts_with("edited one"));
    assert!(doc["entries"][1]["undoConsumedAt"].is_string());
}

#[test]
fn competing_publishers_cannot_both_replace_the_same_revision() {
    let (_t, c, m) = workspace();
    let file = path(&c, &m);
    let root = c.metadata_root(&m).unwrap();
    let start = std::sync::Barrier::new(2);
    let first = encode(&group(&m, "one", &["a"])).unwrap();
    let second = encode(&group(&m, "two", &["b"])).unwrap();
    let attempt = |candidate: &[u8]| {
        start.wait();
        publish(&root, &file, None, candidate).unwrap()
    };
    let (a, b) = std::thread::scope(|s| {
        let other = s.spawn(|| attempt(&second));
        (attempt(&first), other.join().unwrap())
    });
    assert_ne!(a, b);
    assert_eq!(std::fs::read(file).unwrap(), if a { first } else { second });
}

#[test]
fn changed_selection_after_file_commit_keeps_redo_without_consuming_the_external_revision() {
    use crate::workspace::undo;
    use sha2::{Digest, Sha256};
    let (_t, c, m) = workspace();
    let file = c.root(&m).unwrap().join("a.txt");
    std::fs::write(&file, "after").unwrap();
    let mut entries = group(&m, "one", &["a.txt"]);
    entries[0]["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest(b"after")));
    append(&c, &m, entries).unwrap();
    let edit = Arc::new(ExternalEdit { writes: AtomicUsize::new(0), limit: 1 });
    let outcome = Scope::run(Some(Scope::new(edit, "consume")), || {
        undo::handle(&c, &m, &json!({})).unwrap()
    });
    assert_eq!(outcome.status, 409);
    assert_eq!(outcome.body["plan"]["code"], "stale_selection");
    assert!(std::fs::read_to_string(file).unwrap().starts_with("before one"));
    let doc = history(&c, &m).unwrap();
    assert!(doc["entries"][0]["inverseOperations"][0]["content"].as_str().unwrap().starts_with("edited one"));
    assert!(doc["entries"][0].get("undoConsumedAt").is_none());
    let redo = outcome.body["redoSnapshotId"].as_str().unwrap();
    let detail = codevalanche_projects::snapshots::read_detail(&c, &m, redo, true).unwrap();
    assert_eq!(detail["files"][0]["content"], "after");
}

/// One applied turn: `a.txt` was `before one…` and holds `after` now.
fn undone_turn(c: &ProjectsContext, m: &Value) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    let file = c.root(m).unwrap().join("a.txt");
    std::fs::write(&file, "after").unwrap();
    let mut entries = group(m, "one", &["a.txt"]);
    entries[0]["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest(b"after")));
    append(c, m, entries).unwrap();
    file
}

/// Each record written after the files, unable to be written.
#[test]
fn a_failure_after_the_files_changed_says_what_they_hold_and_keeps_the_way_back() {
    use crate::workspace::undo;
    for record in ["activity.json", "snapshots", "operation-history.json"] {
        let (_t, c, m) = workspace();
        let file = undone_turn(&c, &m);
        let before = history(&c, &m).unwrap()["entries"][0]["inverseOperations"][0]["content"].clone();
        let plan = undo::plan(&c, &m, Some("one")).unwrap();
        let request = json!({"reviewedSelection":{"workspaceId":m["id"],"conversationId":"c","runId":"one",
            "operationRunId":plan["operationRunId"],"operationRevision":plan["operationRevision"],"affectedPaths":plan["affectedPaths"]}});
        let metadata = c.metadata_root(&m).unwrap().join(".creator");
        let done = if record == "operation-history.json" {
            let blocked = Arc::new(BlockedHistory);
            Scope::run(Some(Scope::new(blocked, "consume")), || undo::handle(&c, &m, &request))
        } else {
            let path = metadata.join(record);
            let _ = std::fs::remove_file(&path);
            let _ = std::fs::remove_dir_all(&path);
            if record == "snapshots" { std::fs::write(&path, "in the way").unwrap() } else { std::fs::create_dir_all(&path).unwrap() }
            undo::handle(&c, &m, &request)
        };
        assert_eq!(json!(std::fs::read_to_string(&file).unwrap()), before, "{record}: the files did change");
        let done = done.unwrap_or_else(|e| panic!("{record}: the answer hides the change: {}", e.message));
        assert!(done.status >= 400, "{record}: {:?}", done.body);
        assert_eq!(done.body["ok"], false, "{record}");
        assert_eq!(done.body["result"]["fileChanges"][0]["path"], "a.txt", "{record}: {:?}", done.body);
        assert_eq!(done.body["result"]["recoveryReport"]["completedIntendedScope"], true, "{record}");
        assert_eq!(done.body["selection"]["operationRunId"], "one", "{record}");
        assert!(done.body.get("durableMutation").is_none(), "{record}: file contents stay out of the answer");
        // Without a snapshot store there is nothing to go back with, and the answer says so.
        if record == "snapshots" {
            assert!(done.body["redoSnapshotId"].is_null());
        } else {
            let redo = done.body["redoSnapshotId"].as_str().unwrap_or_else(|| panic!("{record}: no way back"));
            let detail = codevalanche_projects::snapshots::read_detail(&c, &m, redo, true).unwrap();
            assert_eq!(detail["files"][0]["content"], "after", "{record}");
        }
    }
}

/// The history can no longer be replaced once its new copy is staged.
struct BlockedHistory;
impl Observer for BlockedHistory {
    fn transfer(&self, _: &str, _: &Path, _: u64, _: bool, n: usize,
        op: &mut dyn FnMut(usize) -> std::io::Result<usize>) -> std::io::Result<usize> {
        op(n)
    }
    fn replaced(&self, _: &Path) {}
    fn operation(&self, _: &str, _: &'static str) {}
    fn stage(&self, _: &Path, target: &Path) {
        if target.ends_with(HISTORY) {
            let path = target.to_owned();
            std::thread::spawn(move || {
                std::fs::remove_file(&path).unwrap();
                std::fs::create_dir(&path).unwrap();
            }).join().unwrap();
        }
    }
}

/// An agent that changed only the line endings is undone to the exact bytes.
#[test]
fn undo_returns_the_line_endings_the_file_had() {
    use crate::workspace::undo;
    use sha2::{Digest, Sha256};
    for (was, now) in [("one\r\ntwo\r\n", "one\nTWO\n"), ("one\ntwo\n", "one\r\nTWO\r\n"), ("one\r\ntwo\r\n", "one\r\nTWO\r\n")] {
        let (_t, c, m) = workspace();
        let file = c.root(&m).unwrap().join("a.txt");
        std::fs::write(&file, now).unwrap();
        let mut entries = group(&m, "one", &["a.txt"]);
        entries[0]["inverseOperations"][0]["content"] = json!(was);
        entries[0]["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest(now)));
        append(&c, &m, entries).unwrap();
        let done = undo::handle(&c, &m, &json!({})).unwrap();
        assert_eq!(done.status, 200, "{:?}", done.body);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), was);
        assert_eq!(done.body["result"]["recoveryReport"]["completedIntendedScope"], true);
    }
}

/// Reapply after Undo gives back the exact file the agent had left.
#[test]
fn reapplying_an_undone_change_returns_the_agents_exact_file() {
    use crate::workspace::undo;
    use sha2::{Digest, Sha256};
    let mut bad = vec![];
    for (was, now) in [("one\ntwo\n", "one\nTWO\n"), ("one\r\ntwo\r\n", "one\nTWO\n"), ("one\ntwo\n", "one\r\nTWO\r\n"),
        ("one\r\ntwo\nthree\n", "one\nTWO\nthree\n"), ("one\ntwo\n", "one\r\nTWO\nthree\n"), ("\u{feff}one\ntwo\n", "one\nTWO\n"), ("one\n", "\u{feff}one\nTWO\n")] {
        let (_t, c, m) = workspace();
        let file = c.root(&m).unwrap().join("a.txt");
        std::fs::write(&file, now).unwrap();
        let mut entries = group(&m, "one", &["a.txt"]);
        entries[0]["inverseOperations"][0]["content"] = json!(was);
        entries[0]["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest(now)));
        append(&c, &m, entries).unwrap();
        let undone = undo::handle(&c, &m, &json!({})).unwrap();
        let undone_file = std::fs::read_to_string(&file).unwrap();
        let mut request = json!({"restoreSnapshotId": undone.body["redoSnapshotId"]});
        let asked = undo::handle(&c, &m, &request).err().unwrap();
        request["reviewedConflictAuthority"] = asked.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
        let again = undo::handle(&c, &m, &request).unwrap();
        let held = std::fs::read_to_string(&file).unwrap();
        let report = &again.body["result"]["recoveryReport"]["result"];
        eprintln!("REDO was={was:?} agent={now:?} undone={undone_file:?} undo_report={} redone={held:?} report={report}", undone.body["result"]["recoveryReport"]["result"]);
        if held != now || report != "full" { bad.push((was, now, held)); }
    }
    assert!(bad.is_empty(), "{bad:?}");
}
