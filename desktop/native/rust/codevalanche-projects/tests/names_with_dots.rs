//! Two dots inside a name are only a name (`app/[...slug]/page.tsx`); a segment that names
//! the folder above stays refused in every spelling.
use codevalanche_projects::{files, fs as project_fs, search, studio, ProjectsContext};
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
    std::fs::write(root.join("plain.txt"), "needle\n").unwrap();
    (temp, ctx, manifest, root)
}

const NAMES: [&str; 5] = ["app/[...slug]/page.tsx", "app/[[...path]]/route.ts", "notes..old.md", "..hidden/a.txt", "a/b..c/d.txt"];
const CLIMBS: [&str; 17] = [
    "..", "../x", "a/../b", "a\\..\\b", "..\\x", "a/..", "./../x", "a/.. /b", "a/..  /b", "a/...", "a/... /b", "a/. ./b",
    "a\\...\\b", "%2e%2e/x", "a/%2E%2e/b", "a/..", "../",
];

#[test]
fn a_file_in_a_catch_all_route_opens_and_saves() {
    for name in NAMES {
        let (_t, ctx, m, root) = project();
        std::fs::create_dir_all(root.join(name).parent().unwrap()).unwrap();
        std::fs::write(root.join(name), "old\n").unwrap();
        let read = studio::read_files(&ctx, &m, Some(name)).unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message));
        assert!(read.to_string().contains("old\\n"), "{name}: {read}");
        files::handle(&ctx, &m, "PUT", "files", &BTreeMap::new(),
            &json!({"path":name,"content":"new\n","expectedPreviousContentSha256":files::tree::hash(b"old\n")})).unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message));
        assert_eq!(std::fs::read_to_string(root.join(name)).unwrap(), "new\n");
    }
}

#[test]
fn a_catch_all_route_does_not_hide_the_project_tree_or_its_search() {
    let (_t, ctx, m, root) = project();
    std::fs::create_dir_all(root.join("app/[...slug]")).unwrap();
    std::fs::write(root.join("app/[...slug]/page.tsx"), "needle\n").unwrap();
    let tree = files::list_tree(&ctx, &m).unwrap();
    assert!(tree.to_string().contains("app/[...slug]/page.tsx"));
    let found = search::handle(&ctx, &m, "GET", "", &BTreeMap::from([("query".into(), "needle".into())]), &Value::Null).unwrap();
    assert_eq!(found["report"]["fileCount"], 2);
}

#[test]
fn every_spelling_of_the_folder_above_stays_refused() {
    let (_t, ctx, m, root) = project();
    std::fs::create_dir_all(root.join("a")).unwrap();
    for path in CLIMBS {
        assert!(files::tree::readable(path).is_err(), "readable: {path}");
        assert!(studio::read_files(&ctx, &m, Some(path)).is_err(), "read: {path}");
        // An escape written with percent signs is never decoded here: only a name.
        if !path.contains('%') {
            assert!(project_fs::climbs(path), "climbs: {path}");
            for write in [false, true] {
                assert!(project_fs::checked_path(&root, path, write).is_err(), "checked_path: {path}");
            }
        }
        assert!(files::handle(&ctx, &m, "PUT", "files", &BTreeMap::new(), &json!({"path":path,"content":"x"})).is_err(), "save: {path}");
    }
    for name in NAMES.iter().chain(&["a/./b", "...a", "a..."]) {
        assert!(!project_fs::climbs(name), "{name}");
    }
    assert!(files::tree::readable("a...").is_err(), "Windows drops the dots at the end of a name");
}

#[test]
fn retained_bytes_12_nested_optional_route_and_dotted_sibling_are_searchable() {
    let (_t, ctx, m, root) = project();
    for path in ["app/[[...parts]]/page.tsx", "app/[[...parts]]/note..old.md"] {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "needle\n").unwrap();
        assert!(studio::read_files(&ctx, &m, Some(path)).unwrap().to_string().contains("needle"));
    }
    let query = BTreeMap::from([("query".into(), "needle".into())]);
    let found = search::handle(&ctx, &m, "GET", "", &query, &Value::Null).unwrap();
    assert_eq!(found["report"]["fileCount"], 3);
}

#[test]
fn a_commit_takes_a_file_in_a_catch_all_route_and_never_one_from_outside() {
    use codevalanche_projects::git;
    let (_t, ctx, m, root) = project();
    std::fs::create_dir_all(root.join("app/[...slug]")).unwrap();
    std::fs::write(root.join("app/[...slug]/page.tsx"), "text\n").unwrap();
    std::fs::write(root.parent().unwrap().join("outside.txt"), "outside\n").unwrap();
    for args in [&["init"][..], &["config", "user.name", "Fixture"], &["config", "user.email", "fixture@example.test"], &["config", "core.autocrlf", "false"]] {
        git::run(&root, args).unwrap();
    }
    let commit = |paths: Value| {
        let token = git::status(&root).unwrap()["statusToken"].clone();
        git::handle(&ctx, &m, "POST", "git", &BTreeMap::new(), &json!({"action":"commit","message":"Save","paths":paths,"statusToken":token}))
    };
    assert!(commit(json!(["app/[...slug]/page.tsx", "../outside.txt"])).is_err());
    let saved = commit(json!(["app/[...slug]/page.tsx", "plain.txt"])).unwrap();
    assert_eq!(saved["commit"]["committedPaths"], json!(["app/[...slug]/page.tsx", "plain.txt"]));
    assert_eq!(git::run(&root, &["ls-files"]).unwrap(), "app/[...slug]/page.tsx\nplain.txt\n");
}
