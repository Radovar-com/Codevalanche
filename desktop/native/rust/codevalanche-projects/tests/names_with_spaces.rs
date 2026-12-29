//! A space at the start of a name is part of it: `" a.txt"` and `"a.txt"` are two files.
use codevalanche_projects::{files, studio, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, path::PathBuf};

const NAMES: [&str; 3] = [" a.txt", " nested/a.txt", "nested/ a.txt"];

fn neighbor(name: &str) -> String {
    name.split('/').map(str::trim).collect::<Vec<_>>().join("/")
}
fn project() -> (tempfile::TempDir, ProjectsContext, Value, PathBuf) {
    let temp = tempfile::tempdir().unwrap();
    let ctx = ProjectsContext {
        storage_root: temp.path().join("storage"),
        profile_dir: temp.path().join("profile"),
        home_dir: temp.path().join("home"),
        tenant_id: "fixture".into(),
        owner_id: "owner".into(),
        now: "2026-12-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let root = ctx.workspace_dir("fixture").unwrap();
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    let manifest = json!({"id":"fixture","tenantId":"fixture","ownerId":"owner","rootDir":root,"name":"Fixture","slug":"fixture","templateId":"general_code_project","fidelityMode":"exact","brief":null,"createdAt":ctx.now,"updatedAt":ctx.now,"gitInitialized":false,"gitManagement":"codevalanche"});
    codevalanche_projects::fs::write_json(&root.join(".creator/workspace.json"), &manifest).unwrap();
    for name in NAMES {
        for (name, text) in [(neighbor(name), "neighbor"), (name.to_owned(), "selected")] {
            std::fs::create_dir_all(root.join(&name).parent().unwrap()).unwrap();
            std::fs::write(root.join(&name), text).unwrap();
        }
    }
    (temp, ctx, manifest, root)
}
fn save(ctx: &ProjectsContext, m: &Value, name: &str, before: &str) -> codevalanche_projects::ProjectsResult<Value> {
    files::handle(ctx, m, "PUT", "files", &BTreeMap::new(),
        &json!({"path": name, "content": "updated\n", "expectedPreviousContentSha256": files::tree::hash(before.as_bytes())}))
}

#[test]
fn a_name_that_starts_with_a_space_is_listed_read_and_saved_as_itself() {
    let (_t, ctx, m, root) = project();
    let tree = files::list_tree(&ctx, &m).unwrap().to_string();
    for name in NAMES {
        assert!(tree.contains(&format!("\"{name}\"")), "{name}: {tree}");
        assert!(studio::read_files(&ctx, &m, Some(name)).unwrap().to_string().contains("selected"), "{name}");
        // What the neighbour holds is no proof of what this file holds.
        assert!(save(&ctx, &m, name, "neighbor").is_err(), "{name}");
        assert_eq!(std::fs::read_to_string(root.join(name)).unwrap(), "selected");
        save(&ctx, &m, name, "selected").unwrap_or_else(|e| panic!("{name}: {} {}", e.code, e.message));
        assert_eq!(std::fs::read_to_string(root.join(name)).unwrap(), "updated\n");
        assert_eq!(std::fs::read_to_string(root.join(neighbor(name))).unwrap(), "neighbor");
    }
}

#[test]
fn a_name_another_system_would_read_as_another_file_is_refused() {
    let (_t, ctx, m, root) = project();
    for name in ["", " ", "\u{a0}", "../a.txt", "nested/../a.txt", "/a.txt", r"\\server\share\a.txt", "C:/a.txt", "C:a.txt",
        "a.txt ", "a.txt.", "nested /a.txt", "nested./a.txt", "a\0.txt", "a\t.txt", "a\n.txt"] {
        assert!(save(&ctx, &m, name, "neighbor").is_err(), "{name:?}");
        assert_eq!(std::fs::read_to_string(root.join("a.txt")).unwrap(), "neighbor", "{name:?}");
    }
    assert!(!root.parent().unwrap().join("a.txt").exists());
}

#[test]
fn a_space_does_not_hide_a_file_of_secrets_or_of_the_app() {
    let (_t, ctx, m, root) = project();
    std::fs::create_dir_all(root.join(" secrets")).unwrap();
    std::fs::create_dir_all(root.join(" .creator")).unwrap();
    for name in [" .env", " secrets/token.txt", " .creator/state.json"] {
        std::fs::write(root.join(name), "selected").unwrap();
        assert!(studio::read_files(&ctx, &m, Some(name)).is_err(), "read: {name}");
        assert!(save(&ctx, &m, name, "selected").is_err(), "save: {name}");
        assert_eq!(std::fs::read_to_string(root.join(name)).unwrap(), "selected", "{name}");
    }
}

#[cfg(unix)]
#[test]
fn a_link_whose_name_starts_with_a_space_leads_nowhere() {
    let (t, ctx, m, root) = project();
    let outside = t.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("a.txt"), "outside").unwrap();
    std::os::unix::fs::symlink(&outside, root.join(" link")).unwrap();
    assert!(studio::read_files(&ctx, &m, Some(" link/a.txt")).is_err());
    assert!(save(&ctx, &m, " link/a.txt", "outside").is_err());
    assert_eq!(std::fs::read_to_string(outside.join("a.txt")).unwrap(), "outside");
}
