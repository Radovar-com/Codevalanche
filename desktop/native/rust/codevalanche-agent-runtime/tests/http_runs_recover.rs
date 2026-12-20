// POST runs/[runId]/recover carried by the native executor (`recover.rs`)
// against the retained Node executor over the same scenarios
// (scripts/fn3/recover-choice-oracle.mts): the route answer, the start /
// input / run calls, the attempt ledger, the aborted runs and the new runs' ends.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::{
    http::{
        runs::{
            recover::{NativeRecoveryChoicePorts, RecoveryChoicePorts},
            recovery_attempts as attempts,
            service::RunsService,
        },
        AgentRequest, RequestLease,
    },
    workspace::{
        queue_transport::{QueueRouteDispatch, RouteTransport},
        BodyState,
    },
    RuntimeClock,
};
use codevalanche_projects::ProjectsContext;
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
fn node() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/recover-choice-node.json"
    ))
    .unwrap()
}
/// The relaunch instant the oracle's runtime reads (`deps.now`).
struct FixedClock(String);
impl RuntimeClock for FixedClock {
    fn now(&self) -> String {
        self.0.clone()
    }
    fn unix_ms(&self) -> u64 {
        chrono::DateTime::parse_from_rfc3339(&self.0).unwrap().timestamp_millis() as u64
    }
}
/// The fixture host with a distinct native run identity per admission.
struct CountingHost(Arc<Owners>, AtomicUsize);
impl NativeRunHost for CountingHost {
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
        // Unique across the scenes of this process: a choice in flight is per run id.
        static SCENES: AtomicUsize = AtomicUsize::new(0);
        let _ = &self.1;
        binding["runId"] = json!(format!("run_native_{}", SCENES.fetch_add(1, Ordering::SeqCst)));
        Ok(Arc::new(Reservation { binding }))
    }
    fn recover(&self, c: &AgentContext, s: &RunScope, v: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        self.0.recover(c, s, v)
    }
}

struct Scene {
    _temp: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    run: String,
    root: String,
    log: Arc<Mutex<Vec<String>>>,
}
fn scene(f: &Value, harness: &str, publish_steps: bool) -> Scene {
    scene_with_card(f, harness, publish_steps, None)
}
/// `card`: the native request the person's Allow / Deny card was up for when the
/// restart came ("interrupted": the next start declined it as expired), or when
/// the person pressed Stop instead ("stopped").
fn scene_with_card(f: &Value, harness: &str, publish_steps: bool, card: Option<(&str, &Value)>) -> Scene {
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap();
    let restart = f["restartAt"].as_str().unwrap().to_owned();
    let log = Arc::new(Mutex::new(vec![]));
    let owners = Arc::new(Owners { log: log.clone(), root: temp.path().into() });
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: restart.clone(),
    })
    .unwrap();
    let rt = NativeRuntime::new(
        store,
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(owners.clone())),
            quota: Arc::new(quota::QuotaService::new(owners.clone())),
            ai: owners.clone(),
            host: Arc::new(CountingHost(owners.clone(), AtomicUsize::new(0))),
            conversations: owners.clone(),
            queue: owners.clone(),
            plans: owners.clone(),
            actors: Arc::new(CompletedActor),
            effects: owners.clone(),
            artifacts: owners.clone(),
            receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                persistence: receipts::ReceiptStore::open(
                    temp.path(),
                    receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap(),
                )
                .unwrap(),
            }),
        },
        Arc::new(FixedClock(restart.clone())),
    );
    let ctx = AgentContext {
        projects: ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "local-user".into(),
            now: restart.clone(),
            authorization: None,
        },
        request_id: "request_fixture".into(),
        now: restart.clone(),
    };
    let root = temp.path().display().to_string();
    let mut choice = f["modelChoice"].clone();
    choice["harnessId"] = json!(harness);
    let run = rt
        .admit(&ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":format!("local:{root}"),"conversationId":"conversation_fixture"},"engine":{"selectedModelId":f["selectedModelId"],"source":"manual","modelChoice":choice}}))
        .unwrap()
        .run_id;
    rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolCallId":format!("external_{run}"),"toolInput":{"workspaceRoot":root,"selectedModelId":f["selectedModelId"],"modelChoice":choice,"mode":"write","nativePermission":f["nativePermission"],"prompt":f["prompt"],"displayPrompt":f["prompt"],"submittedAt":"2026-09-23T16:08:35.762Z"}})).unwrap();
    // The lost harness: entered, its published steps, then the restart.
    let tool = rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
    let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
    let owner = tool["operation"]["ownerId"].as_str().unwrap().to_owned();
    let instance = tool["operation"]["runtimeInstanceId"].as_str().unwrap().to_owned();
    let append = |kind: &str, payload: &Value| {
        operations::append_tool(&rt.store, &run, kind, payload, &restart, &owner, &instance).unwrap();
    };
    append("tool.started", &ids);
    if publish_steps {
        for line in f["planLines"].as_array().unwrap() {
            let mut out = ids.clone();
            out["chunk"] = json!(format!("{}\n", line.as_str().unwrap()));
            append("tool.stdout", &out);
        }
    }
    let mut failed = ids.clone();
    failed["error"] = json!({"code":"external_agent_interrupted_by_runtime_restart","message":"Codevalanche restarted while the external agent was running."});
    if let Some((kind @ ("question" | "question_unreconciled" | "question_answered_then_cut"), question)) = card {
        // f67: the agent's own question was on screen when the restart came.
        let mut asked = ids.clone();
        asked["requestId"] = json!("native_codex_question_1");
        asked["questions"] = question.clone();
        rt.store.append(&run, "user_question.requested", &asked, &restart).unwrap();
        if kind == "question_unreconciled" {
            // SOL-24n 0008 (drum-12): the restart left the run as it was, still
            // "waiting for your answer", with no agent behind it any more.
            assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "waiting_user_input");
            return Scene { _temp: temp, rt, ctx, run, root, log };
        }
        if kind == "question_answered_then_cut" {
            // SOL-24n 0008: the answer was recorded on that run, then the run was
            // written interrupted; the answer never reached an agent.
            let mut answered = ids.clone();
            answered["requestId"] = json!("native_codex_question_1");
            answered["answers"] = json!({"q1":{"selectedOptionIds":["pg"],"freeText":"with the default port"}});
            rt.store.append(&run, "user_question.answered", &answered, &restart).unwrap();
        }
        append("tool.failed", &failed);
        assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "interrupted");
        return Scene { _temp: temp, rt, ctx, run, root, log };
    }
    if let Some((ending, native)) = card {
        let mut asked = ids.clone();
        asked["approvalId"] = json!("native_codex_unwaited_1");
        asked["scope"] = json!("terminal.exec");
        asked["grant"] = json!("ask");
        asked["boundary"] = json!("provider");
        asked["nativeRequest"] = native.clone();
        asked["nativeRequest"]["cwd"] = json!(root);
        rt.store.append(&run, "approval.requested", &asked, &restart).unwrap();
        if ending == "stopped" {
            rt.store.append(&run, "run.cancel.requested", &json!({"reason":"user"}), &restart).unwrap();
            let mut cancelled = ids.clone();
            cancelled["error"] = json!({"code":"external_agent_run_cancelled","message":"cancelled"});
            append("tool.failed", &cancelled);
            rt.store.append(&run, "run.cancelled", &json!({"reason":"user"}), &restart).unwrap();
            return Scene { _temp: temp, rt, ctx, run, root, log };
        }
        asked["grant"] = json!("deny");
        asked["reason"] = json!("Native request expired because its runtime restarted.");
        rt.store.append(&run, "approval.rejected", &asked, &restart).unwrap();
    }
    append("tool.failed", &failed);
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "interrupted");
    Scene { _temp: temp, rt, ctx, run, root, log }
}

/// start / input / run answered by the same runtime, as the oracle's transport does.
struct Routes {
    rt: Arc<NativeRuntime>,
    calls: Mutex<Vec<(String, Value)>>,
    refuse_start: bool,
    hang_execution: bool,
}
impl Routes {
    fn answer(&self, run: Option<&str>, result: AgentResult<codevalanche_agent_runtime::kernel::WireProjection>) -> Value {
        match result {
            Ok(state) => json!({"ok":true,"runId":state.try_value().unwrap()["runId"]}),
            Err(error) => json!({"ok":false,"runId":run,"error":error.message}),
        }
    }
}
impl QueueRouteDispatch for Routes {
    fn post(&self, projects: &ProjectsContext, path: &str, body: &Value) -> Option<Value> {
        self.calls.lock().unwrap().push((path.to_owned(), body.clone()));
        let ctx = AgentContext { projects: projects.clone(), request_id: body["id"].as_str().unwrap_or("").to_owned(), now: projects.now.clone() };
        if path == "/api/codevalanche-desktop/agent/runs" {
            if self.refuse_start {
                return Some(json!({"ok":false,"error":"codevalanche_desktop_conversation_queue_claim_active"}));
            }
            let payload = json!({"action":"start_run","admissionKey":body["admissionKey"],"acceptedPrompt":body["acceptedPrompt"],"actor":{"id":projects.owner_id,"kind":"local_user"},"workspace":{"id":"workspace_fixture","rootRef":body["workspace"]["rootRef"],"conversationId":body["workspace"]["conversationId"]},"engine":body["engine"]});
            return Some(self.answer(None, self.rt.api_action(&ctx, "", &payload)));
        }
        let rest = path.strip_prefix("/api/codevalanche-desktop/agent/runs/")?;
        let (run, tail) = rest.split_once('/')?;
        match tail {
            "input" => {
                let payload = json!({"action":"request_tool","capabilityId":body["capabilityId"],"providerId":body["providerId"],"toolCallId":body["toolCallId"],"toolInput":body["toolInput"]});
                Some(self.answer(Some(run), self.rt.api_action(&ctx, run, &payload)))
            }
            "run" => {
                if self.hang_execution {
                    std::thread::sleep(Duration::from_secs(2));
                    return None;
                }
                let answer = self.answer(Some(run), self.rt.api_action(&ctx, run, &json!({"action":"run_next_actions"})));
                wait_settled(&self.rt, &ctx, run);
                Some(answer)
            }
            _ => None,
        }
    }
}
struct Ports {
    inner: NativeRecoveryChoicePorts,
    aborted: Mutex<Vec<String>>,
    bound: Duration,
}
impl RecoveryChoicePorts for Ports {
    fn start(&self, ctx: &ProjectsContext, input: &Value) -> Option<Value> {
        self.inner.start(ctx, input)
    }
    fn input(&self, ctx: &ProjectsContext, run_id: &str, input: &Value) -> Option<Value> {
        self.inner.input(ctx, run_id, input)
    }
    fn run(&self, ctx: &ProjectsContext, run_id: &str, settled: Arc<AtomicBool>) {
        self.inner.run(ctx, run_id, settled)
    }
    fn abort(&self, run_id: &str) {
        self.aborted.lock().unwrap().push(run_id.to_owned());
        self.inner.abort(run_id)
    }
    fn persist_recovered_conversation(&self, ctx: &AgentContext, run_id: &str) {
        self.inner.persist_recovered_conversation(ctx, run_id)
    }
    fn start_bound(&self) -> Duration {
        self.bound
    }
    fn poll_interval(&self) -> Duration {
        Duration::from_millis(5)
    }
}

/// Every generated name replaced, longest first, as the oracle does.
fn normalize(value: &Value, names: &[(String, String)]) -> Value {
    match value {
        Value::String(s) => {
            let mut out = s.clone();
            let mut sorted = names.to_vec();
            sorted.sort_by_key(|(raw, _)| std::cmp::Reverse(raw.len()));
            for (raw, label) in sorted {
                out = out.replace(&raw, &label);
            }
            json!(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(|v| normalize(v, names)).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), normalize(v, names))).collect()),
        other => other.clone(),
    }
}
fn without_interrupted_at(state: &Value) -> Value {
    let mut state = state.clone();
    if let Some(recovery) = state["recovery"].as_object_mut() {
        recovery.shift_remove("interruptedAt");
    }
    state
}

/// Visible recovery text and routing retain the legacy transport contract.
/// Validate the new engine-only context before projecting that added context
/// out of the old Node oracle comparison.
fn recovery_calls_with_legacy_prompt(calls: &[(String, Value)], original: &Value, old_run: &str, decision: &str) -> Vec<(String, Value)> {
    calls.iter().map(|(path, body)| {
        let mut body = body.clone();
        if path.ends_with("/input") && decision != "repeat" {
            let input = &mut body["toolInput"];
            let prompt = input["prompt"].as_str().unwrap();
            let (_, context) = prompt.split_once("<codevalanche-recovery-context>\n").expect("a replacement engine receives its interrupted intent");
            let context: Value = serde_json::from_str(context.split_once("\n</codevalanche-recovery-context>").unwrap().0).unwrap();
            assert_eq!(context["originalUserIntent"], original["prompt"]);
            assert_eq!(context["sourceRunId"], old_run);
            assert_eq!(context["decision"], decision);
            assert_eq!(context["recoveryReply"], input["displayPrompt"]);
            assert_eq!(input["nativePermission"], original["nativePermission"]);
            assert!(prompt.contains("Do not repeat completed work."));
            assert!(prompt.contains("A previous approval is not a grant to this replacement process."));
            input["prompt"] = input["displayPrompt"].clone();
        }
        (path.clone(), body)
    }).collect()
}

#[test]
fn native_recover_carries_every_choice_as_the_node_executor_does() {
    let f = node();
    for scenario in f["scenarios"].as_array().unwrap() {
        let label = scenario["label"].as_str().unwrap();
        let s = scene(&f, scenario["harnessId"].as_str().unwrap(), scenario["publishSteps"].as_bool().unwrap());
        let mut names = vec![
            (s.run.clone(), "<old>".to_owned()),
            (s.root.clone(), "<root>".to_owned()),
            ("workspace_fixture".to_owned(), "<workspace>".to_owned()),
            ("conversation_fixture".to_owned(), "<conversation>".to_owned()),
        ];
        let mut next_runs: Vec<String> = vec![];
        for (index, (step, expected)) in scenario["steps"].as_array().unwrap().iter().zip(scenario["results"].as_array().unwrap()).enumerate() {
            let routes = Arc::new(Routes {
                rt: s.rt.clone(),
                calls: Mutex::new(vec![]),
                refuse_start: step["refuseStart"] == true,
                hang_execution: step["hangExecution"] == true,
            });
            let ports = Arc::new(Ports {
                inner: NativeRecoveryChoicePorts { runtime: s.rt.clone(), transport: RouteTransport::new(routes.clone()) },
                aborted: Mutex::new(vec![]),
                bound: if step["hangExecution"] == true { Duration::from_millis(50) } else { Duration::from_secs(30) },
            });
            let service = RunsService::new(s.rt.clone()).with_recovery(ports.clone());
            let mut body = json!({"id":format!("req_{index}"),"decision":step["decision"],"timestamp":f["restartAt"]});
            if let Some(shown) = step.get("displayPrompt") {
                body["displayPrompt"] = shown.clone();
            }
            let response = service
                .dispatch(&s.ctx, &AgentRequest {
                    method: "POST".into(),
                    path: format!("/api/codevalanche-desktop/agent/runs/{}/recover", s.run),
                    query: BTreeMap::new(),
                    query_pairs: vec![],
                    headers: BTreeMap::new(),
                    body: BodyState::Json(body),
                    cancelled: Arc::new(AtomicBool::new(false)),
                }, &Lease)
                .unwrap();
            assert_eq!(response.status, 200, "{label}");
            let answer: Value = serde_json::from_slice(&response.body).unwrap();
            std::thread::sleep(Duration::from_millis(50));
            let calls = recovery_calls_with_legacy_prompt(&routes.calls.lock().unwrap(), &f, &s.run, step["decision"].as_str().unwrap());
            for (path, _) in &calls {
                if let Some(run) = path.strip_prefix("/api/codevalanche-desktop/agent/runs/").and_then(|r| r.split('/').next()) {
                    if !next_runs.iter().any(|r| r == run) {
                        next_runs.push(run.to_owned());
                        names.push((run.to_owned(), format!("<next{}>", next_runs.len())));
                    }
                }
            }
            for (_, body) in &calls {
                if let Some(key) = body["admissionKey"].as_str() {
                    let attempt = key.rsplit(':').next().unwrap().to_owned();
                    if !names.iter().any(|(raw, _)| *raw == attempt) {
                        names.push((attempt, "<attempt>".into()));
                    }
                }
            }
            let start = s.rt.store.read_run(&s.run).unwrap().into_iter().find(|e| e["kind"] == "run.started");
            let view = s.rt.state(&s.ctx, &s.run).unwrap().try_value().unwrap();
            let scope = attempts::scope_for_run(&s.ctx, &s.run, &view, start.as_ref()).unwrap();
            let attempt = match attempts::read(&s.ctx, &scope).unwrap() {
                attempts::AttemptRead::Missing => json!("missing"),
                attempts::AttemptRead::Corrupt => json!("corrupt"),
                attempts::AttemptRead::Found(a) => {
                    let mut out = serde_json::Map::new();
                    for (k, v) in a.as_object().unwrap() {
                        if !["createdAt", "updatedAt", "stopRequestedAt", "terminalAt", "tenantId"].contains(&k.as_str()) {
                            out.insert(k.clone(), v.clone());
                        }
                    }
                    out.insert("stopRequested".into(), json!(!a["stopRequestedAt"].is_null()));
                    out.insert("terminal".into(), json!(!a["terminalAt"].is_null()));
                    Value::Object(out)
                }
            };
            let actual = normalize(&json!({
                "decision": step["decision"],
                "keys": answer.as_object().unwrap().keys().collect::<Vec<_>>(),
                "requestId": answer["requestId"], "ok": answer["ok"], "runId": answer["runId"],
                "error": answer.get("error").cloned().unwrap_or(Value::Null),
                "code": answer.get("code").cloned().unwrap_or(Value::Null),
                "nextRunId": answer.get("nextRunId").cloned().unwrap_or(Value::Null),
                "state": answer.get("state").map(|st| json!({"status":st["status"],"recovery":st["recovery"]})).unwrap_or(Value::Null),
                "calls": calls.iter().map(|(path, body)| {
                    let mut body = body.clone();
                    body.as_object_mut().unwrap().shift_remove("id");
                    json!({"path":path,"body":body})
                }).collect::<Vec<_>>(),
                "aborted": ports.aborted.lock().unwrap().clone(),
                "attempt": attempt,
            }), &names);
            let context = format!("{label} step {index}");
            for key in ["decision", "keys", "requestId", "ok", "runId", "error", "code", "nextRunId", "calls", "aborted", "attempt"] {
                assert_eq!(actual[key], expected[key], "{context}: {key}");
            }
            assert_eq!(without_interrupted_at(&actual["state"]), without_interrupted_at(&expected["state"]), "{context}: state");
            // The interrupted run's turn is written with the end the carried choice gave it.
            if expected["ok"] == true && !expected["nextRunId"].is_null() && index == 0 {
                let sentence = match step["decision"].as_str().unwrap() {
                    "repeat" => "It was repeated in a new run.",
                    "verify" => "The agent was asked to check its last step in a new run.",
                    _ => "It was continued in a new run.",
                };
                let written = s.log.lock().unwrap().iter().any(|line| line.starts_with("body:assistant:The run was interrupted when Codevalanche restarted.") && line.ends_with(sentence));
                assert!(written, "{context}: {:?}", s.log.lock().unwrap());
            }
            // A new run's end where it is settled on both sides.
            for run in expected["runs"].as_array().unwrap() {
                if run["status"] == "cancelled" {
                    let raw = &names.iter().find(|(_, l)| *l == run["run"]).unwrap().0;
                    assert_eq!(s.rt.state(&s.ctx, raw).unwrap().try_value().unwrap()["status"], "cancelled", "{context}");
                }
            }
        }
        for run in &next_runs {
            if s.rt.execution_status(&s.ctx, run).map(|st| st.running).unwrap_or(false) {
                wait_settled(&s.rt, &s.ctx, run);
            }
        }
    }
}

#[test]
fn a_different_choice_is_refused_while_one_is_carried_and_a_duplicate_joins_it() {
    let f = node();
    let s = scene(&f, "claude-code", true);
    // A Continue whose new run never starts within the bound holds the run.
    let routes = Arc::new(Routes { rt: s.rt.clone(), calls: Mutex::new(vec![]), refuse_start: false, hang_execution: true });
    let ports = Arc::new(Ports {
        inner: NativeRecoveryChoicePorts { runtime: s.rt.clone(), transport: RouteTransport::new(routes) },
        aborted: Mutex::new(vec![]),
        bound: Duration::from_millis(800),
    });
    let service = Arc::new(RunsService::new(s.rt.clone()).with_recovery(ports));
    let post = |service: &RunsService, id: &str, decision: &str| {
        let response = service
            .dispatch(&s.ctx, &AgentRequest {
                method: "POST".into(),
                path: format!("/api/codevalanche-desktop/agent/runs/{}/recover", s.run),
                query: BTreeMap::new(),
                query_pairs: vec![],
                headers: BTreeMap::new(),
                body: BodyState::Json(json!({"id":id,"decision":decision})),
                cancelled: Arc::new(AtomicBool::new(false)),
            }, &Lease)
            .unwrap();
        serde_json::from_slice::<Value>(&response.body).unwrap()
    };
    std::thread::scope(|scope| {
        let first = scope.spawn(|| post(&service, "first", "continue"));
        std::thread::sleep(Duration::from_millis(200));
        let other = post(&service, "other", "repeat");
        assert_eq!(other, json!({"requestId":"other","runId":s.run,"ok":false,"error":"interrupted_run_choice_in_progress","code":"interrupted_run_choice_in_progress","activeDecision":"continue"}));
        let joined = post(&service, "joined", "continue");
        let first = first.join().unwrap();
        assert_eq!(first["error"], "recovery_choice_did_not_start", "{first}");
        assert_eq!(joined, first, "a duplicate answers with the pending attempt's answer");
    });
}

/// An Allow / Deny that arrives after its agent is gone, against the retained Node
/// approve route over the same scenarios (scripts/fn3/unwaited-approval-oracle.mts):
/// the answer, the new turn's words, the old run's end, and that a stopped run
/// is never resumed.
#[test]
fn a_late_allow_or_deny_resumes_the_conversation_as_the_node_route_does() {
    let f = node();
    let oracle: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/unwaited-approval-node.json")).unwrap();
    for scenario in oracle["scenarios"].as_array().unwrap() {
        let label = scenario["label"].as_str().unwrap();
        let s = scene_with_card(&f, "codex", false, Some((scenario["ending"].as_str().unwrap(), &oracle["approval"])));
        let before = s.rt.store.read_run(&s.run).unwrap().len();
        let routes = Arc::new(Routes { rt: s.rt.clone(), calls: Mutex::new(vec![]), refuse_start: false, hang_execution: false });
        let ports = Arc::new(Ports {
            inner: NativeRecoveryChoicePorts { runtime: s.rt.clone(), transport: RouteTransport::new(routes.clone()) },
            aborted: Mutex::new(vec![]),
            bound: Duration::from_secs(30),
        });
        let service = RunsService::new(s.rt.clone()).with_recovery(ports);
        let post = |body: &Value| {
            let response = service
                .dispatch(&s.ctx, &AgentRequest {
                    method: "POST".into(),
                    path: format!("/api/codevalanche-desktop/agent/runs/{}/approve", s.run),
                    query: BTreeMap::new(),
                    query_pairs: vec![],
                    headers: BTreeMap::new(),
                    body: BodyState::Json(body.clone()),
                    cancelled: Arc::new(AtomicBool::new(false)),
                }, &Lease)
                .unwrap();
            (response.status, serde_json::from_slice::<Value>(&response.body).unwrap())
        };
        let mut requests = scenario["requests"].as_array().unwrap().clone();
        if label == "allow-with-the-studio-sentence" {
            let events = s.rt.store.read_run(&s.run).unwrap();
            let requested = events.iter().find(|e| e["kind"] == "approval.requested").unwrap();
            let revision = requested["seq"].as_u64().unwrap();
            let mut stale = requests[0].clone();
            stale["expectedRequestRevision"] = json!(revision + 1);
            stale["expectedRequestEventRef"] = json!(format!("native-request:{}:{}", s.run, revision + 1));
            let (status, response) = post(&stale);
            assert_eq!(status, 409);
            assert_eq!(response["error"], "codevalanche_agent_approval_not_pending");
            assert!(routes.calls.lock().unwrap().is_empty());
            requests[0]["expectedRequestRevision"] = json!(revision);
            requests[0]["expectedRequestEventRef"] = json!(format!("native-request:{}:{revision}", s.run));
        }
        // The double click: the first two answers arrive together.
        let concurrent = if label.starts_with("double-click") { 2 } else { 0 };
        let mut answers: Vec<(u16, Value)> = vec![];
        std::thread::scope(|scope| {
            let handles = requests[..concurrent].iter().map(|r| scope.spawn(|| post(r))).collect::<Vec<_>>();
            answers.extend(handles.into_iter().map(|h| h.join().unwrap()));
        });
        for request in &requests[concurrent..] {
            answers.push(post(request));
        }
        let next = answers.iter().find_map(|(_, b)| b["nextRunId"].as_str().map(str::to_owned));
        let mut names = vec![(s.run.clone(), "<old>".to_owned()), (s.root.clone(), "<root>".to_owned())];
        if let Some(next) = &next {
            names.push((next.clone(), "<new>".to_owned()));
        }
        let actual = normalize(&json!(answers.iter().map(|(status, body)| json!({"status":status,"body":body})).collect::<Vec<_>>()), &names);
        assert_eq!(actual, scenario["answers"], "{label}: answers");
        let calls = routes.calls.lock().unwrap().clone();
        let _ = recovery_calls_with_legacy_prompt(&calls, &f, &s.run, "continue");
        let started = calls.iter().filter(|(path, _)| path == "/api/codevalanche-desktop/agent/runs").map(|(_, body)| json!({"acceptedPrompt":body["acceptedPrompt"],"conversationId":body["workspace"]["conversationId"]})).collect::<Vec<_>>();
        let expected_started = scenario["started"].as_array().unwrap().iter().map(|e| json!({"acceptedPrompt":e["acceptedPrompt"],"conversationId":"conversation_fixture"})).collect::<Vec<_>>();
        assert_eq!(started, expected_started, "{label}: the new turn's words");
        let events = s.rt.store.read_run(&s.run).unwrap();
        let state = s.rt.state(&s.ctx, &s.run).unwrap().try_value().unwrap();
        assert_eq!(state["status"], scenario["oldStatus"], "{label}");
        assert_eq!(state["recovery"]["handoffRunId"].as_str().map(str::to_owned), next, "{label}: the old run points at the turn that carries the answer");
        assert_eq!(state["pendingApprovalIds"], scenario["pendingApprovalIds"], "{label}");
        assert_eq!(events.iter().any(|e| e["kind"] == "approval.granted"), scenario["granted"].as_bool().unwrap(), "{label}");
        let appended = events[before..].iter().map(|e| e["kind"].clone()).collect::<Vec<_>>();
        let expected_tail = scenario["kinds"].as_array().unwrap();
        let expected_appended = &expected_tail[expected_tail.len() - scenario["journaledAfter"].as_u64().unwrap() as usize..];
        assert_eq!(appended, expected_appended, "{label}: what the old run's journal gained");
        if let Some(next) = &next {
            wait_settled(&s.rt, &s.ctx, next);
        }
    }
}

/// f67 (pas 2, lot 3, 20 Nov 2026): the agent asked a question, the app
/// restarted before the person answered, and the answer then said "no longer
/// waiting" while a late Allow / Deny continued the conversation. An answer
/// nobody waits for now continues it the same way: one new turn in the same
/// conversation whose words are the person's answers; a second click joins it.
#[test]
fn f67_a_late_answer_to_the_agents_question_resumes_the_conversation() {
    a_late_answer_resumes_the_conversation("codex", "question");
}

/// SOL-24n 0008 (drum-12 on 1.1.74.10): after a graceful restart the run still
/// read "waiting for your answer"; the answer was recorded on it, the run was
/// then written interrupted and nothing went on ("could not send your answer").
/// Now the answer reconciles the run first and is carried as a new turn, for a
/// Claude agent and a Codex agent alike.
#[test]
fn sol_24n_an_answer_after_a_restart_that_left_the_question_waiting_resumes_the_conversation() {
    for harness in ["claude-code", "codex"] {
        a_late_answer_resumes_the_conversation(harness, "question_unreconciled");
    }
}

/// SOL-24n 0008: an answer already recorded on a run a restart then cut (the
/// journal of drum-12) is still carried when the person answers again.
#[test]
fn sol_24n_an_answer_recorded_then_cut_by_a_restart_is_still_carried() {
    a_late_answer_resumes_the_conversation("claude-code", "question_answered_then_cut");
}

fn a_late_answer_resumes_the_conversation(harness: &str, card: &str) {
    let f = node();
    let questions = json!([{"id":"q1","header":"Database","prompt":"Which database should I use?","multiSelect":false,"allowOther":true,
        "options":[{"id":"pg","label":"PostgreSQL"},{"id":"lite","label":"SQLite"}]}]);
    let s = scene_with_card(&f, harness, false, Some((card, &questions)));
    let routes = Arc::new(Routes { rt: s.rt.clone(), calls: Mutex::new(vec![]), refuse_start: false, hang_execution: false });
    let ports = Arc::new(Ports {
        inner: NativeRecoveryChoicePorts { runtime: s.rt.clone(), transport: RouteTransport::new(routes.clone()) },
        aborted: Mutex::new(vec![]),
        bound: Duration::from_secs(30),
    });
    let service = RunsService::new(s.rt.clone()).with_recovery(ports);
    let post = |body: &Value| {
        let response = service
            .dispatch(&s.ctx, &AgentRequest {
                method: "POST".into(),
                path: format!("/api/codevalanche-desktop/agent/runs/{}/question", s.run),
                query: BTreeMap::new(),
                query_pairs: vec![],
                headers: BTreeMap::new(),
                body: BodyState::Json(body.clone()),
                cancelled: Arc::new(AtomicBool::new(false)),
            }, &Lease)
            .unwrap();
        (response.status, serde_json::from_slice::<Value>(&response.body).unwrap())
    };
    let answer = json!({"requestId":"native_codex_question_1","answers":{"q1":{"selectedOptionIds":["pg"],"freeText":"with the default port"}},
        "resumePrompt":"These are my answers to your question. Continue where you left off. My earlier instructions still apply."});
    // An answer to another question, or one the card does not allow, is refused as before.
    let (_, wrong) = post(&json!({"requestId":"native_codex_question_9","answers":answer["answers"]}));
    assert_eq!(wrong["ok"], false, "{wrong}");
    let (_, invalid) = post(&json!({"requestId":"native_codex_question_1","answers":{"q1":{"selectedOptionIds":["mysql"]}}}));
    assert_eq!(invalid["ok"], false, "{invalid}");
    assert!(routes.calls.lock().unwrap().is_empty(), "nothing started for a refused answer");

    let (status, first) = post(&answer);
    assert_eq!((status, &first["ok"], &first["resumed"]), (200, &json!(true), &json!(true)), "{first}");
    let next = first["nextRunId"].as_str().expect("the turn that carries the answer").to_owned();
    // The double click joins the same turn.
    let (_, second) = post(&answer);
    assert_eq!(second["nextRunId"], json!(next), "{second}");
    let calls = routes.calls.lock().unwrap().clone();
    let started: Vec<_> = calls.iter().filter(|(path, _)| path == "/api/codevalanche-desktop/agent/runs").collect();
    assert_eq!(started.len(), 1, "one answer starts one turn");
    assert_eq!(started[0].1["workspace"]["conversationId"], "conversation_fixture");
    let prompt = started[0].1["acceptedPrompt"].as_str().unwrap_or_default().to_owned();
    assert!(prompt.starts_with("These are my answers to your question."), "{prompt}");
    assert!(prompt.contains("Which database should I use?: PostgreSQL; with the default port"), "{prompt}");
    let state = s.rt.state(&s.ctx, &s.run).unwrap().try_value().unwrap();
    assert_eq!(state["recovery"]["handoffRunId"].as_str(), Some(next.as_str()), "the old run points at the turn that carries the answer");
    wait_settled(&s.rt, &s.ctx, &next);
}

/// The English sentence built for a caller that sent none, over the shapes a
/// native request can take (`buildCodevalancheDesktopUnwaitedApprovalPrompt`).
#[test]
fn the_fallback_sentence_for_a_late_answer_is_the_node_one() {
    let oracle: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/unwaited-approval-node.json")).unwrap();
    for case in oracle["prompts"].as_array().unwrap() {
        let built = codevalanche_agent_runtime::http::runs::unwaited_approval::unwaited_prompt(case["decision"] == "deny", &case["native"]);
        assert_eq!(built, case["prompt"].as_str().unwrap(), "{}", case["native"]);
    }
}
