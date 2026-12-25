use codevalanche_projects::{fs, registry, ProjectsContext};
use serde_json::json;
#[test]
fn manifest_open_persists_the_original_canonical_rewrite_triggers() {
    let parent = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let d = tempfile::tempdir_in(parent).unwrap();
    let ctx = ProjectsContext {
        storage_root: d.path().join("workspaces"),
        profile_dir: d.path().join("profile"),
        home_dir: d.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-28T00:00:00.000Z".into(),
        authorization: None,
    };
    let made = registry::handle(
        &ctx,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Canonical rewrite"}),
    )
    .unwrap();
    let id = made["workspace"]["id"].as_str().unwrap();
    let path = ctx
        .workspace_dir(id)
        .unwrap()
        .join(".creator/workspace.json");
    let mut raw = fs::read_json(&path).unwrap();
    raw["legacyExtra"] = json!(42);
    raw["templateId"] = json!("retired-template");
    fs::write_json(&path, &raw).unwrap();
    let body = registry::get(&ctx, id).unwrap();
    assert_eq!(body["templateId"], "general_code_project");
    let after = fs::read_json(&path).unwrap();
    assert!(after.get("legacyExtra").is_none());
    assert_eq!(after["templateId"], "general_code_project");
    assert_eq!(after["id"], id);
    assert_eq!(after["ownerId"], "local-user");
}
