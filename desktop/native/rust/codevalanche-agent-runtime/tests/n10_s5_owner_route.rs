// n10-S5 (mandate "Coordonator nota 10", card S5): the owner's message on the
// authenticated interface route (`POST /api/codevalanche-desktop/agent/runs`).
// While its conversation is busy, including a turn admitted and not yet begun,
// the start is refused before any run exists and answered as a busy queue (the
// composer hands the message to the conversation's durable queue); every run
// this route admits carries the server's owner mark; any other caller keeps
// today's answer. Protocol actors are fixtures, never evidence a model ran.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::{
    http::{
        response::AgentResponse,
        runs::{
            service::RunsService,
            start::{RunStartConversations, StartOwners},
        },
        AgentRequest, RequestLease,
    },
    runtime::hosted_runs::HostedStartError,
    workspace::BodyState,
};
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
const BUSY: &str = "conversation_run_already_running";
const QUEUE_CLAIM_ACTIVE: &str = "codevalanche_desktop_conversation_queue_claim_active";
const OWNER_MARK: &str = "owner_route";

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct Conversations;
impl RunStartConversations for Conversations {
    fn create(&self, _: &AgentContext, _: &str, _: Option<&str>) -> AgentResult<String> {
        Ok("conv_created".into())
    }
}
/// The run host binding the run id admission allocated or was asked for.
struct EchoHost(Arc<Owners>);
impl NativeRunHost for EchoHost {
    fn retained_handoff(
        &self,
        c: &AgentContext,
        a: &dyn RunReservation,
        b: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>> {
        self.0.retained_handoff(c, a, b)
    }
    fn lock_admission(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.0.lock_admission(c, s)
    }
    fn reserve(&self, c: &AgentContext, r: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        let reserved = self.0.reserve(c, r)?;
        let mut binding = reserved.binding();
        binding["runId"] = json!(r.requested_run_id.as_deref().unwrap_or(&r.run_id));
        Ok(Arc::new(Reservation { binding }))
    }
    fn recover(&self, c: &AgentContext, s: &RunScope, b: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        self.0.recover(c, s, b)
    }
}
/// A turn that works until the test lets it end.
static RELEASE: AtomicBool = AtomicBool::new(false);
static SERIAL: Mutex<()> = Mutex::new(());
struct GatedActor;
impl ActorFactory for GatedActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            while !RELEASE.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(2));
            }
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Answer from fixture"}})).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    _base: tempfile::TempDir,
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    workspace_id: String,
    root: String,
}
fn fixture() -> Fixture {
    RELEASE.store(false, Ordering::SeqCst);
    let (temp, mut runtime, _, _, log) = execution_fixture(Arc::new(GatedActor), false);
    let base = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let projects = codevalanche_projects::ProjectsContext {
        storage_root: base.path().join("projects"),
        profile_dir: base.path().join("profile"),
        home_dir: base.path().join("home"),
        tenant_id: "tenant_fixture".into(),
        owner_id: "fixture-user".into(),
        now: "2026-11-14T14:00:00.000Z".into(),
        authorization: None,
    };
    let made = codevalanche_projects::registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"s5"})).unwrap();
    let root = made["workspace"]["rootDir"].as_str().unwrap().to_owned();
    let owners = Arc::new(Owners { log, root: root.clone().into() });
    // Every fixture owner answers for the registered project's folder.
    let services = &mut Arc::get_mut(&mut runtime).unwrap().services;
    services.conversations = owners.clone();
    services.materials = Arc::new(accepted_material::AcceptedMaterialProducer::new(owners.clone()));
    services.quota = Arc::new(quota::QuotaService::new(owners.clone()));
    services.ai = owners.clone();
    services.queue = owners.clone();
    services.plans = owners.clone();
    services.effects = owners.clone();
    services.artifacts = owners.clone();
    services.host = Arc::new(EchoHost(owners));
    Fixture {
        _temp: temp,
        _base: base,
        runtime,
        ctx: AgentContext { projects, request_id: "fixture".into(), now: "2026-11-14T14:00:00.000Z".into() },
        workspace_id: made["workspace"]["id"].as_str().unwrap().to_owned(),
        root,
    }
}
impl Fixture {
    fn service(&self) -> RunsService {
        RunsService::new(self.runtime.clone()).with_start(Arc::new(StartOwners {
            conversations: Some(Arc::new(Conversations)),
            queue_binding: None,
            queue_owner: None,
        }))
    }
    /// The owner's composer start, as the interface sends it.
    fn owner_start(&self, request_id: &str, conversation: &str, prompt: &str) -> (u16, Value) {
        let body = json!({"id":request_id,"admissionKey":format!("key_{request_id}"),"acceptedPrompt":prompt,"goal":prompt,
            "workspace":{"id":self.workspace_id,"rootRef":format!("local:{}",self.root),"conversationId":conversation},
            "engine":{"selectedModelId":"codex:gpt-5.6-sol","source":"manual"}});
        let response: AgentResponse = self
            .service()
            .dispatch(
                &self.ctx,
                &AgentRequest {
                    method: "POST".into(),
                    path: RUNS.into(),
                    query: Default::default(),
                    query_pairs: vec![],
                    headers: Default::default(),
                    body: BodyState::Json(body),
                    cancelled: Arc::new(AtomicBool::new(false)),
                },
                &Lease,
            )
            .expect("the start route answers natively");
        (response.status, serde_json::from_slice(&response.body).unwrap())
    }
    /// A start from inside the app that is not the owner's route (Missions,
    /// a coordinator wake, an automation): the hosted path.
    fn hosted(&self, id: &str, conversation: &str, extra: Value, idle_only: bool) -> Result<String, HostedStartError> {
        let mut start = json!({"action":"start_run","admissionKey":format!("hosted-{id}"),"serverRunId":format!("run_hosted_{id}"),
            "workspace":{"id":self.workspace_id,"rootRef":format!("local:{}",self.root),"conversationId":conversation},
            "goal":"Coordinator work","acceptedPrompt":"Coordinator work"});
        for (key, value) in extra.as_object().unwrap() {
            start[key] = value.clone();
        }
        let tool = json!({"toolCallId":format!("tool_{id}"),"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Coordinator work",
            "modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}});
        if idle_only {
            self.runtime.start_hosted_run_if_idle(&self.ctx, &start, &tool)
        } else {
            self.runtime.start_hosted_run(&self.ctx, &start, &tool)
        }
    }
    fn runs(&self) -> usize {
        self.runtime.store.list_runs_for_wire().unwrap().len()
    }
    fn started(&self, run: &str) -> Value {
        self.runtime.store.read_run(run).unwrap()[0].clone()
    }
    fn wait_running(&self, run: &str, running: bool) {
        let until = Instant::now() + Duration::from_secs(10);
        while self.runtime.execution_status(&self.ctx, run).unwrap().running != running {
            assert!(Instant::now() < until, "the fixture turn must reach running={running}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
fn busy_queue(answer: &(u16, Value)) -> bool {
    answer.0 == 409 && answer.1["error"] == QUEUE_CLAIM_ACTIVE && answer.1["reason"] == BUSY
}

#[test]
fn n10_s5_01_owner_message_during_run_is_queued() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture();
    // A coordinator turn is working in the conversation.
    let working = f.hosted("01", "conv_s5", json!({}), false).unwrap();
    f.wait_running(&working, true);
    let words = "Te rog schimbă titlul. ".repeat(400);
    let before = f.runs();
    let answer = f.owner_start("req_s5_01a", "conv_s5", &words);
    assert!(busy_queue(&answer), "pus la rând, not an error and not a Blocked run: {answer:?}");
    assert_eq!(f.runs(), before, "nothing was started for the queued message");
    // The turn ends; the same message (the queue's start) is now admitted,
    // whole, and the run carries the owner's mark set by the server.
    RELEASE.store(true, Ordering::SeqCst);
    f.wait_running(&working, false);
    let (status, started) = f.owner_start("req_s5_01b", "conv_s5", &words);
    assert_eq!(status, 200, "{started}");
    let run = started["runId"].as_str().unwrap();
    let first = f.started(run);
    assert_eq!(first["payload"]["admittedVia"], OWNER_MARK, "run.started of {run}");
    assert_eq!(f.runtime.state(&f.ctx, run).unwrap().try_value().unwrap()["goal"], json!(words), "the text is whole");
}

#[test]
fn n10_s5_04_wake_yields_to_owner_message() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture();
    // The owner's message was admitted and its turn is still being prepared.
    let (status, owner) = f.owner_start("req_s5_04", "conv_s5", "Owner first");
    assert_eq!(status, 200, "{owner}");
    let before = f.runs();
    // A coordinator wake for the same conversation yields to it.
    let wake = f.hosted("04", "conv_s5", json!({}), true);
    assert!(matches!(wake, Err(HostedStartError::Start(ref e)) if e.code == BUSY), "the wake waits: {wake:?}");
    assert_eq!(f.runs(), before, "the wake started nothing; the owner's message goes first");
    assert_eq!(f.runtime.state(&f.ctx, owner["runId"].as_str().unwrap()).unwrap().try_value().unwrap()["status"], "running");
}

#[test]
fn n10_s5_05_non_owner_caller_still_refused() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture();
    // A start that is not the owner's route cannot claim the owner's mark,
    // even by writing it into its request.
    let forged = f.hosted("05a", "conv_s5", json!({"admittedVia":OWNER_MARK,"origin":"owner"}), false).unwrap();
    assert!(f.started(&forged)["payload"].get("admittedVia").is_none(), "{}", f.started(&forged));
    f.wait_running(&forged, true);
    // While that turn works, another non-owner start keeps today's answer.
    let refused = f.hosted("05b", "conv_s5", json!({}), false);
    assert!(matches!(refused, Err(HostedStartError::Start(ref e)) if e.code == BUSY), "{refused:?}");
    RELEASE.store(true, Ordering::SeqCst);
    f.wait_running(&forged, false);
    // Only the owner's route marks the runs it admits.
    let (status, owner) = f.owner_start("req_s5_05", "conv_other", "Owner words");
    assert_eq!(status, 200, "{owner}");
    assert_eq!(f.started(owner["runId"].as_str().unwrap())["payload"]["admittedVia"], OWNER_MARK);
}

#[test]
fn n10_s5_08_preparing_turn_counts_as_running() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture();
    // A turn admitted for this conversation, not yet begun (no input, no run).
    let (status, first) = f.owner_start("req_s5_08a", "conv_s5", "First message");
    assert_eq!(status, 200, "{first}");
    let first_run = first["runId"].as_str().unwrap().to_owned();
    assert!(!f.runtime.execution_status(&f.ctx, &first_run).unwrap().running, "still being prepared");
    let before = f.runs();
    let answer = f.owner_start("req_s5_08b", "conv_s5", "Second message");
    assert!(busy_queue(&answer), "pus la rând, not a second run beside the one being prepared: {answer:?}");
    assert_eq!(f.runs(), before);
    // Another conversation is not held by it.
    let (status, other) = f.owner_start("req_s5_08c", "conv_other", "Elsewhere");
    assert_eq!(status, 200, "{other}");
}

// n10-NATIV T6 (Maintainer, 15 Nov 2026: with Steer, a message sent while the agent works reaches it in
// the same turn): the busy answer names the run holding the conversation, so the composer can hand
// the message to THAT run as a steer instead of the next turn. Executing or still being prepared.
#[test]
fn n10_nativ_t6_busy_answer_names_the_run_holding_the_conversation() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture();
    // Being prepared (S5.8): admitted, not begun.
    let (status, first) = f.owner_start("req_t6_a", "conv_t6", "First message");
    assert_eq!(status, 200, "{first}");
    let first_run = first["runId"].as_str().unwrap().to_owned();
    let answer = f.owner_start("req_t6_b", "conv_t6", "Second message");
    assert!(busy_queue(&answer), "{answer:?}");
    assert_eq!(answer.1["holdingRunId"], json!(first_run), "the run being prepared is named: {answer:?}");
    assert!(answer.1.get("runId").is_none(), "no run was made by this start: {answer:?}");
    // Executing: a turn working in another conversation.
    let working = f.hosted("t6", "conv_t6_working", json!({}), false).unwrap();
    f.wait_running(&working, true);
    let answer = f.owner_start("req_t6_c", "conv_t6_working", "While it works");
    assert!(busy_queue(&answer), "{answer:?}");
    assert_eq!(answer.1["holdingRunId"], json!(working), "the working run is named: {answer:?}");
    assert!(answer.1.get("runId").is_none(), "no run was made by this start: {answer:?}");
    RELEASE.store(true, Ordering::SeqCst);
    f.wait_running(&working, false);
}

// n10-NATIV T6b (RV1 N5): the other busy refusals name the holding run too -- a coordinator wake
// that yields to the owner's turn (idle-only), and a non-owner start while a turn works. Without it,
// whoever relays that refusal cannot hand a Steer message to the run and it waits for the next turn.
#[test]
fn n10_nativ_t6b_every_busy_refusal_names_the_run_holding_the_conversation() {
    let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let f = fixture();
    let holding = |result: &Result<String, HostedStartError>| match result {
        Err(HostedStartError::Start(e)) if e.code == BUSY => e.details.as_ref().map(|d| d["runId"].clone()),
        other => panic!("not a busy refusal: {other:?}"),
    };
    // Idle-only (a coordinator wake) while the owner's turn is being prepared.
    let (status, owner) = f.owner_start("req_t6b_a", "conv_t6b", "Owner first");
    assert_eq!(status, 200, "{owner}");
    let wake = f.hosted("t6b_wake", "conv_t6b", json!({}), true);
    assert_eq!(holding(&wake), Some(owner["runId"].clone()), "{wake:?}");
    // A non-owner start while a turn works.
    let working = f.hosted("t6b_work", "conv_t6b_working", json!({}), false).unwrap();
    f.wait_running(&working, true);
    let refused = f.hosted("t6b_second", "conv_t6b_working", json!({}), false);
    assert_eq!(holding(&refused), Some(json!(working)), "{refused:?}");
    RELEASE.store(true, Ordering::SeqCst);
    f.wait_running(&working, false);
}
