//! One folder or file the app cannot open is named as such; the rest of the project is still
//! listed and searched.
use codevalanche_projects::{files, fs as project_fs, search, studio, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::{Path, PathBuf}};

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
    std::fs::write(root.join("plain.txt"), "needle\n").unwrap();
    (temp, ctx, manifest, root)
}
fn put(root: &Path, path: &str) {
    std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
    std::fs::write(root.join(path), "needle\n").unwrap();
}
/// The project is listed, `plain.txt` opens and is found; returns the paths named as not searched.
fn still_works(ctx: &ProjectsContext, m: &Value) -> (Value, Vec<String>) {
    let tree = files::list_tree(ctx, m).unwrap();
    assert!(tree.to_string().contains("plain.txt"));
    studio::read_files(ctx, m, Some("plain.txt")).unwrap();
    studio::read_files(ctx, m, None).unwrap();
    let query = BTreeMap::from([("query".into(), "needle".into())]);
    let found = search::handle(ctx, m, "GET", "", &query, &Value::Null).unwrap();
    assert_eq!(found["report"]["files"][0]["path"], "plain.txt");
    let skipped = found["report"]["skippedFiles"].as_array().unwrap().iter()
        .filter(|s| s["reason"] == "unreadable").map(|s| s["path"].as_str().unwrap().trim_end_matches('/').to_owned()).collect();
    (tree, skipped)
}

#[test]
fn an_ordinary_project_has_nothing_to_report() {
    let (_t, ctx, m, _root) = project();
    let (tree, skipped) = still_works(&ctx, &m);
    assert!(skipped.is_empty() && !tree.to_string().contains("\"truncated\":true"));
}
#[test]
fn a_folder_with_a_very_long_path_does_not_hide_the_project() {
    let (_t, ctx, m, root) = project();
    let deep = format!("{}/{}/{}", "a".repeat(100), "b".repeat(100), "c".repeat(50));
    // Windows opens a path this long only in its verbatim form.
    if std::fs::create_dir_all(root.join(&deep)).is_err() {
        return;
    }
    put(&root, &format!("{deep}/x.txt"));
    let (tree, skipped) = still_works(&ctx, &m);
    assert!(tree.to_string().contains("\"truncated\":true"), "the folder says it was not read");
    assert_eq!(skipped, [deep]);
}
#[test]
fn a_file_with_a_very_long_path_does_not_stop_the_search() {
    let (_t, ctx, m, root) = project();
    let folder = format!("{}/{}", "a".repeat(100), "b".repeat(100));
    if std::fs::create_dir_all(root.join(&folder)).is_err() {
        return;
    }
    let long = format!("{folder}/{}.txt", "c".repeat(60));
    if std::fs::write(root.join(&long), "needle\n").is_err() {
        return;
    }
    assert_eq!(still_works(&ctx, &m).1, [long]);
}
#[cfg(unix)]
#[test]
fn names_windows_forbids_do_not_stop_the_search() {
    let (_t, ctx, m, root) = project();
    for path in ["aux/x.txt", "log 12:30.txt", "What is this?.md"] {
        put(&root, path);
    }
    let (_, mut skipped) = still_works(&ctx, &m);
    skipped.sort();
    assert_eq!(skipped, ["What is this?.md", "aux", "log 12:30.txt"]);
}
#[cfg(unix)]
#[test]
fn a_folder_of_another_user_does_not_hide_the_project() {
    use std::os::unix::fs::PermissionsExt;
    let (_t, ctx, m, root) = project();
    put(&root, "pgdata/base.txt");
    put(&root, "root-only.txt");
    let lock = |mode| {
        for path in ["pgdata", "root-only.txt"] {
            std::fs::set_permissions(root.join(path), PermissionsExt::from_mode(mode)).unwrap();
        }
    };
    lock(0);
    if std::fs::read_dir(root.join("pgdata")).is_ok() {
        return lock(0o755); // root reads everything
    }
    let seen = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| still_works(&ctx, &m)));
    lock(0o755);
    let (tree, mut skipped) = seen.unwrap();
    skipped.sort();
    assert!(tree.to_string().contains("\"truncated\":true"));
    assert_eq!(skipped, ["pgdata", "root-only.txt"]);
}

#[test]
fn retained_bytes_13_two_unreadable_branches_leave_their_neighbor_visible() {
    let (_t, ctx, m, root) = project();
    let prefix = format!("{}/{}", "x".repeat(100), "y".repeat(100));
    let mut paths = Vec::new();
    for branch in ["a", "z"] {
        let path = format!("{prefix}/{}", branch.repeat(48));
        put(&root, &format!("{path}/file.txt"));
        paths.push(path);
    }
    let (tree, mut missing) = still_works(&ctx, &m);
    missing.sort();
    assert_eq!(missing, paths);
    assert!(tree.to_string().contains("\"truncated\":true"));
}
