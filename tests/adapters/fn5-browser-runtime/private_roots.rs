//! Written during the build pause; execution must wait for the owner's resume.
use codevalanche_browser_runtime::{BrowserAuthority, BrowserRequest, BrowserSubject};
use serde_json::json;
use std::{collections::HashMap, fs, path::Path};
fn manifest(root: &Path, id: &str) {
    fs::create_dir_all(root.join(".creator")).unwrap();
    fs::write(root.join(".creator/workspace.json"),json!({"id":id,"tenantId":"local-dev","ownerId":"local-user","name":"Synthetic private project","slug":"fixture","templateId":"general_code_project","fidelityMode":"close","createdAt":"2026-10-28T12:00:00.000Z","updatedAt":"2026-10-28T12:00:00.000Z","rootDir":root,"gitInitialized":false,"gitManagement":"codevalanche"}).to_string()).unwrap();
}
fn request(id: &str) -> BrowserRequest {
    BrowserRequest {
        method: "POST".into(),
        path: "/api/codevalanche-desktop/browser/preview".into(),
        query: vec![],
        headers: vec![("x-browser-workspace-policy".into(), "1".into())],
        body: json!({"action":"observe","workspaceId":id})
            .to_string()
            .into_bytes(),
        subject: BrowserSubject {
            tenant_id: "local-dev".into(),
            user_id: "local-user".into(),
            roles: vec!["owner".into()],
            disabled_actions: vec![],
        },
        app_origin: "http://127.0.0.1:3000".into(),
    }
}
#[test]
fn settings_override_does_not_redefine_private_profile_boundary() {
    let fixture = tempfile::tempdir().unwrap();
    let private = fixture.path().join("profile");
    let adopted = private.join("adopted-private");
    let registry = fixture.path().join("registry");
    let slot = registry.join("local-dev/cws_private");
    manifest(&adopted, "cws_private");
    fs::create_dir_all(slot.join(".creator")).unwrap();
    fs::write(
        slot.join(".creator/workspace-root.json"),
        json!({"rootDir":adopted}).to_string(),
    )
    .unwrap();
    let settings = fixture.path().join("other-settings/settings.json");
    fs::create_dir_all(settings.parent().unwrap()).unwrap();
    let env = HashMap::from([
        (
            "CODEVALANCHE_DESKTOP_USER_DATA_DIR".into(),
            private.display().to_string(),
        ),
        (
            "CODEVALANCHE_DESKTOP_SETTINGS_PATH".into(),
            settings.display().to_string(),
        ),
        (
            "CODEVALANCHE_WORKSPACE_ROOT".into(),
            registry.display().to_string(),
        ),
    ]);
    let authority = BrowserAuthority::from_values(&env).unwrap();
    assert_eq!(authority.answer(request("cws_private")).status, 404);
    let mut undeclared = env;
    undeclared.remove("CODEVALANCHE_DESKTOP_USER_DATA_DIR");
    let authority = BrowserAuthority::from_values(&undeclared).unwrap();
    assert_eq!(authority.answer(request("cws_private")).status, 404);
}
#[test]
fn managed_workspace_ancestor_of_profile_is_never_a_private_root_exception() {
    let fixture = tempfile::tempdir().unwrap();
    let registry = fixture.path().join("registry");
    let workspace = registry.join("local-dev/cws_parent");
    manifest(&workspace, "cws_parent");
    let private = workspace.join("private-profile");
    fs::create_dir_all(&private).unwrap();
    let context = browser_bootstrap::Context {
        storage_root: registry,
        profile_dir: Some(private),
        tenant_id: "local-dev".into(),
        user_id: "local-user".into(),
        pc_name: "Fixture".into(),
        browser_policy: true,
        now: None,
    };
    assert!(browser_bootstrap::read_workspace(&context, "cws_parent").is_err());
}
