#![allow(dead_code)]
include!("support/run_runtime.rs");

#[path = "support/agent_message_wire.rs"]
mod agent_message_wire;
#[path = "support/actors.rs"]
mod native_support;

use codevalanche_agent_runtime::{
    http::{
        runs::{admission_receipt::RECEIPT_PATH, service::RunsService},
        AgentRequest, RequestLease,
    },
    workspace::BodyState,
};
use std::sync::atomic::AtomicBool;

const INCIDENT: &str = "draft-f5-fixture";
const RUNS: &str = "/api/codevalanche-desktop/agent/runs";
const PROMPT: &str = "Text exact\r\nțară";

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

struct TestHost(Owners, Arc<AtomicBool>);
impl NativeRunHost for TestHost {
    fn retained_handoff(
        &self,
        ctx: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>
    {
        self.0.retained_handoff(ctx, previous, next)
    }
    fn lock_admission(
        &self,
        ctx: &AgentContext,
        scope: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.0.lock_admission(ctx, scope)
    }
    fn reserve(
        &self,
        ctx: &AgentContext,
        request: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        if self.1.swap(false, std::sync::atomic::Ordering::AcqRel) {
            return Err(AgentError::new(
                503, "fixture_admission_unavailable", "fixture_admission_unavailable",
            ));
        }
        let mut binding = self.0.reserve(ctx, request)?.binding();
        binding["runId"] = json!(request.run_id);
        Ok(Arc::new(Reservation { binding }))
    }
    fn recover(
        &self,
        _: &AgentContext,
        _: &RunScope,
        binding: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Ok(Arc::new(Reservation {
            binding: binding.clone(),
        }))
    }
}

fn send(
    service: &RunsService,
    ctx: &AgentContext,
    method: &str,
    path: &str,
    body: BodyState,
) -> codevalanche_agent_runtime::http::response::AgentResponse {
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let query_pairs: Vec<_> = query
        .split('&')
        .filter_map(|entry| entry.split_once('='))
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect();
    let request = AgentRequest {
        method: method.into(),
        path: path.into(),
        query: query_pairs.iter().cloned().collect(),
        query_pairs,
        headers: Default::default(),
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    service.dispatch(ctx, &request, &Lease).expect("native route")
}

fn call(service: &RunsService, ctx: &AgentContext, method: &str, path: &str, body: BodyState) -> Value {
    let response = send(service, ctx, method, path, body);
    let value: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(response.status, 200, "{value}");
    assert_eq!(value["ok"], true, "{value}");
    value
}

struct TestActor {
    root: std::path::PathBuf,
    logs: Mutex<Vec<std::path::PathBuf>>,
}
impl NativeAiPort for TestActor {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("fixture does not discover models")
    }

    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        let mut logs = self.logs.lock().unwrap();
        let wire_log = self.root.join(format!("received-{}.jsonl", logs.len()));
        logs.push(wire_log.clone());
        let mut env = native_support::environment();
        env.insert("FN3_FIXTURE_LOG".into(), wire_log.to_string_lossy().into_owned());
        env.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
        Ok(ModelAdmission::Ready(Arc::new(native_support::Model {
            facts: ModelFacts {
                choice: request.choice.clone(),
                account: Value::Null,
                bound_usage: BoundUsage::Unknown,
                model: Value::Null,
                connection: Value::Null,
                credential_generation: "fixture".into(),
            },
            root: self.root.clone(),
            env,
        })))
    }
}

impl ActorFactory for TestActor {
    fn start(
        &self,
        mut resources: ActorResources,
        plan: NativeActorPlan,
    ) -> AgentResult<RunningActor> {
        let (runner, _captured, release) = native_support::runner();
        release.send(true).unwrap();
        resources.runner = runner;
        resources.authority = Arc::new(native_support::Authority(Arc::new(AtomicBool::new(true))));
        NativeActors.start(resources, plan)
    }
}

struct TestPlan;
impl ActorPlanOwner for TestPlan {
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

    fn prepare(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        let permission = request.input["nativePermission"]["native"]["permissions"]
            .as_str()
            .expect("fixture sends native Codex permissions");
        let input = json!([{"type":"text","text":request.input["prompt"],"text_elements":[]}]);
        Ok(NativeActorPlan::Codex(codex_plan(input, permission)))
    }
}

fn codex_plan(input: Value, permissions: &str) -> codex::CodexRun {
    codex::CodexRun {
        startup: Default::default(),
        operation: codex::CodexOperation::Turn,
        helper: native_support::helper(),
        args: vec!["codex".into()],
        initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
        thread: codex::ThreadAction::Start(
            json!({"permissions":permissions,"approvalPolicy":"on-request","approvalsReviewer":"user"}),
        ),
        turn: json!({"input":input,"permissions":permissions,"approvalPolicy":"on-request","approvalsReviewer":"user"}),
        known_secrets: vec![],
        base_time_ms: 0,
        image_store: Box::new(|| {
            Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
        }),
        plugin: None,
    }
}

fn received_turns(log: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(log)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|frame| frame["method"] == "turn/start")
        .collect()
}

#[test]
fn f5_incident_survives_a_lost_reply_and_reconnect() {
    let process_root = native_support::temporary();
    let actor = Arc::new(TestActor {
        root: process_root.path().into(),
        logs: Mutex::new(vec![]),
    });
    let lines = Arc::new(Mutex::new(vec![]));
    let trace = lines.clone();
    run_trace::install(Arc::new(move |line| {
        trace
            .lock()
            .unwrap()
            .push(serde_json::from_str::<Value>(line).unwrap());
    }));
    let (_temp, mut runtime, ctx, legacy, log) = execution_fixture(actor.clone(), false);
    let made = codevalanche_projects::registry::handle(
        &ctx.projects,
        "POST",
        None,
        &Default::default(),
        &json!({"name":"Synthetic F5"}),
    )
    .unwrap();
    let workspace = &made["workspace"]["id"];
    let root = made["workspace"]["rootDir"].as_str().unwrap();
    let reject_next = Arc::new(AtomicBool::new(true));
    let services = || {
        let mut services = fixture_services(std::path::Path::new(root));
        services.host = Arc::new(TestHost(Owners {
            log: log.clone(),
            root: root.into(),
        }, reject_next.clone()));
        services.ai = actor.clone();
        services.actors = actor.clone();
        services.plans = Arc::new(TestPlan);
        services
    };
    Arc::get_mut(&mut runtime).unwrap().services = services();
    let route = RunsService::new(runtime.clone());
    let conversation = "incident-fixture";
    let captured: Value = serde_json::from_slice(&agent_message_wire::studio_peer(
        "start",
        &json!({
            "input":{"workspaceId":workspace,"workspaceRoot":root,"conversationId":conversation,
            "prompt":PROMPT,"admissionKey":INCIDENT,"incidentId":INCIDENT},
        }),
    ))
    .unwrap();
    assert_eq!(captured["method"], "POST");
    assert_eq!(captured["path"], RUNS);
    let body = captured["body"].clone();
    assert_eq!(body["incidentId"], INCIDENT);
    let receipt = |route: &RunsService| {
        call(
            route,
            &ctx,
            "POST",
            RECEIPT_PATH,
            BodyState::Json(json!({
                "admissionKey":INCIDENT,"workspaceRoot":root,"workspaceId":workspace,"conversationId":conversation,
            })),
        )
    };
    let refused = send(&route, &ctx, "POST", RUNS, BodyState::Json(body.clone()));
    let refused: Value = serde_json::from_slice(&refused.body).unwrap();
    assert_eq!(refused["ok"], false);
    assert_eq!(refused["error"], "fixture_admission_unavailable");
    let missing = receipt(&route);
    assert_eq!(missing["status"], "not_found");
    assert!(missing.get("incidentId").is_none());
    assert!(actor.logs.lock().unwrap().is_empty());
    assert!(lines.lock().unwrap().iter().any(|row| {
        row["step"] == "turn_start.timing" && row["outcome"] == "ended_before_admission"
            && row["requestId"] == "req_start_draft-f5-fixture" && row["incidentId"] == INCIDENT
    }), "the failed Start should retain its incident");

    let _lost_response = call(&route, &ctx, "POST", RUNS, BodyState::Json(body.clone()));
    let journal = runtime.store.journal_root().to_path_buf();
    drop(route);
    drop(runtime);
    let store = RuntimeStore::open(JournalConfig {
        root_dir: journal,
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: "2026-10-28T13:00:00.000Z".into(),
    })
    .unwrap();
    let runtime = NativeRuntime::new(store, services(), Arc::new(RealClock));
    let route = RunsService::new(runtime.clone());
    let accepted = receipt(&route);
    assert_eq!(accepted["status"], "accepted");
    assert_eq!(accepted["incidentId"], INCIDENT);
    let run = accepted["runId"].as_str().unwrap();
    let barrier = std::sync::Barrier::new(2);
    let (replayed, second) = std::thread::scope(|scope| {
        let retry = || {
            barrier.wait();
            call(&route, &ctx, "POST", RUNS, BodyState::Json(body.clone()))
        };
        let second = scope.spawn(retry);
        (retry(), second.join().unwrap())
    });
    assert_eq!(second["runId"], run);
    assert_eq!(second["incidentId"], INCIDENT);
    assert_eq!(replayed["runId"], run);
    assert_eq!(replayed["incidentId"], INCIDENT);
    assert_eq!(replayed["requestId"], "req_start_draft-f5-fixture");
    assert_eq!(runtime.store.first_events_for_wire().unwrap().iter().filter(|(_, event)| {
        event.try_value().unwrap()["payload"]["incidentId"] == INCIDENT
    }).count(), 1);

    // The TS compatibility helper exists, but the native input route has
    // always admitted only the external harness binding.
    let file_write = send(
        &route,
        &ctx,
        "POST",
        &format!("{RUNS}/{run}/input"),
        BodyState::Json(json!({
            "id":"req_tool_fixture","capabilityId":"fs.write_file","providerId":"local-fs-write",
            "toolCallId":"write_fixture","toolInput":{"relativePath":"fixture.txt","content":"fixture","encoding":"utf8"},
        })),
    );
    assert_eq!(file_write.status, 400);
    let error: Value = serde_json::from_slice(&file_write.body).unwrap();
    assert_eq!(error["error"], "native_harness_binding_required");

    let permission =
        json!({"contractId":"codex","value":":read-only","native":{"permissions":":read-only"}});
    let tool = json!({"prompt":PROMPT,"nativePermission":permission,
        "modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"codex"}});
    let input = json!({"id":"req_input_fixture","capabilityId":"external_agent.run","providerId":"external-agent",
        "toolCallId":format!("external_{run}"),"toolInput":tool});
    let input_response = call(
        &route,
        &ctx,
        "POST",
        &format!("{RUNS}/{run}/input"),
        BodyState::Json(input),
    );
    call(&route, &ctx, "POST", &format!("{RUNS}/{run}/run"),
        BodyState::Json(json!({"id":"req_execute_fixture"})));
    wait_settled(&runtime, &ctx, run);
    agent_message_wire::studio_peer("screen", &json!({"runId":run, "input":[
        {"method":"POST", "path":RUNS, "status":200, "body":replayed},
        {"method":"POST", "path":format!("{RUNS}/{run}/input"), "status":200, "body":input_response}
    ]}));
    let written = lines
        .lock()
        .unwrap()
        .iter()
        .find(|line| line["step"] == "turn_start.input_written" && line["runId"] == run)
        .cloned()
        .expect("adapter write trace");
    assert_eq!(written["incidentId"], INCIDENT);
    assert_eq!(written["requestId"], "req_execute_fixture");
    let reconnected = RunsService::new(runtime.clone());
    assert_eq!(receipt(&reconnected)["incidentId"], INCIDENT);
    let events = call(
        &reconnected,
        &ctx,
        "GET",
        &format!("{RUNS}/{run}/events"),
        BodyState::Absent,
    );
    assert_eq!(events["events"][0]["payload"]["incidentId"], INCIDENT);
    assert_eq!(events["events"][0]["payload"]["permissionMode"], "ask");
    assert_eq!(
        events["events"][0]["payload"]["permissionSnapshot"],
        json!([])
    );
    let journal = events["events"].as_array().expect("complete journal");
    let cursor = journal[0]["seq"].as_u64().expect("Start sequence");
    assert_eq!(cursor, 1);
    assert!(journal.len() > 1, "the journal must have events after Start");
    let resumed = call(
        &reconnected,
        &ctx,
        "GET",
        &format!("{RUNS}/{run}/events?afterSeq={cursor}"),
        BodyState::Absent,
    );
    assert_eq!(
        resumed["events"]
            .as_array()
            .expect("replayed events")
            .as_slice(),
        &journal[1..],
    );
    assert_eq!(resumed["runId"], run);
    println!(
        "Native replay afterSeq={cursor} returned {} events",
        journal.len() - 1
    );
    let mut legacy_body = json!({
        "id":"req_start_without_incident","admissionKey":"legacy-key","acceptedPrompt":PROMPT,
        "workspace":{"id":workspace,"rootRef":format!("local:{root}"),"conversationId":"legacy-fixture"},
    });
    let baseline = call(
        &route,
        &ctx,
        "POST",
        RUNS,
        BodyState::Json(legacy_body.clone()),
    );
    assert!(baseline.get("incidentId").is_none());
    let baseline_run = baseline["runId"].as_str().unwrap();
    legacy_body["incidentId"] = json!("legacy-key");
    let legacy_retry = call(&route, &ctx, "POST", RUNS, BodyState::Json(legacy_body));
    assert_eq!(legacy_retry["runId"], baseline_run);
    assert!(legacy_retry.get("incidentId").is_none());
    call(
        &route,
        &ctx,
        "POST",
        &format!("{RUNS}/{baseline_run}/input"),
        BodyState::Json(json!({
            "id":"req_input_baseline","capabilityId":"external_agent.run","providerId":"external-agent",
            "toolCallId":format!("external_{baseline_run}"),"toolInput":tool,
        })),
    );
    runtime.execute(&ctx, baseline_run).unwrap();
    wait_settled(&runtime, &ctx, baseline_run);
    runtime.close_workspace(&ctx, workspace.as_str().unwrap()).unwrap();
    let observed = actor.logs.lock().unwrap();
    assert_eq!(observed.len(), 2);
    for path in observed.iter() {
        let turns = received_turns(path);
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0]["params"]["input"][0]["text"], PROMPT);
        assert_eq!(turns[0]["params"]["permissions"], permission["value"]);
        assert!(turns[0]["params"].get("incidentId").is_none());
    }
    assert_eq!(
        lines
            .lock()
            .unwrap()
            .iter()
            .filter(|line| line["step"] == "turn_start.input_written" && line["runId"] == run)
            .count(),
        1
    );
    println!(
        "Studio Start, reopened receipt, durable replay and the Codex write trace carry {INCIDENT}"
    );
}

#[derive(Default)]
struct WireProbe(std::sync::atomic::AtomicUsize);
impl ActorEventSink for WireProbe {
    fn result(&self, _: ActorResult) -> AgentResult<()> {
        Ok(())
    }

    fn commit(&self, _: Value) -> AgentResult<()> {
        Ok(())
    }
    fn turn_input_written(&self) {
        self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    }
}

#[test]
fn f5_codex_write_hook_preserves_the_frame_read_by_the_cli_process() {
    let temp = native_support::temporary();
    let wire_log = temp.path().join("received.jsonl");
    let (runner, _captured, release) = native_support::runner();
    release.send(true).unwrap();
    let mut environment = native_support::environment();
    environment.insert(
        "FN3_FIXTURE_LOG".into(),
        wire_log.to_string_lossy().into_owned(),
    );
    environment.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
    let probe = Arc::new(WireProbe::default());
    let mut resources = native_support::resources_with_environment(
        temp.path(),
        runner,
        Arc::new(native_support::Sink::default()),
        environment,
    );
    resources.sink = probe.clone();
    let input = json!([{"type":"text","text":PROMPT,"text_elements":[]}]);
    let actor = codex::spawn(resources, codex_plan(input.clone(), ":read-only"), 4);
    let completion = actor
        .completion
        .recv_timeout(std::time::Duration::from_secs(15))
        .expect("fixture process closed");
    assert!(completion.failure.is_none(), "{:?}", completion.failure);
    assert_eq!(probe.0.load(std::sync::atomic::Ordering::Relaxed), 1);
    let raw = std::fs::read_to_string(wire_log).unwrap();
    let frames: Vec<Value> = raw
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let turn = frames
        .iter()
        .find(|frame| frame["method"] == "turn/start")
        .expect("CLI read the turn");
    assert_eq!(turn["params"]["input"], input);
    assert_eq!(turn["params"]["permissions"], ":read-only");
    assert_eq!(turn["params"]["approvalPolicy"], "on-request");
    assert!(turn["params"].get("incidentId").is_none());
    println!("Codex fixture subprocess read the exact prompt and read-only permissions");
}
