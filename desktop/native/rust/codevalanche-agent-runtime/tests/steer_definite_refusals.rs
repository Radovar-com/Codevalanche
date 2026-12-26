// A message the agent surely did not take is a refusal on every road: the
// durable receipt, the chat's own steer route and the queued row's route.
include!("support/run_runtime.rs");
#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    runtime::queued_steer::NativeSteerChannel,
    workspace::{self, BodyState},
};
use std::sync::atomic::AtomicBool;

struct World {
    _temp: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    workspace: String,
    row: String,
}
/// A queued row "words" and a run whose receipt for delivery `d1` the agent
/// answered with `native` (`None`: the write began and nobody answered).
fn world(native: Option<Value>) -> World {
    let (temp, rt, ctx, fixture_run, _log) = execution_fixture(Arc::new(CompletedActor), false);
    std::fs::create_dir_all(&ctx.projects.home_dir).unwrap();
    let created = codevalanche_projects::registry::handle(&ctx.projects, "POST", None, &Default::default(), &json!({"name":"Steer refusals"})).unwrap();
    let manifest = created["workspace"].clone();
    let workspace = manifest["id"].as_str().unwrap().to_owned();
    let mut start = rt.store.read_run(&fixture_run).unwrap()[0]["payload"].clone();
    start["workspace"]["id"] = json!(workspace);
    start["workspace"]["conversationId"] = json!("default");
    rt.store.append("run_q", "run.started", &start, &ctx.now).unwrap();
    let before = workspace::queue::read(&ctx.projects, &manifest, "default").unwrap();
    let intent = json!({"kind":"enqueue","conversationId":"default","expectedGeneration":before["queueGeneration"],
        "expectedSequence":before["sequence"],"idempotencyKey":"enqueue-prompt-1","priority":"back",
        "payload":{"id":"prompt-1","conversationId":"default","body":"words","createdAt":ctx.now,"attachments":[],
            "modelId":"opaque/model","reasoningEffort":null,"mode":"write"}});
    let queued = workspace::queue::apply(&ctx.projects, &manifest, "default", &intent, rt.as_ref()).unwrap();
    let row = queued["snapshot"]["rows"][0]["rowId"].as_str().unwrap().to_owned();
    let scope = json!({"tenantId":ctx.projects.tenant_id,"userId":ctx.projects.owner_id,"workspaceId":workspace,
        "conversationId":"default","runId":"run_q","intentId":"d1"});
    let attempt = "11111111-1111-4111-8111-111111111111";
    let mut receipts = rt.services.receipts.lock().unwrap();
    receipts.claim(&scope, "words", None, attempt, &ctx.now).unwrap();
    if let Some(native) = native {
        receipts.finish(&scope, "words", attempt, &native, &ctx.now).unwrap();
    }
    drop(receipts);
    World { _temp: temp, rt, ctx, workspace, row }
}
fn request(path: &str, body: Value) -> AgentRequest {
    AgentRequest {
        method: "POST".into(),
        path: path.into(),
        query: Default::default(),
        query_pairs: vec![],
        headers: Default::default(),
        body: BodyState::Json(body),
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
fn direct(w: &World) -> (u16, Value) {
    let asked = request("/api/codevalanche-desktop/agent/runs/run_q/steer", json!({"message":"words","messageId":"d1"}));
    let response = RunsService::new(w.rt.clone()).dispatch(&w.ctx, &asked, &Lease).unwrap();
    (response.status, serde_json::from_slice(&response.body).unwrap())
}
fn queued(w: &World) -> Value {
    let channel = NativeSteerChannel { runtime: &w.rt, ctx: &w.ctx };
    let asked = request("/api/codevalanche-desktop/agent/queued-steer", json!({"workspaceId":w.workspace,"conversationId":"default",
        "rowId":w.row,"promptId":"prompt-1","runId":"run_q","deliveryId":"d1"}));
    let response = RunsService::new(w.rt.clone()).queued_steer_with(&w.ctx, &asked, &channel).unwrap();
    serde_json::from_slice(&response.body).unwrap()
}

#[test]
fn a_message_the_agent_did_not_take_is_refused_on_both_routes_and_its_row_returns() {
    for code in ["stdin_closed", "pi_steer_refused", "actor_mailbox_full", "actor_closed", "retained_cli_check_failed"] {
        let w = world(Some(json!({"ok":false,"error":code})));
        let answer = queued(&w);
        assert_eq!((answer["status"].clone(), answer["reason"].clone()), (json!("refused"), json!(code)), "{answer}");
        assert_eq!(answer["snapshot"]["rows"][0]["rowId"], json!(w.row), "back in the runnable queue");
        let (status, answer) = direct(&w);
        assert_eq!((status, answer["error"].clone()), (409, json!(format!("steer_{code}"))), "{answer}");
        if code == "stdin_closed" {
            agent_message_wire::assert_payload(
                "steer", &agent_message_wire::contract()["operations"]["runs.steer"]["response"], &answer,
            );
            agent_message_wire::studio_peer("steer", &json!({"runId":"run_q", "input":{
                "status":status,"body":answer,"tenantId":w.ctx.projects.tenant_id,
                "userId":w.ctx.projects.owner_id,"workspaceId":w.workspace
            }}));
        }
    }
}

#[test]
fn a_write_nobody_answered_stays_unknown_on_both_routes() {
    let w = world(None);
    let answer = queued(&w);
    assert_eq!(answer["status"], "uncertain", "{answer}");
    assert_eq!(answer["snapshot"]["steering"][0]["rowId"], json!(w.row), "held, never sent again by itself");
    let (status, answer) = direct(&w);
    assert_eq!((status, answer["error"].clone()), (503, json!("steer_delivery_indeterminate")), "{answer}");
}
