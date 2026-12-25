//! The production lifecycle host over the production run host: the real
//! `UpdateAuthorityImpl`, a real journal and FN-1's registry. No provider,
//! CLI or account is touched.
use super::*;
use crate::commands::authorities::update::{UpdateAuthorityImpl, UpdateConfig};
use crate::native_composition::agents_owners_host::desktop_run_host;
use crate::native_composition::projects_owners::LocalDevWorkspaceAuthorization;
use codevalanche_agent_runtime::{runtime::{AdmissionRequest, NativeRunHost}, AgentContext, JournalConfig, RuntimeStore};
use codevalanche_projects::registry;
use std::{collections::BTreeMap, path::PathBuf};

#[test]
fn the_lifecycle_host_reserves_projects_and_sees_admitted_runs_through_the_run_host() {
    let temp = tempfile::tempdir().unwrap();
    let base = dunce::canonicalize(temp.path()).unwrap();
    let (profile, storage, home) = (base.join("profile"), base.join("workspaces"), base.join("home"));
    for dir in [&profile, &storage, &home] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let mut ctx = ProjectsContext {
        storage_root: storage,
        profile_dir: profile.clone(),
        home_dir: home,
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: None,
    };
    let made = registry::handle(&ctx, "POST", None, &BTreeMap::new(), &json!({"name":"Lifecycle fixture"})).unwrap();
    ctx.authorization = Some(Arc::new(LocalDevWorkspaceAuthorization));
    let workspace = made["workspace"]["id"].as_str().unwrap().to_owned();
    let root = PathBuf::from(made["workspace"]["rootDir"].as_str().unwrap());
    let update = Arc::new(UpdateAuthorityImpl::new(UpdateConfig {
        proxy_origin: String::new(),
        user_data_path: profile.clone(),
        current_version: "fn3-lifecycle-fixture".into(),
        handoff: None,
    }));
    update.set_activity_for_test(json!({"activeTaskCount":0,"claims":[],"kinds":[],"owners":[]}));
    assert_eq!(update.register_backend_generation("9b0f7d0e-6c43-4c55-9f7a-3b1f2f1f2a11")["ok"], true);
    let store = RuntimeStore::open(JournalConfig {
        root_dir: profile.join("journal"),
        owner_id: "fn3-lifecycle-fixture".into(),
        external_key: None,
        created_at: "2026-10-29T10:00:00.000Z".into(),
    })
    .unwrap();
    let run_host = Arc::new(desktop_run_host(update, store));
    let lifecycle = DesktopLifecycleHost::new(run_host.clone(), Arc::new(ShellProjectEffects));
    let scope = ProjectLifecycleScope {
        workspace_id: workspace.clone(),
        metadata_root: root.clone(),
        code_roots: vec![root.clone()],
        conversation_ids: vec![],
    };
    // An idle project is reserved and stays current.
    let guard = lifecycle.reserve_project(&ctx, &scope).expect("idle project");
    guard.check_current().expect("still idle");
    drop(guard);
    // A run admitted through the run host occupies the project.
    let agent = AgentContext { projects: ctx.clone(), request_id: "req_fixture".into(), now: ctx.now.clone() };
    let run = codevalanche_agent_runtime::runtime::RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: workspace.clone(),
        workspace_root: root.clone(),
        conversation_id: "c1".into(),
    };
    let admission = run_host.lock_admission(&agent, &run).expect("admission");
    let reservation = run_host
        .reserve(&agent, &AdmissionRequest {
            scope: run.clone(),
            run_id: "run_fixture".into(),
            requested_run_id: None,
            admission_request_id: "adm_c1".into(),
            request_sha256: "a".repeat(64),
            by_owner: false,
        })
        .expect("reserved");
    drop(admission);
    let run_id = reservation.binding()["runId"].as_str().unwrap().to_owned();
    assert_eq!(lifecycle.reserve_project(&ctx, &scope).err().expect("occupied").code, "project_delete_running");
    // No process captured yet: liveness is unknown and custody unobserved.
    assert_eq!(lifecycle.liveness(&ctx, Some(&run_id)).unwrap(), "unknown");
    assert_eq!(lifecycle.liveness(&ctx, None).unwrap(), "unknown");
    let inventory = lifecycle.stop_inventory(&ctx, Some(&run_id));
    assert_eq!(inventory.unavailable_reason.as_deref(), Some("fn3_custody_not_observed"));
    // Another caller's run is not this caller's to observe.
    let stranger = ProjectsContext { owner_id: "someone-else".into(), ..ctx.clone() };
    assert_eq!(lifecycle.liveness(&stranger, Some(&run_id)).unwrap_err().code, "fn3_reservation_not_owned");
}
