//! A file too large for the project search, or that cannot be read now, was not removed.
use codevalanche_projects::{compare, files, fs as project_fs, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

fn project() -> (tempfile::TempDir, ProjectsContext, Value, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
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
    project_fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
    (temp, ctx, manifest, root)
}
fn save(ctx: &ProjectsContext, m: &Value, path: &str, before: Option<&str>, text: &str) {
    let body = json!({"path":path,"content":text,"expectedPreviousContentSha256":before.map_or("absent".into(), |b| files::tree::hash(b.as_bytes()))});
    files::handle(ctx, m, "PUT", "files", &BTreeMap::new(), &body).unwrap();
}
fn statuses(report: &Value) -> Vec<(String, String)> {
    report["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap().into(), f["status"].as_str().unwrap().into())).collect()
}

#[test]
fn a_large_file_saved_in_the_editor_is_changed_not_removed() {
    let large = "a line of data\n".repeat(20_000); // about 300 KB
    for (before, status) in [(large.clone(), "modified"), ("small\n".into(), "modified")] {
        let (_t, ctx, m, root) = project();
        save(&ctx, &m, "data.csv", None, &before);
        let after = format!("{large}one more\n");
        save(&ctx, &m, "data.csv", Some(&before), &after);
        assert_eq!(std::fs::read_to_string(root.join("data.csv")).unwrap(), after);
        let report = compare::latest(&ctx, &m).unwrap();
        assert_eq!(statuses(&report), [("data.csv".into(), status.into())]);
    }
}
#[test]
fn a_large_file_nobody_touched_is_not_in_the_list() {
    let large = "a line of data\n".repeat(20_000);
    let (_t, ctx, m, _root) = project();
    save(&ctx, &m, "data.csv", None, &large);
    save(&ctx, &m, "a.txt", None, "one\n");
    save(&ctx, &m, "a.txt", Some("one\n"), "two\n");
    assert_eq!(statuses(&compare::latest(&ctx, &m).unwrap()), [("a.txt".into(), "modified".into())]);
}
#[test]
fn a_file_really_removed_is_still_named_removed() {
    let (_t, ctx, m, root) = project();
    for (path, text) in [("a.txt", "one\n"), ("b.txt", "two\n"), ("c.txt", "three\n")] {
        save(&ctx, &m, path, None, text);
    }
    std::fs::remove_file(root.join("a.txt")).unwrap();
    assert_eq!(statuses(&compare::latest(&ctx, &m).unwrap()), [("a.txt".into(), "removed".into()), ("c.txt".into(), "added".into())]);
}

#[test]
fn retained_bytes_35_omitted_subtree_does_not_prove_a_deletion() {
    let (_t, ctx, m, root) = project();
    std::fs::create_dir_all(root.join("out")).unwrap();
    save(&ctx, &m, "out/data.csv", None, &"row\n".repeat(75_000));
    save(&ctx, &m, "note.txt", None, "old\n");
    save(&ctx, &m, "note.txt", Some("old\n"), "new\n");
    let report = compare::latest(&ctx, &m).unwrap();
    assert_eq!(statuses(&report), [("note.txt".into(), "modified".into())]);
    assert_eq!(report["skippedFileCount"], 1);
    std::fs::remove_file(root.join("out/data.csv")).unwrap();
    assert!(statuses(&compare::latest(&ctx, &m).unwrap()).contains(&("out/data.csv".into(), "removed".into())));
}
