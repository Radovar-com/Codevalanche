//! 23 Dec 2026, on 1.1.90.5: after Stop, the message waiting behind the stopped turn started by
//! itself in 4 cases of 10. Through the real runtime, the real Claude actor and a CLI that keeps
//! its own line as Claude Code does: the message comes back once, in sight, and only "Send" starts it.
//! Codex 0.179.0 instead drops the message with the interrupted turn: it comes back the same way.
#[allow(dead_code)]
#[path = "support/actors.rs"]
mod support;
#[allow(dead_code)]
mod fixture {
    include!("support/run_runtime.rs");

    pub(super) fn bind_workspace(
        rt: &mut Arc<NativeRuntime>,
        root: std::path::PathBuf,
        log: Arc<Mutex<Vec<String>>>,
    ) {
        // Queue admission resolves the registered project, which lives below the test home.
        let owner = Arc::new(Owners { log, root });
        let services = &mut Arc::get_mut(rt).expect("before starting the run").services;
        services.conversations = owner.clone();
        services.quota = Arc::new(quota::QuotaService::new(owner.clone()));
        services.plans = owner;
    }
}
use codevalanche_agent_runtime::{
    actors::{self, ActorResources, RunningActor, UnreadAction},
    ports::*,
    runtime::{queued_steer::{NativeSteerChannel, QueuedSteerScope}, ActorFactory, NativeActorPlan, NativeRuntime},
    workspace::{ports::{ClaimRecoveryEvidence, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope}, queue},
    AgentContext, AgentResult,
};
use codevalanche_projects::ProjectsResult;
use serde_json::{json, Value};
use std::{path::PathBuf, sync::{Arc, Mutex}, time::Duration};

struct Model { inner: Arc<dyn ModelReservation>, root: PathBuf, env: std::collections::BTreeMap<String, String> }
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts { self.inner.facts() }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn admit_turn(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let probe = support::fixture().parent().unwrap().join(format!("fn3_claude_steer_probe{}", std::env::consts::EXE_SUFFIX));
        Ok(LaunchMaterial { executable: probe, args: args.to_vec(), cwd: self.root.clone(), environment: self.env.clone() })
    }
}
/// The app's own Claude actor; only its launch is the fake CLI.
struct RealClaude(&'static str);
impl ActorFactory for RealClaude {
    fn start(&self, app: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let root = support::temporary().keep();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let mut env = support::environment();
        env.insert("FN3_STEER_MODE".into(), self.0.into());
        let mut resources = support::resources(&root, runner, Arc::new(support::Sink::default()));
        resources.sink = app.sink.clone();
        resources.model = Arc::new(Model { inner: resources.model.clone(), root, env });
        Ok(actors::claude::spawn(resources, actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true}),
            collector_options: json!({"replayUserMessages":true}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"initial"}}),
            accepts_effort: false,
            mcp: None,
            parked: None,
            plugin: None,
        }, 4))
    }
}
/// The app's own Codex actor. The script is `turn/steer` and `turn/interrupt` as Codex 0.179.0 was
/// seen to answer them: a message is accepted at once, echoed when the turn reads it, else dropped.
struct RealCodex(&'static str);
struct Node { inner: Arc<dyn ModelReservation>, root: PathBuf, script: PathBuf, env: std::collections::BTreeMap<String, String> }
impl ModelReservation for Node {
    fn facts(&self) -> &ModelFacts { self.inner.facts() }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn admit_turn(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let node = std::env::var_os("FN3_TEST_NODE").map(PathBuf::from).expect("FN3_TEST_NODE");
        Ok(LaunchMaterial { executable: node, args: vec![self.script.to_string_lossy().into_owned()], cwd: self.root.clone(), environment: self.env.clone() })
    }
}
impl ActorFactory for RealCodex {
    fn start(&self, app: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let root = support::temporary().keep();
        let script = root.join("codex_line.cjs");
        std::fs::write(&script, format!("const MODE = '{}';\n", self.0) + r#"
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
const at = { threadId: 'thr', turnId: 'turn_1' };
let waiting = [], over = false;
const read = () => { for (const p of waiting.splice(0)) for (const method of ['item/started', 'item/completed'])
  send({ method, params: { ...at, item: { type: 'userMessage', id: 'u' + p.clientUserMessageId, clientId: p.clientUserMessageId, content: p.input } } }); };
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (r.method === 'initialize') send({ id: r.id, result: { userAgent: 'codex-fixture' } });
  else if (r.method === 'account/read') send({ id: r.id, result: { account: { type: 'chatgpt', id: 'acct-a' } } });
  else if (r.method === 'permissionProfile/list') send({ id: r.id, result: { data: [{ id: ':read-only', description: null, allowed: true }], nextCursor: null } });
  else if (r.method === 'config/read') send({ id: r.id, result: { config: { approval_policy: 'on-request', approvals_reviewer: 'user' } } });
  else if (r.method === 'thread/start') send({ id: r.id, result: { thread: { id: 'thr' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' } });
  else if (r.method === 'turn/start') {
    send({ id: r.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } });
    send({ method: 'item/started', params: { ...at, item: { type: 'agentMessage', id: 'i1', text: '' } } });
    send({ method: 'item/agentMessage/delta', params: { ...at, itemId: 'i1', delta: 'before text ' } });
  } else if (r.method === 'turn/steer') {
    if (over) return send({ id: r.id, error: { code: -32600, message: 'no active turn to steer' } });
    waiting.push(r.params);
    send({ id: r.id, result: { turnId: 'turn_1' } });
    if (MODE === 'reads') read();
  } else if (r.method === 'turn/interrupt') {
    if (MODE === 'reads-late') read();
    waiting = []; over = true;
    send({ id: r.id, result: {} });
    if (MODE !== 'silent') setTimeout(() => send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id: 'turn_1', status: 'interrupted' } } }), 15);
  }
});
"#).unwrap();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let mut resources = support::resources(&root, runner, Arc::new(support::Sink::default()));
        resources.sink = app.sink.clone();
        resources.model = Arc::new(Node { inner: resources.model.clone(), root, script, env: support::environment() });
        Ok(actors::codex::spawn(resources, actors::codex::CodexRun {
            startup: Default::default(), operation: actors::codex::CodexOperation::Turn,
            helper: support::helper(), args: vec![], initialize: json!({"clientInfo":{"name":"test","version":"1"}}),
            thread: actors::codex::ThreadAction::Start(json!({})), turn: json!({"input":[{"type":"text","text":"initial"}]}),
            known_secrets: vec![], base_time_ms: 0,
            image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)), plugin: None,
        }, 4))
    }
}
const CONV: &str = "conv_stop";
struct World { _temp: tempfile::TempDir, rt: Arc<NativeRuntime>, ctx: AgentContext, run: String, manifest: Value, log: Arc<Mutex<Vec<String>>> }

fn world(mode: &'static str) -> World { world_of(Arc::new(RealClaude(mode))) }
fn world_of(factory: Arc<dyn ActorFactory>) -> World {
    let (temp, mut rt, mut ctx, _, log) = fixture::execution_fixture(factory, false);
    ctx.request_id = "request_stop".into();
    std::fs::create_dir_all(&ctx.projects.home_dir).unwrap();
    let manifest = codevalanche_projects::registry::handle(&ctx.projects, "POST", None, &Default::default(), &json!({"name":"Stop"}))
        .unwrap()["workspace"].clone();
    let root = ctx.projects.root(&manifest).unwrap();
    fixture::bind_workspace(&mut rt, root.clone(), log.clone());
    let run = rt.admit(&ctx, &json!({"action":"start_run","serverRunId":"run_stop","workspace":{"id":manifest["id"],"rootRef":format!("local:{}", root.display()),"conversationId":CONV},
        "goal":"initial","acceptedPrompt":"initial"})).unwrap().run_id;
    rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"initial","mode":"write",
        "selectedModelId":"opaque/model","reasoningEffort":"high",
        "modelChoice":{"connectionId":"fixture","driverId":"anthropic-cli","modelId":"opaque/model","harnessId":"claude-code"}}})).unwrap();
    rt.execute(&ctx, &run).unwrap();
    let world = World { _temp: temp, rt, ctx, run, manifest, log };
    support::wait_until(|| journal(&world).contains("before text"));
    world
}
fn journal(w: &World) -> String { json!(w.rt.store.read_run(&w.run).unwrap()).to_string() }
fn snapshot(w: &World) -> Value { queue::read(&w.ctx.projects, &w.manifest, CONV).unwrap() }
fn apply(w: &World, mut intent: Value) -> Result<Value, String> {
    let now = snapshot(w);
    intent["expectedGeneration"] = now["queueGeneration"].clone();
    intent["expectedSequence"] = now["sequence"].clone();
    if intent["idempotencyKey"].is_null() { intent["idempotencyKey"] = json!(format!("t-{}-{}", intent["kind"], now["sequence"])); }
    queue::apply(&w.ctx.projects, &w.manifest, CONV, &intent, w.rt.as_ref()).map_err(|e| e.message)
}
/// The conversation is free: the stopped run holds nothing any more.
struct Idle;
struct Guard;
impl QueueAdmissionGuard for Guard {}
impl QueueRunOwner for Idle {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> { Ok(Box::new(Guard)) }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> { Ok(false) }
    fn run_status(&self, _: &Scope<'_>, _: &str, _: &str) -> ProjectsResult<QueueRunStatus> { Ok(QueueRunStatus::Unknown) }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> { Ok(ClaimRecoveryEvidence::Unknown) }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> { Ok(true) }
    fn wake(&self, _: &Scope<'_>) {}
}
/// What the dispatcher does with the first row it may start.
fn claim(w: &World, row: &Value) -> Result<Value, String> {
    let now = snapshot(w);
    let id = format!("c-{}-{}", row["revision"], now["sequence"]);
    queue::apply(&w.ctx.projects, &w.manifest, CONV, &json!({"kind":"claim","claimantId":"tick","claimId":id,"idempotencyKey":id,"rowId":row["rowId"],
        "expectedGeneration":now["queueGeneration"],"expectedSequence":now["sequence"]}), &Idle).map_err(|e| e.message)
}
fn payload(w: &World, id: &str, body: &str) -> Value {
    json!({"id":id,"conversationId":CONV,"body":body,"createdAt":w.ctx.now,"attachments":[],"modelId":"opaque/model","reasoningEffort":null,"mode":"write"})
}
/// The Stop of the app: the queue is paused, then the run is cancelled.
fn stop(w: &World) {
    let now = snapshot(w);
    apply(w, json!({"kind":"pause","idempotencyKey":format!("pause:{}:{}", now["queueGeneration"].as_str().unwrap(), now["sequence"])})).unwrap();
    w.rt.cancel(&w.ctx, &w.run, "user").unwrap();
    support::wait_until(|| w.rt.state(&w.ctx, &w.run).unwrap().try_value().unwrap()["status"] == "cancelled");
}
fn returned(w: &World) -> Value {
    support::wait_until(|| snapshot(w)["rows"].as_array().is_some_and(|rows| !rows.is_empty()));
    snapshot(w)["rows"].clone()
}

#[test]
fn a_message_claude_took_comes_back_once_and_waits_for_send() { comes_back_once_and_waits_for_send(world("line")); }

#[test]
fn a_message_codex_took_comes_back_once_and_waits_for_send() { comes_back_once_and_waits_for_send(world_of(Arc::new(RealCodex("drops")))); }

/// Codex never says the turn ended: the Stop is still told, and the message is still not lost.
#[test]
fn a_silent_codex_loses_no_message() { comes_back_once_and_waits_for_send(world_of(Arc::new(RealCodex("silent")))); }

#[test]
fn a_message_codex_has_read_stays_as_sent() {
    for mode in ["reads", "reads-late"] {
        let w = world_of(Arc::new(RealCodex(mode)));
        assert_eq!(w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"read this"})).unwrap()["status"], "accepted");
        stop(&w);
        assert!(!support::within(Duration::from_millis(200), || !snapshot(&w)["rows"].as_array().unwrap().is_empty()), "{mode}: a second Send would say it twice");
        assert!(!w.log.lock().unwrap().iter().any(|l| l.starts_with("forget:")), "{mode}");
    }
}

fn comes_back_once_and_waits_for_send(w: World) {
    let sent = w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"and also this"})).unwrap();
    assert_eq!(sent["status"], "accepted", "{sent}");
    stop(&w);
    let rows = returned(&w);
    assert_eq!(rows.as_array().unwrap().len(), 1, "{rows}");
    let row = &rows[0];
    let id = format!("desktop-run-steer:{}:m1", w.run);
    assert_eq!((&row["payload"]["body"], &row["held"], &row["delivery"]["state"]), (&json!("and also this"), &json!(true), &json!("pending")));
    assert_eq!(row["idempotencyKey"], json!(format!("steer-withdrawn:{id}")), "names the sent message it was");
    assert_eq!((&row["payload"]["modelId"], &row["payload"]["reasoningEffort"], &row["payload"]["mode"]), (&json!("opaque/model"), &json!("high"), &json!("write")));
    // Shown once: its sent row is taken away after it was written.
    let log = w.log.lock().unwrap().clone();
    let written = log.iter().rposition(|l| *l == format!("persist:user:{id}"));
    let removed = log.iter().rposition(|l| *l == format!("forget:{id}"));
    assert!(removed.is_some() && removed > written, "{log:?}");
    // Nothing starts it: not Claude, not the queue.
    assert_eq!(claim(&w, row).unwrap_err(), "head_not_claimable");
    assert!(!support::within(Duration::from_millis(200), || journal(&w).contains("self-started")));
    assert!(journal(&w).contains("harness_steer_withdrawn.v1"), "the run's record says so");
    // "Send" does, and once.
    apply(&w, json!({"kind":"retry","rowId":row["rowId"]})).unwrap();
    // A Stop pressed before it left holds it like any other waiting message.
    apply(&w, json!({"kind":"pause","idempotencyKey":"pause:again"})).unwrap();
    assert_eq!(claim(&w, row).unwrap_err(), "queue_paused");
    apply(&w, json!({"kind":"resume"})).unwrap();
    let row = snapshot(&w)["rows"][0].clone();
    assert_ne!(row["held"], true);
    claim(&w, &row).unwrap();
    assert_eq!(snapshot(&w)["rows"].as_array().unwrap().iter().filter(|r| r["payload"]["body"] == "and also this" && r["delivery"]["state"] == "pending").count(), 0);
}

/// The X beside a sent message: when the answer is in, the message already waits in the queue,
/// held, and the turn it was sent to goes on.
#[test]
fn a_message_taken_back_is_in_sight_when_the_answer_comes() {
    let w = world("line");
    let sent = w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"and also this"})).unwrap();
    assert_eq!(sent["status"], "accepted", "{sent}");
    assert_eq!(w.rt.unread_message(&w.run, "m1", UnreadAction::TakeBack), Ok(()));
    let rows = snapshot(&w)["rows"].clone();
    let id = format!("desktop-run-steer:{}:m1", w.run);
    assert_eq!((rows.as_array().unwrap().len(), &rows[0]["payload"]["body"], &rows[0]["held"]), (1, &json!("and also this"), &json!(true)));
    assert_eq!(rows[0]["idempotencyKey"], json!(format!("steer-withdrawn:{id}")));
    assert_ne!(w.rt.state(&w.ctx, &w.run).unwrap().try_value().unwrap()["status"], "cancelled");
    assert_eq!(w.rt.unread_message(&w.run, "m1", UnreadAction::SendNow), Err("message_not_waiting".into()));
    stop(&w);
    assert_eq!(snapshot(&w)["rows"].as_array().unwrap().len(), 1, "the Stop after it brings nothing twice");
    assert!(w.rt.unread_message(&w.run, "m1", UnreadAction::TakeBack).is_err());
}

const PICTURE: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
fn upload(w: &World, name: &str) -> Value {
    use codevalanche_agent_runtime::http::metadata::attachments::{self, NativeAttachmentIntegrity};
    let root = codevalanche_projects::registry::metadata_root(&w.ctx.projects, &w.manifest).unwrap();
    let row = attachments::upload(&w.ctx.projects, &root, w.manifest["id"].as_str().unwrap(), "batch", name, "image/png", PICTURE, &NativeAttachmentIntegrity).unwrap();
    json!({"type":"attachment","batchId":"batch","id":row["id"]})
}

/// A picture sent while Claude works goes with its words, is shown with them, and returns with them.
#[test]
fn a_picture_goes_with_its_words_and_comes_back_with_them() {
    let w = world("line");
    let (one, two) = (upload(&w, "one.png"), upload(&w, "two.png"));
    let sent = w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"look at this","materials":[one]})).unwrap();
    assert_eq!((&sent["status"], &sent["receipt"]["materials"]), (&json!("accepted"), &json!([one])), "{sent}");
    let id = format!("desktop-run-steer:{}:m1", w.run);
    let shown = format!("files:{id}:{}", json!({"attachmentIds":[one["id"]],"batchId":"batch"}));
    assert!(w.log.lock().unwrap().contains(&shown), "its bubble has the picture: {:?}", w.log);
    // Asked again after a lost answer: the same message, sent once. With another picture it is not the same.
    let again = |file: &Value| w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"look at this","materials":[file]})).unwrap();
    assert_eq!(again(&one)["status"], "accepted");
    assert_eq!((&again(&two)["status"], &again(&two)["reason"]), (&json!("refused"), &json!("steer_message_identity_conflict")));
    let asked = w.rt.steer(&w.ctx, &w.run, &json!({"action":"reconcile","messageId":"m1","message":"look at this","materials":[one]})).unwrap();
    assert_eq!(asked["status"], "accepted", "{asked}");

    assert_eq!(w.rt.unread_message(&w.run, "m1", UnreadAction::TakeBack), Ok(()));
    let row = snapshot(&w)["rows"][0]["payload"].clone();
    assert_eq!((&row["body"], &row["attachmentBatchId"]), (&json!("look at this"), &json!("batch")));
    assert_eq!((&row["attachments"][0]["id"], &row["attachments"][0]["fileName"], &row["attachments"][0]["status"]), (&one["id"], &json!("one.png"), &json!("ready")));
    stop(&w);
}

/// A waiting message with a picture (an annotation) goes whole, and comes back whole.
#[test]
fn a_queued_message_goes_into_the_turn_with_its_files() {
    for codex in [false, true] {
        let w = if codex { world_of(Arc::new(RealCodex("drops"))) } else { world("line") };
        let file = upload(&w, "one.png");
        let mut own = payload(&w, "p1", "look at this");
        own["attachmentBatchId"] = json!("batch");
        own["attachments"] = json!([{"localId":"l1","id":file["id"],"batchId":"batch","fileName":"one.png","mimeType":"image/png","sizeBytes":1,"kind":"image","previewUrl":null,"status":"ready","error":null}]);
        apply(&w, json!({"kind":"enqueue","priority":"back","payload":own})).unwrap();
        let row = snapshot(&w)["rows"][0]["rowId"].as_str().unwrap().to_owned();
        let scope = QueuedSteerScope { workspace_id: w.manifest["id"].as_str().unwrap(), conversation_id: CONV, row_id: &row };
        let outcome = w.rt.queued_steer(&w.ctx, &scope, "steer", "p1", &w.run, "d1", &NativeSteerChannel { runtime: &w.rt, ctx: &w.ctx }).unwrap();
        if codex {
            assert_eq!((outcome.status.as_str(), outcome.reason.as_deref()), ("refused", Some("steer_row_has_attachments")));
        } else {
            assert_eq!(outcome.status, "delivered", "{:?}", outcome.reason);
            let shown = format!("files:desktop-run-steer:{}:d1:", w.run);
            assert!(w.log.lock().unwrap().iter().any(|line| line.starts_with(&shown)));
            assert_eq!(w.rt.unread_message(&w.run, "d1", UnreadAction::TakeBack), Ok(()));
        }
        let rows = snapshot(&w)["rows"].clone();
        assert_eq!((rows.as_array().unwrap().len(), &rows[0]["payload"]["body"], &rows[0]["payload"]["attachments"][0]["id"]), (1, &json!("look at this"), &file["id"]));
        stop(&w);
    }
}

/// Neither the words nor the file go when the file cannot: the Studio queues them together.
#[test]
fn words_never_go_without_their_file() {
    let w = world("line");
    let gone = json!([{"type":"attachment","batchId":"batch","id":"gone"}]);
    let sent = w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"look","materials":gone})).unwrap();
    assert_eq!((&sent["status"], &sent["receipt"]["refusal"]), (&json!("refused"), &json!("attachments_unavailable")), "{sent}");
    assert_eq!(w.rt.unread_message(&w.run, "m1", UnreadAction::TakeBack), Err("message_not_waiting".into()));
    stop(&w);
    let w = world_of(Arc::new(RealCodex("drops")));
    let file = upload(&w, "one.png");
    let sent = w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"look","materials":[file]})).unwrap();
    assert_eq!((&sent["status"], &sent["receipt"]["refusal"]), (&json!("refused"), &json!("attachments_unsupported")), "{sent}");
    stop(&w);
    assert!(snapshot(&w)["rows"].as_array().unwrap().is_empty(), "Codex never had it");
}

/// Codex has neither: the message stays as sent.
#[test]
fn a_message_codex_took_cannot_be_taken_back_while_it_works() {
    let w = world_of(Arc::new(RealCodex("drops")));
    w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"and also this"})).unwrap();
    assert_eq!(w.rt.unread_message(&w.run, "m1", UnreadAction::TakeBack), Err("message_action_unsupported".into()));
    assert!(snapshot(&w)["rows"].as_array().unwrap().is_empty());
    stop(&w);
}

#[test]
fn a_message_written_after_the_stop_still_goes() {
    let w = world("line");
    w.rt.steer(&w.ctx, &w.run, &json!({"messageId":"m1","message":"first"})).unwrap();
    stop(&w);
    returned(&w);
    apply(&w, json!({"kind":"enqueue","priority":"back","payload":payload(&w, "p2", "second")})).unwrap();
    let now = snapshot(&w);
    assert_eq!(now["dispatchPaused"], false);
    let rows = now["rows"].as_array().unwrap();
    assert_eq!(rows.iter().map(|r| r["payload"]["body"].as_str().unwrap()).collect::<Vec<_>>(), ["first", "second"]);
    claim(&w, &rows[1]).unwrap();
}

#[test]
fn a_queued_message_steered_into_the_turn_comes_back_with_its_own_choices() {
    let w = world("line");
    let mut own = payload(&w, "p1", "look at this file");
    own["mode"] = json!("plan");
    apply(&w, json!({"kind":"enqueue","priority":"back","payload":own})).unwrap();
    apply(&w, json!({"kind":"enqueue","priority":"back","payload":payload(&w, "p2", "behind it")})).unwrap();
    let row = snapshot(&w)["rows"][0]["rowId"].as_str().unwrap().to_owned();
    let workspace = w.manifest["id"].as_str().unwrap();
    let outcome = w.rt.queued_steer(&w.ctx, &QueuedSteerScope { workspace_id: workspace, conversation_id: CONV, row_id: &row }, "steer", "p1", &w.run, "d1",
        &NativeSteerChannel { runtime: &w.rt, ctx: &w.ctx }).unwrap();
    assert_eq!(outcome.status, "delivered", "{:?}", outcome.reason);
    stop(&w);
    support::wait_until(|| snapshot(&w)["rows"].as_array().unwrap().len() == 2);
    let now = snapshot(&w);
    assert_eq!((&now["rows"][0]["payload"]["body"], &now["rows"][0]["payload"]["mode"], &now["rows"][0]["held"]), (&json!("look at this file"), &json!("plan"), &json!(true)));
    assert_ne!(now["rows"][0]["payload"]["id"], "p1", "the old identity already has a delivery receipt");
    assert_eq!(now["rows"][1]["payload"]["body"], "behind it");
    assert_eq!(now["dispatchPaused"], true, "what waited behind still waits, as the Stop left it");
    assert_eq!(claim(&w, &now["rows"][0]).unwrap_err(), "queue_paused");
    assert_eq!(claim(&w, &now["rows"][1]).unwrap_err(), "queue_paused");
}

#[test]
fn stops_at_many_moments_start_nothing_lose_nothing_and_double_nothing() { stops_at_many_moments(|| world("line")); }

#[test]
fn stops_of_codex_at_many_moments_lose_nothing_and_double_nothing() { stops_at_many_moments(|| world_of(Arc::new(RealCodex("drops")))); }

fn stops_at_many_moments(world: impl Fn() -> World) {
    for round in 0..30u64 {
        let w = world();
        let sender = {
            let (rt, ctx, run) = (w.rt.clone(), w.ctx.clone(), w.run.clone());
            std::thread::spawn(move || {
                std::thread::park_timeout(Duration::from_millis(round % 5));
                rt.steer(&ctx, &run, &json!({"messageId":"m1","message":"behind"}))
            })
        };
        std::thread::park_timeout(Duration::from_millis(round * 3 % 11)); // Another moment of the turn each round.
        stop(&w);
        let answer = sender.join().unwrap();
        // Refused: the app keeps it itself. Accepted: it came back.
        let accepted = answer.as_ref().is_ok_and(|a| a["status"] == "accepted");
        if accepted { returned(&w); }
        assert!(!support::within(Duration::from_millis(60), || journal(&w).contains("self-started")), "round {round}");
        assert_eq!(snapshot(&w)["rows"].as_array().unwrap().len(), usize::from(accepted), "round {round}: {answer:?}");
        let log = w.log.lock().unwrap().clone();
        let id = format!("desktop-run-steer:{}:m1", w.run);
        let shown = log.iter().rposition(|l| *l == format!("persist:user:{id}"));
        assert!(!accepted || log.iter().rposition(|l| *l == format!("forget:{id}")) > shown, "round {round}: shown twice {log:?}");
    }
}
