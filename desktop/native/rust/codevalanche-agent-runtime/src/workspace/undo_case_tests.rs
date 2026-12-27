// Included by undo_record_tests.rs, inside its `spliced_history` module.

/// A turn an older version kept: a file that only changed the case of its name reads as created.
fn older_creation(c: &ProjectsContext, m: &Value, path: &str) -> std::path::PathBuf {
    use sha2::{Digest, Sha256};
    let mut entry = group(m, "external_older", &[path]).pop().unwrap();
    entry["operationKind"] = json!("ScaffoldFile");
    entry["inverseOperations"][0]["content"] = Value::Null;
    entry["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest("the only copy")));
    append(c, m, vec![entry]).unwrap();
    let file = c.root(m).unwrap().join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "the only copy").unwrap();
    file
}

/// One folder that answers to a name in any case, as every folder does on Windows.
fn answers_in_any_case(file: &Path) {
    let other = file.with_file_name(file.file_name().unwrap().to_str().unwrap().to_uppercase());
    #[cfg(unix)]
    if !other.exists() {
        std::os::unix::fs::symlink(file, &other).unwrap();
    }
    assert!(other.exists());
}

fn undo_from_the_card(c: &ProjectsContext, m: &Value, run: &str) -> (u16, Value) {
    use crate::workspace::undo;
    let plan = undo::plan(c, m, Some(run)).unwrap();
    assert_eq!(plan["mode"], "operation", "{plan}");
    let done = undo::handle(c, m, &json!({"reviewedSelection":{"workspaceId":m["id"],"runId":run,
        "operationRunId":plan["operationRunId"],"operationRevision":plan["operationRevision"],
        "affectedPaths":plan["affectedPaths"]}})).unwrap();
    (done.status, done.body)
}

#[test]
fn undoing_an_older_turn_keeps_a_file_that_may_only_have_changed_the_case_of_its_name() {
    let (_t, c, m) = workspace();
    let file = older_creation(&c, &m, "note.txt");
    answers_in_any_case(&file);
    let (status, body) = undo_from_the_card(&c, &m, "older");
    assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), Some("the only copy"), "the only copy is gone");
    assert_eq!((status, &body["plan"]["code"]), (409, &json!("operation_creation_unproven")), "{body}");
    assert!(history(&c, &m).unwrap()["entries"][0].get("undoConsumedAt").is_none());
}

#[test]
fn undoing_an_older_turn_keeps_the_files_of_a_folder_that_may_only_have_changed_case() {
    let (_t, c, m) = workspace();
    let file = older_creation(&c, &m, "src/123");
    answers_in_any_case(file.parent().unwrap());
    let (status, body) = undo_from_the_card(&c, &m, "older");
    assert_eq!(std::fs::read_to_string(&file).ok().as_deref(), Some("the only copy"), "the only copy is gone");
    assert_eq!((status, &body["plan"]["code"]), (409, &json!("operation_creation_unproven")), "{body}");
}

#[test]
fn undoing_an_older_turn_puts_the_rest_back_and_says_it_is_not_all() {
    use sha2::{Digest, Sha256};
    let (_t, c, m) = workspace();
    let file = older_creation(&c, &m, "note.txt");
    answers_in_any_case(&file);
    let mut edited = group(&m, "external_older", &["edited.txt"]).pop().unwrap();
    edited["postOperationState"][0]["contentSha256"] = json!(format!("{:x}", Sha256::digest("after")));
    append(&c, &m, vec![edited]).unwrap();
    let other = file.with_file_name("edited.txt");
    std::fs::write(&other, "after").unwrap();
    let (status, body) = undo_from_the_card(&c, &m, "older");
    assert_eq!(status, 200, "{body}");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "the only copy");
    assert_eq!(std::fs::read_to_string(&other).unwrap(), "before external_older \"quoted\" é\n");
    let report = &body["result"]["recoveryReport"];
    assert_eq!((&report["result"], &report["completedIntendedScope"]), (&json!("partial"), &json!(false)));
    assert!(body["redoSnapshotId"].is_string());
    let entries = history(&c, &m).unwrap();
    assert!(entries["entries"].as_array().unwrap().iter().all(|e| e["undoConsumedAt"].is_string()));
}

#[test]
fn a_file_a_turn_is_known_to_have_created_is_still_taken_away() {
    use sha2::{Digest, Sha256};
    let (_t, c, m) = workspace();
    let file = c.root(&m).unwrap().join("note.txt");
    std::fs::write(&file, "new").unwrap();
    answers_in_any_case(&file);
    let state = json!({"toolCalls":[{"toolCallId":"external_newer","capabilityId":"external_agent.run",
        "status":"resolved","output":{"undoPreimage":{"unrecoverablePaths":[],"files":[
            {"path":"note.txt","previousContent":null,"contentSha256":format!("{:x}", Sha256::digest("new"))}]}}}]});
    record_native_turn(&c, m["id"].as_str().unwrap(), &state, &c.now).unwrap();
    let (status, body) = undo_from_the_card(&c, &m, "newer");
    assert_eq!(status, 200, "{body}");
    assert!(!file.exists());
}

/// Where two names in different case are two files, the older record is right.
#[cfg(target_os = "linux")]
#[test]
fn an_older_creation_is_taken_away_where_case_tells_files_apart() {
    let (_t, c, m) = workspace();
    let file = older_creation(&c, &m, "note.txt");
    let other = file.with_file_name("NOTE.TXT");
    std::fs::write(&other, "another file").unwrap();
    let (status, body) = undo_from_the_card(&c, &m, "older");
    assert_eq!(status, 200, "{body}");
    assert!(!file.exists() && other.exists());
}
