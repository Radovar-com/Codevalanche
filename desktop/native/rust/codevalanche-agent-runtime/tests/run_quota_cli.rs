//! Claude CLI subscription quota from the native producer facts.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::runtime::quota_cli::{self, ClaudeQuotaObservation, ClaudeQuotaRoute};

fn observation(input: &Value) -> ClaudeQuotaObservation {
    ClaudeQuotaObservation {
        rate_limit: input["rateLimit"].clone(),
        assistant_message: input["assistantMessage"].as_str().unwrap_or("").into(),
        has_terminal_result: input["hasTerminalResult"] == true,
        has_terminal_outcome: input["hasTerminalOutcome"] == true,
        session_id: input["sessionId"].as_str().map(str::to_owned),
        collector_failure: true,
        pending_background_tasks: 0,
        native_exit: Some(1),
    }
}

#[test]
fn only_the_provider_failure_branch_on_the_subscription_route_reaches_the_producer() {
    let rejected = json!({"rateLimit":{"status":"rejected","rateLimitType":"five_hour","resetsAt":1793280000},"hasTerminalOutcome":true,"sessionId":"11111111-1111-4111-8111-111111111111"});
    let route = ClaudeQuotaRoute {
        model_id: "anthropic-cli:claude-x".into(),
        goal: "words".into(),
        reasoning_effort: None,
    };
    let now = "2026-10-29T10:00:00.000Z";
    let base = observation(&rejected);
    assert!(quota_cli::claude_cli_failure_quota(&base, &route, true, now).is_some());
    // An API-key or gateway route is never parked on a subscription window.
    assert!(quota_cli::claude_cli_failure_quota(&base, &route, false, now).is_none());
    // A clean successful turn is not the failure branch.
    let clean = ClaudeQuotaObservation {
        has_terminal_result: true,
        collector_failure: false,
        native_exit: Some(0),
        ..base.clone()
    };
    assert!(quota_cli::claude_cli_failure_quota(&clean, &route, true, now).is_none());
    // Exit 0 without a successful terminal result is still the failure branch.
    let missing = ClaudeQuotaObservation {
        collector_failure: false,
        native_exit: Some(0),
        ..base.clone()
    };
    assert!(quota_cli::claude_cli_failure_quota(&missing, &route, true, now).is_some());
    // Native background work interrupted precedes the quota door.
    let background = ClaudeQuotaObservation {
        collector_failure: false,
        pending_background_tasks: 1,
        ..base.clone()
    };
    assert!(quota_cli::claude_cli_failure_quota(&background, &route, true, now).is_none());
    // Error text that names a limit is not a typed native fact (CT-02).
    let text_only = ClaudeQuotaObservation {
        rate_limit: Value::Null,
        assistant_message: "429 rate limit reached".into(),
        ..base.clone()
    };
    assert!(quota_cli::claude_cli_failure_quota(&text_only, &route, true, now).is_none());
    assert!(quota_cli::claude_subscription_route(&ModelChoice {
        connection_id: "c".into(),
        driver_id: "anthropic-cli".into(),
        model_id: "m".into(),
        harness_id: "claude-code".into(),
    }));
    assert!(!quota_cli::claude_subscription_route(&ModelChoice {
        connection_id: "c".into(),
        driver_id: "anthropic".into(),
        model_id: "m".into(),
        harness_id: "claude-code".into(),
    }));
}

/// The last: its CLI ended on the limit and what the agent started still runs in its Job.
struct ClaudeQuotaActor(Value, bool, bool);
impl ActorFactory for ClaudeQuotaActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        let rate = self.0.clone();
        let (terminal, leaves) = (self.1, self.2);
        std::thread::spawn(move || {
            resources
                .sink
                .quota_observation(ClaudeQuotaObservation {
                    rate_limit: rate,
                    assistant_message: String::new(),
                    has_terminal_result: false,
                    has_terminal_outcome: terminal,
                    session_id: Some("11111111-1111-4111-8111-111111111111".into()),
                    collector_failure: true,
                    pending_background_tasks: 0,
                    native_exit: None,
                })
                .unwrap();
            resources
                .sink
                .result(ActorResult {
                    identity: None,
                    answer: String::new(),
                    outcome: ActorOutcome::Failed("Claude AI usage limit reached".into()),
                    usage: None,
                    context: None,
                })
                .unwrap();
            if leaves {
                inbox.set_cli_ended();
                inbox.set_retained(true);
            }
            done.send(ActorCompletion {
                closure_confirmed: true,
                answered_at_stop: false,
                failure: None,
            })
            .unwrap();
            while leaves && !inbox.retire_requested() {
                std::thread::park_timeout(std::time::Duration::from_millis(5));
            }
            inbox.set_retained(false);
        });
        Ok(RunningActor { handle, completion })
    }
}
struct FixtureCliModel(ModelFacts, std::path::PathBuf);
impl ModelReservation for FixtureCliModel {
    fn facts(&self) -> &ModelFacts {
        &self.0
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        // Identity only: the fixture actor never spawns it.
        Ok(LaunchMaterial {
            executable: self.1.join("fixture-cli"),
            args: args.to_vec(),
            cwd: self.1.clone(),
            environment: Default::default(),
        })
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct FixtureCliAi(std::path::PathBuf);
impl NativeAiPort for FixtureCliAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("admission must not invoke model")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        Ok(ModelAdmission::Ready(Arc::new(FixtureCliModel(
            ModelFacts {
                choice: request.choice.clone(),
                account: if request.choice.harness_id == "codex" { json!("acct_fixture") } else { Value::Null },
                bound_usage: BoundUsage::Unknown,
                model: Value::Null,
                connection: Value::Null,
                credential_generation: "fixture".into(),
            },
            self.0.clone(),
        ))))
    }
}
struct ClaudePlans(Arc<Owners>);
impl ActorPlanOwner for ClaudePlans {
    fn observe_result(
        &self,
        c: &AgentContext,
        s: &RunScope,
        r: &NativeToolRequest,
        m: &dyn ModelReservation,
        a: &ActorResult,
    ) -> AgentResult<()> {
        self.0.observe_result(c, s, r, m, a)
    }
    fn prepare(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        if let Some(replay) = &request.quota_replay {
            assert_eq!(replay.provider_request.as_object().unwrap().len(), 8);
            assert_eq!(replay.provider_request["prompt"], "Fix the bug");
            assert_eq!(request.input["prompt"], "Fix the bug");
        }
        Ok(NativeActorPlan::Claude(
            codevalanche_agent_runtime::actors::claude::ClaudeRun {
                helper: self.0.root.join("helper"),
                launch_options: json!({"model":"claude-sonnet-4-5"}),
                collector_options: json!({}),
                initial_input: json!({}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            },
        ))
    }
}
fn quota_run(rate: Value, driver: &str) -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String) {
    quota_run_leaving(rate, driver, false)
}
fn quota_run_leaving(rate: Value, driver: &str, leaves: bool) -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String) {
    let (temp, mut rt, mut ctx, _, log) = execution_fixture(Arc::new(ClaudeQuotaActor(rate, true, leaves)), false);
    let owners = Arc::new(Owners {
        log,
        root: temp.path().into(),
    });
    let services = &mut Arc::get_mut(&mut rt).expect("fixture runtime not yet shared").services;
    services.plans = Arc::new(ClaudePlans(owners));
    services.ai = Arc::new(FixtureCliAi(temp.path().into()));
    ctx.request_id = "request_claude_quota".into();
    let run=rt.admit(&ctx,&json!({"action":"start_run","serverRunId":"run_claude_quota","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"Fix the bug"})).unwrap().run_id;
    rt.request_tool(&ctx,&run,&json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Fix the bug","displayPrompt":"Fix the bug","selectedModelId":format!("{driver}:claude-sonnet-4-5"),"reasoningEffort":"high","modelChoice":{"connectionId":"fixture","driverId":driver,"modelId":"claude-sonnet-4-5","harnessId":"claude-code"}}})).unwrap();
    (temp, rt, ctx, run)
}
fn stored_provider_request(root: &std::path::Path) -> Option<Value> {
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).ok()?.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if let Ok(text) = std::fs::read_to_string(&path) {
                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                    if value.get("providerRequest").is_some_and(|p| !p.is_null()) {
                        return Some(value["providerRequest"].clone());
                    }
                }
            }
        }
    }
    None
}

#[test]
fn native_claude_rejected_subscription_window_pauses_the_run_with_the_exact_snapshot() {
    let rate = json!({"status":"rejected","rateLimitType":"five_hour","resetsAt":1793280000});
    let (temp, rt, ctx, run) = quota_run(rate, "anthropic-cli");
    rt.execute(&ctx, &run).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(), "{status:?}");
    let pause = status.quota_pause.expect("signed quota checkpoint");
    assert_eq!(pause["provider"], "anthropic-cli");
    assert_eq!(pause["authRoute"], "claude_subscription");
    assert_eq!(pause["modelId"], "anthropic-cli:claude-sonnet-4-5");
    assert_eq!(pause["resetAt"], "2026-10-29T13:20:00.000Z");
    assert_eq!(pause["rateLimitType"], "five_hour");
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "running", "{state}");
    let tool = &state["toolCalls"][0];
    assert_eq!(tool["status"], "resolved");
    let details = &tool["output"]["codevalancheSubscriptionQuota"]["details"];
    assert_eq!(details["promptAccepted"], true);
    assert_eq!(details["partialOutput"], false);
    assert_eq!(details["continuity"]["kind"], "claude_session");
    let events = rt.store.read_run(&run).unwrap();
    let exited = events.iter().find(|e| e["kind"] == "tool.exited").unwrap();
    assert_eq!(exited["payload"]["exitCode"], 1);
    assert!(events.iter().any(|e| e["kind"] == "run.checkpointed"));
    assert!(!events.iter().any(|e| e["kind"] == "tool.failed" || e["kind"] == "run.failed"));
    assert_eq!(
        stored_provider_request(temp.path()).expect("stored provider request snapshot"),
        json!({"modelId":"anthropic-cli:claude-sonnet-4-5","prompt":"Fix the bug","systemInstruction":null,"responseFormat":"text","jsonSchema":null,"reasoningEffort":"high","temperature":null,"maxOutputTokens":null})
    );
}

/// N10, 23 Dec 2026: an agent at its limit is what the owner most often gives to another one. What it
/// left running stays reachable after the pause, and is closed before anybody takes the work over.
#[test]
fn what_a_claude_at_its_limit_left_running_is_closed_when_its_work_is_taken_over() {
    let rate = json!({"status":"rejected","rateLimitType":"five_hour","resetsAt":1793280000});
    let (_temp, rt, ctx, run) = quota_run_leaving(rate, "anthropic-cli", true);
    rt.execute(&ctx, &run).unwrap();
    assert!(wait_settled(&rt, &ctx, &run).quota_pause.is_some());
    let close = |wait| rt.close_conversation(&ctx.projects, "workspace_fixture", "conversation_fixture", std::time::Duration::from_secs(wait));
    assert!(!close(0), "asked to end, not proven closed yet");
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !close(0) {
        assert!(std::time::Instant::now() < until, "nobody could reach what it left running");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}
#[test]
fn native_claude_failure_without_typed_rejection_or_off_subscription_stays_a_failure() {
    for (rate, driver) in [
        (json!({"status":"allowed_warning","rateLimitType":"five_hour","resetsAt":1793280000}), "anthropic-cli"),
        (json!({"status":"rejected","rateLimitType":"five_hour","resetsAt":1793280000}), "anthropic"),
        (json!({"status":"rejected","rateLimitType":"five_hour","resetsAt":1793280000,"isUsingOverage":true}), "anthropic-cli"),
    ] {
        let (_temp, rt, ctx, run) = quota_run(rate.clone(), driver);
        rt.execute(&ctx, &run).unwrap();
        let status = wait_settled(&rt, &ctx, &run);
        assert!(status.quota_pause.is_none(), "{rate} {driver}: {status:?}");
        let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
        assert_eq!(state["toolCalls"][0]["status"], "failed", "{rate} {driver}: {state}");
    }
}

#[test]
fn codex_limit_classification_requires_the_protocol_code() {
    use codevalanche_agent_runtime::provider_routes::codex_frame::usage_limit_exceeded;
    assert!(usage_limit_exceeded(&json!({"error": {"codexErrorInfo": "usageLimitExceeded"}})));
    for error in [
        json!({"error": {"message": "You have hit your usage limit."}}),
        json!({"error": {"codexErrorInfo": "rateLimitExceeded"}}),
        json!({"error": {"codexErrorInfo": "contextWindowExceeded"}}),
    ] {
        assert!(!usage_limit_exceeded(&error), "{error}");
    }
}

/// Drives the real actor and collector through the normal stdio relay frames,
/// with a loopback peer in this test process. No external binary is launched.
struct CodexQuotaPeer(Option<Arc<Mutex<Vec<Value>>>>);

impl codevalanche_agent_process::HelperRunner for CodexQuotaPeer {
    fn run(
        &self,
        command: &mut std::process::Command,
        _: std::time::Duration,
        _: usize,
        cancel: &std::sync::atomic::AtomicBool,
        started: std::sync::mpsc::SyncSender<Result<(), codevalanche_agent_process::ProbeError>>,
    ) -> Result<codevalanche_agent_process::ProbeOutput, codevalanche_agent_process::ProbeError> {
        use codevalanche_agent_process::{read_frame, write_frame, ProbeError, ProbeOutput};
        use std::{io::Write, net::{Ipv4Addr, TcpStream}, sync::atomic::Ordering, time::{Duration, Instant}};
        let args: Vec<_> = command.get_args().map(|arg| arg.to_str().unwrap()).collect();
        assert_eq!(args.len(), 3);
        assert_eq!(args[0], "--agent-stdio");
        let port = args[1].parse::<u16>().unwrap();
        let token: Vec<_> = (0..64).step_by(2)
            .map(|i| u8::from_str_radix(&args[2][i..i + 2], 16).unwrap())
            .collect();
        let mut socket = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).map_err(|_| ProbeError::Io)?;
        socket.set_read_timeout(Some(Duration::from_secs(3))).map_err(|_| ProbeError::Io)?;
        started.send(Ok(())).map_err(|_| ProbeError::Cancelled)?;
        socket.write_all(&token).map_err(|_| ProbeError::Io)?;
        let (kind, setup) = read_frame(&mut socket).map_err(|_| ProbeError::Io)?;
        assert_eq!(kind, 0);
        let setup: Value = serde_json::from_slice(&setup).unwrap();
        let ready = if setup["retainContainmentAfterExit"] == true {
            "ready-child-exit-retain-v1"
        } else if setup["observeDirectChildExit"] == true {
            "ready-child-exit-v1"
        } else {
            "ready"
        };
        write_frame(&mut socket, 0, ready.as_bytes()).map_err(|_| ProbeError::Io)?;
        loop {
            let (kind, bytes) = read_frame(&mut socket).map_err(|_| ProbeError::Io)?;
            assert_eq!(kind, 1);
            let frame: Value = serde_json::from_slice(&bytes).unwrap();
            let id = &frame["id"];
            if id.is_null() { continue; }
            let method = frame["method"].as_str().unwrap();
            let result = match method {
                "initialize" => json!({"userAgent":"codex-fixture"}),
                "account/read" => json!({"account":{"type":"chatgpt","email":"quota@example.invalid","planType":"plus"}}),
                "thread/start" => json!({"thread":{"id":"quota-thread"}}),
                "turn/start" => json!({"turn":{"id":"quota-turn"}}),
                _ => panic!("unexpected Codex request: {method}"),
            };
            let mut output = format!("{}\n", json!({"id":id,"result":result}));
            if let ("turn/start", Some(sent)) = (method, &self.0) {
                sent.lock().unwrap().push(frame["params"]["input"][0]["text"].clone());
                // Codex asks its client for the time; the app answers by itself and the turn goes on.
                output.push_str(&format!("{}\n", json!({"id":"time","method":"currentTime/read","params":{}})));
                write_frame(&mut socket, 1, std::mem::take(&mut output).as_bytes()).map_err(|_| ProbeError::Io)?;
                let (_, reply) = read_frame(&mut socket).map_err(|_| ProbeError::Io)?;
                let reply: Value = serde_json::from_slice(&reply).unwrap();
                assert_eq!(reply["id"], "time");
                assert!(reply["result"]["currentTimeAt"].as_i64().is_some_and(|at| (1_700_000_000..10_000_000_000).contains(&at)), "seconds: {reply}");
                for notification in [
                    json!({"method":"item/completed","params":{"threadId":"quota-thread","turnId":"quota-turn","item":{"id":"answer","type":"agentMessage","text":"Done","phase":"final_answer"}}}),
                    json!({"method":"turn/completed","params":{"threadId":"quota-thread","turn":{"id":"quota-turn","status":"completed","items":[]}}}),
                ] {
                    output.push_str(&format!("{notification}\n"));
                }
            } else if method == "turn/start" {
                let error = json!({"message":"Fixture usage limit reached.","codexErrorInfo":"usageLimitExceeded","additionalDetails":null});
                for notification in [
                    json!({"method":"account/rateLimits/updated","params":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":100,"windowDurationMins":300,"resetsAt":1793280000}}}}),
                    json!({"method":"error","params":{"threadId":"quota-thread","turnId":"quota-turn","willRetry":false,"error":error}}),
                    json!({"method":"turn/completed","params":{"threadId":"quota-thread","turn":{"id":"quota-turn","status":"failed","error":error}}}),
                ] {
                    output.push_str(&format!("{notification}\n"));
                }
            }
            write_frame(&mut socket, 1, output.as_bytes()).map_err(|_| ProbeError::Io)?;
            if method == "turn/start" { break; }
        }
        let deadline = Instant::now() + Duration::from_secs(3);
        while !cancel.load(Ordering::Acquire) {
            if Instant::now() >= deadline { return Err(ProbeError::TimedOut); }
            std::thread::sleep(Duration::from_millis(2));
        }
        Ok(ProbeOutput { success: true, stdout: Vec::new() })
    }
}

struct CodexFixtureAuthority;
impl ActorAuthority for CodexFixtureAuthority {
    fn before_setup(&self) -> std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
}

struct WireCodexActor(Option<Arc<Mutex<Vec<Value>>>>);
impl ActorFactory for WireCodexActor {
    fn start(&self, mut resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        let NativeActorPlan::Codex(plan) = plan else { panic!("expected the Codex actor plan"); };
        resources.runner = Arc::new(CodexQuotaPeer(self.0.clone()));
        resources.authority = Arc::new(CodexFixtureAuthority);
        Ok(codevalanche_agent_runtime::actors::codex::spawn(resources, plan, 4))
    }
}

struct CodexQuotaPlans(std::path::PathBuf);
impl ActorPlanOwner for CodexQuotaPlans {
    fn observe_result(
        &self, _: &AgentContext, _: &RunScope, _: &NativeToolRequest, _: &dyn ModelReservation, _: &ActorResult,
    ) -> AgentResult<()> {
        Ok(())
    }
    fn prepare(
        &self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, request: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        use codevalanche_agent_runtime::actors::codex::{CodexOperation, CodexRun, CodexStartup, ThreadAction};
        if let Some(replay) = &request.quota_replay {
            assert_eq!(request.input["prompt"], replay.provider_request["prompt"]);
        }
        Ok(NativeActorPlan::Codex(CodexRun {
            helper: self.0.join("relay-fixture"),
            args: vec!["app-server".into(), "--stdio".into()],
            initialize: json!({"clientInfo":{"name":"quota-fixture","version":"1"}}),
            thread: ThreadAction::Start(json!({})),
            turn: json!({"input":[{"type":"text","text":request.input["prompt"]}]}),
            startup: CodexStartup::default(),
            operation: CodexOperation::Turn,
            known_secrets: Vec::new(),
            base_time_ms: 0,
            image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
            plugin: None,
        }))
    }
}

struct NoWorkspaceChanges;
impl quota::QuotaEffectMark for NoWorkspaceChanges {
    fn assess(&self) -> AgentResult<(Value, Value)> {
        let unchanged = json!({"status":"available","sha256":"b".repeat(64),"fileCount":0,"totalBytes":0});
        Ok((unchanged.clone(), unchanged))
    }
}

struct CodexQuotaRoots(std::path::PathBuf);
impl quota::QuotaNativeOwner for CodexQuotaRoots {
    fn roots(&self, _: &AgentContext, _: &RunScope, _: &str) -> AgentResult<quota::QuotaRoots> {
        Ok(quota::QuotaRoots {
            metadata_root: self.0.join(".creator"),
            authority_root: self.0.join("quota-authority"),
        })
    }
    fn watermark(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Box<dyn quota::QuotaEffectMark>> {
        Ok(Box::new(NoWorkspaceChanges))
    }
    fn readiness(&self, ctx: &AgentContext, _: &RunScope, checkpoint: &Value) -> AgentResult<Value> {
        let evidence = json!("ready");
        Ok(json!({
            "format":"codevalanche-workspace-subscription-quota-readiness/v1",
            "provider":checkpoint["provider"], "modelId":checkpoint["modelId"], "authRoute":checkpoint["authRoute"],
            "subscriptionIdentitySha256":"a".repeat(64), "status":"ready", "observedAt":ctx.now,
            "resetAt":checkpoint["attempts"][0]["resetAt"], "evidence":evidence,
            "evidenceSha256":codevalanche_agent_control::sha256_text(&codevalanche_agent_control::canonical_json(&evidence))
        }))
    }
}

fn parked_codex(id: &str) -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String, ExecutionStatus) {
    parked_codex_with(id, codex_profile::BEFORE, |root| (codex_profile::explicit("cvconn_default"), Arc::new(FixtureCliAi(root.into()))))
}

#[path = "support/quota_codex_profile.rs"]
mod codex_profile;

fn parked_codex_with(
    id: &str,
    observed: &'static str,
    pick: impl FnOnce(&std::path::Path) -> (Value, Arc<dyn NativeAiPort>),
) -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String, ExecutionStatus) {
    let (temp, mut runtime, mut ctx, _, _) = execution_fixture(Arc::new(WireCodexActor(None)), false);
    let instance = Arc::get_mut(&mut runtime).unwrap();
    instance.clock = Arc::new(codex_profile::FixedClock(observed));
    let services = &mut instance.services;
    services.plans = Arc::new(CodexQuotaPlans(temp.path().into()));
    let (input, ai) = pick(temp.path());
    services.ai = ai;
    services.quota = Arc::new(quota::QuotaService::new(Arc::new(CodexQuotaRoots(temp.path().into()))));
    ctx.request_id = "request_codex_quota".into();
    let run = runtime.admit(&ctx, &json!({
        "action":"start_run", "serverRunId":id,
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},
        "acceptedPrompt":"Fix the bug"
    })).unwrap().run_id;
    runtime.request_tool(&ctx, &run, &json!({
        "capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":input
    })).unwrap();
    runtime.execute(&ctx, &run).unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let observed = loop {
        let status = runtime.execution_status(&ctx, &run).unwrap();
        if !status.running { break status; }
        if std::time::Instant::now() >= deadline {
            let events = runtime.store.read_run(&run).unwrap();
            let tail = events.iter().rev().take(4).map(|event| &event["kind"]).collect::<Vec<_>>();
            panic!("Codex quota fixture did not settle: {status:?}, recent event kinds {tail:?}");
        }
        std::thread::park_timeout(std::time::Duration::from_millis(10));
    };
    (temp, runtime, ctx, run, observed)
}

#[test]
fn native_codex_typed_rejection_before_output_parks_the_same_run() {
    let (_temp, runtime, ctx, run, observed) = parked_codex("run_codex_quota");
    let events = runtime.store.read_run(&run).unwrap();
    assert!(events.iter().any(|event| {
        event["kind"] == "evidence.added" && event["payload"]["content"].as_str()
            .and_then(|content| serde_json::from_str::<Value>(content).ok())
            .is_some_and(|frame| frame["eventType"] == "error" && frame["raw"]["error"]["codexErrorInfo"] == "usageLimitExceeded")
    }), "the real Codex actor must have observed the typed error before asserting the pause");
    let checkpoint = observed.quota_pause.expect("typed Codex exhaustion must produce a signed checkpoint");
    assert_eq!(checkpoint["status"], "paused_quota");
    assert_eq!(checkpoint["provider"], "codex");
    assert_eq!(checkpoint["authRoute"], "codex_chatgpt_subscription");
    assert_eq!(checkpoint["resumePolicy"], "redispatch_same_request");
    assert_eq!(checkpoint["resetAt"], "2026-10-29T13:20:00.000Z");
    assert_eq!(runtime.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "running");
    assert!(events.iter().any(|event| event["kind"] == "run.checkpointed"));
    assert!(!events.iter().any(|event| event["kind"] == "tool.failed" || event["kind"] == "run.failed"));
    // The parked run keeps its host reservation for the resume: settling it
    // needs a terminal event the pause does not have, and the refusal stuck to
    // the run made every later resume fail (Missions T407, 8 Nov 2026).
    assert!(!SETTLED_RUNS.lock().unwrap().iter().any(|id| id == &run), "a parked run is not settled");
    assert_eq!(observed.publication_error, None);
}

struct ResumeHost;
impl NativeRunHost for ResumeHost {
    fn lock_admission(&self, _: &AgentContext, _: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        Ok(Box::new(Guard))
    }
    fn reserve(&self, _: &AgentContext, _: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        panic!("resuming must not admit another run")
    }
    fn recover(&self, _: &AgentContext, _: &RunScope, binding: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        Ok(Arc::new(Reservation { binding: binding.clone() }))
    }
    fn retained_handoff(&self, _: &AgentContext, _: &dyn RunReservation, _: &dyn RunReservation)
        -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>> {
        panic!("no handoff")
    }
}

// The catalog can resolve the requested choice to a replacement primary connection.
struct ResumeAi(std::path::PathBuf, &'static str);
impl NativeAiPort for ResumeAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("metadata not used")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        assert_eq!(request.choice.connection_id, "cvconn_default");
        Ok(ModelAdmission::Ready(Arc::new(FixtureCliModel(ModelFacts {
            choice: request.choice.clone(), account: Value::Null, bound_usage: BoundUsage::Unknown,
            model: Value::Null, connection: json!({"connectionId":self.1,"driverId":"codex"}),
            credential_generation: "fixture".into(),
        }, self.0.clone()))))
    }
}

fn restart_quota(root: &std::path::Path, connection: &'static str, sent: Arc<Mutex<Vec<Value>>>) -> Arc<NativeRuntime> {
    let store = RuntimeStore::open(JournalConfig {
        root_dir: root.join("journal"), owner_id: "fixture-owner".into(),
        external_key: None, created_at: "2026-10-28T13:00:00.000Z".into(),
    }).unwrap();
    let mut services = fixture_services(root);
    services.host = Arc::new(ResumeHost);
    services.ai = Arc::new(ResumeAi(root.into(), connection));
    services.plans = Arc::new(CodexQuotaPlans(root.into()));
    services.actors = Arc::new(WireCodexActor(Some(sent)));
    services.quota = Arc::new(quota::QuotaService::new(Arc::new(CodexQuotaRoots(root.into()))));
    NativeRuntime::new(store, services, Arc::new(RealClock))
}

fn resume_after_restart(case: &str, cancel: bool, connection: &'static str, expected: &[Value]) {
    let (temp, runtime, ctx, id, status) = parked_codex(case);
    assert_eq!(status.quota_pause.unwrap()["status"], "paused_quota");
    drop(runtime);
    let sent = Arc::new(Mutex::new(Vec::new()));
    if cancel {
        let opened = restart_quota(temp.path(), "cvconn_default", sent.clone());
        let outcome = opened.cancel_with_outcome(&ctx, &id, "user").unwrap();
        assert!(outcome.queue_pause.paused);
        let stopped = outcome.result.unwrap().try_value().unwrap();
        assert_eq!(stopped["status"], "cancelled");
    }
    for _ in 0..2 {
        let opened = restart_quota(temp.path(), connection, sent.clone());
        for _ in 0..2 {
            let report = opened.sweep_resumable_runs(&ctx);
            let status = wait_settled(&opened, &ctx, &id);
            let state = opened.state(&ctx, &id).unwrap().try_value().unwrap();
            if cancel {
                assert_eq!(state["status"], "cancelled");
                assert!(opened.stop_facts(&ctx, &id).unwrap().confirmed_seq.is_some());
            } else if connection != "cvconn_default" {
                assert_eq!(state["failedReason"], "native_account_credentials_stale");
            } else {
                assert_eq!(state["status"], "finished", "{status:?} {} {}", report.to_json(), state["failedReason"]);
            }
        }
    }
    println!("{case}: {} messages", sent.lock().unwrap().len());
    assert_eq!(sent.lock().unwrap().as_slice(), expected);
}

#[test]
fn quota_restart_cancelled_even_with_a_replacement_account() {
    resume_after_restart("quota_cancel", true, "cvconn_default", &[]);
    resume_after_restart("quota_cancel_switch", true, "other", &[]);
}

#[test]
fn quota_restart_never_replays_on_a_replacement_account() {
    resume_after_restart("quota_switch", false, "other", &[]);
}

#[test]
fn quota_restart_valid_redispatch_is_exactly_once() {
    resume_after_restart("quota_ready", false, "cvconn_default", &[json!("Fix the bug")]);
}

#[test]
fn quota_restart_cancel_before_closing_clears_the_live_pause_too() {
    let (temp, runtime, ctx, id, status) = parked_codex("quota_cancel_live");
    assert_eq!(status.quota_pause.unwrap()["status"], "paused_quota");
    let outcome = runtime.cancel_with_outcome(&ctx, &id, "user").unwrap();
    assert!(outcome.queue_pause.paused);
    assert_eq!(outcome.result.unwrap().try_value().unwrap()["status"], "cancelled");
    let live = runtime.execution_status(&ctx, &id).unwrap();
    drop(runtime);
    let sent = Arc::new(Mutex::new(Vec::new()));
    let opened = restart_quota(temp.path(), "other", sent.clone());
    assert!(opened.sweep_resumable_runs(&ctx).attempts.is_empty());
    assert!(sent.lock().unwrap().is_empty());
    assert!(live.quota_pause.is_none() && live.quota_pause_error.is_none(), "{live:?}");
}

const PROFILE: &str = "acct_0123abcd";
const ORIGINAL: &str = "a@example.invalid";

fn claude_profile(account: &str) -> Value {
    let id = codevalanche_ai_connections::accounts::profiles::connection_id("anthropic-cli", account);
    json!({"profileId":PROFILE, "signedIn":true, "connectionId":id, "accountRef":account})
}

struct ProfileAi(std::path::PathBuf, Value);
impl NativeAiPort for ProfileAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("no catalog lookup")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        Ok(ModelAdmission::Ready(Arc::new(FixtureCliModel(ModelFacts {
            choice: request.choice.clone(), account: self.1["accountRef"].clone(),
            connection: self.1.clone(), model: Value::Null,
            bound_usage: BoundUsage::Unknown, credential_generation: "fixture".into(),
        }, self.0.clone()))))
    }
}

struct ClaudeRetry(Arc<std::sync::atomic::AtomicUsize>);
impl ActorFactory for ClaudeRetry {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        assert!(matches!(plan, NativeActorPlan::Claude(_)));
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            resources.sink.result(ActorResult {
                identity: None, answer: "Done".into(), outcome: ActorOutcome::Completed,
                usage: None, context: None,
            }).unwrap();
            done.send(ActorCompletion { closure_confirmed:true, answered_at_stop:false, failure:None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}

fn claude_profile_restart(case: &str, initial: Value, mut current: Value, expected: usize) {
    use codevalanche_ai_connections::configured::identity::{ensure_account, ensure_slot, Env};
    let rate = json!({"status":"rejected","rateLimitType":"five_hour","resetsAt":1793280000});
    let (root, mut rt, mut ctx, _, log) = execution_fixture(Arc::new(ClaudeQuotaActor(rate, false, false)), false);
    let env = Env::new(root.path().to_str());
    std::fs::create_dir_all(root.path().join("claude-account-profiles").join(PROFILE)).unwrap();
    let automatic = case.starts_with("automatic");
    let primary = case.starts_with("primary");
    let configured = if automatic || primary {
        ensure_slot(&env, "claude-primary").unwrap()
    } else {
        ensure_account(&env, "claude-code", PROFILE).unwrap()
    };
    assert!(codevalanche_ai_connections::configured::schema::instance_id_str(&configured));
    let original = claude_profile(ORIGINAL);
    let physical = original["connectionId"].as_str().unwrap();
    assert_ne!(configured, physical);
    let direct = case == "legacy_direct";
    let logical = if direct { physical } else { &configured };
    let has_proof = automatic || (!direct && initial == original);
    let mut initial = initial;
    let mut input = json!({"prompt":"Fix the bug","displayPrompt":"Fix the bug",
        "modelChoice":{"connectionId":logical,"driverId":"anthropic-cli","harnessId":"claude-code"}});
    if primary {
        let row = |account: &Value| json!({"connectionId":logical, "driverId":"anthropic-cli",
            "accountRef":account["accountRef"]});
        initial = row(&initial);
        current = row(&current);
    }
    if automatic {
        let lease = |account: &Value| json!({"connectionId":logical, "driverId":"anthropic-cli",
            "signedIn":true, "usageConnectionId":account["connectionId"]});
        initial = lease(&initial);
        current = lease(&current);
        input["modelChoice"]["kind"] = json!("agent_default");
    } else {
        input["selectedModelId"] = json!("anthropic-cli:claude-sonnet-4-5");
        input["modelChoice"]["modelId"] = json!("claude-sonnet-4-5");
    }
    if current.is_null() { current = json!({"connectionId":logical,"driverId":"anthropic-cli"}); }
    let owners = Arc::new(Owners { log, root: root.path().into() });
    let services = &mut Arc::get_mut(&mut rt).unwrap().services;
    services.plans = Arc::new(ClaudePlans(owners.clone()));
    services.ai = Arc::new(ProfileAi(root.path().into(), initial));
    services.quota = Arc::new(quota::QuotaService::new(Arc::new(CodexQuotaRoots(root.path().into()))));
    ctx.request_id = format!("request_{case}");
    let id = rt.admit(&ctx, &json!({
        "action":"start_run","serverRunId":case,"goal":"Fix the bug",
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",root.path().display()),"conversationId":"conversation_fixture"}
    })).unwrap().run_id;
    rt.request_tool(&ctx, &id, &json!({
        "capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":input
    })).unwrap();
    rt.execute(&ctx, &id).unwrap();
    let pause = wait_settled(&rt, &ctx, &id).quota_pause.unwrap();
    assert_eq!(pause["status"], "paused_quota");
    let snapshot = stored_provider_request(root.path()).unwrap();
    let proof = snapshot["quotaAccountProof"].as_str();
    assert_eq!(proof.map(str::len), has_proof.then_some(64));
    assert_eq!(snapshot.as_object().unwrap().len(), if has_proof { 9 } else { 8 });
    for private in [ORIGINAL, PROFILE, physical, logical] {
        assert!(!snapshot.to_string().contains(private));
    }
    drop(rt);
    let sent = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut opened = restart_quota(root.path(), "cvconn_default", Default::default());
    let services = &mut Arc::get_mut(&mut opened).unwrap().services;
    services.plans = Arc::new(ClaudePlans(owners));
    services.ai = Arc::new(ProfileAi(root.path().into(), current));
    services.actors = Arc::new(ClaudeRetry(sent.clone()));
    for _ in 0..2 {
        opened.sweep_resumable_runs(&ctx);
        wait_settled(&opened, &ctx, &id);
    }
    let state = opened.state(&ctx, &id).unwrap().try_value().unwrap();
    let count = sent.load(std::sync::atomic::Ordering::SeqCst);
    println!("{case}: {count} messages, {} {}", state["status"], state["failedReason"]);
    assert_eq!(count, expected);
    let public = json!([pause, opened.store.read_run(&id).unwrap(), state]).to_string();
    for private in [ORIGINAL, "b@example.invalid", PROFILE, "quotaAccount"].into_iter().chain(proof) {
        assert!(!public.contains(private));
    }
    if !direct { assert!(!public.contains(physical)); }
    if expected == 1 {
        assert_eq!(state["status"], "finished");
    } else {
        assert_eq!(state["failedReason"], "native_account_credentials_stale");
        assert_eq!(state["toolCalls"][0]["input"]["prompt"], "Fix the bug");
        let lineage = codevalanche_agent_runtime::http::runs::start::retry_lineage(
            &opened.store, Some(&json!(id)), &state["workspace"],
        ).unwrap().unwrap();
        assert_eq!(lineage.as_deref(), Some(id.as_str()));
    }
}

#[test]
fn claude_profile_native_default_checks_its_lease() {
    claude_profile_restart("automatic", claude_profile(ORIGINAL), claude_profile(ORIGINAL), 1);
    claude_profile_restart("automatic_switch", claude_profile(ORIGINAL), claude_profile("b@example.invalid"), 0);
}

#[test]
fn claude_profile_explicit_primary_binds_the_original_account() {
    claude_profile_restart("primary", claude_profile(ORIGINAL), claude_profile(ORIGINAL), 1);
    claude_profile_restart("primary_switch", claude_profile(ORIGINAL), claude_profile("b@example.invalid"), 0);
}

#[test]
fn claude_profile_same_account() {
    claude_profile_restart("same_profile", claude_profile(ORIGINAL), claude_profile(ORIGINAL), 1);
    claude_profile_restart("legacy_direct", claude_profile(ORIGINAL), claude_profile(ORIGINAL), 1);
}

#[test]
fn claude_profile_changed_or_missing() {
    claude_profile_restart("changed_account", claude_profile(ORIGINAL), claude_profile("b@example.invalid"), 0);
    claude_profile_restart("missing_proof", json!({}), claude_profile(ORIGINAL), 0);
    claude_profile_restart("slot_only", claude_profile(ORIGINAL), Value::Null, 0);
    claude_profile_restart("legacy_slot_only", json!({}), Value::Null, 0);
}

#[test]
fn claude_profile_requires_consistent_signed_in_identity() {
    let mut switched = claude_profile(ORIGINAL);
    switched["profileId"] = json!("acct_0123abce");
    claude_profile_restart("changed_profile", claude_profile(ORIGINAL), switched, 0);
    let mut stale = claude_profile(ORIGINAL);
    stale["accountRef"] = json!("b@example.invalid");
    claude_profile_restart("stale_hash", claude_profile(ORIGINAL), stale, 0);
    let mut signed_out = claude_profile(ORIGINAL);
    signed_out["signedIn"] = json!(false);
    claude_profile_restart("signed_out", claude_profile(ORIGINAL), signed_out, 0);
}

/// The account's stored reading comes with the reservation, as `Fn2AiPort` hands it over.
struct KnownUsageAi(std::path::PathBuf, i64);
impl NativeAiPort for KnownUsageAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("metadata not used")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        Ok(ModelAdmission::Ready(Arc::new(FixtureCliModel(ModelFacts {
            choice: request.choice.clone(), account: Value::Null, model: Value::Null,
            bound_usage: BoundUsage::Observed(json!({"rateLimitWindows":[
                {"windowName":"primary","windowMinutes":300,"resetsAt":self.1,"usedPercent":100,"observedAt":1}]})),
            connection: json!({"connectionId":"cvconn_default","driverId":"codex"}),
            credential_generation: "fixture".into(),
        }, self.0.clone()))))
    }
}

fn codex_was_started(runtime: &NativeRuntime, run: &str) -> bool {
    runtime.store.read_run(run).unwrap().iter().any(|event| event["kind"] == "evidence.added")
}

#[test]
fn a_codex_account_known_to_be_used_up_waits_without_starting_codex_and_then_answers_once() {
    let (temp, runtime, ctx, run, observed) = parked_codex_with("run_codex_known", codex_profile::BEFORE,
        |root| (codex_profile::explicit("cvconn_default"), Arc::new(KnownUsageAi(root.into(), 1_793_280_000))));
    assert!(!codex_was_started(&runtime, &run), "Codex must not be started on a used-up account");
    let checkpoint = observed.quota_pause.expect("the turn waits for the reset");
    assert_eq!(checkpoint["status"], "paused_quota");
    assert_eq!(checkpoint["resetAt"], "2026-10-29T13:20:00.000Z");
    assert_eq!(checkpoint["resumePolicy"], "redispatch_same_request");
    drop(runtime);
    let sent = Arc::new(Mutex::new(Vec::new()));
    let mut opened = restart_quota(temp.path(), "cvconn_default", sent.clone());
    // A window still marked full does not stop the turn its account has released.
    Arc::get_mut(&mut opened).unwrap().services.ai = Arc::new(KnownUsageAi(temp.path().into(), i64::from(i32::MAX)));
    for _ in 0..2 {
        opened.sweep_resumable_runs(&ctx);
        wait_settled(&opened, &ctx, &run);
    }
    assert_eq!(opened.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");
    assert_eq!(sent.lock().unwrap().as_slice(), &[json!("Fix the bug")]);
}

#[test]
fn a_codex_window_that_has_already_reset_does_not_hold_the_turn() {
    let (_temp, runtime, _ctx, run, _) = parked_codex_with("run_codex_reset", codex_profile::BEFORE,
        |root| (codex_profile::explicit("cvconn_default"), Arc::new(KnownUsageAi(root.into(), 1_793_270_000))));
    assert!(codex_was_started(&runtime, &run));
}
