// POST /agent/admissions/receipt against the retained Node owners
// (scripts/fn3/admission-receipt-oracle.mts).
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    http::{
        runs::{admission_receipt as receipt, service::RunsService},
        AgentRequest, RequestLease,
    },
    runtime::admission_identity,
    workspace::BodyState,
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::sync::{atomic::AtomicBool, Arc};

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
fn node() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/admission-receipt-node.json"
    ))
    .unwrap()
}
fn post(method: &str, body: BodyState) -> AgentRequest {
    AgentRequest {
        method: method.into(),
        path: receipt::RECEIPT_PATH.into(),
        query: Default::default(),
        query_pairs: vec![],
        headers: Default::default(),
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}

#[test]
fn receipt_route_answers_after_authorizing_the_root() {
    let f = node();
    let (_temp, runtime, _, _, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let base = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: base.path().join("projects"),
        profile_dir: base.path().join("profile"),
        home_dir: base.path().join("home"),
        tenant_id: "tenant_fixture".into(),
        owner_id: "fixture-user".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"receipt"})).unwrap();
    let workspace_id = made["workspace"]["id"].as_str().unwrap().to_owned();
    let root = made["workspace"]["rootDir"].as_str().unwrap().to_owned();
    let mut ctx = AgentContext { projects, request_id: "fixture".into(), now: "2026-10-29T10:00:00.000Z".into() };
    let start = |conversation: Option<&str>, key: &str| {
        let mut workspace = json!({"id":workspace_id,"rootRef":format!("local:{root}")});
        if let Some(c) = conversation {
            workspace["conversationId"] = json!(c);
        }
        let mut scoped = workspace.clone();
        scoped["conversationId"] = json!(conversation);
        json!({"admissionRequestId":admission_identity("", &json!({"admissionKey":key,"workspace":scoped})),"actor":{"id":"fixture-user","kind":"local_user"},"workspace":workspace,"goal":"x","permissionSnapshot":[]})
    };
    runtime.store.append("run_receipt_a", "run.started", &start(Some("conv_a"), "key_a"), "2026-10-29T10:00:00.000Z").unwrap();
    let derived = receipt::derive_conversation_id(&workspace_id, "run-start:key_d");
    runtime.store.append("run_receipt_d", "run.started", &start(Some(&derived), "key_d"), "2026-10-29T10:00:00.000Z").unwrap();
    let service = RunsService::new(runtime.clone());
    let call = |ctx: &AgentContext, request: AgentRequest| {
        let response = service.dispatch(ctx, &request, &Lease).expect("native receipt route");
        let body = if response.body.is_empty() { Value::Null } else { serde_json::from_slice(&response.body).unwrap() };
        (response.status, response.headers.get("cache-control").cloned(), body)
    };
    let no_store = Some("no-store, max-age=0".to_owned());
    let contract: Value = serde_json::from_str(include_str!("../src/http/message_contract.json")).unwrap();
    let ask = |ctx: &AgentContext, key: &str, workspace_root: &str, conversation: Value| {
        let body = json!({"admissionKey":key,"workspaceRoot":workspace_root,"conversationId":conversation});
        let answer = call(ctx, post("POST", BodyState::Json(body.clone())));
        if answer.0 == 200 {
            let operation = &contract["operations"]["admissions.receipt"];
            for (kind, value) in [("request", &body), ("response", &answer.2)] {
                codevalanche_projects::studio::history::parse_schema(&operation[kind], value)
                    .unwrap_or_else(|error| panic!("admissions.receipt.{kind}: {error}"));
            }
        }
        answer
    };
    assert_eq!(
        ask(&ctx, "key_a", &root, json!("conv_a")),
        (200, no_store.clone(), json!({"ok":true,"admissionKey":"key_a","workspaceRoot":root,"conversationId":"conv_a","status":"accepted","runId":"run_receipt_a"}))
    );
    assert_eq!(ask(&ctx, "key_a", &root, Value::Null).2["status"], "not_found");
    assert_eq!(ask(&ctx, "key_d", &root, Value::Null).2["runId"], "run_receipt_d");
    // The root is decided before anything is read; every refusal is 403.
    let unregistered = base.path().join("unregistered");
    std::fs::create_dir_all(&unregistered).unwrap();
    assert_eq!(
        ask(&ctx, "key_a", unregistered.to_str().unwrap(), Value::Null),
        (403, no_store.clone(), json!({"ok":false,"error":"workspace_root_not_registered"}))
    );
    assert_eq!(ask(&ctx, "key_a", base.path().join("missing").to_str().unwrap(), Value::Null).2["error"], "workspace_root_unresolved");
    // The body refusal: absent, malformed and non-object bodies read as null.
    let null_refusal = &f["refusals"][0];
    for body in [BodyState::Absent, BodyState::Malformed, BodyState::Json(Value::Null)] {
        let (status, cache, answer) = call(&ctx, post("POST", body));
        assert_eq!((status, cache, answer), (400, no_store.clone(), null_refusal["response"].clone()));
    }
    assert_eq!(call(&ctx, post("GET", BodyState::Absent)).0, 405);
    // A caller with no user identity never reads a receipt.
    ctx.projects.owner_id = String::new();
    assert_eq!(ask(&ctx, "key_a", &root, json!("conv_a")).0, 403);
}
