//! What the chat screen relies on from the project store: a new project's starter
//! files, a project taken out of the list, and the recovery answer for every status.
use codevalanche_projects::{recovery::build_report, registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::BTreeMap, fs, path::{Path, PathBuf}};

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
        now: "2026-10-28T12:00:00.000Z".into(),
        authorization: None,
    };
    fs::create_dir_all(&c.home_dir).unwrap();
    (t, c)
}
fn create(c: &ProjectsContext, name: &str, brief: &str) -> (String, PathBuf) {
    let body = json!({"name":name,"fidelityMode":"close","templateId":"general_code_project","brief":brief});
    let made = registry::handle(c, "POST", None, &BTreeMap::new(), &body).unwrap();
    let id = made["workspace"]["id"].as_str().unwrap().to_owned();
    let root = c.workspace_dir(&id).unwrap();
    (id, root)
}
fn listed(c: &ProjectsContext) -> Vec<String> {
    registry::list(c).unwrap().iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect()
}
/// Every file of a project, without the app's own records and Git's.
fn files(root: &Path, at: &Path, out: &mut Vec<String>) {
    for entry in fs::read_dir(at).unwrap() {
        let path = entry.unwrap().path();
        let name = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
        if name == ".creator" || name == ".git" {
            continue;
        }
        if path.is_dir() { files(root, &path, out) } else { out.push(name) }
    }
}

#[test]
fn a_new_project_starts_with_neutral_files_and_no_product_code() {
    let (_t, c) = fixture();
    let (_, root) = create(&c, "Neutral Workspace", "Build a small command-line calculator.");
    let mut found = vec![];
    files(&root, &root, &mut found);
    // The project's own record is the store's, not a starter file.
    found.retain(|name| name != "manifest.json");
    found.sort();
    assert_eq!(found, [".gitignore", "README.md", "docs/codevalanche-intake.md"]);
    let content: String = found.iter().map(|name| fs::read_to_string(root.join(name)).unwrap()).collect();
    assert!(content.contains("Build a small command-line calculator."));
    // Put together from pieces: the neutrality scan refuses these words in source.
    for marker in [
        ["design", "System"], ["design", "-system"], ["search_", "design_system"], ["search_", "design_templates"],
        ["sync_", "design_system_surface"], ["components/", "ds"], ["@/components/", "ds"], ["mobile", "-first"],
    ] {
        let marker = marker.concat();
        assert!(!content.contains(&marker), "{marker}");
    }
}

#[test]
fn a_project_taken_out_of_the_list_keeps_every_file_until_its_deletion_runs() {
    let (_t, c) = fixture();
    let (kept, _) = create(&c, "Kept Project", "kept");
    let (gone, root) = create(&c, "Removed Project", "removed");
    let chats = json!({"workspaceId":gone,"conversations":[{"id":"preserved-archive"}]}).to_string();
    let messages = json!({"workspaceId":gone,"messages":[{"id":"preserved-message"}]}).to_string();
    fs::write(root.join("sentinel.txt"), "user data\n").unwrap();
    fs::write(root.join(".creator/conversations.json"), &chats).unwrap();
    fs::write(root.join(".creator/conversation-messages.json"), &messages).unwrap();

    // Asking twice is the same as asking once.
    for _ in 0..2 {
        registry::request_deletion(&c, &gone).unwrap();
        assert_eq!(listed(&c), [kept.clone()]);
        assert!(registry::removed(&c, &gone).unwrap());
    }
    let marker_path = root.join("registry-removed.json");
    let marker: Value = serde_json::from_slice(&fs::read(&marker_path).unwrap()).unwrap();
    assert_eq!((&marker["workspaceId"], &marker["removedBy"]), (&json!(gone), &json!("local-user")));
    assert!(marker["removedAt"].is_string());
    assert_eq!(fs::read_to_string(root.join("sentinel.txt")).unwrap(), "user data\n");
    assert_eq!(fs::read_to_string(root.join(".creator/conversations.json")).unwrap(), chats);
    assert_eq!(fs::read_to_string(root.join(".creator/conversation-messages.json")).unwrap(), messages);
    // Still found by its id, and back in the list when the marker goes.
    assert_eq!(registry::read_manifest(&c, &gone).unwrap()["id"], json!(gone));
    fs::remove_file(marker_path).unwrap();
    assert!(listed(&c).contains(&gone));
}

#[test]
fn the_recovery_answer_is_the_same_for_every_status_and_worker() {
    let source = include_str!("../../../../../lib/generated/contracts/agent-message/index.ts");
    let list = source.split("agentMessageRunStatuses = ").nth(1).unwrap().split(" as const").next().unwrap();
    let statuses: Vec<String> = serde_json::from_str(list).unwrap();
    assert!(statuses.len() >= 9, "{statuses:?}");
    for status in &statuses {
        for liveness in ["worker_live", "worker_dead", "unknown"] {
            let state = json!({"status":status,"toolCalls":[]});
            let report = build_report(Some(&state), liveness, &json!({"state":"unavailable","reason":"test"}));
            let expected = if ["idle", "finished", "failed", "cancelled"].contains(&status.as_str()) {
                "clean"
            } else if liveness == "worker_live" {
                "still_running"
            } else if status == "interrupted" || liveness == "worker_dead" {
                "interrupted"
            } else {
                "clean"
            };
            assert_eq!(report["disposition"], expected, "{status} / {liveness}");
        }
    }
}
