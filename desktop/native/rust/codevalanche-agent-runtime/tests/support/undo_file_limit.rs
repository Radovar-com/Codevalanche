//! How many files one reviewed Undo of a turn can restore. The history records
//! a turn of up to 2,000 files and the plan offers it; the write transaction
//! takes 512. These tests pin that outcome as it is today.
use super::*;
use sha2::{Digest, Sha256};
use std::path::Path;

pub(super) const RUN: &str = "external_many";
const REFUSED: &str = "the Rust mutation engine refused the transaction: batch exceeds its maxEdits limit";

/// Every other file existed before the turn; the rest were created by it.
fn name(n: usize) -> String {
    format!("many/f{n:04}.txt")
}
fn existed(n: usize) -> bool {
    n % 2 == 0
}

/// A finished turn of `count` tiny files in an adopted plain folder, recorded
/// through the production entry point. No Git commit follows its Undo.
pub(super) fn finished_turn(count: usize) -> (tempfile::TempDir, ProjectsContext, Value) {
    let (t, c, _) = fixture();
    let folder = t.path().join("plain");
    std::fs::create_dir_all(folder.join("many")).unwrap();
    let m = registry::handle(&c, "POST", None, &BTreeMap::new(),
        &json!({"name": "Many files", "rootDir": folder, "startRequestId": "csr_undo_file_limit"}))
        .unwrap()["workspace"].clone();
    let root = c.root(&m).unwrap();
    std::fs::write(root.join("mine.txt"), "mine").unwrap();
    let files: Vec<Value> = (0..count).map(|n| {
        let after = format!("after {n}");
        std::fs::write(root.join(name(n)), &after).unwrap();
        let before = if existed(n) { json!(format!("before {n}")) } else { Value::Null };
        json!({"path": name(n), "previousContent": before,
            "contentSha256": format!("{:x}", Sha256::digest(after.as_bytes()))})
    }).collect();
    let state = json!({"toolCalls": [{"toolCallId": RUN, "capabilityId": "external_agent.run", "status": "resolved",
        "output": {"undoPreimage": {"unrecoverablePaths": [], "files": files}}}]});
    workspace::undo_record::record_native_turn(&c, m["id"].as_str().unwrap(), &state, &c.now).unwrap();
    (t, c, m)
}
/// Every file of the turn, and one of the user's that no turn touched.
pub(super) fn contents(root: &Path) -> BTreeMap<String, Vec<u8>> {
    let mut found = BTreeMap::from([("mine.txt".to_owned(), std::fs::read(root.join("mine.txt")).unwrap())]);
    for entry in std::fs::read_dir(root.join("many")).unwrap() {
        let entry = entry.unwrap();
        found.insert(format!("many/{}", entry.file_name().to_string_lossy()), std::fs::read(entry.path()).unwrap());
    }
    found
}
fn history_bytes(c: &ProjectsContext, m: &Value) -> Vec<u8> {
    std::fs::read(c.metadata_root(m).unwrap().join(".creator/operation-history.json")).unwrap()
}
/// What the card reads before it sends anything.
pub(super) fn offered(c: &ProjectsContext, m: &Value, count: usize) -> Value {
    let mut read = request(m, "GET", "agent-undo", Value::Null);
    read.query.insert("runId".into(), "many".into());
    let answer = runtime(Arc::new(Owners::default())).dispatch(c, read);
    assert_eq!(answer.status, 200, "{:?}", answer.body);
    let plan = answer.body["plan"].clone();
    assert_eq!(plan, workspace::undo::plan(c, m, Some("many")).unwrap());
    assert_eq!(plan["mode"], "operation");
    assert_eq!(plan["affectedPaths"].as_array().unwrap().len(), count);
    assert_eq!(plan["inverseOperationCount"], count);
    plan
}
/// The body the card sends for the plan it was given.
pub(super) fn reviewed(m: &Value, plan: &Value) -> Value {
    json!({"reviewedSelection": {"workspaceId": m["id"], "conversationId": "conversation", "runId": "many",
        "operationRunId": plan["operationRunId"], "operationRevision": plan["operationRevision"],
        "affectedPaths": plan["affectedPaths"]}})
}

#[test]
fn an_undo_of_512_files_restores_and_consumes_every_one() {
    let (_t, c, m) = finished_turn(512);
    let plan = offered(&c, &m, 512);
    let answer = runtime(Arc::new(Owners::default())).dispatch(&c, request(&m, "POST", "agent-undo", reviewed(&m, &plan)));
    assert_eq!(answer.status, 200, "{:?}", answer.body["error"]);
    assert_eq!(answer.body["result"]["fileChanges"].as_array().unwrap().len(), 512);
    assert!(answer.body["redoSnapshotId"].is_string());
    let mut expected = BTreeMap::from([("mine.txt".to_owned(), b"mine".to_vec())]);
    expected.extend((0..512).filter(|n| existed(*n)).map(|n| (name(n), format!("before {n}").into_bytes())));
    assert!(contents(&c.root(&m).unwrap()) == expected, "the folder is not the one from before the turn");
    let history: Value = serde_json::from_slice(&history_bytes(&c, &m)).unwrap();
    let entries = history["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 512);
    assert!(entries.iter().all(|entry| entry["undoConsumedAt"].is_string()));
    assert_eq!(workspace::undo::plan(&c, &m, Some("many")).unwrap()["code"], "operation_already_consumed");
}

fn offered_then_refused_without_a_trace(count: usize) {
    let (_t, c, m) = finished_turn(count);
    let root = c.root(&m).unwrap();
    let (files, history) = (contents(&root), history_bytes(&c, &m));
    assert_eq!(files.len(), count + 1);
    let plan = offered(&c, &m, count);
    let body = reviewed(&m, &plan);
    // The answer the interface gets: no code, no plan, only the engine's words.
    let answer = runtime(Arc::new(Owners::default())).dispatch(&c, request(&m, "POST", "agent-undo", body.clone()));
    assert_eq!(answer.status, 500);
    assert_eq!(answer.body, json!({"ok": false, "error": REFUSED}));
    // A second press ends the same way.
    let error = workspace::undo::handle(&c, &m, &body).err().expect("the transaction limit did not refuse");
    assert_eq!((error.status, error.code.as_str(), error.message.as_str()), (500, "mutation_engine_failed", REFUSED));
    assert!(error.details.is_none());
    assert!(contents(&root) == files, "a refused Undo changed a file");
    assert!(history_bytes(&c, &m) == history, "a refused Undo changed the history");
    // And it is still offered.
    assert_eq!(offered(&c, &m, count), plan);
}

#[test]
fn an_undo_of_513_files_is_offered_then_refused_without_a_trace() {
    offered_then_refused_without_a_trace(513);
}

#[test]
fn an_undo_of_2000_files_is_offered_then_refused_without_a_trace() {
    offered_then_refused_without_a_trace(2_000);
}
