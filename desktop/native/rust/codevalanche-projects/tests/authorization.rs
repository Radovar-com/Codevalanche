use codevalanche_projects::{
    registry, ProjectsContext, ProjectsError, ProjectsResult, WorkspaceAuthorization,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
struct Admin(AtomicBool);
impl WorkspaceAuthorization for Admin {
    fn authorize(&self, _: &ProjectsContext, _: &Value, _: &str) -> ProjectsResult<()> {
        if self.0.load(Ordering::SeqCst) {
            Ok(())
        } else {
            Err(ProjectsError::new(
                403,
                "",
                "Workspace access denied for current user.",
            ))
        }
    }
}
fn setup() -> (tempfile::TempDir, ProjectsContext, Value) {
    let parent = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../.fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let d = tempfile::tempdir_in(parent).unwrap();
    let c = ProjectsContext {
        storage_root: d.path().join("Projects"),
        profile_dir: d.path().join("profile"),
        home_dir: d.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "original-owner".into(),
        now: "2026-10-28T10:34:56.000Z".into(),
        authorization: None,
    };
    let made = registry::handle(
        &c,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Authoritative access"}),
    )
    .unwrap();
    (d, c, made["workspace"].clone())
}
#[test]
fn native_authority_can_admit_an_admin_without_falsifying_resource_ownership() {
    let (_d, mut c, m) = setup();
    c.owner_id = "admin-actor".into();
    c.authorization = Some(Arc::new(Admin(AtomicBool::new(true))));
    let actual = registry::get(&c, m["id"].as_str().unwrap()).unwrap();
    assert_eq!(actual["ownerId"], "original-owner");
    assert_eq!(registry::list(&c).unwrap().len(), 1);
}
#[test]
fn denied_or_revoked_authority_does_not_fall_back_to_owner_equivalence() {
    let (_d, mut c, m) = setup();
    let authority = Arc::new(Admin(AtomicBool::new(true)));
    c.authorization = Some(authority.clone());
    assert!(registry::get(&c, m["id"].as_str().unwrap()).is_ok());
    authority.0.store(false, Ordering::SeqCst);
    assert_eq!(
        registry::get(&c, m["id"].as_str().unwrap())
            .unwrap_err()
            .status,
        403
    );
    assert!(registry::list(&c).unwrap().is_empty());
}
#[test]
fn bound_project_without_its_canonical_role_authority_is_not_an_unrestricted_owner() {
    let (_d, c, m) = setup();
    let id = m["id"].as_str().unwrap();
    registry::set_project_context_id(&c, id, Some("codevalanche-sample-workspace")).unwrap();
    assert_eq!(registry::get(&c, id).unwrap_err().status, 403);
}
