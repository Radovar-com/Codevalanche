#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}

#[path = "support/agent_route_shapes.rs"]
mod agent_route_shapes;
#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    workspace::BodyState,
    AgentError, AgentResult,
};
use serde_json::json;
use std::{collections::BTreeMap, sync::{atomic::AtomicBool, Arc}};

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
}
struct RevokedLease;
impl RequestLease for RevokedLease {
    fn assert_current(&self) -> AgentResult<()> {
        Err(AgentError::new(403, "request_lease_revoked", "request_lease_revoked"))
    }
}

fn request(method: &str, body: BodyState) -> AgentRequest {
    AgentRequest {
        method: method.into(),
        path: "/api/codevalanche-desktop/agent/workspace-close".into(),
        query: BTreeMap::new(), query_pairs: vec![], headers: BTreeMap::new(), body,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}

#[test]
fn studio_accepts_a_native_workspace_close_receipt() {
    let (_temp, runtime, ctx, _, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    std::fs::create_dir_all(&ctx.projects.home_dir).unwrap();
    let made = codevalanche_projects::registry::handle(
        &ctx.projects, "POST", None, &Default::default(), &json!({"name":"Close fixture"}),
    ).unwrap();
    let payload = json!({"workspaceId":made["workspace"]["id"]});
    let asked = request("POST", BodyState::Json(payload.clone()));
    let response = RunsService::new(runtime).dispatch(&ctx, &asked, &Lease).unwrap();
    let body = serde_json::from_slice::<serde_json::Value>(&response.body).unwrap();
    assert_eq!(response.status, 200, "{body}");
    let contract = agent_message_wire::contract();
    let op = &contract["operations"]["workspaces.close"];
    agent_message_wire::assert_payload("close input", &op["request"], &payload);
    agent_message_wire::assert_payload("close receipt", &op["response"], &body);
    agent_route_shapes::check("POST", "workspace-close", response.status, &body);
    agent_message_wire::studio_peer("close", &json!({"input":{
        "request":payload,"body":body,"status":response.status,"path":asked.path
    }}));
}

#[test]
fn project_close_has_a_native_post_boundary_and_rejects_malformed_identity() {
    let (_temp, runtime, ctx, _, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let service = RunsService::new(runtime);
    let get = service.dispatch(&ctx, &request("GET", BodyState::Absent), &Lease)
        .expect("project close must be owned by the native run service");
    assert_eq!(get.status, 405);
    for body in [BodyState::Absent, BodyState::Malformed, BodyState::Json(json!({})),
        BodyState::Json(json!({"workspaceId":""})),
        BodyState::Json(json!({"workspaceId":"../outside"})),
        BodyState::Json(json!({"workspaceId":"workspace", "tenantId":"another"}))] {
        let response = service.dispatch(&ctx, &request("POST", body), &Lease).unwrap();
        assert_eq!(response.status, 400);
    }
    let valid = service.dispatch(&ctx, &request("POST", BodyState::Json(json!({"workspaceId":"workspace-missing"}))), &Lease).unwrap();
    let valid_body: serde_json::Value = serde_json::from_slice(&valid.body).unwrap();
    assert_ne!(valid_body["error"], "workspace_close_input_invalid",
        "a valid identity must reach workspace authorization rather than be discarded by body parsing");
    let revoked = service.dispatch(&ctx, &request("POST", BodyState::Json(json!({"workspaceId":"workspace-missing"}))), &RevokedLease).unwrap();
    assert_eq!(revoked.status, 403);
    assert_eq!(serde_json::from_slice::<serde_json::Value>(&revoked.body).unwrap()["error"], "request_lease_revoked");
    let options = service.dispatch(&ctx, &request("OPTIONS", BodyState::Absent), &Lease).unwrap();
    assert_eq!(options.status, 204);
    assert_eq!(options.headers.get("allow").map(String::as_str), Some("OPTIONS, POST"));
}
