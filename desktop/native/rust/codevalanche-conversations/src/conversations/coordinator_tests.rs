//! The Studio's real openCoordinator request must create durable owner intent.
use super::*;
use crate::{
    conversation_http,
    http::{Request, Response},
    services::NativeServices,
};
use std::{
    collections::BTreeMap,
    sync::{atomic::AtomicBool, Arc},
};

// POST creation and unpaged GET need no run, projection, import or voice owner.
pub(crate) struct Services;
impl NativeServices for Services {
    fn workspace_authorization(&self) -> Arc<dyn codevalanche_projects::WorkspaceAuthorization> {
        Arc::new(codevalanche_projects::OwnerUnboundAuthorization)
    }
    fn authorize(&self, _: &Context, _: &str) -> Result<()> {
        Ok(())
    }
    fn upload_admission(&self, _: &Context) -> Result<Option<Response>> {
        unreachable!()
    }
    fn conversation_history_paging_enabled(&self, _: &Context) -> Result<bool> {
        Ok(false)
    }
    fn projection(&self) -> &dyn crate::projection::ProjectionOwner {
        unreachable!()
    }
    fn message_evidence(&self) -> &dyn messages::RuntimeMessageEvidence {
        unreachable!()
    }
    fn goal_evidence(&self) -> Option<&dyn crate::goals::GoalEvidence> {
        unreachable!()
    }
    fn conversation_mutation(&self) -> &dyn crate::services::ConversationMutation {
        unreachable!()
    }
    fn import_service(&self, _: &Context) -> Result<Arc<crate::imports::ImportService>> {
        unreachable!()
    }
    fn archive_services(&self) -> crate::archive::http::ArchiveServices<'_> {
        unreachable!()
    }
    fn voice(&self, _: &Context, _: &Request<'_>, _: &AtomicBool) -> Result<Response> {
        unreachable!()
    }
}

pub(crate) fn fixture() -> (tempfile::TempDir, Context, String) {
    let parent = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../.fn4-tools/coordinator-intent-tests");
    std::fs::create_dir_all(&parent).unwrap();
    // The profile reader refuses a root spelled with `..`.
    let parent = std::fs::canonicalize(parent).unwrap();
    let dir = tempfile::tempdir_in(parent).unwrap();
    let ctx = Context::new(crate::ProjectsContext {
        storage_root: dir.path().join("storage"),
        profile_dir: dir.path().join("profile"),
        home_dir: dir.path().join("home"),
        tenant_id: "local-dev".into(),
        owner_id: "local-user".into(),
        now: "2026-11-07T00:00:00.000Z".into(),
        authorization: None,
    });
    let row = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &BTreeMap::new(),
        &json!({"name":"Coordinator intent regression"}),
    )
    .unwrap();
    (dir, ctx, row["workspace"]["id"].as_str().unwrap().into())
}

pub(crate) fn http(ctx: &Context, wid: &str, method: &str, body: &str) -> (u16, Value) {
    let response = conversation_http::handle(
        ctx,
        &Request {
            method,
            path: &format!("/api/codevalanche/workspaces/{wid}/conversations"),
            query: &BTreeMap::new(),
            headers: &BTreeMap::new(),
            body: body.as_bytes(),
        },
        &Services,
    )
    .unwrap_or_else(Response::from_error);
    (
        response.status,
        serde_json::from_slice(&response.body).unwrap(),
    )
}

#[test]
fn coordinator_http_create_reuses_one_marked_row_after_restart() {
    let (_dir, ctx, wid) = fixture();
    let (status, first) = http(&ctx, &wid, "POST", r#"{"coordinator":true}"#);
    assert_eq!(status, 201, "{first}");
    assert_eq!(
        first["conversation"]["coordinatorIntent"],
        json!({"admittedRunId":null})
    );
    let restarted = Context::new(ctx.projects.clone());
    let (status, reopened) = http(&restarted, &wid, "POST", r#"{"coordinator":true}"#);
    assert_eq!(status, 201, "{reopened}");
    assert_eq!(reopened["conversation"], first["conversation"]);
    let (status, listed) = http(&restarted, &wid, "GET", "");
    assert_eq!(status, 200, "{listed}");
    assert_eq!(listed["conversations"], json!([first["conversation"]]));
    let root = restarted.metadata_root(&wid, "workspace.read").unwrap();
    let disk: Value =
        serde_json::from_slice(&std::fs::read(root.join(".creator/conversations.json")).unwrap())
            .unwrap();
    assert_eq!(disk["conversations"], listed["conversations"]);
}

#[test]
fn coordinator_http_repairs_legacy_unmarked_row_without_changing_content() {
    let (_dir, ctx, wid) = fixture();
    // This was the native coordinator identity before its intent was persisted.
    let old = create(&ctx, &wid, &json!({"idempotencyKey":"projects-coordinator", "title":"Existing goal", "modelId":"saved-model"})).unwrap();
    let (_, answer) = http(&ctx, &wid, "POST", r#"{"coordinator":true}"#);
    let mut expected = old.clone();
    expected["coordinatorIntent"] = json!({"admittedRunId":null});
    assert_eq!(answer["conversation"], expected);
    assert_eq!(
        list(&Context::new(ctx.projects.clone()), &wid, "include").unwrap(),
        vec![expected]
    );
}

#[test]
fn coordinator_http_reuse_preserves_real_admitted_run() {
    let (_dir, ctx, wid) = fixture();
    let (_, first) = http(&ctx, &wid, "POST", r#"{"coordinator":true}"#);
    let root = ctx.metadata_root(&wid, "workspace.read").unwrap();
    let file = root.join(".creator/conversations.json");
    let mut ledger: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    ledger["conversations"][0]["coordinatorIntent"] =
        json!({"admittedRunId":"run_already_admitted"});
    std::fs::write(file, serde_json::to_vec(&ledger).unwrap()).unwrap();
    let (_, reopened) = http(
        &Context::new(ctx.projects.clone()),
        &wid,
        "POST",
        r#"{"coordinator":true}"#,
    );
    assert_eq!(reopened["conversation"]["id"], first["conversation"]["id"]);
    assert_eq!(
        reopened["conversation"]["coordinatorIntent"],
        json!({"admittedRunId":"run_already_admitted"})
    );
    assert_eq!(list(&ctx, &wid, "include").unwrap().len(), 1);
}

#[test]
fn coordinator_http_requires_boolean_and_refuses_side_chat_or_projectless_claim() {
    let (_dir, ctx, wid) = fixture();
    for body in [r#"{"coordinator":"true"}"#, r#"{"coordinator":{}}"#] {
        assert_eq!(http(&ctx, &wid, "POST", body).0, 400, "{body}");
    }
    for body in [
        r#"{"coordinator":true,"sideChat":true}"#,
        r#"{"coordinator":true,"projectlessTask":true}"#,
    ] {
        let (status, answer) = http(&ctx, &wid, "POST", body);
        assert_eq!(status, 403, "{answer}");
    }
    assert!(list(&ctx, &wid, "include").unwrap().is_empty());
}

#[test]
fn ordinary_http_creation_never_accepts_a_fabricated_admitted_run() {
    let (_dir, ctx, wid) = fixture();
    for body in [
        r#"{}"#,
        r#"{"coordinator":false}"#,
        r#"{"coordinatorIntent":{"admittedRunId":"invented"}}"#,
    ] {
        let (status, answer) = http(&ctx, &wid, "POST", body);
        assert_eq!(status, 201, "{answer}");
        assert!(answer["conversation"].get("coordinatorIntent").is_none());
    }
    assert_eq!(list(&ctx, &wid, "include").unwrap().len(), 3);
}
