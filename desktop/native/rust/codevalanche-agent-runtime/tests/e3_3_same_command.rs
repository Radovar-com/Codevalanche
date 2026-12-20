//! Plan Etapa 3 / 3, "the same command on Codex and Claude": one suite, run
//! for both adapters, that keeps the identity of the command, of the agent
//! and of the owner's approval through Send, Stop, a reconnect and a restart.
//!
//! * A lost response, a double click (the same Send twice) and a restart give
//!   at most one execution of the same command.
//! * The same approval has at most one effect (double use, Stop, restart).
//! * A Stop whose native outcome is uncertain stays visible as such: it is
//!   never reported as a confirmed Stop, not even after a restart.
//!
//! The adapters keep their own particularities (Codex `permissions`, Claude
//! `permissionMode`); only the identity rules are shared. No test here sleeps:
//! every wait is on a channel, a stream or a yielding check with a deadline.
#![allow(dead_code)]
mod fixture {
    include!("support/run_runtime.rs");
}

use codevalanche_agent_runtime::{
    actors::{
        controls::control_channel, ActorCompletion, ActorResources, ActorResult, RunningActor,
    },
    http::{
        runs::{
            execution::{ExecutionStream, RunStreamAnswer},
            service::RunsService,
        },
        AgentRequest, RequestLease,
    },
    ports::ModelReservation,
    runtime::{
        cancellation::StopFacts, operations, ActorFactory, ActorPlanOwner, NativeActorPlan,
        NativeRuntime, NativeToolRequest, RunScope, RuntimeServices,
    },
    sse::native::{ObservationIdentity, StreamRead},
    workspace::{self, queue_authority as qa, BodyState},
    AgentContext, AgentResult, JournalConfig, RealClock, RuntimeStore,
};
use codevalanche_missions::{
    approvals::{ActionState, NewApproval},
    MissionsStore,
};
use codevalanche_projects::{registry, ProjectsContext, ProjectsResult};
use serde_json::{json, Value};
use std::{
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc, Arc, Barrier, Mutex,
    },
    time::{Duration, Instant},
};

const WAIT: Duration = Duration::from_secs(10);
const NOW: &str = "2026-11-19T08:00:00.000Z";
const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
const PROMPT: &str = "Inspect the sample.";

/// The two adapters under one suite. Each keeps its own CLI particularities.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Adapter {
    Codex,
    Claude,
}
const ADAPTERS: [Adapter; 2] = [Adapter::Codex, Adapter::Claude];
impl Adapter {
    fn harness(self) -> &'static str {
        match self {
            Adapter::Codex => "codex",
            Adapter::Claude => "claude-code",
        }
    }
    fn driver(self) -> &'static str {
        match self {
            Adapter::Codex => "codex",
            Adapter::Claude => "anthropic-cli",
        }
    }
    fn permission(self) -> Value {
        match self {
            Adapter::Codex => {
                json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}})
            }
            Adapter::Claude => {
                json!({"contractId":"claude-code","value":"default","native":{"permissionMode":"default"}})
            }
        }
    }
    fn choice(self) -> Value {
        json!({"connectionId":"fixture","driverId":self.driver(),"modelId":"fixture-model","harnessId":self.harness()})
    }
    fn other(self) -> Adapter {
        match self {
            Adapter::Codex => Adapter::Claude,
            Adapter::Claude => Adapter::Codex,
        }
    }
}

/// Waits for `ready` without sleeping: the check yields between attempts.
fn wait_until(what: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + WAIT;
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::yield_now();
    }
}

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
impl ObservationIdentity for Lease {
    fn revoked(&self) -> bool {
        false
    }
}

// ---------------------------------------------------------------------------
// Send: one command, one execution.
// ---------------------------------------------------------------------------

/// What the fake adapter received: one entry per launch.
type Launches = Arc<Mutex<Vec<Value>>>;

/// Carries the agent identity the runtime planned into the fake actor.
struct Plan;
impl ActorPlanOwner for Plan {
    fn prepare(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        Ok(NativeActorPlan::Acp(codevalanche_agent_runtime::actors::acp::AcpRun {
            helper: "unused-fixture-helper".into(),
            args: vec![],
            initialize: Value::Null,
            session: Value::Null,
            prompt: json!({
                "runId":request.run_id, "prompt":request.input["prompt"],
                "harnessId":request.input["modelChoice"]["harnessId"],
                "nativePermission":request.input["nativePermission"],
            }),
        }))
    }
    fn observe_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        _: &ActorResult,
    ) -> AgentResult<()> {
        Ok(())
    }
}

/// The fake adapter: records each launch, answers and closes confirmed.
struct CountingActor(Launches);
impl ActorFactory for CountingActor {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        let NativeActorPlan::Acp(plan) = plan else {
            panic!("expected the fixture plan")
        };
        self.0.lock().unwrap().push(plan.prompt.clone());
        let (handle, _inbox) = control_channel(4);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.turn_input_written();
            let run = plan.prompt["runId"].as_str().unwrap_or_default().to_owned();
            resources.sink.turn_input_accepted(&["fixture-session", &run]).unwrap();
            resources
                .sink
                .commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Fixture answer"}}))
                .unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

struct SendBank {
    adapter: Adapter,
    temp: tempfile::TempDir,
    ctx: AgentContext,
    workspace: String,
    conversation: String,
    root: String,
    launches: Launches,
}
impl SendBank {
    fn new(adapter: Adapter) -> Self {
        let sandbox = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
        let temp = tempfile::tempdir_in(sandbox).unwrap();
        let projects = ProjectsContext {
            storage_root: temp.path().join("projects"),
            home_dir: temp.path().join("home"),
            profile_dir: temp.path().join("profile"),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: NOW.into(),
            authorization: None,
        };
        let workspace = registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"E3.3 fixture"})).unwrap();
        let workspace_id = workspace["workspace"]["id"].as_str().unwrap().to_owned();
        let conversation = codevalanche_conversations::conversations::create(
            &codevalanche_conversations::Context::new(projects.clone()),
            &workspace_id,
            &json!({"title":"E3.3 fixture conversation"}),
        )
        .unwrap();
        Self {
            adapter,
            root: workspace["workspace"]["rootDir"].as_str().unwrap().into(),
            ctx: AgentContext { projects, request_id: "fixture".into(), now: NOW.into() },
            temp,
            workspace: workspace_id,
            conversation: conversation["id"].as_str().unwrap().into(),
            launches: Default::default(),
        }
    }

    fn open(&self) -> Arc<NativeRuntime> {
        let store = RuntimeStore::open(JournalConfig {
            root_dir: self.temp.path().join("journal"),
            owner_id: "fixture-user".into(),
            external_key: None,
            created_at: NOW.into(),
        })
        .unwrap();
        let services = fixture::fixture_services(Path::new(&self.root));
        NativeRuntime::new(
            store,
            RuntimeServices {
                plans: Arc::new(Plan),
                actors: Arc::new(CountingActor(self.launches.clone())),
                ..services
            },
            Arc::new(RealClock),
        )
    }

    fn body(&self, key: &str, adapter: Adapter) -> Value {
        let choice = adapter.choice();
        let selected = format!("{}:fixture-model", adapter.harness());
        json!({
            "id":key, "incidentId":key, "admissionKey":key,
            "acceptedPrompt":PROMPT, "goal":PROMPT, "nativePermission":adapter.permission(),
            "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent",
                "toolInput":{"workspaceRoot":self.root,"prompt":PROMPT,"displayPrompt":PROMPT,
                    "nativePermission":adapter.permission(),"selectedModelId":selected,"modelChoice":choice,
                    "submittedAt":NOW}},
            "workspace":{"id":self.workspace,"rootRef":format!("local:{}",self.root),"conversationId":self.conversation},
            "engine":{"selectedModelId":selected,"source":"manual","modelChoice":choice},
        })
    }

    fn try_open_send(&self, runtime: &Arc<NativeRuntime>, body: Value, attempt: &str) -> Result<ExecutionStream, (u16, Value)> {
        let answer = RunsService::new(runtime.clone()).dispatch_send_stream(
            &self.ctx,
            &AgentRequest {
                method: "POST".into(),
                path: RUNS.into(),
                query: Default::default(),
                query_pairs: vec![],
                headers: [
                    ("accept".into(), "text/event-stream".into()),
                    ("content-type".into(), "application/json".into()),
                    ("x-fixture-attempt".into(), attempt.into()),
                ]
                .into_iter()
                .collect(),
                cancelled: Arc::new(AtomicBool::new(false)),
                body: BodyState::Json(body),
            },
            &Lease,
            Arc::new(Lease),
            |_, _, _| {},
        );
        match answer {
            RunStreamAnswer::Stream { stream, .. } => Ok(stream),
            RunStreamAnswer::Refused(response) => Err((
                response.status,
                serde_json::from_slice(&response.body)
                    .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&response.body).into_owned())),
            )),
        }
    }

    fn open_send(&self, runtime: &Arc<NativeRuntime>, key: &str, attempt: &str) -> ExecutionStream {
        self.try_open_send(runtime, self.body(key, self.adapter), attempt)
            .unwrap_or_else(|refused| panic!("{:?} Send {key} ({attempt}) refused: {refused:?}", self.adapter))
    }

    fn send(&self, runtime: &Arc<NativeRuntime>, key: &str, attempt: &str) -> Value {
        receipt(self.open_send(runtime, key, attempt))
    }

    /// At most one execution: exactly the expected run exists, launched once
    /// at the fake adapter, with this adapter's identity, delivered once.
    fn assert_one_execution(&self, runtime: &NativeRuntime, run: &str) {
        await_finished(runtime, &self.ctx, run);
        let runs: Vec<String> = runtime
            .store
            .list_runs_for_wire()
            .unwrap()
            .into_iter()
            .map(|row| serde_json::from_str::<Value>(&row.json_stringify()).unwrap()["runId"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(runs, [run], "{:?}: exactly one durable run for one command", self.adapter);
        let launches = self.launches.lock().unwrap().clone();
        assert_eq!(launches.len(), 1, "{:?}: one launch at the adapter: {launches:?}", self.adapter);
        assert_eq!(launches[0]["runId"], run);
        assert_eq!(launches[0]["harnessId"], self.adapter.harness(), "the agent keeps its identity");
        assert_eq!(launches[0]["nativePermission"], self.adapter.permission());
        let facts = runtime.send_delivery_facts(&self.ctx, run).unwrap();
        assert!(facts.claim_seq.is_some() && facts.claim_seq < facts.delivered_seq);
    }
}

fn receipt(mut stream: ExecutionStream) -> Value {
    let StreamRead::Frame(frame) = stream.recv_timeout(WAIT).unwrap() else {
        panic!("Send has no receipt frame");
    };
    let frame = String::from_utf8(frame).unwrap();
    let (event, data) = frame.split_once('\n').unwrap();
    assert_eq!(event, "event: send_receipt");
    let body: Value = serde_json::from_str(data.strip_prefix("data: ").unwrap()).unwrap();
    assert_eq!(body["ok"], true, "{body}");
    body
}

fn run_id(reply: &Value) -> String {
    reply["runId"].as_str().expect("run id in the Send reply").to_owned()
}

fn await_finished(runtime: &NativeRuntime, ctx: &AgentContext, run: &str) {
    wait_until("the run to finish", || {
        let state = runtime.state(ctx, run).unwrap().try_value().unwrap();
        match state["status"].as_str() {
            Some("finished") => true,
            Some("failed" | "cancelled" | "interrupted") => panic!("run {run} ended as {state}"),
            _ => false,
        }
    });
    wait_until("the execution to settle", || !runtime.execution_status(ctx, run).unwrap().running);
}

/// Drops the runtime and waits until its journal is closed, as a restart does.
fn restart(bank: &SendBank, runtime: Arc<NativeRuntime>) -> Arc<NativeRuntime> {
    let journal = Arc::downgrade(&runtime.store);
    drop(runtime);
    wait_until("the first journal owner to close", || journal.strong_count() == 0);
    bank.open()
}

#[test]
fn e3_3_lost_response_then_retry_is_one_execution() {
    for adapter in ADAPTERS {
        let bank = SendBank::new(adapter);
        let runtime = bank.open();
        // The response is lost after the command was saved.
        drop(bank.open_send(&runtime, "e3-lost", "first"));
        let retry = bank.send(&runtime, "e3-lost", "retry");
        let run = run_id(&retry);
        assert_eq!(retry["receipt"]["admissionKey"], "e3-lost");
        bank.assert_one_execution(&runtime, &run);
    }
}

#[test]
fn e3_3_double_click_is_one_execution() {
    for adapter in ADAPTERS {
        let bank = SendBank::new(adapter);
        let runtime = bank.open();
        let barrier = Barrier::new(2);
        let (a, b) = std::thread::scope(|scope| {
            let click = |attempt| {
                barrier.wait();
                bank.send(&runtime, "e3-double", attempt)
            };
            let first = scope.spawn(move || click("click-a"));
            let second = click("click-b");
            (first.join().unwrap(), second)
        });
        assert_eq!(run_id(&a), run_id(&b), "{adapter:?}: both clicks name the same run");
        bank.assert_one_execution(&runtime, &run_id(&a));
    }
}

#[test]
fn e3_3_restart_then_retry_is_one_execution() {
    for adapter in ADAPTERS {
        let bank = SendBank::new(adapter);
        let runtime = bank.open();
        let stream = bank.open_send(&runtime, "e3-restart", "before-restart");
        let saved = runtime
            .store
            .list_runs_for_wire()
            .unwrap()
            .into_iter()
            .map(|row| serde_json::from_str::<Value>(&row.json_stringify()).unwrap()["runId"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(saved.len(), 1);
        drop(stream);
        await_finished(&runtime, &bank.ctx, &saved[0]);
        let runtime = restart(&bank, runtime);
        let reply = bank.send(&runtime, "e3-restart", "after-restart");
        assert_eq!(run_id(&reply), saved[0], "{adapter:?}: the reconnect names the saved run");
        bank.assert_one_execution(&runtime, &saved[0]);
    }
}

/// The command's identity includes its agent: the same key sent again with
/// the other adapter is never a second execution, and never another agent.
#[test]
fn e3_3_same_key_with_the_other_agent_never_runs_twice() {
    for adapter in ADAPTERS {
        let bank = SendBank::new(adapter);
        let runtime = bank.open();
        let run = run_id(&bank.send(&runtime, "e3-agent", "first"));
        await_finished(&runtime, &bank.ctx, &run);
        let other = bank.try_open_send(&runtime, bank.body("e3-agent", adapter.other()), "other-agent");
        if let Ok(stream) = other {
            let reply = receipt(stream);
            assert_eq!(run_id(&reply), run, "{adapter:?}: a replay can only name the saved run");
        }
        bank.assert_one_execution(&runtime, &run);
    }
}

/// A permission of the other adapter is not this agent's: refused, no run.
#[test]
fn e3_3_send_with_the_other_agents_permission_is_refused() {
    for adapter in ADAPTERS {
        let bank = SendBank::new(adapter);
        let runtime = bank.open();
        let mut body = bank.body("e3-mixed", adapter);
        body["nativePermission"] = adapter.other().permission();
        body["send"]["toolInput"]["nativePermission"] = adapter.other().permission();
        let refused = bank.try_open_send(&runtime, body, "mixed");
        assert!(refused.is_err(), "{adapter:?}: a mixed agent identity must be refused");
        assert!(bank.launches.lock().unwrap().is_empty());
        assert!(runtime.store.list_runs_for_wire().unwrap().is_empty());
    }
}

// ---------------------------------------------------------------------------
// Stop: an uncertain Stop stays visible.
// ---------------------------------------------------------------------------

/// A fake adapter that sees the Stop but cannot confirm its process closed.
struct UnconfirmedActor {
    release: Mutex<Option<mpsc::Receiver<()>>>,
    launches: Arc<AtomicUsize>,
}
impl ActorFactory for UnconfirmedActor {
    fn start(&self, _: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        self.launches.fetch_add(1, Ordering::SeqCst);
        let release = self.release.lock().unwrap().take().expect("one launch");
        let (handle, inbox) = control_channel(4);
        inbox.set_retained(true);
        let (done, completion) = mpsc::channel();
        std::thread::spawn(move || {
            if release.recv_timeout(WAIT).is_err() {
                return;
            }
            assert!(inbox.stop_requested(), "the adapter observes the Stop");
            let _ = done.send(ActorCompletion {
                closure_confirmed: false,
                answered_at_stop: false,
                failure: Some("external_agent_process_tree_termination_failed".into()),
            });
        });
        Ok(RunningActor { handle, completion })
    }
}

struct StopBank {
    temp: tempfile::TempDir,
    ctx: AgentContext,
}
impl StopBank {
    fn new() -> Self {
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
        let ctx = AgentContext {
            projects: ProjectsContext {
                storage_root: temp.path().into(),
                profile_dir: temp.path().into(),
                home_dir: temp.path().into(),
                tenant_id: "tenant_fixture".into(),
                owner_id: "fixture-user".into(),
                now: NOW.into(),
                authorization: None,
            },
            request_id: "request_fixture".into(),
            now: NOW.into(),
        };
        Self { temp, ctx }
    }
    fn open(&self, actors: Arc<dyn ActorFactory>) -> Arc<NativeRuntime> {
        let store = RuntimeStore::open(JournalConfig {
            root_dir: self.temp.path().join("journal"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: NOW.into(),
        })
        .unwrap();
        NativeRuntime::new(store, RuntimeServices { actors, ..fixture::fixture_services(self.temp.path()) }, Arc::new(RealClock))
    }
    fn admit(&self, runtime: &NativeRuntime, adapter: Adapter) -> String {
        let run = runtime
            .admit(&self.ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",self.temp.path().display()),"conversationId":"conversation_fixture"},"goal":PROMPT,"acceptedPrompt":PROMPT}))
            .unwrap()
            .run_id;
        runtime
            .request_tool(&self.ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":PROMPT,"modelChoice":adapter.choice()}}))
            .unwrap();
        run
    }
}

fn stop(runtime: &Arc<NativeRuntime>, ctx: &AgentContext, run: &str) -> Value {
    let response = RunsService::new(runtime.clone())
        .dispatch(
            ctx,
            &AgentRequest {
                method: "POST".into(),
                path: format!("{RUNS}/{run}/cancel"),
                query: Default::default(),
                query_pairs: vec![],
                headers: Default::default(),
                body: BodyState::Json(json!({"reason":"user"})),
                cancelled: Arc::new(AtomicBool::new(false)),
            },
            &Lease,
        )
        .expect("native Stop route");
    assert_eq!(response.status, 200);
    serde_json::from_slice(&response.body).unwrap()
}

fn status(runtime: &NativeRuntime, ctx: &AgentContext, run: &str) -> Value {
    runtime.state(ctx, run).unwrap().try_value().unwrap()["status"].clone()
}

#[test]
fn e3_3_uncertain_stop_stays_visible_and_a_second_stop_does_not_confirm_it() {
    for adapter in ADAPTERS {
        let bank = StopBank::new();
        let (release, gate) = mpsc::channel();
        let launches = Arc::new(AtomicUsize::new(0));
        let runtime = bank.open(Arc::new(UnconfirmedActor { release: Mutex::new(Some(gate)), launches: launches.clone() }));
        let run = bank.admit(&runtime, adapter);
        runtime.execute(&bank.ctx, &run).unwrap();
        wait_until("the actor to attach", || runtime.execution_status(&bank.ctx, &run).unwrap().retained);

        let first = stop(&runtime, &bank.ctx, &run);
        assert_eq!(first["ok"], true, "{first}");
        assert_ne!(first["state"]["status"], "cancelled", "{adapter:?}: not reported stopped before the adapter confirms");
        release.send(()).unwrap();
        wait_until("the execution to settle", || !runtime.execution_status(&bank.ctx, &run).unwrap().running);

        let second = stop(&runtime, &bank.ctx, &run);
        assert_ne!(second["state"]["status"], "cancelled", "{adapter:?}: {second}");
        assert_eq!(status(&runtime, &bank.ctx, &run), "interrupted", "{adapter:?}: the uncertain Stop stays visible");
        let facts = runtime.stop_facts(&bank.ctx, &run).unwrap();
        assert!(facts.requested_seq.is_some());
        assert_eq!(facts.confirmed_seq, None, "{adapter:?}: an unknown closure is never a confirmed Stop");
        assert_eq!(launches.load(Ordering::SeqCst), 1, "{adapter:?}: Stop never relaunches the command");
    }
}

/// The app recorded the Stop while the adapter was live, then closed before
/// the adapter said whether its process ended. The restart must not turn that
/// unknown into "stopped".
#[test]
fn e3_3_uncertain_stop_stays_visible_after_a_restart() {
    for adapter in ADAPTERS {
        let bank = StopBank::new();
        let launches = Arc::new(AtomicUsize::new(0));
        let never = || Arc::new(UnconfirmedActor { release: Mutex::new(None), launches: launches.clone() });
        let runtime = bank.open(never());
        let run = bank.admit(&runtime, adapter);
        let tool = runtime.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
        operations::append_tool(
            &runtime.store,
            &run,
            "tool.started",
            &json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]}),
            NOW,
            tool["operation"]["ownerId"].as_str().unwrap(),
            tool["operation"]["runtimeInstanceId"].as_str().unwrap(),
        )
        .unwrap();
        // What Stop writes while the adapter's outcome is still unknown.
        runtime.store.append(&run, "run.cancel.requested", &json!({"reason":"user"}), NOW).unwrap();
        assert_eq!(runtime.stop_facts(&bank.ctx, &run).unwrap().confirmed_seq, None);

        let journal = Arc::downgrade(&runtime.store);
        drop(runtime);
        wait_until("the journal to close", || journal.strong_count() == 0);
        let runtime = bank.open(never());
        let state = runtime.reconcile(&bank.ctx, &run).unwrap().try_value().unwrap();
        let facts: StopFacts = runtime.stop_facts(&bank.ctx, &run).unwrap();
        assert!(facts.requested_seq.is_some());
        assert_eq!(facts.confirmed_seq, None, "{adapter:?}: the restart cannot confirm an unknown Stop");
        assert_ne!(state["status"], "cancelled", "{adapter:?}: an uncertain Stop is not reported stopped: {state}");
        assert_eq!(state["status"], "interrupted", "{adapter:?}: {state}");
        // A Stop pressed again after the restart still confirms nothing.
        let again = stop(&runtime, &bank.ctx, &run);
        assert_ne!(again["state"]["status"], "cancelled", "{adapter:?}: {again}");
        assert_eq!(runtime.stop_facts(&bank.ctx, &run).unwrap().confirmed_seq, None);
        assert_eq!(launches.load(Ordering::SeqCst), 0, "{adapter:?}: a restart never relaunches the command");
    }
}

// ---------------------------------------------------------------------------
// Approvals: one approval, at most one effect.
// ---------------------------------------------------------------------------

fn missions(dir: &Path) -> MissionsStore {
    let (store, _) = codevalanche_store::Store::open(
        dir.join("missions.db"),
        codevalanche_store::StoreOptions { backup_interval: None, ..Default::default() },
    )
    .unwrap();
    MissionsStore::new(Arc::new(store))
}

fn push_action() -> Value {
    json!({"kind":"git_push","repository":"/work","push_url":"/remote.git","force":false,
        "updates":[{"source":"c1","destination":"refs/heads/main","old":""}]})
}

fn yes(adapter: Adapter, id: &str, run: &str, at: i64) -> NewApproval {
    NewApproval {
        approval_id: id.into(),
        workspace_id: "w1".into(),
        agent_id: format!("agent-{}", adapter.harness()),
        run_id: run.into(),
        harness: adapter.harness().into(),
        kind: "git_push".into(),
        action: push_action(),
        granted_at_ms: at,
        expires_at_ms: at + 600_000,
    }
}

fn effects(store: &MissionsStore) -> usize {
    store.open_external_actions("w1").unwrap().len()
}

#[test]
fn e3_3_double_use_of_one_approval_is_one_effect() {
    for adapter in ADAPTERS {
        let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
        let store = missions(dir.path());
        store.grant_approval(yes(adapter, "ap1", "run1", 1_000)).unwrap();
        // The owner's Yes clicked twice is still one approval.
        assert!(store.grant_approval(yes(adapter, "ap1", "run1", 1_000)).is_err());
        let barrier = Barrier::new(2);
        let used = std::thread::scope(|scope| {
            let consume = || {
                barrier.wait();
                store.consume_approval("run1", &push_action(), "/remote.git", 2_000).unwrap_or(None)
            };
            let a = scope.spawn(consume);
            let b = consume();
            [a.join().unwrap(), b]
        });
        assert_eq!(used.iter().flatten().count(), 1, "{adapter:?}: one approval, one effect: {used:?}");
        assert_eq!(effects(&store), 1);
        // The same action again, before anyone knows whether it went out: refused.
        store.grant_approval(yes(adapter, "ap2", "run1", 2_100)).unwrap();
        let again = store.consume_approval("run1", &push_action(), "/remote.git", 2_200);
        assert_eq!(again.unwrap_err().code, "external_action_outcome_unknown", "{adapter:?}");
        assert_eq!(effects(&store), 1);
    }
}

#[test]
fn e3_3_approval_after_stop_has_no_effect() {
    for adapter in ADAPTERS {
        let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
        let store = missions(dir.path());
        store.grant_approval(yes(adapter, "ap1", "run1", 1_000)).unwrap();
        assert_eq!(store.revoke_run_approvals("run1").unwrap(), 1);
        assert_eq!(store.consume_approval("run1", &push_action(), "/remote.git", 2_000).unwrap(), None, "{adapter:?}");
        assert_eq!(effects(&store), 0);
    }
}

#[test]
fn e3_3_approval_after_restart_is_never_repeated_on_its_own() {
    for adapter in ADAPTERS {
        let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
        let used = {
            let store = missions(dir.path());
            store.grant_approval(yes(adapter, "ap1", "run1", 1_000)).unwrap();
            store.consume_approval("run1", &push_action(), "/remote.git", 2_000).unwrap().expect("the approval is used")
        };
        // Restart: the action that may have left becomes unknown.
        let store = missions(dir.path());
        assert_eq!(store.settle_interrupted_actions().unwrap(), [used.action_id.clone()]);
        assert_eq!(store.external_action(&used.action_id).unwrap().unwrap().state, ActionState::Unknown);
        // The same approval cannot be used again, and a new one does not repeat it.
        assert_eq!(store.consume_approval("run1", &push_action(), "/remote.git", 3_000).unwrap(), None);
        store.grant_approval(yes(adapter, "ap2", "run1", 3_100)).unwrap();
        let repeated = store.consume_approval("run1", &push_action(), "/remote.git", 3_200);
        assert_eq!(repeated.unwrap_err().code, "external_action_outcome_unknown", "{adapter:?}");
        assert_eq!(effects(&store), 1, "{adapter:?}: at most one effect for the approval");
    }
}

// ---------------------------------------------------------------------------
// Queue: a queued command starts at most one run.
// ---------------------------------------------------------------------------

#[derive(Default)]
struct QueueOwner {
    start_valid: AtomicBool,
}
struct Guard;
impl workspace::ports::QueueAdmissionGuard for Guard {}
impl workspace::ports::QueueRunOwner for QueueOwner {
    fn admission_guard<'a>(&'a self, _: &workspace::ports::Scope<'_>) -> ProjectsResult<Box<dyn workspace::ports::QueueAdmissionGuard + 'a>> {
        Ok(Box::new(Guard))
    }
    fn occupied(&self, _: &workspace::ports::Scope<'_>) -> ProjectsResult<bool> {
        Ok(false)
    }
    fn run_status(&self, _: &workspace::ports::Scope<'_>, _: &str, _: &str) -> ProjectsResult<workspace::ports::QueueRunStatus> {
        Ok(workspace::ports::QueueRunStatus::Unknown)
    }
    fn recovery_evidence(&self, _: &workspace::ports::Scope<'_>, _: &Value) -> ProjectsResult<workspace::ports::ClaimRecoveryEvidence> {
        Ok(workspace::ports::ClaimRecoveryEvidence::Unknown)
    }
    fn verify_start_binding(&self, _: &workspace::ports::Scope<'_>, _: &Value, _: &str, _: &str) -> ProjectsResult<bool> {
        Ok(self.start_valid.load(Ordering::SeqCst))
    }
    fn wake(&self, _: &workspace::ports::Scope<'_>) {}
}

fn queue_request(adapter: Adapter) -> Value {
    json!({"prompt":PROMPT,"displayPrompt":PROMPT,"submittedAt":NOW,"modelId":"fixture-model",
        "modelChoice":adapter.choice(),"mode":"write","attachmentIds":[],
        "queuePayloadVersion":2,"nativePermission":adapter.permission()})
}

#[test]
fn e3_3_queued_command_binds_one_run_for_its_own_agent() {
    for adapter in ADAPTERS {
        let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
        let c = ProjectsContext {
            storage_root: temp.path().join("projects"),
            profile_dir: temp.path().join("profile"),
            home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: NOW.into(),
            authorization: None,
        };
        std::fs::create_dir_all(&c.home_dir).unwrap();
        let m = registry::handle(&c, "POST", None, &Default::default(), &json!({"name":"E3.3 queue"})).unwrap()["workspace"].clone();
        let owner = QueueOwner::default();
        let payload = json!({"id":"prompt-1","conversationId":"default","body":PROMPT,"createdAt":NOW,"attachments":[],
            "modelId":"fixture-model","reasoningEffort":null,"mode":"write","modelChoice":adapter.choice(),
            "queuePayloadVersion":2,"nativePermission":adapter.permission()});
        let before = workspace::queue::read(&c, &m, "default").unwrap();
        let enqueued = workspace::queue::apply(&c, &m, "default", &json!({"kind":"enqueue","conversationId":"default",
            "expectedGeneration":before["queueGeneration"],"expectedSequence":before["sequence"],
            "idempotencyKey":"enqueue-1","priority":"back","payload":payload}), &owner).unwrap();
        let row = enqueued["snapshot"]["rows"][0].clone();
        let claimed = workspace::queue::apply(&c, &m, "default", &json!({"kind":"claim","conversationId":"default",
            "expectedGeneration":enqueued["snapshot"]["queueGeneration"],"expectedSequence":enqueued["snapshot"]["sequence"],
            "idempotencyKey":"claim-1","rowId":row["rowId"],"claimId":"claim-a","claimantId":"client-a"}), &owner).unwrap();
        let binding = json!({"rowId":row["rowId"],"claimantId":"client-a","claimId":"claim-a","snapshotSha256":row["snapshotSha256"]});
        assert!(qa::snapshot_binds_request(&claimed["snapshot"], &binding, &queue_request(adapter)), "{adapter:?}");
        // The same queued command for another agent is not this command.
        assert!(!qa::snapshot_binds_request(&claimed["snapshot"], &binding, &queue_request(adapter.other())), "{adapter:?}");

        owner.start_valid.store(true, Ordering::SeqCst);
        let started = qa::start_claim(&c, &m, "default", &binding, "run-1", &owner).unwrap();
        // Reconnect: the same start again is the same receipt.
        let again = qa::start_claim(&c, &m, "default", &binding, "run-1", &owner).unwrap();
        assert_eq!(again["snapshot"]["claims"], started["snapshot"]["claims"]);
        // A second run for the same claim is refused.
        assert!(qa::start_claim(&c, &m, "default", &binding, "run-2", &owner).is_err(), "{adapter:?}");
        let snapshot = workspace::queue::read(&c, &m, "default").unwrap();
        assert!(qa::claim_bound_to_run(&snapshot, &binding, "run-1"));
        assert!(!qa::claim_bound_to_run(&snapshot, &binding, "run-2"), "{adapter:?}: at most one run per queued command");
    }
}
