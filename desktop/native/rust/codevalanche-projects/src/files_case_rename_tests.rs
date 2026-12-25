//! The two steps of a case-only rename.
use super::*;

const TEXT: &str = "one\r\ntwo\nthree\r\n";

fn project() -> (tempfile::TempDir, ProjectsContext, Value) {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: dir.path().join("projects"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-23T12:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let m = json!({"id":"fixture","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    fs::write_json(&root.join(".creator/workspace.json"), &m).unwrap();
    std::fs::write(root.join("demo.txt"), TEXT).unwrap();
    (dir, ctx, m)
}

fn renamed(ctx: &ProjectsContext, m: &Value) -> ProjectsResult<Value> {
    rename(ctx, m, "demo.txt", "DEMO.txt", TEXT.as_bytes(), "Renamed demo.txt to DEMO.txt.", "rename")
}

/// Every text file of the project, with what it holds.
fn files(ctx: &ProjectsContext, m: &Value) -> Vec<(String, String)> {
    let mut files = std::fs::read_dir(ctx.root(m).unwrap()).unwrap()
        .map(|entry| entry.unwrap())
        .filter(|entry| entry.file_type().unwrap().is_file())
        .map(|entry| (entry.file_name().into_string().unwrap(), std::fs::read_to_string(entry.path()).unwrap()))
        .collect::<Vec<_>>();
    files.sort();
    files
}

#[test]
fn both_steps_keep_the_bytes_and_leave_one_file() {
    let (_dir, ctx, m) = project();
    let done = renamed(&ctx, &m).unwrap();
    assert_eq!(files(&ctx, &m), [("DEMO.txt".into(), TEXT.into())]);
    assert_eq!((&done["fileChanges"][0]["path"], &done["fileChanges"][1]["path"]), (&json!("demo.txt"), &json!("DEMO.txt")));
}

/// Elsewhere than on Windows the two names are two files, so the second step can find its place taken.
#[cfg(not(windows))]
#[test]
fn a_refused_second_step_puts_the_file_back_under_its_name() {
    let (_dir, ctx, m) = project();
    std::fs::write(ctx.root(&m).unwrap().join("DEMO.txt"), "taken").unwrap();
    assert_eq!(renamed(&ctx, &m).unwrap_err().code, "workspace_file_conflict");
    assert_eq!(files(&ctx, &m), [("DEMO.txt".into(), "taken".into()), ("demo.txt".into(), TEXT.into())]);
}

#[test]
fn a_step_that_fails_after_moving_the_file_puts_it_back_too() {
    let (_dir, ctx, m) = project();
    std::fs::write(ctx.root(&m).unwrap().join(".creator/activity.json"), "{ torn").unwrap();
    assert_ne!(renamed(&ctx, &m).unwrap_err().code, "rename_incomplete");
    assert_eq!(files(&ctx, &m), [("demo.txt".into(), TEXT.into())]);
}

/// A picture, and a text that is not UTF-8.
#[test]
fn a_file_that_is_not_utf8_is_renamed_and_duplicated_with_its_bytes() {
    let (_dir, ctx, m) = project();
    let root = ctx.root(&m).unwrap();
    for (name, bytes) in [("shot.png", &b"\x89PNG\r\n\x1a\n\0\0\xff"[..]), ("old.txt", &b"caf\xe9\r\nth\xe9\n"[..])] {
        std::fs::write(root.join(name), bytes).unwrap();
        let act = |operation: &str, path: &str, target: &str| {
            super::super::handle(&ctx, &m, "POST", "files/operation", &Default::default(), &json!({"operation":operation,"path":path,"targetPath":target}))
        };
        let copy = format!("copy-{name}");
        let done = act("duplicate", name, &copy).unwrap();
        assert_eq!((&done["path"], &done["content"]), (&json!(copy), &Value::Null));
        act("rename", &copy, &format!("moved/{name}")).unwrap();
        act("rename", name, &name.to_uppercase()).unwrap();
        for kept in [format!("moved/{name}"), name.to_uppercase()] {
            assert_eq!(std::fs::read(root.join(&kept)).unwrap(), bytes, "{kept}");
        }
        assert!(!root.join(&copy).exists());
    }
    let index = crate::snapshots::read_index(&ctx, &m).unwrap();
    for snapshot in index["snapshots"].as_array().unwrap() {
        let detail = crate::snapshots::read_detail(&ctx, &m, snapshot["id"].as_str().unwrap(), true).unwrap();
        assert!(detail["files"].as_array().unwrap().iter().all(|file| file["content"].is_null()), "no text stands in for the bytes: {detail}");
    }
}

/// Text in UTF-16 without its mark: bytes that are also valid UTF-8. The newest restore
/// point is the one the app offers to bring back.
#[test]
fn bringing_back_the_last_restore_point_after_renaming_bytes_does_not_delete_the_file() {
    let (_dir, ctx, m) = project();
    let root = ctx.root(&m).unwrap();
    let bytes = &b"n\0o\0t\0e\0"[..];
    std::fs::write(root.join("notes.txt"), bytes).unwrap();
    super::super::handle(&ctx, &m, "POST", "files/operation", &Default::default(), &json!({"operation":"rename","path":"notes.txt","targetPath":"kept.txt"})).unwrap();
    // The person gives it its old name back outside the app.
    std::fs::rename(root.join("kept.txt"), root.join("notes.txt")).unwrap();
    let index = crate::snapshots::read_index(&ctx, &m).unwrap();
    if let Some(id) = index["snapshots"].as_array().unwrap().last().and_then(|s| s["id"].as_str()) {
        let refused = crate::snapshots::restore(&ctx, &m, id, None).unwrap_err();
        let reviewed = refused.details.unwrap()["conflict"]["reviewedConflictAuthority"].clone();
        crate::snapshots::restore(&ctx, &m, id, Some(&reviewed)).unwrap();
    }
    let kept = ["notes.txt", "kept.txt"].iter().any(|name| std::fs::read(root.join(name)).is_ok_and(|b| b == bytes));
    assert!(kept, "the only copy is gone");
}
