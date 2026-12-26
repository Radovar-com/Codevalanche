use super::*;

#[test]
fn diff_paths_name_each_section_once_as_its_card_does() {
    let diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n\
diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n\
diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n\
diff --git \"a/caf\\303\\251.md\" \"b/caf\\303\\251.md\"\n--- \"a/caf\\303\\251.md\"\n+++ \"b/caf\\303\\251.md\"\n";
    assert_eq!(diff_paths(diff), vec!["src/a.ts", "gone.txt", "new.txt", "café.md"]);
}

#[test]
fn changed_paths_prefer_readable_decisions_then_the_diff() {
    let output = json!({"diffArtifact":{"content":"diff --git a/x b/x\n--- a/x\n+++ b/x\n","omittedCreatedPaths":["y","x"]}});
    let state = json!({"externalDiffDecisions":[]});
    assert_eq!(run_changed_paths(&state, Some(&output)), vec!["x", "y"]);
    let decided = json!({"externalDiffDecisions":[{"changedPaths":["old"]},{"changedPaths":["latest","../escape"]}]});
    assert_eq!(run_changed_paths(&decided, Some(&output)), vec!["latest", "old"]);
}

#[test]
fn a_complete_preimage_is_the_only_typed_undo() {
    let run = |preimage: Value| json!({"toolCalls":[{"toolCallId":"t","capabilityId":"external_agent.run","status":"resolved","output":{"undoPreimage":preimage}}]});
    assert!(native_turn_undo(&run(json!({"files":[{"path":"a"}],"unrecoverablePaths":[]}))).is_some());
    assert!(native_turn_undo(&run(json!({"files":[{"path":"a"}],"unrecoverablePaths":["b"]}))).is_none());
    assert!(native_turn_undo(&run(json!({"files":[],"unrecoverablePaths":[]}))).is_none());
    assert!(native_turn_undo(&run(Value::Null)).is_none());
}

#[test]
fn history_entries_rebuild_in_the_schema_key_order() {
    let entry = json!({"id":"i","createdAt":"c","undoConsumedAt":"u","operationRunId":"r"});
    assert_eq!(fs::json_stringify(&schema_order(&entry), false), r#"{"id":"i","operationRunId":"r","undoConsumedAt":"u","createdAt":"c"}"#);
}

/// 1.1.85.4 (fir lung): the history append under the conversation gate.
mod spliced_history {
    use super::*;

    fn context(base: &Path) -> ProjectsContext {
        ProjectsContext {
            storage_root: base.join("projects"),
            profile_dir: base.join("profile"),
            home_dir: base.join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-12-18T00:00:00.000Z".into(),
            authorization: None,
        }
    }

    fn workspace() -> (tempfile::TempDir, ProjectsContext, Value) {
        let base = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must locate owned test storage");
        let t = tempfile::tempdir_in(base).unwrap();
        let c = context(t.path());
        std::fs::create_dir_all(&c.home_dir).unwrap();
        let m = registry::handle(&c, "POST", None, &Default::default(), &json!({"name":"History fixture"})).unwrap()["workspace"].clone();
        (t, c, m)
    }
    fn group(m: &Value, run: &str, paths: &[&str]) -> Vec<Value> {
        paths
            .iter()
            .map(|path| {
                json!({
                    "id": format!("{run}:{path}"), "operationRunId": run, "workspaceId": m["id"],
                    "operationKind": "EditText", "path": path, "status": "applied",
                    "reason": "A native harness turn wrote this file.",
                    "inverseOperations": [{"kind": "RestoreFile", "path": path, "content": format!("before {run} \"quoted\" é\n")}],
                    "postOperationState": [{"path": path, "contentSha256": "a".repeat(64)}],
                    "createdAt": "2026-12-18T00:00:00.000Z",
                })
            })
            .collect()
    }
    fn path(c: &ProjectsContext, m: &Value) -> std::path::PathBuf {
        fs::checked_path(&c.metadata_root(m).unwrap(), HISTORY, false).unwrap()
    }
    /// What the full path (read, validate, re-serialize) would have written.
    fn rewritten(c: &ProjectsContext, m: &Value) -> Vec<u8> {
        let mut bytes = fs::json_stringify(&history(c, m).unwrap(), true).into_bytes();
        bytes.push(b'\n');
        bytes
    }

    #[test]
    fn spliced_appends_write_the_bytes_the_full_rewrite_would() {
        let (_t, c, m) = workspace();
        append(&c, &m, group(&m, "external_run_1", &["a.md", "b/c.rs"])).unwrap();
        for n in 2..6 {
            append(&c, &m, group(&m, &format!("external_run_{n}"), &["a.md"])).unwrap();
        }
        // A repeated group (a recovered reply) adds nothing.
        append(&c, &m, group(&m, "external_run_3", &["a.md"])).unwrap();
        let on_disk = std::fs::read(path(&c, &m)).unwrap();
        assert_eq!(String::from_utf8(on_disk.clone()).unwrap(), String::from_utf8(rewritten(&c, &m)).unwrap());
        let history = history(&c, &m).unwrap();
        let runs: Vec<&str> = history["entries"].as_array().unwrap().iter().map(|e| e["operationRunId"].as_str().unwrap()).collect();
        assert_eq!(runs, ["external_run_1", "external_run_1", "external_run_2", "external_run_3", "external_run_4", "external_run_5"]);
    }

    #[test]
    fn another_writer_of_the_history_is_never_overwritten_by_the_cached_copy() {
        let (_t, c, m) = workspace();
        append(&c, &m, group(&m, "external_run_1", &["a.md"])).unwrap();
        // Undo marks the group consumed (another writer, same length class).
        let mut raw = history(&c, &m).unwrap();
        raw["entries"][0]["undoConsumedAt"] = json!("2026-12-18T00:00:01.000Z");
        fs::write_json(&path(&c, &m), &raw).unwrap();
        append(&c, &m, group(&m, "external_run_2", &["a.md"])).unwrap();
        let history = history(&c, &m).unwrap();
        assert_eq!(history["entries"][0]["undoConsumedAt"], "2026-12-18T00:00:01.000Z");
        assert_eq!(history["entries"].as_array().unwrap().len(), 2);
        assert_eq!(std::fs::read(path(&c, &m)).unwrap(), rewritten(&c, &m));
    }

    #[test]
    fn an_entry_the_reader_would_drop_takes_the_full_path() {
        let (_t, c, m) = workspace();
        append(&c, &m, group(&m, "external_run_1", &["a.md"])).unwrap();
        let mut bad = group(&m, "external_run_2", &["a.md"]);
        bad[0]["postOperationState"][0]["contentSha256"] = json!("not-a-hash");
        assert!(splice(&std::fs::read(path(&c, &m)).unwrap(), &[&bad[0]]).is_none());
        append(&c, &m, bad.clone()).unwrap();
        // As before this change: written once, then dropped (and set aside) by the next read.
        let raw: Value = serde_json::from_slice(&std::fs::read(path(&c, &m)).unwrap()).unwrap();
        assert_eq!(raw["entries"].as_array().unwrap().len(), 2);
        append(&c, &m, group(&m, "external_run_3", &["a.md"])).unwrap();
        let history = history(&c, &m).unwrap();
        let runs: Vec<&str> = history["entries"].as_array().unwrap().iter().map(|e| e["operationRunId"].as_str().unwrap()).collect();
        assert_eq!(runs, ["external_run_1", "external_run_3"]);
    }

    #[test]
    fn same_length_external_history_edit_survives_append_even_with_original_mtime() {
        let (_t, c, m) = workspace();
        append(&c, &m, group(&m, "one", &["a"])).unwrap();
        let file = path(&c, &m);
        let stamp = file.metadata().unwrap().modified().unwrap();
        let edited = std::fs::read_to_string(&file).unwrap().replace("before one", "edited one");
        std::fs::write(&file, edited).unwrap();
        std::fs::File::options().write(true).open(&file).unwrap().set_modified(stamp).unwrap();
        append(&c, &m, group(&m, "two", &["b"])).unwrap();
        assert!(std::fs::read_to_string(file).unwrap().contains("edited one"));
    }

    #[test]
    fn long_history_read_and_append() {
        use std::time::Instant;
        let (_t, c, m) = workspace();
        let measure = std::env::var_os("UNDO_TIMINGS").is_some();
        let size = if measure { 1000 } else { 20 };
        let mut entries = Vec::new();
        for n in 0..size {
            let mut item = group(&m, &format!("run_{n}"), &["file.txt"]).pop().unwrap();
            item["inverseOperations"][0]["content"] = json!("x".repeat(4096));
            entries.push(item);
        }
        append(&c, &m, entries).unwrap();
        for n in 0..if measure { 7 } else { 1 } {
            let file = path(&c, &m);
            let len = file.metadata().unwrap().len();
            forget_written_history(&file);
            let start = Instant::now();
            append(&c, &m, group(&m, &format!("cold_{n}"), &["file.txt"])).unwrap();
            let cold = start.elapsed();
            let start = Instant::now();
            let run = format!("warm_{n}");
            append(&c, &m, group(&m, &run, &["file.txt"])).unwrap();
            let warm = start.elapsed();
            let start = Instant::now();
            let plan = crate::workspace::undo::plan(&c, &m, Some(&run)).unwrap();
            let read = start.elapsed();
            assert_eq!(plan["operationRunId"], run);
            if measure {
                eprintln!("bytes={len} cold_us={} warm_us={} plan_us={}", cold.as_micros(), warm.as_micros(), read.as_micros());
            }
        }
        assert_eq!(std::fs::read(path(&c, &m)).unwrap(), rewritten(&c, &m));
    }

    #[test]
    fn equal_dates_keep_first_seen_run_and_interleaved_entry_order() {
        use crate::workspace::undo;
        let (_t, c, m) = workspace();
        let mut entries = group(&m, "external_z", &["z"]);
        entries.extend(group(&m, "external_a", &["b"]));
        entries.extend(group(&m, "external_z", &["a"]));
        let expected = undo::selection_revision(&[entries[0].clone(), entries[2].clone()]);
        append(&c, &m, entries).unwrap();
        let first = undo::plan(&c, &m, None).unwrap();
        assert_eq!(first["operationRunId"], "external_z");
        assert_eq!(first["operationRevision"], expected);
        assert_eq!(first["affectedPaths"], json!(["a","z"]));
        assert_eq!(first["inverseOperationCount"], 2);
        assert_eq!(undo::plan(&c, &m, Some("a")).unwrap()["operationRunId"], "external_a");
        let state = |path: &str| json!({"toolCalls":[{"capabilityId":"external_agent.run",
            "status":"resolved","toolCallId":"external_z","output":{"undoPreimage":{
                "unrecoverablePaths":[],"files":[{"path":"z"},{"path":path}]}}}]});
        let id = m["id"].as_str().unwrap();
        let records = cleanup_records(&c, id, &state("a")).unwrap();
        assert_eq!(records, fs::json_stringify(&Value::Array(group(&m, "external_z", &["z","a"])), false));
        assert_eq!(cleanup_records(&c, id, &state("missing")).unwrap_err().code, "native_settlement_cleanup_incomplete");
    }

    #[test]
    fn undo_and_reviewed_redo_preserve_unrelated_and_ignored_files() {
        use crate::workspace::undo;
        use sha2::{Digest, Sha256};
        let (_t, c, m) = workspace();
        let root = c.root(&m).unwrap();
        let file = root.join("a.txt");
        std::fs::write(root.join(".gitignore"), "private.log\n").unwrap();
        std::fs::write(root.join("private.log"), [0xff, 0x00]).unwrap();
        std::fs::write(root.join("mine.txt"), "mine").unwrap();
        let state = json!({"toolCalls":[{"toolCallId":"external_x","capabilityId":"external_agent.run",
            "status":"resolved","output":{"undoPreimage":{"unrecoverablePaths":[], "files":[
                {"path":"a.txt","previousContent":"before","contentSha256":format!("{:x}",Sha256::digest(b"after"))}
            ]}}}]});
        record_native_turn(&c, m["id"].as_str().unwrap(), &state, &c.now).unwrap();
        let plan = undo::plan(&c, &m, Some("x")).unwrap();
        let request = json!({"reviewedSelection":{"workspaceId":m["id"],"runId":"x",
            "operationRunId":plan["operationRunId"],"operationRevision":plan["operationRevision"],
            "affectedPaths":plan["affectedPaths"]}});
        std::fs::write(&file, "human").unwrap();
        let original = std::fs::read(path(&c, &m)).unwrap();
        assert_eq!(undo::handle(&c, &m, &request).unwrap().status, 409);
        assert_eq!(std::fs::read(&file).unwrap(), b"human");
        assert_eq!(std::fs::read(path(&c, &m)).unwrap(), original);
        std::fs::write(&file, "after").unwrap();
        let done = undo::handle(&c, &m, &request).unwrap();
        assert_eq!(done.status, 200, "{:?}", done.body);
        assert_eq!(std::fs::read(&file).unwrap(), b"before");
        let current = &done.body["result"]["workspace"];
        assert_eq!(undo::handle(&c, current, &request).unwrap().status, 409);
        let mut redo = json!({"restoreSnapshotId":done.body["redoSnapshotId"]});
        let err = undo::handle(&c, current, &redo).err().unwrap();
        assert_eq!(err.status, 409);
        redo["reviewedConflictAuthority"] = err.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
        assert_eq!(undo::handle(&c, current, &redo).unwrap().status, 200);
        assert_eq!(std::fs::read(file).unwrap(), b"after");
        assert_eq!(std::fs::read(root.join("private.log")).unwrap(), [0xff, 0x00]);
        assert_eq!(std::fs::read(root.join("mine.txt")).unwrap(), b"mine");
    }

    #[test]
    fn later_group_blocks_reviewed_undo_and_missing_preimage_blocks_fallback() {
        use crate::workspace::undo;
        let (_t, c, m) = workspace();
        append(&c, &m, group(&m, "first", &["b"])).unwrap();
        let plan = undo::plan(&c, &m, Some("first")).unwrap();
        let reviewed = json!({"reviewedSelection":{"workspaceId":m["id"],"operationRunId":"first",
            "operationRevision":plan["operationRevision"],"affectedPaths":plan["affectedPaths"]}});
        let mut later = group(&m, "second", &["a","b"]);
        later[1]["createdAt"] = json!("2026-12-18T00:00:01.000Z");
        append(&c, &m, later).unwrap();
        assert_eq!(std::fs::read(path(&c, &m)).unwrap(), rewritten(&c, &m));
        assert_eq!(undo::plan(&c, &m, None).unwrap()["operationRunId"], "second");
        let refused = undo::handle(&c, &m, &reviewed).unwrap();
        assert_eq!(refused.body["plan"]["code"], "conflicting_later_operation");
        let state = json!({"toolCalls":[{"toolCallId":"third","capabilityId":"external_agent.run",
            "status":"resolved","output":{"undoPreimage":{"unrecoverablePaths":["b"]}}}]});
        record_native_turn(&c, m["id"].as_str().unwrap(), &state, "2026-12-18T00:00:02.000Z").unwrap();
        assert_eq!(undo::plan(&c, &m, None).unwrap()["snapshotFallbackAllowed"], false);
    }

    #[test]
    fn history_encoder_matches_project_json_for_existing_entries() {
        let mut entries = group(&json!({"id":"workspace"}), "run", &["path","other"]);
        entries[0]["undoConsumedAt"] = json!("2026-12-19T00:00:00.000Z");
        entries[0]["inverseOperations"][0]["content"] = json!("\r\n\u{0}\t\\\"");
        entries[1]["inverseOperations"][0]["content"] = Value::Null;
        entries[1]["postOperationState"][0]["contentSha256"] = json!("absent");
        entries[1] = Value::Object(entries[1].as_object().unwrap().iter().rev()
            .map(|(key, value)| (key.clone(), value.clone())).collect());
        assert!(entries.iter().all(crate::workspace::undo::entry_valid));
        let expected = fs::json_stringify(&json!({"version":1,"entries":entries}), true) + "\n";
        assert_eq!(encode(&entries).unwrap(), expected.as_bytes());
    }

    include!("undo_restart_tests.rs");
    include!("undo_preparation_tests.rs");
    include!("undo_isolation_tests.rs");
    include!("undo_case_tests.rs");
}
