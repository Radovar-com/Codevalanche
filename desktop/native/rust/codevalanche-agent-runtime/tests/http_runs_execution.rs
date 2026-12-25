// Native `/run`, `/run/stream` and `/recover` over the shared completion composer.
include!("support/run_runtime.rs");
#[path = "support/agent_route_shapes.rs"]
mod agent_route_shapes;
#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;
use codevalanche_agent_runtime::{
    http::{
        runs::{
            execution::{RunStreamAnswer, ExecutionStream},
            observation::ObservationAnswer,
            service::RunsService,
        },
        AgentRequest, RequestLease,
    },
    sse::native::{ObservationIdentity, StreamRead},
    workspace::BodyState,
};
use std::{
    collections::BTreeMap,
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::Duration,
};

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct Identity(Arc<AtomicBool>);
impl ObservationIdentity for Identity {
    fn revoked(&self) -> bool {
        self.0.load(Ordering::Acquire)
    }
}
fn node() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/sse-execution-node.json"
    ))
    .unwrap()
}
fn request(method: &str, path: String, body: Option<Value>) -> AgentRequest {
    AgentRequest {
        method: method.into(),
        path,
        query: BTreeMap::new(),
        query_pairs: vec![],
        headers: BTreeMap::new(),
        body: body.map(BodyState::Json).unwrap_or(BodyState::Absent),
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}
fn path(run: &str, tail: &str) -> String {
    format!("/api/codevalanche-desktop/agent/runs/{run}/{tail}")
}
fn body(response: &codevalanche_agent_runtime::http::response::AgentResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

struct AppendStopAtLeaseCheck {
    store: Arc<RuntimeStore>,
    run: String,
    fired: AtomicBool,
    with_evidence: bool,
}

impl codevalanche_agent_runtime::RuntimeClock for AppendStopAtLeaseCheck {
    fn now(&self) -> String {
        let now = "2026-10-28T13:00:00.000Z";
        if !self.fired.swap(true, Ordering::AcqRel) {
            self.store.append(&self.run, "run.cancel.requested", &json!({"reason":"user"}), now).unwrap();
            if self.with_evidence {
                self.store.append(&self.run, "evidence.added", &json!({
                    "kind":"diagnostic", "toolCallId":"tool_1", "capabilityId":"external_agent.run",
                    "providerId":"external-agent", "content":"Fixture stopped"
                }), now).unwrap();
            }
        }
        now.into()
    }

    fn unix_ms(&self) -> u64 {
        0
    }
}

#[test]
fn get_events_does_not_pair_a_previous_state_with_a_newer_stop_event() {
    use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;

    for page_size in [None, Some(16), Some(1)] {
        let split_page = page_size == Some(1);
        let (temp, original, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
        let cursor = original.store.head_sequence(&run).unwrap();
        let leases = WorkerLeases::current(original.store.journal_root()).unwrap();
        let lease = leases.claim(&run, original.store.owner_id(), "fixture_runtime", &ctx.now).unwrap();
        let clock = Arc::new(AppendStopAtLeaseCheck {
            store: original.store.clone(), run: run.clone(), fired: AtomicBool::new(false), with_evidence: split_page,
        });
        let runtime = NativeRuntime::new(original.store.clone(), fixture_services(temp.path()), clock.clone());
        let service = RunsService::new(runtime);
        let mut read = request("GET", path(&run, "events"), None);
        read.query_pairs.push(("afterSeq".into(), cursor.to_string()));
        if let Some(size) = page_size {
            read.query_pairs.extend([("pageVersion".into(), "1".into()), ("pageSize".into(), size.to_string())]);
        }
        let first = body(&service.dispatch(&ctx, &read, &Lease).unwrap());
        assert!(clock.fired.load(Ordering::Acquire), "the run advanced during reconciliation");
        if split_page {
            assert_eq!(first["page"]["complete"], false, "{first}");
            assert_eq!(first["page"]["events"][0]["kind"], "run.cancel.requested");
            assert!(first.get("state").is_none(), "an incomplete page carried the state at the head: {first}");
            assert!(first.get("control").is_none(), "{first}");
            read.query_pairs[0].1 = first["page"]["nextAfterSeq"].as_u64().unwrap().to_string();
        }
        let second = body(&service.dispatch(&ctx, &read, &Lease).unwrap());
        leases.release(&lease).unwrap();

        if split_page {
            assert_eq!(second["page"]["complete"], true, "{second}");
            assert_eq!(second["page"]["events"][0]["kind"], "evidence.added");
            assert_eq!(second["state"]["status"], "cancel_requested");
            continue;
        }

        for answer in [&first, &second] {
            assert_eq!(answer["ok"], true, "{answer}");
            let events = if page_size.is_some() { &answer["page"]["events"] } else { &answer["events"] };
            let events = events.as_array().unwrap();
            if let Some(event) = events.last() {
                assert_eq!(event["kind"], "run.cancel.requested");
                assert_eq!(answer["state"]["status"], "cancel_requested", "{answer}");
            } else {
                assert_eq!(answer["state"]["status"], "running", "{answer}");
            }
        }
        assert_eq!(second["state"]["status"], "cancel_requested");
    }
}

/// Splits `event: X\ndata: Y\n\n` frames; any other byte layout fails.
fn frames(text: &str) -> Vec<(String, Value)> {
    let mut out = vec![];
    for frame in text.split_terminator("\n\n") {
        let (event, data) = frame
            .strip_prefix("event: ")
            .and_then(|rest| rest.split_once("\ndata: "))
            .unwrap_or_else(|| panic!("not an SSE frame: {frame:?}"));
        assert!(!data.contains('\n'), "{frame:?}");
        out.push((event.to_owned(), serde_json::from_str(data).unwrap()));
    }
    out
}
fn assert_contract_frame(operation: &str, variant: &str, emitted: &str) {
    let contract: Value =
        serde_json::from_str(include_str!("../src/http/message_contract.json")).unwrap();
    let expected = contract["operations"][operation]["sse"]
        .as_object()
        .and_then(|sse| sse.get_key_value(variant))
        .map(|(name, _)| name.as_str())
        .unwrap_or_else(|| panic!("{operation}.sse.{variant} is missing from the contract"));
    assert_eq!(emitted, expected, "{operation}.sse.{variant}");
}
fn drain(mut stream: ExecutionStream) -> String {
    let mut bytes = vec![];
    let started = std::time::Instant::now();
    loop {
        match stream.recv_timeout(Duration::from_millis(50)).unwrap() {
            StreamRead::Frame(frame) => bytes.extend(frame),
            StreamRead::Pending => {
                assert!(started.elapsed() < Duration::from_secs(20), "stream never closed")
            }
            StreamRead::Closed => return String::from_utf8(bytes).unwrap(),
        }
    }
}
fn open(
    service: &RunsService,
    ctx: &AgentContext,
    run: &str,
    body: Value,
    revoked: Arc<AtomicBool>,
) -> (BTreeMap<String, String>, ExecutionStream) {
    match service
        .dispatch_stream(
            ctx,
            &request("POST", path(run, "run/stream"), Some(body)),
            &Lease,
            Arc::new(Identity(revoked)),
        )
        .expect("execution stream route")
    {
        RunStreamAnswer::Stream { headers, stream } => (headers, stream),
        RunStreamAnswer::Refused(response) => panic!("refused {}", response.status),
    }
}

/// An actor that commits its answer only after the test releases it.
struct GatedActor(Mutex<Option<std::sync::mpsc::Receiver<()>>>);
impl ActorFactory for GatedActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let gate = self.0.lock().unwrap().take().expect("one gated start");
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let _ = gate.recv();
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Answer from fixture"}})).unwrap();
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn studio_reads_native_events_detail_steps_effort_and_stop() {
    use codevalanche_agent_durable_writer::worker_leases::WorkerLeases;
    use codevalanche_agent_runtime::RuntimeClock;

    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    // GET events reconciles abandoned starts. The fixture journal has a fixed
    // date, so keep its pending tool owned until the real Stop request.
    let leases = WorkerLeases::current(rt.store.journal_root()).unwrap();
    let lease = leases
        .claim(&run, rt.store.owner_id(), "fixture_runtime", &RealClock.now())
        .unwrap();
    let before_read = rt.store.head_sequence(&run).unwrap();
    let service = RunsService::new(rt.clone());
    let mut replies = Vec::new();
    let mut capture = |asked: AgentRequest| {
        let response = service.dispatch(&ctx, &asked, &Lease).unwrap();
        let value = body(&response);
        assert_eq!(response.status, 200, "{}: {value}", asked.path);
        assert_eq!(value["ok"], true, "{}: {value}", asked.path);
        if asked.path.ends_with("/effort") {
            agent_route_shapes::check("POST", "runs/:param/effort", response.status, &value);
        }
        replies.push(json!({
            "path":asked.path, "method":asked.method, "status":response.status, "body":value
        }));
    };
    capture(request("GET", path(&run, "events"), None));
    assert_eq!(rt.store.head_sequence(&run).unwrap(), before_read, "reading a live start changed its journal");
    let events = rt.store.read_run(&run).unwrap();
    let mut detail = request("GET", path(&run, "events/detail"), None);
    detail.query_pairs.extend([
        ("pageVersion".into(), "1".into()),
        ("seq".into(), events[0]["seq"].to_string()),
        ("offset".into(), "0".into()),
    ]);
    if let Some(log_id) = events[0]["payload"]["nativeRunBinding"]["journalLogId"].as_str() {
        detail.query_pairs.push(("journalLogId".into(), log_id.into()));
    }
    capture(detail);
    capture(request("GET", path(&run, "steps"), None));
    capture(request("POST", path(&run, "effort"), Some(json!({
        "effort":"high","modelChoice":{"connectionId":"fixture","modelId":"gpt-5","harnessId":"codex"}
    }))));
    capture(request("POST", path(&run, "cancel"), Some(json!({"id":"stop_fixture"}))));
    assert_eq!(leases.release(&lease).unwrap(), "released");
    agent_message_wire::studio_peer("screen", &json!({"runId":run, "input":replies}));
}

#[test]
fn plain_run_waits_for_the_whole_cycle_and_answers_the_settled_state() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let service = RunsService::new(rt.clone());
    let response = service
        .dispatch(
            &ctx,
            &request("POST", path(&run, "run"), Some(json!({"id":"client_run","timestamp":"1999-01-01T00:00:00.000Z"}))),
            &Lease,
        )
        .unwrap();
    assert_eq!(response.status, 200);
    let answer = body(&response);
    assert_eq!(answer["requestId"], "client_run");
    agent_message_wire::studio_peer("screen", &json!({"runId":run, "input":[{
        "method":"POST", "path":path(&run,"run"), "status":response.status, "body":answer
    }]}));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["runId"], json!(run));
    assert_eq!(
        answer.as_object().unwrap().keys().collect::<Vec<_>>(),
        ["requestId", "ok", "runId", "state"]
    );
    assert!(!rt.execution_status(&ctx, &run).unwrap().running);
    let mut state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    state["turnModel"] = Value::Null;
    state["stopBoundary"] = json!({"phase":"none"});
    assert_eq!(answer["state"], state);
    assert_ne!(state["status"], "running", "{state}");
    // The body timestamp is presentation metadata, never the journal clock.
    assert!(!String::from_utf8_lossy(&response.body).contains("1999-01-01"));
}

#[test]
fn plain_run_keeps_the_provider_result_when_transcript_projection_fails() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), true);
    let service = RunsService::new(rt.clone());
    let response = service
        .dispatch(&ctx, &request("POST", path(&run, "run"), None), &Lease)
        .unwrap();
    let answer = body(&response);
    assert_eq!((response.status, &answer["ok"]), (200, &json!(true)), "{answer}");
    assert!(answer["requestId"].as_str().unwrap().starts_with("req_run_"));
}

#[test]
fn plain_run_refuses_unknown_runs_and_finishes_on_request() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let service = RunsService::new(rt.clone());
    let missing = service
        .dispatch(&ctx, &request("POST", path("missing", "run"), Some(json!({}))), &Lease)
        .unwrap();
    assert_eq!(missing.status, 404);
    assert_eq!(body(&missing), json!({"ok":false,"runId":"missing","error":"run_not_found"}));
    let finished = service
        .dispatch(
            &ctx,
            &request("POST", path(&run, "run"), Some(json!({"id":"7","action":"finish_run"}))),
            &Lease,
        )
        .unwrap();
    // The API owner refuses to finish over pending work, inside the envelope.
    assert_eq!(finished.status, 200);
    assert_eq!(
        body(&finished),
        json!({"requestId":"7","ok":false,"runId":run,"error":format!("run_has_pending_actions:{run}")})
    );
    let numeric = service
        .dispatch(&ctx, &request("POST", path(&run, "run"), Some(json!({"id":7}))), &Lease)
        .unwrap();
    assert_eq!(numeric.status, 400);
    assert_eq!(body(&numeric)["error"], "Invalid request body");
}

struct QuotaAi(Arc<AtomicUsize>);
impl NativeAiPort for QuotaAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("quota fixture cannot discover models")
    }
    fn acquire(&self, _: &AgentContext, _: &AcquireModel) -> AgentResult<ModelAdmission> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(ModelAdmission::QuotaPaused(
            json!({"provider":"fixture-provider","modelId":"fixture-model","authRoute":"subscription","observedAt":"2026-10-29T13:00:00.000Z","resetAt":null,"rateLimitType":null,"promptAccepted":false,"partialOutput":false,"exactContinuationHandle":null,"continuity":null}),
        ))
    }
}

#[test]
fn a_paused_or_unsettled_cycle_is_never_answered_as_success() {
    let (_temp, mut rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    Arc::get_mut(&mut rt).unwrap().services.ai = Arc::new(QuotaAi(Arc::new(AtomicUsize::new(0))));
    let service = RunsService::new(rt.clone());
    let response = service
        .dispatch(&ctx, &request("POST", path(&run, "run"), Some(json!({"id":"quota"}))), &Lease)
        .unwrap();
    let answer = body(&response);
    let status = rt.execution_status(&ctx, &run).unwrap();
    assert_eq!(response.status, 200);
    let pause = status.quota_pause.expect("signed quota pause");
    // P09 P1: the paused answer carries the engine's own state, never left to a replay.
    let mut state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    state["turnModel"] = Value::Null;
    state["stopBoundary"] = json!({"phase":"none"});
    assert_eq!(
        answer,
        json!({"requestId":"quota","ok":false,"runId":run,"quotaCheckpoint":pause,"error":status.quota_pause_error.unwrap(),"state":state})
    );
    // The run itself still reads `running`: the pause is never a success.
    assert_eq!(answer["state"]["status"], "running");
}

#[test]
fn execution_stream_success_flushes_events_then_the_composed_final_response() {
    let node = node();
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let head = rt.store.head_sequence(&run).unwrap();
    let service = RunsService::new(rt.clone());
    let (headers, stream) = open(
        &service,
        &ctx,
        &run,
        json!({"id":"request_stream_fixture","timestamp":"2026-10-29T00:00:00.000Z"}),
        Arc::new(AtomicBool::new(false)),
    );
    for case in node["cases"].as_array().unwrap() {
        assert_eq!(json!(headers), case["headers"], "{}", case["mode"]);
    }
    let text = drain(stream);
    let frames = frames(&text);
    let (last, rest) = frames.split_last().unwrap();
    assert_contract_frame("runs.execute.stream", "final_response", &last.0);
    agent_message_wire::studio_peer("execute", &json!({"runId":run,"bytes":text.as_bytes()}));
    let mut state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    state["turnModel"] = Value::Null;
    state["stopBoundary"] = json!({"phase":"none"});
    assert_eq!(
        last.1,
        json!({"requestId":"request_stream_fixture","ok":true,"runId":run,"state":state})
    );
    let mut expected = head + 1;
    for (event, data) in rest {
        assert_eq!(event, "agent_event", "{text}");
        assert_eq!(data["seq"], json!(expected), "{text}");
        expected += 1;
    }
    assert_eq!(expected - 1, rt.store.head_sequence(&run).unwrap(), "{text}");
    // Node's success capture has the same frame grammar: agent events, then one final response.
    let success = &node["cases"][0];
    let shape: Vec<_> = frames_of(success["text"].as_str().unwrap());
    assert_eq!(shape.last().unwrap(), "final_response");
    assert!(shape[..shape.len() - 1].iter().all(|e| e == "agent_event"));
}

struct GatedSendDecisionActor {
    ready: std::sync::mpsc::Sender<()>,
    release: Mutex<Option<std::sync::mpsc::Receiver<()>>>,
}

impl ActorFactory for GatedSendDecisionActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let ready = self.ready.clone();
        let release = self.release.lock().unwrap().take().expect("one Send actor");
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.turn_input_written();
            resources.sink.turn_input_accepted(&["fixture-session", "decision-turn"]).unwrap();
            ready.send(()).unwrap();
            if release.recv().is_ok() {
                resources.sink.commit(json!({"type":"stdout","content":{
                    "format":"codevalanche.assistant_delta.v1","text":"Ready"
                }})).unwrap();
                done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
            }
        });
        Ok(RunningActor { handle, completion })
    }
}

#[test]
fn send_stream_live_decisions_follow_the_committed_head_and_stop_at_lag() {
    use codevalanche_agent_runtime::{http::response::AgentResponse, sse::protocol::HIGH_WATER_MARK};

    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
    let now = "2026-10-29T00:00:00.000Z";
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().join("projects"),
            home_dir: temp.path().join("home"),
            profile_dir: temp.path().join("profile"),
            tenant_id: "tenant_fixture".into(), owner_id: "fixture-user".into(),
            now: now.into(), authorization: None,
        },
        request_id: "fixture-decision-send".into(), now: now.into(),
    };
    let registered = codevalanche_projects::registry::handle(
        &ctx.projects, "POST", None, &Default::default(), &json!({"name":"Send decision fixture"}),
    ).unwrap();
    let workspace = &registered["workspace"];
    let root = workspace["rootDir"].as_str().unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"), owner_id: "fixture-user".into(),
        external_key: None, created_at: now.into(),
    }).unwrap();
    let (ready, started) = std::sync::mpsc::channel();
    let (release, wait) = std::sync::mpsc::channel();
    let mut services = fixture_services(std::path::Path::new(root));
    services.actors = Arc::new(GatedSendDecisionActor { ready, release: Mutex::new(Some(wait)) });
    let rt = NativeRuntime::new(store.clone(), services, Arc::new(RealClock));
    let service = RunsService::new(rt.clone());
    let choice = json!({"connectionId":"fixture","driverId":"codex","modelId":"fixture-model","harnessId":"codex"});
    let permission = json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}});
    let mut send = request("POST", "/api/codevalanche-desktop/agent/runs".into(), Some(json!({
        "id":"fixture-decision-send","incidentId":"fixture-decision-send","admissionKey":"fixture-decision-send",
        "acceptedPrompt":"Review the sample.","nativePermission":permission,
        "workspace":{"id":workspace["id"],"rootRef":format!("local:{root}"),"conversationId":"conversation_fixture"},
        "engine":{"selectedModelId":"codex:fixture-model","source":"manual","modelChoice":choice},
        "send":{"voiceTurn":false,"capabilityId":"external_agent.run","providerId":"external-agent",
            "toolInput":{"workspaceRoot":root,"prompt":"Review the sample.","nativePermission":permission,
                "selectedModelId":"codex:fixture-model","modelChoice":choice,"submittedAt":now}}
    })));
    send.headers.insert("accept".into(), "text/event-stream".into());
    let admission = service.admit_send_stream(&ctx, &send, &Lease).expect("Send HTTP route");
    let admitted = body(&admission);
    assert_eq!(admitted["receipt"]["received"], true, "{admitted}");
    let run = admitted["runId"].as_str().unwrap();
    let receipt_seq = admitted["stateSeq"].as_u64().unwrap();
    started.recv_timeout(Duration::from_secs(6)).expect("live Send accepted by fixture");
    let append_plan = |id: &str| {
        store.append(run, "plan.proposed", &json!({
            "planId":id,"providerId":"fixture","goal":"Review","summary":"Review sample","steps":[]
        }), now).unwrap();
        store.head_sequence(run).unwrap()
    };
    let observed_head = append_plan("before-lag");
    assert!(observed_head > receipt_seq);
    let observe = || {
        let response = AgentResponse { status: admission.status, headers: admission.headers.clone(), body: admission.body.clone() };
        match service.observe_send_stream(&ctx, &send, &Lease, Some(response),
            Arc::new(Identity(Arc::new(AtomicBool::new(false)))), |_, _, _| {}) {
            RunStreamAnswer::Stream { stream, .. } => stream,
            RunStreamAnswer::Refused(response) => panic!("Send observation refused: {}", body(&response)),
        }
    };
    let collect_through = |stream: &mut ExecutionStream, done: &dyn Fn(&str, &Value) -> bool| {
        let mut observed = Vec::new();
        loop {
            let StreamRead::Frame(packet) = stream.recv_timeout(Duration::from_secs(6)).unwrap() else {
                panic!("Send closed before the expected event: {observed:?}");
            };
            let batch = frames(std::str::from_utf8(&packet).unwrap());
            let reached = batch.iter().any(|(name, value)| done(name, value));
            observed.extend(batch);
            if reached { return observed; }
        }
    };

    let mut live = observe();
    let direct = collect_through(&mut live, &|name, value| name == "agent_event" && value["seq"] == observed_head);
    live.detach();
    assert!(rt.execution_status(&ctx, run).unwrap().running);

    for _ in 0..HIGH_WATER_MARK {
        store.append(run, "run.checkpointed", &json!({"note":"fixture backlog"}), now).unwrap();
    }
    let mut lagged = observe();
    let before_gap = collect_through(&mut lagged, &|name, _| name == "lagged");
    let after_gap_head = append_plan("after-lag");
    release.send(()).unwrap();
    let after_gap = frames(&drain(lagged));

    assert_eq!(direct[0].1["decisionVersion"], 1);
    let ((name, snapshot), events) = direct.split_last().unwrap();
    assert_contract_frame("runs.start", "run_decisions", name);
    assert_eq!(events.last().unwrap().0, "agent_event");
    assert_eq!(snapshot["runId"], run);
    assert_eq!(snapshot["stateSeq"], events.last().unwrap().1["seq"]);
    assert_eq!(snapshot["stateSeq"], observed_head);
    assert_eq!(snapshot["decisions"]["planId"], "before-lag");
    assert_eq!(snapshot["decisions"]["status"], "running");
    let (name, gap) = before_gap.last().unwrap();
    assert_contract_frame("runs.start", "lagged", name);
    assert!(gap["toSeq"].as_u64().unwrap() < after_gap_head);
    assert!(before_gap.iter().chain(&after_gap).all(|(name, _)| name != "run_decisions"));
    assert_eq!(after_gap.last().unwrap().0, "error");
    assert_eq!(after_gap.last().unwrap().1["message"], "send_projection_incomplete");
}

#[test]
fn observation_stream_emits_the_contract_end_for_a_settled_run() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let service = RunsService::new(rt.clone());
    let response = service
        .dispatch(&ctx, &request("POST", path(&run, "run"), None), &Lease)
        .unwrap();
    assert_eq!(body(&response)["ok"], true);

    let contract = agent_message_wire::contract();
    let operation = &contract["operations"]["runs.observe"];
    let revision = contract["revision"].as_u64().expect("wire revision");
    assert!(matches!(revision, 1 | 2), "unexpected wire revision {revision}");
    let journal = rt.store.read_run(&run).unwrap();
    let terminal = journal.last().expect("settled journal");
    assert_eq!(terminal["kind"], "run.finished");
    let head = terminal["seq"].as_u64().expect("settled head");
    assert!(head > 1);
    for after_seq in [0_u64, 1, head] {
        let mut request = request("GET", path(&run, "events/stream"), None);
        request.query_pairs.push(("afterSeq".into(), after_seq.to_string()));
        let mut stream = match service
            .dispatch_observation(
                &ctx,
                &request,
                &Lease,
                Arc::new(Identity(Arc::new(AtomicBool::new(false)))),
            )
            .expect("observation stream route")
        {
            ObservationAnswer::Stream { stream, .. } => stream,
            ObservationAnswer::Refused(response) => panic!("refused {}", response.status),
        };
        let mut bytes = Vec::new();
        loop {
            match stream.recv_timeout(Duration::from_secs(3)).unwrap() {
                StreamRead::Frame(frame) => bytes.extend_from_slice(&frame),
                StreamRead::Closed => break,
                StreamRead::Pending => panic!("settled stream timed out at afterSeq={after_seq}"),
            }
        }
        let observed = frames(std::str::from_utf8(&bytes).unwrap());
        let ((name, data), events) = observed.split_last().expect("settled stream has an end frame");
        let expected: Vec<_> = journal.iter().filter(|row| {
            revision == 2 && row["seq"].as_u64().expect("journal sequence") > after_seq
        }).collect();
        assert_eq!(events.len(), expected.len(), "durable suffix afterSeq={after_seq}");
        for ((variant, frame), row) in events.iter().zip(expected) {
            assert_contract_frame("runs.observe", "agent_event", variant);
            assert_eq!(frame["runId"], run);
            assert_eq!(frame["seq"], row["seq"]);
            assert_eq!(frame["kind"], row["kind"]);
        }
        assert_contract_frame("runs.observe", "observe_end", name);
        agent_message_wire::assert_payload(
            "runs.observe.sse.observe_end",
            &operation["sse"][name],
            data,
        );
        agent_message_wire::assert_payload(
            "runs.observe.querySchema.afterSeq",
            &operation["querySchema"],
            &json!({"afterSeq":after_seq}),
        );
        let last = if revision == 2 { head } else { after_seq };
        assert_eq!(
            *data,
            json!({"runId": run, "reason": "settled", "lastObservedSeq": last}),
            "dispatch must use afterSeq={after_seq}",
        );
        let observed_seq: Vec<_> = events.iter().map(|(_, frame)| &frame["seq"]).collect();
        agent_message_wire::studio_peer("observe", &json!({
            "runId":run,"bytes":bytes,"afterSeq":after_seq,"observedSeq":observed_seq,
        }));
        println!("rev={revision} run={run} afterSeq={after_seq} observed={observed_seq:?} lastObservedSeq={last}");
    }
}

fn frames_of(text: &str) -> Vec<String> {
    frames(text).into_iter().map(|(e, _)| e).collect()
}

#[test]
fn a_detached_viewer_stops_watching_while_productive_work_continues() {
    let node = node();
    let (gate, wait) = std::sync::mpsc::channel();
    let (_temp, rt, ctx, run, _) =
        execution_fixture(Arc::new(GatedActor(Mutex::new(Some(wait)))), false);
    let service = RunsService::new(rt.clone());
    let (_, stream) = open(&service, &ctx, &run, json!({}), Arc::new(AtomicBool::new(false)));
    stream.detach();
    gate.send(()).unwrap();
    let text = drain(stream);
    assert!(!text.contains("event: final_response"), "{text}");
    assert!(!text.contains("event: error"), "{text}");
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(), "{status:?}");
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_ne!(state["status"], "running", "{state}");
    let detached = node["cases"].as_array().unwrap().iter().find(|c| c["mode"] == "detached").unwrap();
    assert_eq!(detached["text"], "");
    assert!(detached["effects"].as_array().unwrap().contains(&json!("execution_completed")));
}

#[test]
fn a_revoked_identity_ends_the_stream_with_the_exact_error_and_work_continues() {
    let node = node();
    let (gate, wait) = std::sync::mpsc::channel();
    let (_temp, rt, ctx, run, _) =
        execution_fixture(Arc::new(GatedActor(Mutex::new(Some(wait)))), false);
    let service = RunsService::new(rt.clone());
    let revoked = Arc::new(AtomicBool::new(false));
    let (_, stream) = open(&service, &ctx, &run, json!({}), revoked.clone());
    revoked.store(true, Ordering::Release);
    let text = drain(stream);
    gate.send(()).unwrap();
    let expected = node["cases"].as_array().unwrap().iter().find(|c| c["mode"] == "revoked").unwrap();
    assert!(text.ends_with(expected["text"].as_str().unwrap()), "{text}");
    assert!(!text.contains("final_response"), "{text}");
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(), "{status:?}");
}

#[test]
fn execution_stream_body_and_route_edges_match_the_retained_wrapper() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let service = RunsService::new(rt.clone());
    let refused = |body: BodyState, method: &str| {
        let mut req = request(method, path(&run, "run/stream"), None);
        req.body = body;
        match service
            .dispatch_stream(&ctx, &req, &Lease, Arc::new(Identity(Arc::new(AtomicBool::new(false)))))
            .unwrap()
        {
            RunStreamAnswer::Refused(response) => response,
            RunStreamAnswer::Stream { .. } => panic!("stream opened"),
        }
    };
    let invalid = refused(BodyState::Json(json!({"id":5})), "POST");
    assert_eq!(invalid.status, 400);
    assert_eq!(body(&invalid)["error"], "Invalid request body");
    assert_eq!(refused(BodyState::Absent, "GET").status, 405);
    let options = refused(BodyState::Absent, "OPTIONS");
    assert_eq!((options.status, options.headers["allow"].as_str()), (204, "OPTIONS, POST"));
    // Malformed JSON is `{}` for this route (Node `req.json().catch(() => ({}))`).
    let mut req = request("POST", path(&run, "run/stream"), None);
    req.body = BodyState::Malformed;
    let opened = service
        .dispatch_stream(&ctx, &req, &Lease, Arc::new(Identity(Arc::new(AtomicBool::new(false)))))
        .unwrap();
    let RunStreamAnswer::Stream { stream, .. } = opened else { panic!("refused malformed body") };
    let text = drain(stream);
    let last = frames(&text).pop().unwrap();
    assert_eq!(last.0, "final_response");
    assert!(last.1["requestId"].as_str().unwrap().starts_with("req_run_stream_"));
}

#[test]
fn the_dynamic_run_id_is_decoded_once_after_segment_matching() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let service = RunsService::new(rt.clone());
    let encoded: String = run.bytes().map(|b| format!("%{b:02X}")).collect();
    let read = service
        .dispatch(&ctx, &request("GET", format!("/api/codevalanche-desktop/agent/runs/{encoded}"), None), &Lease)
        .unwrap();
    assert_eq!(body(&read)["runId"], json!(run));
    assert_eq!(body(&read)["ok"], true);
    // `%2F` stays inside the parameter instead of becoming a separator.
    let slash = service
        .dispatch(&ctx, &request("GET", format!("/api/codevalanche-desktop/agent/runs/{run}%2Fevents"), None), &Lease)
        .unwrap();
    assert_eq!(body(&slash)["runId"], json!(format!("{run}/events")));
    assert_eq!(body(&slash)["error"], "run_not_found");
    let malformed = service
        .dispatch(&ctx, &request("GET", "/api/codevalanche-desktop/agent/runs/bad%zz".into(), None), &Lease)
        .unwrap();
    assert_eq!(malformed.status, 400);
    assert_eq!(body(&malformed), json!({"ok":false,"error":"run_id_invalid"}));
}

fn interrupt(rt: &NativeRuntime, run: &str) {
    let state = rt.store.read_run(run).unwrap();
    let tool = state
        .iter()
        .find(|e| e["kind"] == "tool.requested")
        .unwrap()["payload"]
        .clone();
    let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
    let owner = tool["operation"]["ownerId"].as_str().unwrap().to_owned();
    let instance = tool["operation"]["runtimeInstanceId"].as_str().unwrap().to_owned();
    let append = |kind: &str, payload: &Value, at: &str| {
        operations::append_tool(&rt.store, run, kind, payload, at, &owner, &instance).unwrap();
    };
    append("tool.started", &ids, "2026-10-28T13:00:01.000Z");
    let mut failed = ids.clone();
    failed["error"] = json!({"code":"external_agent_interrupted_by_runtime_restart","message":"Codevalanche restarted while the external agent was running."});
    append("tool.failed", &failed, "2026-10-28T13:00:02.000Z");
}

#[test]
fn recover_binds_the_native_choice_and_never_reads_a_client_handoff() {
    let (_temp, mut rt, ctx, first, log) = execution_fixture(Arc::new(CompletedActor), false);
    Arc::get_mut(&mut rt).unwrap().services.host = Arc::new(CountingHost(
        Arc::new(Owners { log, root: _temp.path().into() }),
        AtomicUsize::new(0),
    ));
    // A recoverable native run carries its prompt and selected model.
    rt.execute(&ctx, &first).unwrap();
    wait_settled(&rt, &ctx, &first);
    let workspace = rt.state(&ctx, &first).unwrap().try_value().unwrap()["workspace"].clone();
    let run = rt
        .admit(&ctx, &json!({"action":"start_run","admissionKey":"recover-fixture","workspace":workspace,"goal":"Recover me"}))
        .unwrap()
        .run_id;
    rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Recover me","selectedModelId":"opaque","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
    let service = RunsService::new(rt.clone());
    let post = |body: Value| {
        let response = service
            .dispatch(&ctx, &request("POST", path(&run, "recover"), Some(body)), &Lease)
            .unwrap();
        (response.status, serde_json::from_slice::<Value>(&response.body).unwrap())
    };
    let (status, invalid) = post(json!({"id":"r1","decision":"later"}));
    assert_eq!((status, invalid), (200, json!({"requestId":"r1","ok":false,"runId":run,"error":"invalid_recovery_decision"})));
    let (_, live) = post(json!({"id":"r2","decision":"continue"}));
    assert_eq!(live["error"], "run_not_interrupted");
    assert_eq!(live["state"]["status"], "running");
    let get = service
        .dispatch(&ctx, &request("GET", path(&run, "recover"), None), &Lease)
        .unwrap();
    assert_eq!(body(&get), json!({"ok":true,"outcomeUnknown":false,"choices":[]}));
    agent_route_shapes::check("GET", "runs/:param/recover", get.status, &body(&get));
    agent_message_wire::studio_peer("recovery", &json!({"runId":run, "input":{
        "path":path(&run,"recover"), "body":body(&get)
    }}));
    agent_message_wire::assert_payload(
        "recoveryState", &agent_message_wire::contract()["operations"]["runs.recoveryState"]["response"], &body(&get),
    );
    interrupt(&rt, &run);
    let (status, carried) =
        post(json!({"id":"r3","decision":"continue","handoffRunId":"attacker_run"}));
    assert_eq!(status, 200);
    assert_eq!(carried["ok"], true, "{carried}");
    let next = carried["nextRunId"].as_str().unwrap();
    assert_ne!(next, "attacker_run");
    assert_eq!(
        carried.as_object().unwrap().keys().collect::<Vec<_>>(),
        ["requestId", "ok", "runId", "state", "nextRunId"]
    );
    assert_eq!(carried["state"]["recovery"]["handoffRunId"], json!(next));
    // Carried again: the run that carries it answers, idempotently.
    let (_, again) = post(json!({"id":"r4","decision":"continue"}));
    assert_eq!((again["ok"].clone(), again["nextRunId"].clone()), (json!(true), json!(next)));
    wait_settled(&rt, &ctx, next);
}

#[test]
fn recover_stop_closes_an_interrupted_run_without_a_next_run() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    interrupt(&rt, &run);
    let service = RunsService::new(rt.clone());
    let response = service
        .dispatch(&ctx, &request("POST", path(&run, "recover"), Some(json!({"id":"stop","decision":"stop"}))), &Lease)
        .unwrap();
    let answer = body(&response);
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["state"]["status"], "cancelled");
    agent_message_wire::studio_peer("screen", &json!({"runId":run, "input":[{
        "method":"POST", "path":path(&run,"recover"), "status":response.status, "body":answer
    }]}));
    assert!(answer.get("nextRunId").is_none());
}

/// The fixture host with distinct native run identities per admission.
struct CountingHost(Arc<Owners>, AtomicUsize);
impl NativeRunHost for CountingHost {
    fn retained_handoff(
        &self,
        c: &AgentContext,
        a: &dyn RunReservation,
        b: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>
    {
        self.0.retained_handoff(c, a, b)
    }
    fn lock_admission(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.0.lock_admission(c, s)
    }
    fn reserve(&self, c: &AgentContext, r: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        let reserved = self.0.reserve(c, r)?;
        let mut binding = reserved.binding();
        if r.requested_run_id.is_none() {
            binding["runId"] = json!(format!("run_recovered_{}", self.1.fetch_add(1, Ordering::SeqCst)));
        }
        Ok(Arc::new(Reservation { binding }))
    }
    fn recover(&self, c: &AgentContext, s: &RunScope, v: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        self.0.recover(c, s, v)
    }
}
