// POST /agent/queued-steer: the edge (the retired restart-steer-edge oracle)
// and the reserve / deliver / settle operation of `_queuedSteerAuthority.ts`
// over the native prompt queue ledger.
include!("support/run_runtime.rs");
#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest},
    runtime::queued_steer::{self as qs, SteerChannel},
    workspace::{self, BodyState},
};
use std::{cell::RefCell, collections::VecDeque, sync::atomic::AtomicBool};

const PATH: &str = "/api/codevalanche-desktop/agent/queued-steer";

#[derive(Default)]
struct Channel {
    deliveries: RefCell<VecDeque<Value>>,
    evidence: RefCell<VecDeque<Value>>,
    receipts: RefCell<Vec<(String, String, Value)>>,
    live: RefCell<&'static str>,
    calls: RefCell<Vec<String>>,
}
impl SteerChannel for Channel {
    fn deliver(&self, run: &str, message: &str, _: &Value, id: &str) -> Value {
        self.calls.borrow_mut().push(format!("deliver:{run}:{id}:{message}"));
        self.deliveries.borrow_mut().pop_front().expect("an expected delivery")
    }
    fn evidence(&self, run: &str, id: &str, _: &str, _: &Value) -> Value {
        self.calls.borrow_mut().push(format!("evidence:{run}:{id}"));
        self.evidence.borrow_mut().pop_front().unwrap_or(json!({"outcome":"unknown","reason":"indeterminate"}))
    }
    fn receipt(&self, run: &str, id: &str) -> Option<Value> {
        self.receipts.borrow().iter().find(|(r, i, _)| r == run && i == id).map(|(_, _, v)| v.clone())
    }
    fn liveness(&self, _: &str) -> &'static str {
        *self.live.borrow()
    }
}

struct World {
    _temp: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    workspace: String,
    manifest: Value,
    log: Arc<Mutex<Vec<String>>>,
}
fn world() -> World {
    let (temp, rt, ctx, fixture_run, log) = execution_fixture(Arc::new(CompletedActor), false);
    std::fs::create_dir_all(&ctx.projects.home_dir).unwrap();
    let manifest = codevalanche_projects::registry::handle(&ctx.projects, "POST", None, &Default::default(), &json!({"name":"Queued steer"}))
        .unwrap()["workspace"]
        .clone();
    let workspace = manifest["id"].as_str().unwrap().to_owned();
    // A run of this workspace's default conversation, attested like any start.
    let mut start = rt.store.read_run(&fixture_run).unwrap()[0]["payload"].clone();
    start["workspace"]["id"] = json!(workspace);
    start["workspace"]["conversationId"] = json!("default");
    rt.store.append("run_q", "run.started", &start, &ctx.now).unwrap();
    World { _temp: temp, rt, ctx, workspace, manifest, log }
}
fn enqueue(w: &World, id: &str, body: &str, attachments: Value) -> String {
    let before = workspace::queue::read(&w.ctx.projects, &w.manifest, "default").unwrap();
    let payload = json!({"id":id,"conversationId":"default","body":body,"createdAt":w.ctx.now,"attachments":attachments,
        "modelId":"opaque/model","reasoningEffort":null,"mode":"write"});
    let intent = json!({"kind":"enqueue","conversationId":"default","expectedGeneration":before["queueGeneration"],
        "expectedSequence":before["sequence"],"idempotencyKey":format!("enqueue-{id}"),"priority":"back","payload":payload});
    let out = workspace::queue::apply(&w.ctx.projects, &w.manifest, "default", &intent, w.rt.as_ref()).unwrap();
    out["snapshot"]["rows"].as_array().unwrap().iter().find(|r| r["payload"]["id"] == id).unwrap()["rowId"].as_str().unwrap().to_owned()
}
fn post(w: &World, channel: &Channel, body: Value) -> (u16, Value) {
    let request = AgentRequest {
        method: "POST".into(),
        path: PATH.into(),
        query: Default::default(),
        query_pairs: vec![],
        headers: Default::default(),
        body: BodyState::Json(body),
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let response = RunsService::new(w.rt.clone()).queued_steer_with(&w.ctx, &request, channel).unwrap();
    (response.status, serde_json::from_slice(&response.body).unwrap())
}
fn steer(w: &World, row: &str, prompt: &str, delivery: &str) -> Value {
    json!({"workspaceId":w.workspace,"conversationId":"default","rowId":row,"promptId":prompt,"runId":"run_q","deliveryId":delivery})
}
fn receipt(body: &str, projection: &str) -> Value {
    json!({"phase":"accepted","message":body,"projection":projection,"native":{"harnessId":"claude-code","acceptedAt":"2026-10-28T13:00:05.000Z"},
        "scope":{"workspaceId":"","conversationId":"default"}})
}

#[test]
fn queued_steer_delivered_settles_the_row_away_and_records_the_words_once() {
    let w = world();
    let row = enqueue(&w, "prompt-1", "and also this", json!([]));
    let channel = Channel::default();
    channel.deliveries.borrow_mut().push_back(json!({"ok":true,"harnessId":"claude-code","durableReceipt":receipt("and also this","pending")}));
    let (status, body) = post(&w, &channel, steer(&w, &row, "prompt-1", "d1"));
    assert_eq!(status, 200);
    assert_eq!(body["ok"], true);
    assert_eq!(body["status"], "delivered");
    assert_eq!(body["messageId"], "desktop-run-steer:run_q:d1");
    let contract = agent_message_wire::contract();
    let schema = &contract["operations"]["runs.queuedSteer"]["request"];
    agent_message_wire::assert_payload("queue", schema, &steer(&w, &row, "prompt-1", "d1"));
    agent_message_wire::studio_peer("screen", &json!({"runId":"run_q", "input":[{
        "method":"POST", "path":PATH, "status":status, "body":body
    }]}));
    assert_eq!(body["createdAt"], "2026-10-28T13:00:05.000Z");
    assert_eq!(body["body"], "and also this");
    assert!(body["snapshot"]["rows"].as_array().unwrap().is_empty() && body["snapshot"]["steering"].as_array().unwrap().is_empty());
    assert_eq!(channel.calls.borrow().as_slice(), ["deliver:run_q:d1:and also this"]);
    let log = w.log.lock().unwrap().clone();
    assert!(log.contains(&"persist:user:desktop-run-steer:run_q:d1".to_owned()), "{log:?}");
    // A projection the receipt already completed is not written twice.
    let row = enqueue(&w, "prompt-2", "second", json!([]));
    channel.deliveries.borrow_mut().push_back(json!({"ok":true,"harnessId":"claude-code","durableReceipt":receipt("second","complete")}));
    assert_eq!(post(&w, &channel, steer(&w, &row, "prompt-2", "d2")).1["status"], "delivered");
    assert!(!w.log.lock().unwrap().contains(&"persist:user:desktop-run-steer:run_q:d2".to_owned()));
    // The same delivery retried after the row left: the durable receipt answers.
    let mut accepted = receipt("and also this", "complete");
    accepted["scope"]["workspaceId"] = json!(w.workspace);
    channel.receipts.borrow_mut().push(("run_q".into(), "d1".into(), accepted));
    let (_, again) = post(&w, &channel, steer(&w, "pqr_gone", "prompt-1", "d1"));
    assert_eq!((again["status"].clone(), again["messageId"].clone(), again["body"].clone()), (json!("delivered"), json!("desktop-run-steer:run_q:d1"), json!("and also this")));
    assert_eq!(channel.calls.borrow().len(), 2, "no second dispatch");
}

#[test]
fn queued_steer_refusal_returns_the_row_and_uncertainty_keeps_it_reserved() {
    let w = world();
    let row = enqueue(&w, "prompt-1", "words", json!([]));
    let channel = Channel::default();
    channel.deliveries.borrow_mut().push_back(json!({"ok":false,"error":"run_not_live"}));
    let (_, refused) = post(&w, &channel, steer(&w, &row, "prompt-1", "d1"));
    assert_eq!((refused["ok"].clone(), refused["status"].clone(), refused["reason"].clone()), (json!(false), json!("refused"), json!("run_not_live")));
    assert_eq!(refused["snapshot"]["rows"][0]["rowId"], json!(row), "back in the runnable queue");
    assert_eq!(refused["messageId"], Value::Null);
    // An answer that was lost: the row stays reserved with an unknown outcome.
    channel.deliveries.borrow_mut().push_back(json!({"ok":false,"error":"delivery_indeterminate"}));
    let (_, uncertain) = post(&w, &channel, steer(&w, &row, "prompt-1", "d2"));
    assert_eq!((uncertain["status"].clone(), uncertain["reason"].clone()), (json!("uncertain"), json!("delivery_indeterminate")));
    let reserved = &uncertain["snapshot"]["steering"][0];
    assert_eq!((reserved["rowId"].clone(), reserved["delivery"]["outcome"].clone(), reserved["delivery"]["deliveryId"].clone()), (json!(row), json!("unknown"), json!("d2")));
    assert!(uncertain["snapshot"]["rows"].as_array().unwrap().is_empty());
    // Retrying the same delivery reads evidence instead of dispatching again.
    channel.evidence.borrow_mut().push_back(json!({"outcome":"not_delivered","error":"stdin_closed"}));
    let (_, resumed) = post(&w, &channel, steer(&w, &row, "prompt-1", "d2"));
    assert_eq!((resumed["status"].clone(), resumed["reason"].clone()), (json!("refused"), json!("stdin_closed")));
    assert_eq!(channel.calls.borrow().iter().filter(|c| c.starts_with("deliver")).count(), 2);
    // A row with files (this agent takes none live), or a session command, is never steered and keeps its place.
    let files = enqueue(&w, "prompt-f", "see attached", json!([{"localId":"l1","id":"att_1","batchId":"b1","fileName":"a.png","mimeType":"image/png","sizeBytes":1,"kind":"image","previewUrl":null,"status":"ready","error":null}]));
    let (_, attached) = post(&w, &channel, steer(&w, &files, "prompt-f", "d3"));
    assert_eq!((attached["status"].clone(), attached["reason"].clone(), attached["body"].clone()), (json!("refused"), json!(qs::ROW_HAS_ATTACHMENTS), Value::Null));
    let compact = enqueue(&w, "prompt-c", "/compact now", json!([]));
    assert_eq!(post(&w, &channel, steer(&w, &compact, "prompt-c", "d4")).1["reason"], json!(qs::ROW_IS_SESSION_COMMAND));
    assert_eq!(post(&w, &channel, steer(&w, &compact, "prompt-other", "d4")).1["reason"], json!("steer_row_mismatch"));
}

#[test]
fn queued_steer_exhausted_reservation_waits_for_the_person_then_resends_or_discards() {
    let w = world();
    let row = enqueue(&w, "prompt-1", "words", json!([]));
    let channel = Channel::default();
    channel.deliveries.borrow_mut().push_back(json!({"ok":false,"error":"delivery_indeterminate"}));
    post(&w, &channel, steer(&w, &row, "prompt-1", "d1"));
    let action = |a: &str| json!({"workspaceId":w.workspace,"conversationId":"default","rowId":row,"runId":"run_q","action":a});
    // Not exhausted yet: a resend would be a second copy.
    assert_eq!(post(&w, &channel, action("resend")).1["reason"], "reservation_not_exhausted");
    // The run still holds a channel: keep asking.
    *channel.live.borrow_mut() = "live";
    let (_, asked) = post(&w, &channel, action("reconcile"));
    assert_eq!((asked["status"].clone(), asked["reason"].clone()), (json!("uncertain"), json!("indeterminate")));
    // The run is gone and evidence is exhausted: the person decides.
    *channel.live.borrow_mut() = "not_live";
    let (_, decide) = post(&w, &channel, action("reconcile"));
    assert_eq!((decide["status"].clone(), decide["reason"].clone()), (json!("needs_decision"), json!("indeterminate:run_gone")));
    assert_eq!(decide["snapshot"]["steering"][0]["delivery"]["outcome"], "unresolved");
    // Send again: a fresh identity derived from the exhausted one.
    channel.deliveries.borrow_mut().push_back(json!({"ok":true,"harnessId":"claude-code","durableReceipt":receipt("words","pending")}));
    let (_, resent) = post(&w, &channel, action("resend"));
    assert_eq!((resent["status"].clone(), resent["messageId"].clone()), (json!("delivered"), json!("desktop-run-steer:run_q:d1.r1")));
    assert_eq!(channel.calls.borrow().last().unwrap(), "deliver:run_q:d1.r1:words");
    // Discard: drop an exhausted row without sending it.
    let row2 = enqueue(&w, "prompt-2", "other words", json!([]));
    channel.deliveries.borrow_mut().push_back(json!({"ok":false,"error":"delivery_indeterminate"}));
    post(&w, &channel, steer(&w, &row2, "prompt-2", "e1"));
    let (_, discarded) = post(&w, &channel, json!({"workspaceId":w.workspace,"conversationId":"default","rowId":row2,"action":"discard"}));
    assert_eq!((discarded["ok"].clone(), discarded["status"].clone(), discarded["messageId"].clone()), (json!(true), json!("discarded"), Value::Null));
    assert!(discarded["snapshot"]["steering"].as_array().unwrap().is_empty());
}

const NODE_STEER_ID: &str = "pqs_789beca717";
const NODE_STEER_ID_ASTRAL: &str = "pqs_1d41c946e";

#[test]
fn startup_steer_intent_survives_the_native_queue_ledger_and_binds_its_hash() {
    let w = world();
    let before = workspace::queue::read(&w.ctx.projects, &w.manifest, "default").unwrap();
    let payload = json!({"id":"startup","conversationId":"default","body":"start with this","createdAt":w.ctx.now,
        "attachments":[],"modelId":"opaque/model","reasoningEffort":null,"mode":"write",
        "startupSteer":{"runId":"run_q","messageId":"startup-original","origin":"refused"}});
    let result = workspace::queue::apply(&w.ctx.projects, &w.manifest, "default", &json!({"kind":"enqueue",
        "expectedGeneration":before["queueGeneration"],"expectedSequence":before["sequence"],"idempotencyKey":"startup-enqueue",
        "priority":"back","payload":payload}), w.rt.as_ref()).unwrap();
    let stored = &result["snapshot"]["rows"][0]["payload"];
    assert_eq!(stored["startupSteer"], payload["startupSteer"]);
    let reopened = workspace::queue::read(&w.ctx.projects, &w.manifest, "default").unwrap();
    assert_eq!(reopened["rows"][0]["payload"]["startupSteer"], payload["startupSteer"]);
    let mut other = stored.clone(); other["startupSteer"]["runId"] = json!("run_other");
    assert_ne!(workspace::queue::payload_hash(stored), workspace::queue::payload_hash(&other));
}

#[test]
fn queued_steer_cannot_replay_an_old_reservation_over_a_waiting_edit() {
    let w = world();
    let row = enqueue(&w, "prompt", "old", json!([]));
    let channel = Channel::default();
    channel.deliveries.borrow_mut().push_back(json!({"ok":false,"error":"run_not_live"}));
    let attempt = || post(&w, &channel, steer(&w, &row, "prompt", "original")).1;
    let refused = attempt();
    assert_eq!(refused["status"], "refused");
    let apply = |s: &Value, mut i: Value| {
        i["rowId"] = json!(row);
        i["expectedGeneration"] = s["queueGeneration"].clone();
        i["expectedSequence"] = s["sequence"].clone();
        i["expectedRowRevision"] = s["rows"][0]["revision"].clone();
        workspace::queue::apply(&w.ctx.projects, &w.manifest, "default", &i, w.rt.as_ref()).unwrap()["snapshot"].clone()
    };
    let editing = apply(&refused["snapshot"], json!({"kind":"begin_edit","idempotencyKey":"hold"}));
    assert_eq!(attempt()["status"], "refused");
    assert_eq!(post(&w, &channel, steer(&w, &row, "prompt", "other")).1["status"], "refused");
    apply(&editing, json!({"kind":"save_edit","idempotencyKey":"save","payload":"corrected"}));
    assert_eq!(attempt()["status"], "refused");
    channel.deliveries.borrow_mut().push_back(json!({"ok":true,"durableReceipt":receipt("corrected","complete")}));
    let delivered = post(&w, &channel, steer(&w, &row, "prompt", "fresh")).1;
    assert_eq!(delivered["status"], "delivered");
    assert_eq!(channel.calls.borrow().as_slice(), ["deliver:run_q:original:old", "deliver:run_q:fresh:corrected"]);
}
