//! Z2 (3 Dec 2026): Delete project on a project kept in the app's data, while
//! another program (an editor, the antivirus, a terminal) holds a file open in
//! its `.creator` folder. Windows refuses to move the folder aside, and the
//! deletion answers "busy". Before, it had already written the removal marker
//! and the deletion intent: the project left the sidebar and showed up under
//! Removed projects, with no way back, although nothing was deleted and the
//! person was told to try again.
#![cfg(windows)]
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, os::windows::fs::OpenOptionsExt, path::{Path, PathBuf}};

fn fixture() -> (tempfile::TempDir, ProjectsContext) {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tmp");
    fs::create_dir_all(&base).unwrap();
    let canonical = base.canonicalize().unwrap();
    let spelling = canonical.to_string_lossy();
    let base = PathBuf::from(spelling.strip_prefix(r"\\?\").unwrap_or(&spelling));
    let t = tempfile::tempdir_in(base).unwrap();
    let c = ProjectsContext {
        storage_root: t.path().join("storage"),
        profile_dir: t.path().join("profile"),
        home_dir: t.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-12-03T12:00:00.000Z".into(),
        authorization: None,
    };
    fs::create_dir_all(&c.home_dir).unwrap();
    (t, c)
}

#[test]
fn a_busy_delete_leaves_the_project_listed_and_a_retry_deletes_it() {
    let (_t, c) = fixture();
    let created = registry::handle(&c, "POST", None, &BTreeMap::new(), &json!({"name":"Busy","fidelityMode":"close"})).unwrap();
    let id = created["workspace"]["id"].as_str().unwrap().to_owned();
    let root = c.workspace_dir(&id).unwrap();
    let held_path = root.join(".creator").join("open-in-editor.txt");
    fs::write(&held_path, b"open").unwrap();
    // Another program holds it open, sharing read only (no FILE_SHARE_DELETE).
    let held = fs::OpenOptions::new().read(true).share_mode(1).open(&held_path).unwrap();

    let busy = registry::handle(&c, "DELETE", Some(&id), &BTreeMap::new(), &Value::Null).unwrap_err();
    assert_eq!(busy.code, "project_delete_busy", "{busy:?}");
    assert!(root.join(".creator/workspace.json").is_file(), "nothing was deleted");
    assert!(!root.join("registry-removed.json").exists(), "a refused deletion must not mark the project removed");
    assert!(!root.join("registry-deletion-intent.json").exists(), "no deletion is under way");
    assert_eq!(registry::list(&c).unwrap().len(), 1, "the project stays in the list");

    drop(held);
    let deleted = registry::handle(&c, "DELETE", Some(&id), &BTreeMap::new(), &Value::Null).unwrap();
    assert_eq!(deleted["result"]["kind"], "in_app_data");
    assert!(!root.join(".creator").exists());
    assert!(!root.join("registry-deletion-intent.json").exists());
    assert!(root.join("registry-removed.json").exists());
    assert!(registry::list(&c).unwrap().is_empty());
}

#[test]
fn a_busy_delete_of_a_removed_project_keeps_it_removed() {
    let (_t, c) = fixture();
    let created = registry::handle(&c, "POST", None, &BTreeMap::new(), &json!({"name":"Removed","fidelityMode":"close"})).unwrap();
    let id = created["workspace"]["id"].as_str().unwrap().to_owned();
    let root = c.workspace_dir(&id).unwrap();
    let marker = json!({"workspaceId":id,"tenantId":c.tenant_id,"removedAt":c.now,"removedBy":c.owner_id,"note":"preserved"});
    fs::write(root.join("registry-removed.json"), serde_json::to_vec(&marker).unwrap()).unwrap();
    let held_path = root.join(".creator").join("open-in-editor.txt");
    fs::write(&held_path, b"open").unwrap();
    let held = fs::OpenOptions::new().read(true).share_mode(1).open(&held_path).unwrap();

    let busy = registry::delete_removed_with_services(&c, &id, &registry::NoScheduledProjectAuthorities, &registry::NoProjectAgentState).unwrap_err();
    assert_eq!(busy.code, "project_delete_busy", "{busy:?}");
    assert!(root.join("registry-removed.json").exists(), "the person's own Remove stays");
    assert!(!root.join("registry-deletion-intent.json").exists());
    drop(held);
}
