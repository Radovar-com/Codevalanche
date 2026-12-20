#[path = "fn4-test-support.rs"] mod support;
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::json;
use std::{collections::BTreeMap, sync::{Arc, atomic::{AtomicUsize,Ordering}}};
fn ctx(base:&std::path::Path)->ProjectsContext { ProjectsContext{storage_root:base.join("storage"),profile_dir:base.join("profile"),home_dir:base.join("home"),tenant_id:"local-dev".into(),owner_id:"local-user".into(),now:"2026-10-29T00:00:00.000Z".into(),authorization:None} }
#[test]
fn imported_project_uses_canonical_creation_with_scoped_native_id_source() {
    let p=support::profile("fn1-native-id");let c=ctx(p.path());let counter=Arc::new(AtomicUsize::new(0));let seen=counter.clone();
    let source=Arc::new(move||Ok(uuid::Uuid::from_u128((seen.fetch_add(1,Ordering::SeqCst)+1) as u128)));
    let result=registry::create_with_identity_source(&c,&json!({"name":"Imported corpus","templateId":"general_code_project"}),source).unwrap();
    let m=&result["workspace"];assert_eq!(m["id"],"cws_00000000-0000-0000-0000-000000000001");
    let root=c.workspace_dir(m["id"].as_str().unwrap()).unwrap();let activity:serde_json::Value=serde_json::from_slice(&std::fs::read(root.join(".creator/activity.json")).unwrap()).unwrap();
    assert_eq!(activity["entries"][0]["id"],"cwae_00000000-0000-0000-0000-000000000002");
    assert!(counter.load(Ordering::SeqCst)>=3,"snapshot identity must use the same native ID authority");
    assert!(root.join("README.md").is_file());
}
#[test]
fn removed_deletion_gate_does_not_touch_an_active_project() {
    let p=support::profile("fn1-removed-gate");let c=ctx(p.path());
    let made=registry::handle(&c,"POST",None,&BTreeMap::new(),&json!({"name":"Keep me","templateId":"general_code_project"})).unwrap();let id=made["workspace"]["id"].as_str().unwrap();
    let file=c.workspace_dir(id).unwrap().join(".creator/workspace.json");let before=std::fs::read(&file).unwrap();
    let error=registry::delete_removed_with_services(&c,id,&registry::NoScheduledProjectAuthorities,&registry::NoProjectAgentState).unwrap_err();
    assert_eq!(error.status,409);assert_eq!(std::fs::read(file).unwrap(),before);
}
#[test]
fn archive_sidecar_read_does_not_require_the_adopted_code_folder() {
    let p=support::profile("fn1-sidecar-read");let c=ctx(p.path());let external=p.path().join("external");std::fs::create_dir_all(&external).unwrap();
    let made=registry::handle(&c,"POST",None,&BTreeMap::new(),&json!({"name":"Detached","templateId":"general_code_project","rootDir":external})).unwrap();let id=made["workspace"]["id"].as_str().unwrap();
    let moved=p.path().join("moved-external");assert!(external.starts_with(p.path())&&moved.starts_with(p.path()));std::fs::rename(&external,&moved).unwrap();
    assert!(registry::read_manifest_raw(&c,id).is_err());let read=registry::read_sidecar_manifest(&c,id).unwrap();assert_eq!(read["id"],id);assert_eq!(read["ownerId"],c.owner_id);
}
#[test]
fn assistant_history_uses_the_captured_native_schema(){
    let value=json!({"workspaceId":"fixture","turns":[]});
    assert_eq!(codevalanche_projects::studio::history::normalize("assistant",&value).unwrap(),value);
    assert!(codevalanche_projects::studio::history::normalize("assistant",&json!({"workspaceId":"fixture","turns":[{}]})).is_err());
}
