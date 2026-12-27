//! A file no saved version ever held is not new because of that: when nothing touched it since
//! the version compared with, it did not change.
use codevalanche_projects::{compare, files, fs as project_fs, snapshots, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf, time::{Duration, SystemTime}};

/// A folder the person already had, opened as a project, with one file saved in the editor.
fn project() -> (tempfile::TempDir, ProjectsContext, Value, PathBuf, String) {
    let temp = tempfile::tempdir().unwrap();
    let at = |later| chrono::DateTime::<chrono::Utc>::from(SystemTime::now() + Duration::from_secs(later)).to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let mut ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: at(0),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let manifest = json!({"id":"fixture","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    project_fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
    for n in 0..30 {
        std::fs::write(root.join(format!("old-{n}.txt")), "one\ntwo\n").unwrap();
    }
    // The files are older than the save.
    ctx.now = at(60);
    files::handle(&ctx, &manifest, "PUT", "files", &BTreeMap::new(),
        &json!({"path":"notes.txt","content":"mine\n","expectedPreviousContentSha256":"absent"})).unwrap();
    let index = snapshots::read_index(&ctx, &manifest).unwrap();
    let last = index["snapshots"].as_array().unwrap().last().unwrap();
    assert_eq!(last["createdAt"], ctx.now.as_str());
    let id = last["id"].as_str().unwrap().to_owned();
    (temp, ctx, manifest, root, id)
}
/// What the live row of a running turn asks for.
fn running(ctx: &ProjectsContext, m: &Value, id: &str) -> Value {
    let query = BTreeMap::from([("snapshotId".into(), id.into()), ("view".into(), "running-review".into())]);
    compare::handle(ctx, m, "GET", "compare", &query, &Value::Null).unwrap()["runningReview"].take()
}
fn touch(path: PathBuf, text: &str) {
    std::fs::write(&path, text).unwrap();
    std::fs::File::options().write(true).open(path).unwrap().set_modified(SystemTime::now() + Duration::from_secs(120)).unwrap();
}

#[test]
fn a_running_turn_that_changed_nothing_shows_no_changed_files() {
    let (_t, ctx, m, _root, id) = project();
    assert_eq!(running(&ctx, &m, &id), json!({"fileCount":0,"addedLineCount":0,"deletedLineCount":0,"firstChangedPath":null}));
    assert_eq!(compare::latest(&ctx, &m).unwrap()["files"], json!([]));
}
#[test]
fn a_running_turn_shows_exactly_the_files_it_wrote() {
    let (_t, ctx, m, root, id) = project();
    touch(root.join("new.txt"), "a\nb\nc\n");
    touch(root.join("notes.txt"), "mine\nyours\n");
    let review = running(&ctx, &m, &id);
    assert_eq!((&review["fileCount"], &review["firstChangedPath"]), (&json!(2), &json!("new.txt")));
    // Written by the turn, so named, even though the older text is not known.
    touch(root.join("old-3.txt"), "one\n");
    assert_eq!(running(&ctx, &m, &id)["fileCount"], 3);
}

#[test]
fn retained_bytes_36_old_text_missing_is_not_a_whole_file_addition() {
    let (_t, ctx, m, root, id) = project();
    touch(root.join("old-3.txt"), "one\n");
    let review = running(&ctx, &m, &id);
    assert_eq!(review["fileCount"], 1);
    assert_eq!(review["partialLineFileCount"], 1);
    assert_eq!(review["addedLineCount"], 0);
    let report = compare::latest(&ctx, &m).unwrap();
    assert_eq!(report["files"], json!([]));
    assert_eq!(report["skippedFiles"], json!([{"path":"old-3.txt","reason":"history_incomplete"}]));
}
