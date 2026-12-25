// POST /prompt-queue/tick: the native background wakeup of the durable prompt
// queue (`workspace::queue_tick`), against the native queue authority with
// stand-in ports for the run transport and the FN-4 conversation listing.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    workspace::{
        self,
        ports::{ClaimRecoveryEvidence, DraftConversationOwner, DraftConversationRequest, QueueAdmissionGuard, QueueRunOwner, QueueRunStatus, Scope},
        queue_tick::{self, QueueTickPorts},
        BodyState,
    },
};
use codevalanche_projects::{ProjectsContext, ProjectsResult};
use std::{
    collections::HashMap,
    sync::{atomic::{AtomicBool, AtomicUsize, Ordering}, mpsc},
};

const PATH: &str = "/api/codevalanche-desktop/prompt-queue/tick";
const WAKE: &str = "123e4567-e89b-12d3-a456-426614174000";
/// The wakeup cell and the cursors are process-wide, as in Node.
static SERIAL: Mutex<()> = Mutex::new(());

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct QueueGuard;
impl QueueAdmissionGuard for QueueGuard {}
#[derive(Default)]
struct Owner {
    statuses: Mutex<HashMap<String, QueueRunStatus>>,
    occupied: AtomicBool,
    occupancy_asks: AtomicUsize,
    wakes: AtomicUsize,
    /// F04: the project is paused or its owner stopped this agent; and that such a hold ended.
    held: AtomicBool,
    hold_ended: AtomicBool,
}
impl QueueRunOwner for Owner {
    fn admission_guard<'a>(&'a self, _: &Scope<'_>) -> ProjectsResult<Box<dyn QueueAdmissionGuard + 'a>> {
        Ok(Box::new(QueueGuard))
    }
    fn occupied(&self, _: &Scope<'_>) -> ProjectsResult<bool> {
        self.occupancy_asks.fetch_add(1, Ordering::SeqCst);
        Ok(self.occupied.load(Ordering::SeqCst))
    }
    fn run_status(&self, _: &Scope<'_>, id: &str, _: &str) -> ProjectsResult<QueueRunStatus> {
        Ok(*self.statuses.lock().unwrap().get(id).unwrap_or(&QueueRunStatus::Unknown))
    }
    fn recovery_evidence(&self, _: &Scope<'_>, _: &Value) -> ProjectsResult<ClaimRecoveryEvidence> {
        Ok(ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(true)
    }
    fn wake(&self, _: &Scope<'_>) {
        self.wakes.fetch_add(1, Ordering::SeqCst);
    }
    fn current_wake_template(&self, _: &Scope<'_>, saved: &Value) -> Option<Value> {
        Some(saved.clone())
    }
    fn holds_automatic(&self, _: &Scope<'_>) -> bool {
        self.held.load(Ordering::SeqCst)
    }
    fn take_ended_hold(&self, _: &Scope<'_>) -> bool {
        self.hold_ended.swap(false, Ordering::SeqCst)
    }
}
struct Drafts;
impl DraftConversationOwner for Drafts {
    fn create(&self, _: &ProjectsContext, _: &Value, _: &DraftConversationRequest) -> ProjectsResult<String> {
        Ok("conv-from-draft".into())
    }
}
struct Ports {
    owner: Arc<Owner>,
    conversations: Mutex<Vec<String>>,
    calls: Mutex<Vec<(String, Value)>>,
    /// `run` waits here after asking for execution, until the test opens it.
    gate: (Mutex<bool>, std::sync::Condvar),
    next_run: AtomicUsize,
}
impl Ports {
    fn new(conversations: &[&str]) -> Arc<Self> {
        Arc::new(Self {
            owner: Arc::default(),
            conversations: Mutex::new(conversations.iter().map(|s| s.to_string()).collect()),
            calls: Mutex::default(),
            gate: Default::default(),
            next_run: AtomicUsize::new(1),
        })
    }
    fn set_gate(&self, open: bool) {
        *self.gate.0.lock().unwrap() = open;
        self.gate.1.notify_all();
    }
    fn calls(&self, kind: &str) -> Vec<Value> {
        self.calls.lock().unwrap().iter().filter(|(k, _)| k == kind).map(|(_, v)| v.clone()).collect()
    }
}
impl QueueTickPorts for Ports {
    fn queue_owner(&self) -> Arc<dyn QueueRunOwner> {
        self.owner.clone()
    }
    fn conversations(&self, _: &ProjectsContext, _: &Value) -> ProjectsResult<Vec<String>> {
        Ok(self.conversations.lock().unwrap().clone())
    }
    fn drafts(&self) -> Arc<dyn DraftConversationOwner> {
        Arc::new(Drafts)
    }
    fn run_worker_active(&self, _: &str) -> bool {
        false
    }
    fn start(&self, _: &ProjectsContext, input: &Value) -> Option<String> {
        self.calls.lock().unwrap().push(("start".into(), input.clone()));
        Some(format!("run_{}", self.next_run.fetch_add(1, Ordering::SeqCst)))
    }
    fn input(&self, _: &ProjectsContext, run_id: &str, input: &Value) -> bool {
        self.calls.lock().unwrap().push(("input".into(), json!({"runId":run_id,"input":input})));
        true
    }
    fn run(&self, _: &ProjectsContext, run_id: &str, requested: &dyn Fn()) -> bool {
        self.calls.lock().unwrap().push(("run".into(), json!(run_id)));
        requested();
        let mut open = self.gate.0.lock().unwrap();
        while !*open {
            open = self.gate.1.wait(open).unwrap();
        }
        true
    }
    fn clock(&self) -> queue_tick::Clock {
        Arc::new(|| "2026-10-29T00:00:00.000Z".to_owned())
    }
}

struct World {
    _temp: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    manifest: Value,
}
fn world(owner: &str) -> World {
    let (temp, rt, mut ctx, _, _) = execution_fixture(Arc::new(CompletedActor), false);
    ctx.projects.owner_id = owner.into();
    ctx.projects.now = "2026-10-29T00:00:00.000Z".into();
    std::fs::create_dir_all(&ctx.projects.home_dir).unwrap();
    let manifest = codevalanche_projects::registry::handle(&ctx.projects, "POST", None, &Default::default(), &json!({"name":"Queue tick"}))
        .unwrap()["workspace"]
        .clone();
    World { _temp: temp, rt, ctx, manifest }
}
fn payload(id: &str, conversation: &str, driver: &str) -> Value {
    json!({"id":id,"conversationId":conversation,"body":format!("prompt {id}"),"createdAt":"2026-10-29T00:00:00.000Z","attachments":[],
        "modelId":"opaque/model","reasoningEffort":null,"mode":"write",
        "modelChoice":{"connectionId":"conn","driverId":driver,"modelId":"opaque/model","harnessId":"gemini-cli"}})
}
fn apply(w: &World, ports: &Ports, conversation: &str, mut intent: Value) -> Value {
    let before = workspace::queue::read(&w.ctx.projects, &w.manifest, conversation).unwrap();
    intent["conversationId"] = json!(conversation);
    intent["expectedGeneration"] = before["queueGeneration"].clone();
    intent["expectedSequence"] = before["sequence"].clone();
    workspace::queue::apply(&w.ctx.projects, &w.manifest, conversation, &intent, ports.owner.as_ref()).unwrap()
}
fn apply_as(w: &World, ports: &Ports, conversation: &str, mut intent: Value, actor: &str) -> Value {
    let before = workspace::queue::read(&w.ctx.projects, &w.manifest, conversation).unwrap();
    intent["conversationId"] = json!(conversation);
    intent["expectedGeneration"] = before["queueGeneration"].clone();
    intent["expectedSequence"] = before["sequence"].clone();
    workspace::queue::apply_as(&w.ctx.projects, &w.manifest, conversation, &intent, ports.owner.as_ref(), actor).unwrap()
}
fn enqueue(w: &World, ports: &Ports, conversation: &str, id: &str, driver: &str) -> String {
    let out = apply(w, ports, conversation, json!({"kind":"enqueue","idempotencyKey":format!("enqueue-{id}"),"priority":"back","payload":payload(id, conversation, driver)}));
    out["snapshot"]["rows"].as_array().unwrap().iter().find(|r| r["payload"]["id"] == id).unwrap()["rowId"].as_str().unwrap().to_owned()
}
fn snapshot(w: &World, conversation: &str) -> Value {
    workspace::queue::read(&w.ctx.projects, &w.manifest, conversation).unwrap()
}
fn request(method: &str, headers: &[(&str, &str)], body: BodyState) -> AgentRequest {
    AgentRequest {
        method: method.into(),
        path: PATH.into(),
        query: Default::default(),
        query_pairs: vec![],
        headers: headers.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}
fn wake(w: &World, ports: &Arc<Ports>) -> (u16, Value) {
    let service = RunsService::new(w.rt.clone()).with_queue_tick(ports.clone());
    let response = service
        .dispatch(&w.ctx, &request("POST", &[("cookie", "session=1")], BodyState::Json(json!({"wakeId":WAKE}))), &Lease)
        .expect("the tick is mounted");
    assert_eq!(response.headers.get("cache-control").map(String::as_str), Some("no-store"));
    (response.status, serde_json::from_slice(&response.body).unwrap())
}
/// One wakeup whose runs are held until it has answered, then let end.
fn wake_through(w: &World, ports: &Arc<Ports>) -> (u16, Value) {
    ports.set_gate(false);
    let answer = wake(w, ports);
    ports.set_gate(true);
    queue_tick::await_settle_wake();
    answer
}
fn counts(inspected: u64, dispatched: u64, idle: u64, refused: u64, unknown: u64, executing: u64) -> Value {
    json!({"ok":true,"wakeId":WAKE,"inspected":inspected,"dispatched":dispatched,"idle":idle,"refused":refused,"unknown":unknown,"executing":executing})
}

#[test]
fn the_route_is_mounted_only_with_ports_and_refuses_browser_or_malformed_wakeups() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-edge");
    let ports = Ports::new(&[]);
    let ok = BodyState::Json(json!({"wakeId":WAKE}));
    assert!(RunsService::new(w.rt.clone()).dispatch(&w.ctx, &request("POST", &[("cookie", "s=1")], ok), &Lease).is_none());
    assert!(RunsService::new(w.rt.clone()).sidecar_environment().is_empty(), "Node keeps the wakeup");
    let service = RunsService::new(w.rt.clone()).with_queue_tick(ports.clone());
    assert_eq!(
        service.sidecar_environment(),
        std::collections::BTreeMap::from([("CODEVALANCHE_DESKTOP_NATIVE_PROMPT_QUEUE_TICK_READY".to_owned(), "1".to_owned())])
    );
    let send = |method: &str, headers: &[(&str, &str)], body: Value| {
        let response = service.dispatch(&w.ctx, &request(method, headers, BodyState::Json(body)), &Lease).unwrap();
        let body: Value = if response.body.is_empty() { Value::Null } else { serde_json::from_slice(&response.body).unwrap() };
        (response.status, body, response.headers)
    };
    let (status, _, headers) = send("OPTIONS", &[], json!({}));
    assert_eq!(status, 204);
    assert!(headers["allow"].contains("POST"));
    assert_eq!(send("GET", &[("cookie", "s=1")], json!({})).0, 405);
    let session = json!({"ok":false,"reason":"native_current_session_required"});
    for headers in [&[][..], &[("cookie", "")][..], &[("cookie", "s=1"), ("origin", "https://x")][..], &[("cookie", "s=1"), ("referer", "https://x/")][..]] {
        assert_eq!(send("POST", headers, json!({"wakeId":WAKE})).0, 403);
        assert_eq!(send("POST", headers, json!({"wakeId":WAKE})).1, session);
    }
    let invalid = json!({"ok":false,"reason":"invalid_queue_wake"});
    for body in [json!({}), json!({"wakeId":WAKE,"x":1}), json!({"wakeId":7}), json!([WAKE]), json!({"wakeId":"123e4567-e89b-02d3-a456-426614174000"})] {
        let (status, reply, headers) = send("POST", &[("cookie", "s=1")], body);
        assert_eq!((status, reply), (400, invalid.clone()));
        assert_eq!(headers["cache-control"], "no-store");
    }
    let response = service.dispatch(&w.ctx, &request("POST", &[("cookie", "s=1")], BodyState::Malformed), &Lease).unwrap();
    assert_eq!(response.status, 400);
    // Zod 4's uuid, probed against the retained schema.
    for (id, accepted) in [
        ("123e4567-e89b-12d3-a456-426614174000", true),
        ("123E4567-E89B-12D3-A456-426614174000", true),
        ("123e4567-e89b-02d3-a456-426614174000", false),
        ("123e4567-e89b-12d3-c456-426614174000", false),
        ("00000000-0000-0000-0000-000000000000", true),
        ("ffffffff-ffff-ffff-ffff-ffffffffffff", true),
        ("FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF", false),
        ("123e4567-e89b-92d3-a456-426614174000", false),
    ] {
        assert_eq!(codevalanche_agent_runtime::http::runs::prompt_queue_tick::zod_uuid(id), accepted, "{id}");
    }
    // Nothing queued anywhere: the recovery scan reads no queue and answers zeros.
    assert_eq!(wake(&w, &ports), (200, counts(0, 0, 0, 0, 0, 0)));
}

#[test]
fn a_wakeup_claims_the_head_and_answers_before_its_run_ends_then_recovers_the_same_claim() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-dispatch");
    let ports = Ports::new(&["conv-1"]);
    let row = enqueue(&w, &ports, "conv-1", "p1", "gemini");
    ports.set_gate(false);
    // The answer arrives while the run is still held.
    assert_eq!(wake(&w, &ports), (200, counts(1, 0, 0, 0, 0, 1)));
    let claims = snapshot(&w, "conv-1")["claims"].clone();
    let claim = &claims[0];
    assert_eq!(claim["rowId"], row.as_str());
    assert_eq!(claim["delivery"]["claimantId"], "backend-prompt-queue");
    let claim_id = claim["delivery"]["claimId"].as_str().unwrap().to_owned();
    assert!(claim_id.starts_with("background_"));
    let start = &ports.calls("start")[0];
    assert_eq!(start["admissionKey"], claim_id.as_str());
    assert_eq!(start["queueClaim"], json!({"rowId":row,"claimantId":"backend-prompt-queue","claimId":claim_id,"snapshotSha256":claim["snapshotSha256"]}));
    assert_eq!(start["prompt"], "prompt p1");
    assert_eq!(start["selectedModelId"], "opaque/model");
    assert_eq!(start["promptCreatedAt"], "2026-10-29T00:00:00.000Z");
    assert_eq!(start["conversationId"], "conv-1");
    assert_eq!(start["workspaceId"], w.manifest["id"]);
    assert!(start.get("promptWorkspaceRevision").is_none());
    assert_eq!(ports.calls("input")[0]["input"]["runId"], "run_1");
    // The wakeup is still in progress until the run ends.
    ports.set_gate(true);
    queue_tick::await_settle_wake();
    // The start never bound the claim (no run.started reached the queue): the
    // next wakeup recovers the SAME claim instead of claiming the row again.
    assert_eq!(wake_through(&w, &ports), (200, counts(1, 0, 0, 0, 0, 1)));
    let starts = ports.calls("start");
    assert_eq!(starts.len(), 2);
    assert_eq!(starts[1]["admissionKey"], claim_id.as_str());
    assert_eq!(snapshot(&w, "conv-1")["claims"].as_array().unwrap().len(), 1);
}

#[test]
fn an_ended_claim_is_settled_and_a_head_that_cannot_run_pauses_its_queue() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-settle");
    let ports = Ports::new(&["conv-1"]);
    let first = enqueue(&w, &ports, "conv-1", "p1", "gemini");
    // A head no harness can execute (driver and harness disagree).
    enqueue(&w, &ports, "conv-1", "p2", "openai");
    let claimed = apply(&w, &ports, "conv-1", json!({"kind":"claim","idempotencyKey":"c1","claimantId":"studio","claimId":"claim_1","rowId":first}));
    assert_eq!(claimed["snapshot"]["claims"].as_array().unwrap().len(), 1);
    apply(&w, &ports, "conv-1", json!({"kind":"start_claim","idempotencyKey":"s1","claimantId":"studio","claimId":"claim_1","serverRunId":"run_done","serverRunKind":"desktop_agent","rowId":first}));
    ports.owner.statuses.lock().unwrap().insert("run_done".into(), QueueRunStatus::Completed);
    assert_eq!(wake(&w, &ports), (200, counts(1, 0, 0, 1, 0, 0)));
    queue_tick::await_settle_wake();
    let after = snapshot(&w, "conv-1");
    assert!(after["claims"].as_array().unwrap().is_empty(), "{after}");
    assert_eq!(after["rows"].as_array().unwrap().len(), 1);
    assert_eq!(after["dispatchPaused"], true, "a head that can never run stops its queue");
    assert!(ports.calls("start").is_empty());
    // A paused queue is idle for the next wakeup.
    assert_eq!(wake(&w, &ports), (200, counts(1, 0, 1, 0, 0, 0)));
    queue_tick::await_settle_wake();
}

#[test]
fn a_failed_run_claim_is_released_after_the_completion_is_refused() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-failed");
    let ports = Ports::new(&["conv-1"]);
    let first = enqueue(&w, &ports, "conv-1", "p1", "gemini");
    apply(&w, &ports, "conv-1", json!({"kind":"claim","idempotencyKey":"c1","claimantId":"studio","claimId":"claim_1","rowId":first}));
    apply(&w, &ports, "conv-1", json!({"kind":"start_claim","idempotencyKey":"s1","claimantId":"studio","claimId":"claim_1","serverRunId":"run_failed","serverRunKind":"desktop_agent","rowId":first}));
    ports.owner.statuses.lock().unwrap().insert("run_failed".into(), QueueRunStatus::Failed);
    let (status, _) = wake(&w, &ports);
    assert_eq!(status, 200);
    queue_tick::await_settle_wake();
    let after = snapshot(&w, "conv-1");
    assert!(after["claims"].as_array().unwrap().is_empty(), "{after}");
    let receipts = workspace::queue::read(&w.ctx.projects, &w.manifest, "conv-1").unwrap();
    assert!(receipts["claims"].as_array().unwrap().is_empty());
}

#[test]
fn three_conversations_per_wakeup_round_robin_and_a_draft_queue_is_materialized() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-batch");
    let ports = Ports::new(&["c1", "c2", "c3", "c4"]);
    for c in ["c1", "c2", "c3", "c4"] {
        enqueue(&w, &ports, c, &format!("p-{c}"), "gemini");
    }
    let started = |from: usize| ports.calls("start")[from..].iter().map(|s| s["conversationId"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!(wake_through(&w, &ports), (200, counts(3, 0, 0, 0, 0, 3)));
    let mut first = started(0);
    first.sort();
    assert_eq!(first, ["c1", "c2", "c3"]);
    assert_eq!(wake_through(&w, &ports), (200, counts(3, 0, 0, 0, 0, 3)));
    let mut second = started(3);
    second.sort();
    assert_eq!(second, ["c1", "c2", "c4"], "the cursor resumes after c3");
    // A draft queue of this person's pending rows moves to a new conversation,
    // which the same wakeup then dispatches.
    enqueue(&w, &ports, "draft-new", "p-draft", "gemini");
    ports.conversations.lock().unwrap().push("conv-from-draft".into());
    let before = ports.calls("start").len();
    let (status, _) = wake_through(&w, &ports);
    assert_eq!(status, 200);
    assert!(snapshot(&w, "draft-new")["rows"].as_array().unwrap().is_empty());
    let moved = snapshot(&w, "conv-from-draft");
    assert_eq!(moved["rows"].as_array().unwrap().len() + moved["claims"].as_array().unwrap().len(), 1, "{moved}");
    let _ = before;
}

#[test]
fn settlement_wakeups_are_one_in_flight_and_deferred_out_of_a_running_wakeup() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let asks = Arc::new(AtomicUsize::new(0));
    let (release, hold) = mpsc::channel::<()>();
    let hold = Arc::new(Mutex::new(hold));
    let waker: Arc<dyn Fn() + Send + Sync> = {
        let asks = asks.clone();
        let hold = hold.clone();
        Arc::new(move || {
            asks.fetch_add(1, Ordering::SeqCst);
            let _ = hold.lock().unwrap().recv();
        })
    };
    queue_tick::request_settle_wake(Some(waker.clone()));
    queue_tick::request_settle_wake(Some(waker.clone()));
    release.send(()).unwrap();
    queue_tick::await_settle_wake();
    assert_eq!(asks.load(Ordering::SeqCst), 1, "a second ask while one is in flight is dropped");
    queue_tick::set_settle_wake_requester(waker.clone());
    queue_tick::with_wake_in_progress(|| {
        queue_tick::request_settle_wake(Some(waker.clone()));
        queue_tick::request_settle_wake(Some(waker.clone()));
        assert_eq!(asks.load(Ordering::SeqCst), 1, "never re-enter a running wakeup");
        release.send(()).unwrap();
    });
    queue_tick::await_settle_wake();
    assert_eq!(asks.load(Ordering::SeqCst), 2, "the deferred ask fires once at the end");

    // N81: a message sent while the asked wakeup is on its way back from the
    // tick is not in that tick's reading: it gets a wakeup of its own at once,
    // not the shell's beat up to a minute later.
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = asked.clone();
    let again: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
        if counted.fetch_add(1, Ordering::SeqCst) == 0 {
            // The tick this wakeup caused ends, then a message is queued.
            queue_tick::with_wake_in_progress(|| ());
            queue_tick::request_settle_wake(None);
        }
    });
    queue_tick::set_settle_wake_requester(again);
    queue_tick::request_settle_wake(None);
    queue_tick::await_settle_wake();
    assert_eq!(asked.load(Ordering::SeqCst), 2, "the message queued meanwhile has its wakeup, once");
    queue_tick::set_settle_wake_requester(Arc::new(|| ()));
}

#[test]
fn a_foreign_claim_whose_own_run_the_journal_proves_finished_is_completed_as_its_actor() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let (temp, rt, ctx, fixture_run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let w = {
        let mut ctx = ctx;
        ctx.projects.owner_id = "user-foreign".into();
        ctx.projects.now = "2026-10-29T00:00:00.000Z".into();
        std::fs::create_dir_all(&ctx.projects.home_dir).unwrap();
        let manifest = codevalanche_projects::registry::handle(&ctx.projects, "POST", None, &Default::default(), &json!({"name":"Foreign"}))
            .unwrap()["workspace"]
            .clone();
        World { _temp: temp, rt: rt.clone(), ctx, manifest }
    };
    let ports = Ports::new(&["conv-1"]);
    // The other person's session queued, claimed and started the row.
    let other = "other-user";
    let queued = apply_as(&w, &ports, "conv-1", json!({"kind":"enqueue","idempotencyKey":"e1","priority":"back","payload":payload("p1", "conv-1", "gemini")}), other);
    let row_id = queued["snapshot"]["rows"][0]["rowId"].as_str().unwrap().to_owned();
    apply_as(&w, &ports, "conv-1", json!({"kind":"claim","idempotencyKey":"c1","claimantId":"studio","claimId":"claim_f","rowId":row_id}), other);
    apply_as(&w, &ports, "conv-1", json!({"kind":"start_claim","idempotencyKey":"s1","claimantId":"studio","claimId":"claim_f","serverRunId":"run_foreign","serverRunKind":"desktop_agent","rowId":row_id}), other);
    let claim = snapshot(&w, "conv-1")["claims"][0].clone();
    assert_eq!(claim["actor"], "other-user");
    let mut start = rt.store.read_run(&fixture_run).unwrap()[0]["payload"].clone();
    start["actor"]["id"] = json!("other-user");
    start["workspace"]["id"] = w.manifest["id"].clone();
    start["workspace"]["rootRef"] = json!(format!("local:{}", w.manifest["rootDir"].as_str().unwrap()));
    start["workspace"]["conversationId"] = json!("conv-1");
    start["workspace"]["queueClaim"] = json!({"rowId":row_id,"claimantId":"studio","claimId":"claim_f","snapshotSha256":claim["snapshotSha256"]});
    start["workspace"]["queueRequest"] = workspace::queue_dispatch::prepare_claim_recovery(&claim, &start["workspace"]["queueClaim"]).unwrap();
    rt.store.append("run_foreign", "run.started", &start, "2026-10-29T00:00:01.000Z").unwrap();
    // Still running: nothing to settle. Nor is this person's own claim "foreign".
    assert!(!rt.settle_foreign_terminal_queue_claim(&w.ctx.projects, &w.manifest, "conv-1", &claim));
    let mut own = w.ctx.projects.clone();
    own.owner_id = other.into();
    assert!(!rt.settle_foreign_terminal_queue_claim(&own, &w.manifest, "conv-1", &claim));
    rt.store.append("run_foreign", "run.finished", &json!({}), "2026-10-29T00:00:02.000Z").unwrap();
    // A claim that does not match the journal's binding is never settled.
    let mut forged = claim.clone();
    forged["delivery"]["claimId"] = json!("claim_other");
    assert!(!rt.settle_foreign_terminal_queue_claim(&w.ctx.projects, &w.manifest, "conv-1", &forged));
    assert!(rt.settle_foreign_terminal_queue_claim(&w.ctx.projects, &w.manifest, "conv-1", &claim));
    let after = snapshot(&w, "conv-1");
    assert!(after["claims"].as_array().unwrap().is_empty(), "{after}");
    assert!(after["rows"].as_array().unwrap().is_empty(), "a completed claim's row leaves");
}

/// Hands-free voice follow-ups carrying the producer's real instruction
/// fold into one turn. The compatible rows behind the head fold durably,
/// then claims and runs that single row; the first row that does not fit
/// stays queued. A conversation a direct run occupies folds nothing.
#[test]
fn a_wakeup_folds_voice_follow_ups_behind_the_head_into_one_turn() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-fold");
    let ports = Ports::new(&["conv-1"]);
    let mut voice_rows = Vec::new();
    for id in ["p1", "p2"] {
        let mut draft = payload(id, "conv-1", "gemini");
        draft["displayBody"] = draft["body"].clone();
        draft["body"] = json!(workspace::queue_coalesce::build_voice(
            draft["body"].as_str().unwrap()
        ));
        let result = apply(
            &w,
            &ports,
            "conv-1",
            json!({"kind":"enqueue","idempotencyKey":format!("voice-enqueue-{id}"),"priority":"back","payload":draft}),
        );
        voice_rows.push(
            result["snapshot"]["rows"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["rowId"]
                .as_str()
                .unwrap()
                .to_owned(),
        );
    }
    let head = voice_rows[0].clone();
    let absorbed = voice_rows[1].clone();
    let other = enqueue(&w, &ports, "conv-1", "p3", "openai");
    ports.owner.occupied.store(true, Ordering::SeqCst);
    assert_eq!(wake(&w, &ports), (200, counts(1, 0, 0, 1, 0, 0)));
    assert_eq!(
        snapshot(&w, "conv-1")["rows"].as_array().unwrap().len(),
        3,
        "an occupied conversation folds nothing"
    );
    ports.owner.occupied.store(false, Ordering::SeqCst);
    assert_eq!(wake_through(&w, &ports), (200, counts(1, 0, 0, 0, 0, 1)));
    let starts = ports.calls("start");
    assert_eq!(starts.len(), 1);
    let voice_body = workspace::queue_coalesce::build_voice("prompt p1\n\nprompt p2");
    assert_eq!(starts[0]["prompt"], voice_body);
    assert_eq!(starts[0]["displayPrompt"], "prompt p1\n\nprompt p2");
    let after = snapshot(&w, "conv-1");
    let claim = &after["claims"][0];
    assert_eq!(claim["rowId"], head.as_str());
    assert_eq!(claim["payload"]["body"], voice_body);
    assert_eq!(claim["revision"], 3, "folded, then claimed");
    assert_eq!(
        starts[0]["queueClaim"]["snapshotSha256"],
        claim["snapshotSha256"]
    );
    let pending: Vec<&Value> = after["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| &r["rowId"])
        .collect();
    assert_eq!(pending, vec![&json!(other)]);
    assert!(!after.to_string().contains(&absorbed));
}

#[test]
fn ordinary_typed_follow_ups_keep_two_ordered_dispatches_and_queue_identities() {
    let _serial = SERIAL.lock().unwrap_or_else(|error| error.into_inner());
    let world = world("user-typed-fifo");
    let ports = Ports::new(&["conv-1"]);
    let bodies = [
        "Reply exactly T117_QUEUE_FIRST. Do not use tools.",
        "Reply exactly T117_QUEUE_SECOND. Do not use tools.",
    ];
    let mut row_ids = Vec::new();
    for (index, body) in bodies.iter().enumerate() {
        let mut draft = payload(&format!("typed-{index}"), "conv-1", "codex");
        draft["body"] = json!(body);
        draft["modelId"] = json!("codex:gpt-6-sol");
        draft["modelChoice"] = json!({"connectionId":"synthetic-native-connection","driverId":"codex","modelId":"gpt-6-sol","harnessId":"codex"});
        draft["queuePayloadVersion"] = json!(2);
        draft["nativePermission"] = json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}});
        let result = apply(
            &world,
            &ports,
            "conv-1",
            json!({"kind":"enqueue","idempotencyKey":format!("typed-enqueue-{index}"),"priority":"back","payload":draft}),
        );
        row_ids.push(result["snapshot"]["rows"][index]["rowId"].clone());
    }
    // The real queue owner holds both rows while the first direct turn owns
    // the conversation, then permits dispatch once that approval turn ends.
    ports.owner.occupied.store(true, Ordering::SeqCst);
    assert_eq!(wake(&world, &ports).0, 200);
    queue_tick::await_settle_wake();
    assert!(ports.calls("start").is_empty());
    assert_eq!(
        snapshot(&world, "conv-1")["rows"].as_array().unwrap().len(),
        2
    );
    ports.owner.occupied.store(false, Ordering::SeqCst);
    assert_eq!(wake_through(&world, &ports).0, 200);
    let first = snapshot(&world, "conv-1");
    assert_eq!(
        first["claims"][0]["payload"]["body"], bodies[0],
        "the first typed message must own its entire turn"
    );
    assert_eq!(first["claims"][0]["rowId"], row_ids[0]);
    assert_eq!(
        first["claims"][0]["revision"], 2,
        "claiming a typed row must not edit or absorb it"
    );
    assert_eq!(first["rows"][0]["rowId"], row_ids[1]);
    assert_eq!(first["rows"][0]["payload"]["body"], bodies[1]);
    apply(
        &world,
        &ports,
        "conv-1",
        json!({"kind":"start_claim","idempotencyKey":"typed-start-first","claimantId":queue_tick::CLAIMANT_ID,"claimId":first["claims"][0]["delivery"]["claimId"],"rowId":row_ids[0],"serverRunId":"run_1","serverRunKind":"desktop_agent"}),
    );
    ports
        .owner
        .statuses
        .lock()
        .unwrap()
        .insert("run_1".into(), QueueRunStatus::Completed);
    assert_eq!(wake_through(&world, &ports).0, 200);
    let second = snapshot(&world, "conv-1");
    assert_eq!(second["claims"][0]["rowId"], row_ids[1]);
    assert_eq!(second["claims"][0]["payload"]["body"], bodies[1]);
    assert!(second["rows"].as_array().unwrap().is_empty());
    apply(
        &world,
        &ports,
        "conv-1",
        json!({"kind":"start_claim","idempotencyKey":"typed-start-second","claimantId":queue_tick::CLAIMANT_ID,"claimId":second["claims"][0]["delivery"]["claimId"],"rowId":row_ids[1],"serverRunId":"run_2","serverRunKind":"desktop_agent"}),
    );
    ports
        .owner
        .statuses
        .lock()
        .unwrap()
        .insert("run_2".into(), QueueRunStatus::Completed);
    assert_eq!(wake_through(&world, &ports).0, 200);
    let starts = ports.calls("start");
    assert_eq!(
        starts
            .iter()
            .map(|request| request["prompt"].clone())
            .collect::<Vec<_>>(),
        bodies.iter().map(|body| json!(body)).collect::<Vec<_>>()
    );
    assert_eq!(
        starts
            .iter()
            .map(|request| request["displayPrompt"].clone())
            .collect::<Vec<_>>(),
        bodies.iter().map(|body| json!(body)).collect::<Vec<_>>(),
        "canonical user text remains one exact message per run"
    );
    let done = snapshot(&world, "conv-1");
    assert!(done["rows"].as_array().unwrap().is_empty());
    assert!(done["claims"].as_array().unwrap().is_empty());
}

#[test]
fn mixed_voice_and_typed_plans_dispatch_individually_in_their_original_order() {
    let _serial = SERIAL.lock().unwrap_or_else(|error| error.into_inner());
    for (scenario, voice_flags) in [
        vec![false, true],
        vec![true, false],
        vec![true, true, false],
    ]
    .iter()
    .enumerate()
    {
        let world = world(&format!("mixed-user-{scenario}"));
        let ports = Ports::new(&["conv-1"]);
        let mut bodies = Vec::new();
        let mut display_bodies = Vec::new();
        let mut row_ids = Vec::new();
        for (index, voice) in voice_flags.iter().enumerate() {
            let id = format!("mixed-{index}");
            let mut draft = payload(&id, "conv-1", "gemini");
            let shown = format!("mixed message {index}");
            draft["body"] = json!(shown);
            if *voice {
                draft["displayBody"] = json!(shown);
                draft["body"] = json!(workspace::queue_coalesce::build_voice(&shown));
            }
            bodies.push(draft["body"].clone());
            display_bodies.push(json!(shown));
            let out = apply(
                &world,
                &ports,
                "conv-1",
                json!({"kind":"enqueue","idempotencyKey":format!("mixed-enqueue-{index}"),"priority":"back","payload":draft}),
            );
            row_ids.push(out["snapshot"]["rows"][index]["rowId"].clone());
        }
        for (index, expected) in bodies.iter().enumerate() {
            assert_eq!(wake_through(&world, &ports).0, 200);
            let state = snapshot(&world, "conv-1");
            assert_eq!(state["claims"].as_array().unwrap().len(), 1);
            let head = &state["claims"][0];
            assert_eq!(head["rowId"], row_ids[index]);
            assert_eq!(head["payload"]["body"], *expected);
            assert_eq!(
                head["revision"], 2,
                "a mixed plan edits or absorbs no message"
            );
            assert_eq!(
                state["rows"].as_array().unwrap().len(),
                bodies.len() - index - 1
            );
            let run = format!("run_{}", index + 1);
            apply(
                &world,
                &ports,
                "conv-1",
                json!({"kind":"start_claim","idempotencyKey":format!("mixed-start-{index}"),"claimantId":queue_tick::CLAIMANT_ID,"claimId":head["delivery"]["claimId"],"rowId":row_ids[index],"serverRunId":run,"serverRunKind":"desktop_agent"}),
            );
            ports
                .owner
                .statuses
                .lock()
                .unwrap()
                .insert(run, QueueRunStatus::Completed);
        }
        assert_eq!(wake_through(&world, &ports).0, 200);
        let starts = ports.calls("start");
        assert_eq!(
            starts
                .iter()
                .map(|request| request["prompt"].clone())
                .collect::<Vec<_>>(),
            bodies
        );
        assert_eq!(
            starts
                .iter()
                .map(|request| request["displayPrompt"].clone())
                .collect::<Vec<_>>(),
            display_bodies
        );
        let done = snapshot(&world, "conv-1");
        assert!(done["rows"].as_array().unwrap().is_empty());
        assert!(done["claims"].as_array().unwrap().is_empty());
    }
}

#[test]
fn failed_queue_message_can_be_retried_or_skipped_after_reopening() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    for retry_original in [true, false] {
        let w = world(if retry_original { "retry-original" } else { "send-follow-up" });
        let ports = Ports::new(&["conv-1"]);
        let first = enqueue(&w, &ports, "conv-1", "first", "gemini");
        let discard = enqueue(&w, &ports, "conv-1", "discard", "gemini");
        let later = enqueue(&w, &ports, "conv-1", "later", "gemini");
        let selected = enqueue(&w, &ports, "conv-1", "selected", "gemini");
        apply(&w, &ports, "conv-1", json!({"kind":"claim","idempotencyKey":"claim-first","claimantId":"studio","claimId":"first-claim","rowId":first}));
        apply(&w, &ports, "conv-1", json!({"kind":"start_claim","idempotencyKey":"start-first","claimantId":"studio","claimId":"first-claim","serverRunId":"run_failed","serverRunKind":"desktop_agent","rowId":first}));
        ports.owner.statuses.lock().unwrap().insert("run_failed".into(), QueueRunStatus::Failed);
        assert_eq!(wake_through(&w, &ports).0, 200);
        let held = snapshot(&w, "conv-1");
        assert_eq!(held["previousFailure"], json!({"rowId":first,"body":"prompt first"}));
        assert_eq!(held["rows"].as_array().unwrap().len(), 3);
        apply(&w, &ports, "conv-1", json!({"kind":"remove","idempotencyKey":"discard","rowId":discard}));
        let intent = if retry_original {
            json!({"kind":"retry","idempotencyKey":"try-again","rowId":held["previousFailure"]["rowId"]})
        } else {
            json!({"kind":"promote","idempotencyKey":"send-selected","rowId":selected})
        };
        apply(&w, &ports, "conv-1", intent.clone());
        apply(&w, &ports, "conv-1", intent);
        let ready = snapshot(&w, "conv-1");
        assert_eq!(ready["dispatchPaused"], false);
        assert!(ready.get("previousFailure").is_none());
        let expected = if retry_original { "prompt first" } else { "prompt selected" };
        assert_eq!(ready["rows"][0]["payload"]["body"], expected);
        assert_eq!(ready["rows"][1]["rowId"], later);
        assert_ne!(ready["rows"][0]["rowId"], first);
        assert_eq!(ready["rows"].as_array().unwrap().len(), if retry_original { 3 } else { 2 });
        assert_eq!(wake_through(&w, &ports).0, 200);
        let starts = ports.calls("start");
        assert_eq!(starts.len(), 1);
        assert_eq!(starts[0]["prompt"], expected);
    }
}

/// 1.1.70 review #18: messages held after a failed run ("Waiting: an earlier
/// message failed") go after the person's own next turn in that conversation,
/// even when no chat shows it; a Stop pressed meanwhile keeps them.
#[test]
fn n10_r6_held_messages_run_after_the_next_own_turn_unless_stopped() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    for stop in [false, true] {
        let w = world(if stop { "user-held-stop" } else { "user-held" });
        let ports = Ports::new(&["conv-1"]);
        let first = enqueue(&w, &ports, "conv-1", "p1", "gemini");
        enqueue(&w, &ports, "conv-1", "p2", "gemini");
        apply(&w, &ports, "conv-1", json!({"kind":"claim","idempotencyKey":"c1","claimantId":"studio","claimId":"claim_1","rowId":first}));
        apply(&w, &ports, "conv-1", json!({"kind":"start_claim","idempotencyKey":"s1","claimantId":"studio","claimId":"claim_1","serverRunId":"run_failed","serverRunKind":"desktop_agent","rowId":first}));
        ports.owner.statuses.lock().unwrap().insert("run_failed".into(), QueueRunStatus::Failed);
        wake_through(&w, &ports);
        let held = snapshot(&w, "conv-1");
        assert_eq!(held["dispatchPauseReason"], "previous_failed", "{held}");
        // Nothing releases them by itself.
        wake_through(&w, &ports);
        assert!(ports.calls("start").is_empty());
        // The person's own turn starts in the conversation (and ends).
        let ws = w.manifest["id"].as_str().unwrap().to_owned();
        queue_tick::release_held_after(&ws, "conv-1", "run_direct");
        if stop {
            apply(&w, &ports, "conv-1", json!({"kind":"pause","idempotencyKey":"stop-1"}));
        }
        wake_through(&w, &ports);
        let after = snapshot(&w, "conv-1");
        if stop {
            assert_eq!(after["dispatchPauseReason"], "stopped", "{after}");
            assert!(ports.calls("start").is_empty(), "a Stop keeps them");
        } else {
            assert_ne!(after["dispatchPaused"], true, "{after}");
            assert_eq!(ports.calls("start")[0]["prompt"], "prompt p2", "the held message runs next");
        }
    }
}

/// 1.1.70.3 Astra #8: a turn of the person's that ended with nothing held
/// leaves no signal: messages a later failed run holds wait for the next
/// turn (or Retry), they are not released by the old one.
#[test]
fn n10_r8_an_old_turns_signal_never_releases_a_later_failures_messages() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-old-signal");
    let ports = Ports::new(&["conv-1"]);
    let ws = w.manifest["id"].as_str().unwrap().to_owned();
    // The person's own turn starts and ends; nothing is held.
    queue_tick::release_held_after(&ws, "conv-1", "run_direct_old");
    let first = enqueue(&w, &ports, "conv-1", "p1", "gemini");
    enqueue(&w, &ports, "conv-1", "p2", "gemini");
    apply(&w, &ports, "conv-1", json!({"kind":"claim","idempotencyKey":"c1","claimantId":"studio","claimId":"claim_1","rowId":first}));
    apply(&w, &ports, "conv-1", json!({"kind":"start_claim","idempotencyKey":"s1","claimantId":"studio","claimId":"claim_1","serverRunId":"run_b","serverRunKind":"desktop_agent","rowId":first}));
    // A wakeup while nothing is held forgets the ended turn's signal.
    wake_through(&w, &ports);
    // Then the queued run fails: p2 is held.
    ports.owner.statuses.lock().unwrap().insert("run_b".into(), QueueRunStatus::Failed);
    wake_through(&w, &ports);
    let held = snapshot(&w, "conv-1");
    assert_eq!(held["dispatchPauseReason"], "previous_failed", "{held}");
    wake_through(&w, &ports);
    let after = snapshot(&w, "conv-1");
    assert_eq!(after["dispatchPauseReason"], "previous_failed", "still held: {after}");
    assert!(ports.calls("start").is_empty(), "nothing started by the old signal");
}

/// The person's turn ended, but its worker was still closing when the next
/// message in line started. That message failed: the ones behind it wait, with
/// Retry, and are never sent by the signal of the turn before it.
#[test]
fn a_turn_still_closing_never_releases_the_messages_behind_a_failed_one() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-closing-signal");
    let ports = Ports::new(&["conv-1"]);
    ports.set_gate(true);
    let ws = w.manifest["id"].as_str().unwrap().to_owned();
    let status = |run: &str, status| { ports.owner.statuses.lock().unwrap().insert(run.to_owned(), status); };
    queue_tick::release_held_after(&ws, "conv-1", "run_direct");
    status("run_direct", QueueRunStatus::Running);
    let first = enqueue(&w, &ports, "conv-1", "p1", "gemini");
    enqueue(&w, &ports, "conv-1", "p2", "gemini");
    wake_running(&w, &ports);
    let claim = snapshot(&w, "conv-1")["claims"][0].clone();
    assert_eq!((ports.calls("start").len(), &claim["rowId"]), (1, &json!(first)), "the first message starts");
    apply(&w, &ports, "conv-1", json!({"kind":"start_claim","idempotencyKey":"bind","rowId":first,"claimantId":queue_tick::CLAIMANT_ID,
        "claimId":claim["delivery"]["claimId"],"serverRunId":"run_1","serverRunKind":"desktop_agent"}));
    status("run_direct", QueueRunStatus::Completed);
    status("run_1", QueueRunStatus::Failed);
    for _ in 0..3 {
        wake_running(&w, &ports);
    }
    queue_tick::await_settle_wake();
    let held = snapshot(&w, "conv-1");
    assert_eq!(held["dispatchPauseReason"], "previous_failed", "{held}");
    assert_eq!(held["previousFailure"]["body"], "prompt p1", "the failed one keeps its Retry: {held}");
    assert_eq!(ports.calls("start").len(), 1, "the message behind it was not sent");
}

#[test]
fn retry_after_stop_is_not_starved_by_three_parked_conversations() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-stop-retry-batch");
    let ports = Ports::new(&["c1", "c2", "c3", "c4"]);
    for c in ["c1", "c2", "c3", "c4"] {
        let row_id = enqueue(&w, &ports, c, &format!("p-{c}"), "gemini");
        apply(&w, &ports, c, json!({"kind":"pause","idempotencyKey":format!("stop-{c}")}));
        if c == "c4" {
            apply(&w, &ports, c, json!({"kind":"retry","rowId":row_id,"idempotencyKey":"retry-c4"}));
        }
    }
    assert_eq!(snapshot(&w, "c4")["dispatchPaused"], false);
    let response = wake_through(&w, &ports);
    let starts = ports.calls("start");
    assert_eq!(starts.len(), 1, "the only resumed conversation must start on this wake: {response:?}");
    assert_eq!(starts[0]["conversationId"], "c4");
    for c in ["c1", "c2", "c3"] {
        let paused = snapshot(&w, c);
        assert_eq!(paused["dispatchPauseReason"], "stopped");
        assert_eq!(paused["rows"][0]["delivery"]["state"], "pending");
        assert_eq!(paused["claims"], json!([]));
    }
}

#[test]
fn waiting_edit_stops_the_real_wakeup_and_releases_only_the_saved_text() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-edit");
    let ports = Ports::new(&["conv-1"]);
    let head = enqueue(&w, &ports, "conv-1", "first", "gemini");
    let tail = enqueue(&w, &ports, "conv-1", "second", "gemini");
    apply(&w, &ports, "conv-1", json!({"kind":"begin_edit","rowId":head,"expectedRowRevision":1,"idempotencyKey":"hold"}));
    assert_eq!(wake_through(&w, &ports), (200, counts(1, 0, 1, 0, 0, 0)));
    assert!(ports.calls.lock().unwrap().is_empty());
    let before = snapshot(&w, "conv-1");
    assert_eq!(before["rows"][0]["editing"], true);
    assert_eq!(before["rows"][1]["rowId"], tail);
    apply(&w, &ports, "conv-1", json!({"kind":"save_edit","rowId":head,"expectedRowRevision":2,"payload":"edited","idempotencyKey":"save"}));
    assert_eq!(wake_through(&w, &ports).0, 200);
    let after = snapshot(&w, "conv-1");
    assert_eq!(after["claims"][0]["rowId"], head);
    assert_eq!(after["claims"][0]["payload"]["body"], "edited");
    assert_eq!(after["rows"][0]["rowId"], tail);
    let starts = ports.calls("start");
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0]["prompt"], "edited");
    assert_eq!(starts[0]["conversationId"], "conv-1");
}

/// 6 Dec 2026 rule: after Stop the queue never starts by itself. A message that was on its way into
/// the stopped turn comes back to the queue after the Stop: it waits there, in sight, for "Send".
#[test]
fn a_message_that_was_entering_the_stopped_turn_never_starts_by_itself() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-stop-steer");
    let ports = Ports::new(&["conv-1"]);
    let row = enqueue(&w, &ports, "conv-1", "behind", "gemini");
    apply(&w, &ports, "conv-1", json!({"kind":"reserve_steer","rowId":row,"promptId":"behind","steerId":"pqs_1","deliveryId":"d1","runId":"run-1","idempotencyKey":"reserve"}));
    apply(&w, &ports, "conv-1", json!({"kind":"pause","idempotencyKey":"stop"}));
    apply(&w, &ports, "conv-1", json!({"kind":"settle_steer","rowId":row,"steerId":"pqs_1","deliveryId":"d1","resolution":"refused","idempotencyKey":"back"}));
    assert_eq!(wake_through(&w, &ports).0, 200);
    let after = snapshot(&w, "conv-1");
    assert!(ports.calls("start").is_empty(), "nothing starts after Stop: {after}");
    assert_eq!(after["rows"][0]["rowId"], row, "it waits, in sight");
    let next = enqueue(&w, &ports, "conv-1", "written after Stop", "gemini");
    assert_eq!(wake_through(&w, &ports).0, 200);
    assert_eq!(ports.calls("start").iter().map(|c| c["prompt"].clone()).collect::<Vec<_>>(), ["prompt written after Stop"], "{next}");
    ports.calls.lock().unwrap().clear();
    apply(&w, &ports, "conv-1", json!({"kind":"retry","rowId":row,"idempotencyKey":"send"}));
    assert_eq!(wake_through(&w, &ports).0, 200);
    assert_eq!(ports.calls("start").len(), 1, "Send starts it, once");
}

/// An agent's timer (`wake`) or another agent's message, as `peers::turn` queues it.
fn enqueue_automatic(w: &World, ports: &Ports, conversation: &str, id: &str, wake: bool) -> String {
    use codevalanche_agent_runtime::peers::turn::{PEER_ACTOR, WAKE_ACTOR};
    let (key, actor) = if wake { (format!("wake:{id}"), WAKE_ACTOR) } else { (format!("peer-message:{id}"), PEER_ACTOR) };
    let out = apply_as(w, ports, conversation, json!({"kind":"enqueue","idempotencyKey":key,"priority":"back","payload":payload(id, conversation, "gemini")}), actor);
    out["snapshot"]["rows"].as_array().unwrap().iter().find(|r| r["payload"]["id"] == id).unwrap()["rowId"].as_str().unwrap().to_owned()
}
fn started(ports: &Ports) -> Vec<Value> {
    ports.calls("start").iter().map(|start| start["prompt"].clone()).collect()
}

/// F04-D1: a timer or another agent's message already in line when the owner
/// pauses the project (or stops the agent) starts nothing until that ends; the
/// owner's own message behind it goes on, and nothing is lost or spun on.
#[test]
fn f04_held_automatic_rows_wait_and_the_owners_message_behind_them_goes_on() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-f04-hold");
    let ports = Ports::new(&["conv-1"]);
    enqueue_automatic(&w, &ports, "conv-1", "timer", true);
    enqueue_automatic(&w, &ports, "conv-1", "peer", false);
    ports.owner.held.store(true, Ordering::SeqCst);
    let asked = ports.owner.wakes.load(Ordering::SeqCst);
    for _ in 0..3 {
        assert_eq!(wake_through(&w, &ports), (200, counts(1, 0, 1, 0, 0, 0)));
    }
    assert!(started(&ports).is_empty());
    assert_eq!(ports.owner.wakes.load(Ordering::SeqCst), asked, "a held row asks for no wakeup by itself");
    assert_eq!(snapshot(&w, "conv-1")["rows"].as_array().unwrap().len(), 2, "both are kept");

    let own = enqueue(&w, &ports, "conv-1", "mine", "gemini");
    wake_through(&w, &ports);
    assert_eq!(started(&ports), [json!("prompt mine")]);
    let claim = snapshot(&w, "conv-1")["claims"][0]["delivery"]["claimId"].clone();
    let bind = |kind: &str| json!({"kind":kind,"idempotencyKey":format!("{kind}-mine"),"claimantId":queue_tick::CLAIMANT_ID,"claimId":claim,"rowId":own,"serverRunId":"run_mine","serverRunKind":"desktop_agent"});
    apply(&w, &ports, "conv-1", bind("start_claim"));
    ports.owner.statuses.lock().unwrap().insert("run_mine".into(), QueueRunStatus::Completed);
    wake_through(&w, &ports);
    assert_eq!(started(&ports).len(), 1, "still held after the owner's turn");

    ports.owner.held.store(false, Ordering::SeqCst);
    wake_through(&w, &ports);
    assert_eq!(started(&ports), [json!("prompt mine"), json!("prompt timer")], "delivered when the hold ends, in order");
}

/// A client that claims the head itself is refused too, and a row taken just
/// before the hold goes back in line without a run.
#[test]
fn f04_a_hold_that_comes_after_the_claim_starts_no_run() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-f04-claim");
    let ports = Ports::new(&["conv-1"]);
    let row = enqueue_automatic(&w, &ports, "conv-1", "timer", true);
    let refused = |mut intent: Value| {
        let before = snapshot(&w, "conv-1");
        intent["conversationId"] = json!("conv-1");
        intent["expectedGeneration"] = before["queueGeneration"].clone();
        intent["expectedSequence"] = before["sequence"].clone();
        workspace::queue::apply(&w.ctx.projects, &w.manifest, "conv-1", &intent, ports.owner.as_ref()).unwrap_err().message
    };
    ports.owner.held.store(true, Ordering::SeqCst);
    assert_eq!(refused(json!({"kind":"claim","idempotencyKey":"studio-1","claimantId":"studio","claimId":"studio_1","rowId":row})), "head_not_claimable");

    ports.owner.held.store(false, Ordering::SeqCst);
    apply(&w, &ports, "conv-1", json!({"kind":"claim","idempotencyKey":"background_1","claimantId":queue_tick::CLAIMANT_ID,"claimId":"background_1","rowId":row}));
    ports.owner.held.store(true, Ordering::SeqCst);
    assert_eq!(refused(json!({"kind":"start_claim","idempotencyKey":"bind-1","claimantId":queue_tick::CLAIMANT_ID,"claimId":"background_1","rowId":row,"serverRunId":"run_1","serverRunKind":"desktop_agent"})), "queue_paused");
    wake_through(&w, &ports);
    let after = snapshot(&w, "conv-1");
    assert!(started(&ports).is_empty());
    assert_eq!((after["claims"].as_array().unwrap().len(), after["rows"].as_array().unwrap().len()), (0, 1), "{after}");
    ports.owner.held.store(false, Ordering::SeqCst);
    wake_through(&w, &ports);
    assert_eq!(started(&ports), [json!("prompt timer")]);
}

/// Stop pauses the queue when a row waits in it. With only automatic rows left
/// the end of the hold lets them go; with a message of the owner's among them
/// the queue stays theirs to resume, as today.
#[test]
fn f04_the_end_of_a_hold_lifts_a_stop_that_only_held_automatic_rows() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    for with_owners in [false, true] {
        let w = world(if with_owners { "user-f04-stop-own" } else { "user-f04-stop" });
        let ports = Ports::new(&["conv-1"]);
        enqueue_automatic(&w, &ports, "conv-1", "peer", false);
        if with_owners {
            enqueue(&w, &ports, "conv-1", "mine", "gemini");
        }
        apply(&w, &ports, "conv-1", json!({"kind":"pause","idempotencyKey":"stop-1"}));
        wake_through(&w, &ports);
        assert!(started(&ports).is_empty(), "a Stop no hold was seen for keeps everything, as today");
        ports.owner.held.store(true, Ordering::SeqCst);
        wake_through(&w, &ports);
        assert!(started(&ports).is_empty());
        ports.owner.held.store(false, Ordering::SeqCst);
        ports.owner.hold_ended.store(true, Ordering::SeqCst);
        wake_through(&w, &ports);
        if with_owners {
            assert!(started(&ports).is_empty());
            assert_eq!(snapshot(&w, "conv-1")["dispatchPauseReason"], "stopped");
        } else {
            assert_eq!(started(&ports), [json!("prompt peer")]);
        }
    }
}

/// Send next on a waiting row is the owner asking for it: it is theirs from then on.
#[test]
fn f04_send_next_makes_a_held_automatic_row_the_owners() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-f04-promote");
    let ports = Ports::new(&["conv-1"]);
    let row = enqueue_automatic(&w, &ports, "conv-1", "peer", false);
    ports.owner.held.store(true, Ordering::SeqCst);
    assert!(workspace::queue::automatic(&snapshot(&w, "conv-1")["rows"][0]));
    apply(&w, &ports, "conv-1", json!({"kind":"promote","idempotencyKey":"send-next","rowId":row}));
    assert!(!workspace::queue::automatic(&snapshot(&w, "conv-1")["rows"][0]));
    wake_through(&w, &ports);
    assert_eq!(started(&ports), [json!("prompt peer")]);
}

/// Three conversations that only wait do not take the wakeup's three places.
#[test]
fn f04_held_conversations_do_not_starve_the_owners_message_elsewhere() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-f04-batch");
    let ports = Ports::new(&["c1", "c2", "c3", "c4"]);
    for c in ["c1", "c2", "c3"] {
        enqueue_automatic(&w, &ports, c, &format!("timer-{c}"), true);
    }
    enqueue(&w, &ports, "c4", "mine", "gemini");
    ports.owner.held.store(true, Ordering::SeqCst);
    wake_through(&w, &ports);
    assert_eq!(started(&ports), [json!("prompt mine")]);
}

fn automatic_payload(id: &str, conversation: &str) -> Value {
    let mut payload = payload(id, conversation, "anthropic-cli");
    payload.as_object_mut().unwrap().remove("modelId");
    payload["modelChoice"] = json!({"kind":"agent_default","connectionId":"conn","driverId":"anthropic-cli","harnessId":"claude-code"});
    payload["queuePayloadVersion"] = json!(2);
    payload["nativePermission"] = json!({"contractId":"claude-code","value":"plan","native":{"permissionMode":"plan"}});
    payload
}

/// With the model on Automatic a message sent while the agent worked was refused
/// ("Invalid prompt queue intent."). It waits in line and starts, with its file, on
/// the choice it was sent with: no model named anywhere.
#[test]
fn a_message_sent_on_automatic_while_the_agent_works_waits_and_starts_with_its_file() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-automatic-model");
    let ports = Ports::new(&["conv-1"]);
    let mut sent = automatic_payload("automatic", "conv-1");
    sent["attachmentBatchId"] = json!("batch-1");
    sent["attachments"] = json!([{"id":"file-1","localId":"local-1","batchId":"batch-1","fileName":"notes.txt","mimeType":"text/plain","sizeBytes":3,"kind":"document","previewUrl":null,"error":null,"status":"ready"}]);
    assert!(workspace::queue::valid_payload_schema(&sent));
    ports.owner.occupied.store(true, Ordering::SeqCst);
    let out = apply(&w, &ports, "conv-1", json!({"kind":"enqueue","idempotencyKey":"enqueue-automatic","priority":"back","payload":sent}));
    assert_eq!(out["snapshot"]["rows"][0]["payload"]["modelChoice"], sent["modelChoice"]);
    ports.owner.occupied.store(false, Ordering::SeqCst);

    assert_eq!(wake_through(&w, &ports), (200, counts(1, 0, 0, 0, 0, 1)));
    let starts = ports.calls("start");
    assert_eq!(starts.len(), 1);
    assert_eq!(starts[0]["modelChoice"], sent["modelChoice"]);
    assert_eq!(starts[0]["attachmentIds"], json!(["file-1"]));
    for names_a_model in ["selectedModelId", "modelId"] {
        assert!(starts[0].get(names_a_model).is_none(), "{names_a_model}: {}", starts[0]);
    }
    let body = workspace::queue_transport::start_body(&starts[0], "req_1").unwrap();
    assert_eq!(body["engine"], json!({"source":"manual","providerId":"anthropic-cli","engineKind":"remote",
        "costPosture":"provider_billing","privacyPosture":"remote_api","modelChoice":sent["modelChoice"]}));
    let tool = workspace::queue_transport::input_body(&starts[0], "run_1", "req_2").unwrap()["toolInput"].clone();
    assert!(tool.get("selectedModelId").is_none(), "{tool}");
    assert_eq!(tool["modelChoice"], sent["modelChoice"]);
}

/// The first message of a new conversation too, born without a model of its own.
#[test]
fn a_new_conversation_queued_on_automatic_is_born_and_started() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = world("user-automatic-draft");
    let ports = Ports::new(&["conv-from-draft"]);
    apply(&w, &ports, "draft-new", json!({"kind":"enqueue","idempotencyKey":"enqueue-draft","priority":"back","payload":automatic_payload("first", "draft-new")}));
    wake_through(&w, &ports);
    let starts = ports.calls("start");
    assert_eq!(starts.len(), 1, "{:?}", snapshot(&w, "conv-from-draft"));
    assert_eq!(starts[0]["conversationId"], "conv-from-draft");
}

/// Every agent a person can pick may have a message waiting, named model or Automatic.
#[test]
fn a_message_can_wait_for_every_agent_a_person_can_pick() {
    use codevalanche_ai_connections::harness;
    for driver in harness::provider_driver_ids() {
        for agent in harness::selectable_for_driver(driver, None) {
            let mut exact = payload("exact", "conv-1", driver);
            exact["modelChoice"]["harnessId"] = json!(agent);
            assert!(workspace::queue::valid_payload_schema(&exact), "{driver} on {agent}");
            let mut automatic = exact.clone();
            automatic.as_object_mut().unwrap().remove("modelId");
            automatic["modelChoice"] = json!({"kind":"agent_default","connectionId":"conn","driverId":driver,"harnessId":agent});
            assert!(workspace::queue::valid_payload_schema(&automatic), "Automatic: {driver} on {agent}");
            automatic["modelId"] = json!("opaque/model");
            assert!(!workspace::queue::valid_payload_schema(&automatic), "Automatic names no model");
            exact.as_object_mut().unwrap().remove("modelId");
            assert!(!workspace::queue::valid_payload_schema(&exact), "any other choice names its model");
        }
    }
}

// Only this fixture has a native run that stays alive past its HTTP reply.
struct RunningPorts(Arc<Ports>);
impl QueueTickPorts for RunningPorts {
    fn queue_owner(&self) -> Arc<dyn QueueRunOwner> { self.0.queue_owner() }
    fn conversations(&self, ctx: &ProjectsContext, manifest: &Value) -> ProjectsResult<Vec<String>> {
        self.0.conversations(ctx, manifest)
    }
    fn drafts(&self) -> Arc<dyn DraftConversationOwner> { self.0.drafts() }
    fn run_worker_active(&self, run: &str) -> bool {
        matches!(self.0.owner.statuses.lock().unwrap().get(run), Some(QueueRunStatus::Running))
    }
    fn start(&self, ctx: &ProjectsContext, input: &Value) -> Option<String> { self.0.start(ctx, input) }
    fn input(&self, ctx: &ProjectsContext, id: &str, input: &Value) -> bool { self.0.input(ctx, id, input) }
    fn run(&self, ctx: &ProjectsContext, id: &str, requested: &dyn Fn()) -> bool {
        self.0.run(ctx, id, requested)
    }
    fn clock(&self) -> queue_tick::Clock { self.0.clock() }
}

fn wake_running(w: &World, ports: &Arc<Ports>) -> (u16, Value) {
    let service = RunsService::new(w.rt.clone()).with_queue_tick(Arc::new(RunningPorts(ports.clone())));
    let response = service
        .dispatch(&w.ctx, &request("POST", &[("cookie", "session=1")], BodyState::Json(json!({"wakeId":WAKE}))), &Lease)
        .expect("the tick is mounted");
    assert_eq!(response.headers.get("cache-control").map(String::as_str), Some("no-store"));
    (response.status, serde_json::from_slice(&response.body).unwrap())
}

#[test]
fn a_waiting_conversation_wakes_after_dispatch_before_the_turn_finishes() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let w = Arc::new(world("user-handoff"));
    let ports = Ports::new(&["conv-a", "conv-b"]);
    let first = enqueue(&w, &ports, "conv-a", "first", "gemini");
    ports.set_gate(false);
    let initial = wake_running(&w, &ports);

    // Reproduce the binding made by the native run while A is still executing.
    let claim = snapshot(&w, "conv-a")["claims"][0].clone();
    apply(&w, &ports, "conv-a", json!({
        "kind":"start_claim", "idempotencyKey":"bind-first", "rowId":first,
        "claimantId":queue_tick::CLAIMANT_ID, "claimId":claim["delivery"]["claimId"],
        "serverRunId":"run_1", "serverRunKind":"desktop_agent"
    }));
    ports.owner.statuses.lock().unwrap().insert("run_1".into(), QueueRunStatus::Running);
    let second = enqueue(&w, &ports, "conv-b", "second", "gemini");
    let (sent, received) = mpsc::channel();
    let target = w.clone();
    let transport = ports.clone();
    queue_tick::set_settle_wake_requester(Arc::new(move || {
        let _ = sent.send(wake_running(&target, &transport));
    }));
    queue_tick::request_settle_wake(None);

    // No periodic tick. The gate holds both runs even after their HTTP replies.
    let answer = received.recv_timeout(std::time::Duration::from_secs(5));
    let before_release = ports.calls("start");
    let active = queue_tick::wake_work_in_progress();
    ports.set_gate(true);
    queue_tick::await_settle_wake();
    queue_tick::set_settle_wake_requester(Arc::new(|| ()));

    assert_eq!(initial.0, 200);
    assert_eq!(answer.expect("B must start while A is held").0, 200);
    assert_eq!(before_release.len(), 2);
    assert_eq!(before_release[0]["conversationId"], "conv-a");
    assert_eq!(before_release[1]["conversationId"], "conv-b");
    assert_eq!(before_release[1]["queueClaim"]["rowId"], second);
    assert_eq!(ports.calls("run"), vec![json!("run_1"), json!("run_2")]);
    assert!(active >= 2, "both waiting turns still count as work");
    assert_eq!(queue_tick::wake_work_in_progress(), 0);
}
