//! What a save writes is what the person decided, and the editor is told when
//! the file on disk is not exactly the text it sent.
use codevalanche_projects::{compare, files, snapshots, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

fn setup() -> (tempfile::TempDir, ProjectsContext, Value, PathBuf) {
    let parent = PathBuf::from(std::env::var_os("FN1_TEST_ROOT").expect("FN1_TEST_ROOT must name worktree-local test storage"));
    std::fs::create_dir_all(&parent).unwrap();
    let temp = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-23T00:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let manifest = json!({"id":"fixture","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
    (temp, ctx, manifest, root)
}
fn put(ctx: &ProjectsContext, m: &Value, body: Value) -> Value {
    files::handle(ctx, m, "PUT", "files", &BTreeMap::new(), &body).unwrap()
}
/// The agent turned `before` into `after`; the person decides each part in turn.
fn review(before: &str, after: Option<&str>, decisions: &[&str]) -> (Vec<u8>, Value, Value) {
    let (_t, ctx, m, root) = setup();
    let path = root.join("a.cs");
    let snapshot = snapshots::record(&ctx, &m, "file_save", "user", "Before", vec![snapshots::snapshot_file("a.cs", None, Some(before))], None).unwrap();
    if let Some(after) = after {
        std::fs::write(&path, after).unwrap();
    }
    let diff = compare::file_diff("a.cs", Some(before), after, false);
    let hunks = diff["hunks"].as_array().unwrap();
    assert_eq!(hunks.len(), decisions.len());
    let choices: Vec<_> = hunks.iter().zip(decisions).map(|(h, d)| json!({"hunkId":h["id"],"decision":d})).collect();
    let proposal = compare::proposal(&ctx, &m, &json!({"conversationId":"default","runId":"run-fixture","snapshotId":snapshot["id"],"path":"a.cs","diffSha256":diff["diffSha256"],"choices":choices})).unwrap();
    // The interface sends the proposal back as it came.
    let saved = put(&ctx, &m, json!({"path":"a.cs","content":proposal["content"],"expectedPreviousContentSha256":proposal["expectedPreviousContentSha256"],"selectiveApplyReceipt":proposal["receipt"]}));
    (std::fs::read(path).unwrap(), proposal, saved)
}

#[test]
fn a_reviewed_file_keeps_the_line_endings_nobody_touched() {
    let before = "one\r\ntwo\r\n3\n4\n5\n6\n7\n8\n9\n10\neleven\r\ntwelve\n";
    let after = before.replace("one", "ONE").replace("twelve", "TWELVE");
    let (disk, _, saved) = review(before, Some(&after), &["accepted", "rejected"]);
    assert_eq!(String::from_utf8(disk).unwrap(), before.replace("one", "ONE"));
    assert_eq!(saved["selectiveApplyCompletion"]["kind"], "review.apply_set_materialized");
}
#[test]
fn a_reverted_change_brings_the_byte_order_mark_back() {
    let (disk, ..) = review("\u{feff}one\ntwo\n", Some("one\ntwo\n"), &["rejected"]);
    assert_eq!(disk, "\u{feff}one\ntwo\n".as_bytes());
}
#[test]
fn a_reverted_deletion_brings_the_exact_file_back() {
    let before = "one\r\ntwo\nthree\r\n";
    let (disk, ..) = review(before, None, &["rejected"]);
    assert_eq!(String::from_utf8(disk).unwrap(), before);
}

fn save(before: &str, sent: &str) -> (String, Value, bool) {
    let (_t, ctx, m, root) = setup();
    let path = root.join("a.cs");
    std::fs::write(&path, before).unwrap();
    let saved = put(&ctx, &m, json!({"path":"a.cs","content":sent,"expectedPreviousContentSha256":files::tree::hash(before.as_bytes())}));
    let disk = std::fs::read_to_string(&path).unwrap();
    // The next save names what the editor believes is on disk.
    let believed = saved["content"].as_str().unwrap_or(sent).to_owned();
    let next = files::handle(&ctx, &m, "PUT", "files", &BTreeMap::new(),
        &json!({"path":"a.cs","content":format!("{believed}more\n"),"expectedPreviousContentSha256":files::tree::hash(believed.as_bytes())}));
    (disk, saved, next.is_ok())
}
#[test]
fn the_editor_is_told_when_the_file_kept_its_byte_order_mark() {
    let (disk, saved, next) = save("\u{feff}old\r\n", "new\r\n");
    assert_eq!(disk, "\u{feff}new\r\n");
    assert_eq!(saved["content"], disk);
    assert!(next, "the second save was refused as a change made outside");
}
#[test]
fn the_editor_is_told_when_the_line_endings_followed_the_file() {
    let (disk, saved, next) = save("a\r\nb\nc\n", "a\r\n");
    assert_eq!(disk, "a\n");
    assert_eq!(saved["content"], disk);
    assert!(next, "the second save was refused as a change made outside");
}
#[test]
fn an_ordinary_save_carries_no_text_back() {
    let (disk, saved, next) = save("old\r\n", "new\r\n");
    assert_eq!(disk, "new\r\n");
    assert!(saved.get("content").is_none());
    assert!(next);
}

#[test]
fn retained_bytes_06_keep_bom_mixed_endings_and_unterminated_tail() {
    let before = "\u{feff}one\r\ntwo\n3\r\n4\n5\n6\n7\n8\n9\n10\neleven\r\ntwelve";
    let after = before.replace("one", "ONE").replace("twelve", "TWELVE");
    let (disk, ..) = review(before, Some(&after), &["rejected", "accepted"]);
    assert_eq!(disk, before.replace("twelve", "TWELVE").as_bytes());
}
