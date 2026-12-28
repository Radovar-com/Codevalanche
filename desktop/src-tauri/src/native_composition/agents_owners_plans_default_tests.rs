//! L5e: a Codex run that names no model ("Automatic"), planned by the shell's own
//! plan sources and driven through the real actor and process helper against the
//! protocol fixture (a fake `codex app-server`; no account, CLI or network). The
//! Codex executable's identity is pinned to a Windows build, so the production
//! reservation of a Codex default is not reachable from a test on every platform;
//! the reservation here is the one thing a fixture stands in for. The Claude
//! counterpart runs the whole production composition (`agents_e2e_default_tests`).
//!
//! Needs `FN3_AGENT_HELPER` (the process helper) and `FN3_ACTOR_FIXTURE` (the
//! fixture); without them the test says so and checks nothing.
use super::*;
use codevalanche_agent_process::{HelperRunner, ProbeError, ProbeOutput};
use codevalanche_agent_runtime::{
    actors::{ActorAuthority, ActorEventSink, ActorOutcome, ActorResources},
    ports::{BoundUsage, LaunchMaterial, ModelChoice, ModelFacts},
    runtime::{native_plans::NativePlans, ActorPlanOwner, NativeActorPlan},
};
use codevalanche_agent_runtime::actors::codex::ThreadAction;
use std::sync::atomic::{AtomicBool, Ordering};

const CONNECTION: &str = "cvconn_00000105-0000-4000-8000-000000000105";

struct Reservation {
    facts: ModelFacts,
    executable: PathBuf,
    environment: BTreeMap<String, String>,
    workspace: PathBuf,
}
impl ModelReservation for Reservation {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        // The fixture picks its protocol from an argument naming it.
        let mut all = vec!["codex".to_owned()];
        all.extend_from_slice(args);
        Ok(LaunchMaterial { executable: self.executable.clone(), args: all, cwd: self.workspace.clone(), environment: self.environment.clone() })
    }
}

/// The store of the Codex or Claude route, holding the last thread or session recorded.
#[derive(Default)]
struct Kept(std::sync::Mutex<Option<NativeIdentity>>);
impl ContinuityStore for Kept {
    fn read(&self, _: &AgentContext, _: &RunScope, model: &dyn ModelReservation) -> AgentResult<Continuity> {
        Ok(match self.0.lock().unwrap().clone() {
            Some(NativeIdentity::Codex { thread_id, .. }) => Continuity::CodexResume { thread_id },
            Some(NativeIdentity::Claude { session_id }) => Continuity::ClaudeResume { session_id },
            None if model.facts().choice.harness_id == "codex" => Continuity::Fresh,
            None => Continuity::ClaudeStart { session_id: plan_stores::claude_sessions::new_session_id() },
            Some(_) => panic!("a Codex or Claude identity"),
        })
    }
    fn record(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, identity: &NativeIdentity) -> AgentResult<()> {
        *self.0.lock().unwrap() = Some(identity.clone());
        Ok(())
    }
}

/// The shell's plan sources, with the accepted history the stores would hold for the conversation.
struct WithHistory {
    inner: ShellPlanSources,
    history: Value,
}
impl NativePlanSources for WithHistory {
    fn persist_result(&self, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest, model: &dyn ModelReservation, result: &ActorResult, delivery: Option<&Value>) -> AgentResult<()> {
        self.inner.persist_result(ctx, scope, request, model, result, delivery)
    }
    fn known_secrets(&self, ctx: &AgentContext, model: &dyn ModelReservation) -> AgentResult<Vec<String>> {
        self.inner.known_secrets(ctx, model)
    }
    fn historical_attachments(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, run_id: &str, selected: &[Value]) -> AgentResult<HistoricalMaterials> {
        self.inner.historical_attachments(ctx, scope, model, run_id, selected)
    }
    fn transport(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<TransportFacts> {
        self.inner.transport(ctx, scope, model)
    }
    fn conversation(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation) -> AgentResult<ConversationFacts> {
        self.conversation_for_run(ctx, scope, model, "")
    }
    fn conversation_for_run(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, run_id: &str) -> AgentResult<ConversationFacts> {
        let mut facts = self.inner.conversation_for_run(ctx, scope, model, run_id)?;
        facts.history = self.history.clone();
        Ok(facts)
    }
    fn additional_directories(&self, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> AgentResult<Vec<PathBuf>> {
        self.inner.additional_directories(ctx, scope, request)
    }
    fn attachments(&self, ctx: &AgentContext, scope: &RunScope, ids: &[String]) -> AgentResult<Vec<NativeAttachment>> {
        self.inner.attachments(ctx, scope, ids)
    }
    fn image_store(&self, ctx: &AgentContext, scope: &RunScope, run_id: &str) -> AgentResult<actors::codex::ImageStoreFactory> {
        self.inner.image_store(ctx, scope, run_id)
    }
    fn mcp(&self, ctx: &AgentContext, scope: &RunScope, model: &dyn ModelReservation, request: &NativeToolRequest) -> AgentResult<Option<McpPrimitives>> {
        self.inner.mcp(ctx, scope, model, request)
    }
    fn parked(&self, ctx: &AgentContext, scope: &RunScope, request: &NativeToolRequest) -> AgentResult<Option<actors::parked::ParkedContext>> {
        self.inner.parked(ctx, scope, request)
    }
}

/// Fixture-only containment: the supervisor's own owned process, as the agent runtime's protocol tests use it.
struct Runner;
impl HelperRunner for Runner {
    fn run(
        &self,
        command: &mut std::process::Command,
        _: Duration,
        _: usize,
        cancel: &AtomicBool,
        started: std::sync::mpsc::SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        let mut child = codevalanche_process_supervisor::bounded_exchange::OwnedProcess::spawn(command)?;
        let mut stdout = child.take_stdout().ok_or(ProbeError::Io)?;
        let mut stderr = child.take_stderr().ok_or(ProbeError::Io)?;
        let out = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).map(|_| bytes)
        });
        let err = std::thread::spawn(move || {
            let mut bytes = Vec::new();
            stderr.read_to_end(&mut bytes)
        });
        let _ = started.send(Ok(()));
        while !cancel.load(Ordering::Acquire) {
            if child.try_wait().map_err(|_| ProbeError::Io)?.is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        child.terminate();
        let stdout = out.join().map_err(|_| ProbeError::Io)?.map_err(|_| ProbeError::Io)?;
        err.join().map_err(|_| ProbeError::Io)?.map_err(|_| ProbeError::Io)?;
        if cancel.load(Ordering::Acquire) {
            Err(ProbeError::Cancelled)
        } else {
            Ok(ProbeOutput { success: true, stdout })
        }
    }
}
struct Authority;
impl ActorAuthority for Authority {
    fn before_setup(&self) -> std::io::Result<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
#[derive(Default)]
struct Sink(Mutex<Vec<ActorResult>>);
impl ActorEventSink for Sink {
    fn commit(&self, _: Value) -> AgentResult<()> {
        Ok(())
    }
    fn result(&self, result: ActorResult) -> AgentResult<()> {
        self.0.lock().unwrap().push(result);
        Ok(())
    }
}

fn fixture_environment(log: &Path) -> BTreeMap<String, String> {
    let mut environment = BTreeMap::from([
        ("FN3_FIXTURE_LOG".to_owned(), log.to_str().unwrap().to_owned()),
        ("FN3_FIXTURE_AUTO_ANSWER".to_owned(), "1".to_owned()),
    ]);
    #[cfg(windows)]
    environment.insert(
        "SystemRoot".to_owned(),
        std::env::var("FN3_SYSTEM_ROOT").expect("set the explicit Windows system directory for native tests"),
    );
    environment
}

#[cfg(windows)]
#[test]
fn codex_default_fixture_carries_the_explicit_windows_runtime_environment() {
    let root = tempfile::tempdir().unwrap();
    let expected = std::env::var("FN3_SYSTEM_ROOT").expect("set the explicit Windows system directory for native tests");
    let environment = fixture_environment(&root.path().join("input.jsonl"));
    assert!(environment.get("SystemRoot") == Some(&expected), "the scoped TCP helper needs the declared Windows runtime environment");
    assert_eq!(environment.len(), 3, "the fixture must not inherit credentials or the ambient profile environment");
}

fn frames(log: &Path) -> Vec<Value> {
    std::fs::read_to_string(log).unwrap_or_default().lines().map(|line| serde_json::from_str(line).unwrap()).collect()
}

#[test]
fn a_codex_default_continues_its_thread_on_the_clis_own_model() {
    let (Some(helper), Some(fixture)) = (std::env::var_os("FN3_AGENT_HELPER"), std::env::var_os("FN3_ACTOR_FIXTURE")) else {
        eprintln!("FN3_AGENT_HELPER and FN3_ACTOR_FIXTURE are not set: build the process helper and the actor fixture to run this test");
        return;
    };
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let log = workspace.join("input.jsonl");
    let store = Arc::new(Kept::default());
    let history = json!({"completeHistory": true, "messages": [
        {"id":"m1","runId":"old","role":"user","body":"Earlier request.","createdAt":"2026-10-01","destination":{"harnessId":"codex","connectionId":CONNECTION,"driverId":"codex"},"nativeAccepted":true},
        {"id":"m2","runId":"old","role":"assistant","body":"Earlier answer.","createdAt":"2026-10-02","destination":{"harnessId":"codex","connectionId":CONNECTION,"driverId":"codex"},"nativeAccepted":true},
    ]});
    let sources = WithHistory {
        inner: ShellPlanSources {
            codex: Some(store.clone()),
            claude: None,
            gemini: None,
            codex_runtime_version: Arc::new(|| Some("0.156.1".into())),
            engine_window: Arc::new(|_| None),
            replay: ReplaySupport::default(),
            window: Default::default(),
            read_history: false,
            tools: Default::default(),
            threads_read: Default::default(),
            plugins: None,
        },
        history,
    };
    let plans = NativePlans::new(PathBuf::from(&helper), client_version(), Arc::new(sources));
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: workspace.clone(),
            profile_dir: workspace.clone(),
            home_dir: workspace.clone(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T13:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "request-1".into(),
        now: "2026-10-29T13:00:00.000Z".into(),
    };
    let scope = RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: "ws".into(),
        workspace_root: workspace.clone(),
        conversation_id: "conversation".into(),
    };
    let model = Arc::new(Reservation {
        facts: ModelFacts {
            // No model: the account's own CLI picks it.
            choice: ModelChoice { connection_id: CONNECTION.into(), driver_id: "codex".into(), model_id: String::new(), harness_id: "codex".into() },
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: json!({}),
            connection: json!({"connectionId": CONNECTION, "driverId": "codex", "signedIn": true}),
            credential_generation: "7".into(),
        },
        executable: PathBuf::from(&fixture),
        environment: fixture_environment(&log),
        workspace: workspace.clone(),
    });
    let request = |run: &str, prompt: &str| NativeToolRequest {
        run_id: run.into(),
        tool_call_id: format!("tool-{run}"),
        capability_id: "external_agent.run".into(),
        provider_id: "external-agent".into(),
        input: json!({"prompt": prompt, "modelChoice": {"kind": "agent_default", "connectionId": CONNECTION, "driverId": "codex", "harnessId": "codex"}}),
        operation: Value::Null,
        policy_context: json!({}),
        user_question_resume: None,
        effective_effort: None,
        quota_replay: None,
        accepted_material: None,
    };

    for (turn, run) in ["run-1", "run-2"].into_iter().enumerate() {
        let request = request(run, "And what did I just ask?");
        let NativeActorPlan::Codex(plan) = plans.prepare(&ctx, &scope, model.as_ref(), &request).unwrap() else { panic!("a Codex plan") };
        // The first message starts a thread and the next one continues it; the plan names no
        // model or effort, and asks Codex for its default where the thread would keep its last.
        let params = match (&plan.thread, turn) {
            (ThreadAction::Start(params), 0) | (ThreadAction::Resume(params), 1) => params,
            _ => panic!("turn {turn}: the conversation's own thread"),
        };
        assert!(params.get("model").is_none(), "{params}");
        assert_eq!(plan.startup.follow_default_model, turn == 1);
        assert!(plan.turn.get("model").is_none() && plan.turn.get("effort").is_none(), "{}", plan.turn);
        // Only the new thread is handed the conversation's history.
        let prompt = plan.turn["input"][0]["text"].as_str().unwrap();
        if turn == 0 {
            assert!(prompt.contains("Earlier request.") && prompt.contains("Earlier answer."), "{prompt}");
        }
        let sink = Arc::new(Sink::default());
        let actor = actors::codex::spawn(
            ActorResources { accepted_material: None, model: model.clone(), authority: Arc::new(Authority), runner: Arc::new(Runner), sink: sink.clone() },
            plan,
            4,
        );
        let done = actor.completion.recv_timeout(Duration::from_secs(20)).expect("the fixture answers");
        assert!(done.failure.is_none(), "{done:?}");
        let result = sink.0.lock().unwrap().pop().expect("the actor's result");
        assert!(matches!(result.outcome, ActorOutcome::Completed), "the fixture's turn completed");
        assert!(result.context.as_ref().is_none_or(|c| c.is_null()), "no selected model attests a context window");
        plans.observe_result(&ctx, &scope, &request, model.as_ref(), &result).unwrap();
    }
    let sent = frames(&log);
    let methods = |name: &str| sent.iter().filter(|frame| frame["method"] == name).collect::<Vec<_>>();
    assert_eq!((methods("thread/start").len(), methods("thread/resume").len(), methods("model/list").len()), (1, 1, 1));
    assert!(methods("thread/fork").is_empty());
    let turns = methods("turn/start");
    assert!(turns[0]["params"].get("model").is_none() && turns[0]["params"].get("effort").is_none(), "{}", turns[0]);
    // The fixture's `model/list` names its default.
    assert_eq!((&turns[1]["params"]["model"], &turns[1]["params"]["effort"]), (&json!("fixture-default"), &json!("low")));
    assert_eq!(methods("thread/resume")[0]["params"]["model"], "fixture-default");
}

#[test]
fn a_claude_default_continues_its_session_and_names_no_model_or_effort() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let helper = workspace.join("codevalanche-agent-process-host");
    std::fs::write(&helper, b"fixture helper").unwrap();
    let claude = Arc::new(Kept::default());
    let sources = ShellPlanSources {
        codex: None,
        claude: Some(claude.clone()),
        gemini: None,
        codex_runtime_version: Arc::new(|| None),
        engine_window: Arc::new(|_| None),
        replay: ReplaySupport::default(),
        window: Default::default(),
        read_history: false,
        tools: Default::default(),
        threads_read: Default::default(),
        plugins: None,
    };
    let plans = NativePlans::new(helper, client_version(), Arc::new(sources));
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: workspace.clone(),
            profile_dir: workspace.clone(),
            home_dir: workspace.clone(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T13:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "request-1".into(),
        now: "2026-10-29T13:00:00.000Z".into(),
    };
    let scope = RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: "ws".into(),
        workspace_root: workspace.clone(),
        conversation_id: "conversation".into(),
    };
    let model = Reservation {
        facts: ModelFacts {
            choice: ModelChoice { connection_id: CONNECTION.into(), driver_id: "anthropic-cli".into(), model_id: String::new(), harness_id: "claude-code".into() },
            account: Value::Null,
            bound_usage: BoundUsage::Unknown,
            model: json!({}),
            connection: json!({"connectionId": CONNECTION, "driverId": "anthropic-cli", "signedIn": true}),
            credential_generation: "7".into(),
        },
        executable: PathBuf::from("/nonexistent/cli"),
        environment: BTreeMap::new(),
        workspace: workspace.clone(),
    };
    let request = |run: &str| NativeToolRequest {
        run_id: run.into(),
        tool_call_id: format!("tool-{run}"),
        capability_id: "external_agent.run".into(),
        provider_id: "external-agent".into(),
        input: json!({"prompt": "Hello"}),
        operation: Value::Null,
        policy_context: json!({}),
        user_question_resume: None,
        effective_effort: None,
        quota_replay: None,
        accepted_material: None,
    };
    let mut sessions = vec![];
    for run in ["run-1", "run-2"] {
        let NativeActorPlan::Claude(plan) = plans.prepare(&ctx, &scope, &model, &request(run)).unwrap() else { panic!("a Claude plan") };
        // Nothing for the command line to name: no model (the adapter leaves `--model` out for an
        // empty one), no effort. The actor asks the CLI for its default on a resumed session.
        let options = &plan.launch_options;
        assert_eq!(options["model"], "", "{options}");
        assert!(options.get("reasoningEffort").is_none() && options["resume"] == (run == "run-2") && options["skipReasoningValidation"] == true, "{options}");
        assert!(!plan.accepts_effort, "an unqualified effort is never written into a default run");
        assert_eq!(plan.collector_options["expectedIdentity"]["modelId"], "codevalanche-harness-default", "whichever model the CLI picks is the expected one");
        sessions.push(plan.launch_options["sessionId"].as_str().unwrap().to_owned());
        plans.observe_result(&ctx, &scope, &request(run), &model, &actors::ActorResult {
            identity: Some(NativeIdentity::Claude { session_id: sessions.last().unwrap().clone() }),
            answer: String::new(),
            outcome: ActorOutcome::Completed,
            usage: None,
            context: None,
        })
        .unwrap();
    }
    assert_eq!(sessions[0], sessions[1], "the conversation keeps its session");
}

/// A store that can neither look a session up nor keep one, as when the CLI does
/// not answer about its account.
struct Unanswered;
impl ContinuityStore for Unanswered {
    fn read(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation) -> AgentResult<Continuity> {
        Err(refuse("claude_cli_not_signed_in"))
    }
    fn record(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, _: &NativeIdentity) -> AgentResult<()> {
        Err(refuse("native_account_scope_unavailable"))
    }
}

#[test]
fn a_default_whose_session_cannot_be_looked_up_starts_afresh_and_a_chosen_model_still_refuses() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().canonicalize().unwrap();
    let sources = ShellPlanSources {
        codex: Some(Arc::new(Unanswered)),
        claude: Some(Arc::new(Unanswered)),
        gemini: None,
        codex_runtime_version: Arc::new(|| None),
        engine_window: Arc::new(|_| None),
        replay: ReplaySupport::default(),
        window: Default::default(),
        read_history: false,
        tools: Default::default(),
        threads_read: Default::default(),
        plugins: None,
    };
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: workspace.clone(),
            profile_dir: workspace.clone(),
            home_dir: workspace.clone(),
            tenant_id: "local-dev".into(),
            owner_id: "local-user".into(),
            now: "2026-10-29T13:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "request-1".into(),
        now: "2026-10-29T13:00:00.000Z".into(),
    };
    let scope = RunScope {
        tenant_id: "local-dev".into(),
        actor_id: "local-user".into(),
        workspace_id: "ws".into(),
        workspace_root: workspace.clone(),
        conversation_id: "conversation".into(),
    };
    let request = NativeToolRequest {
        run_id: "run-1".into(),
        tool_call_id: "tool-1".into(),
        capability_id: "external_agent.run".into(),
        provider_id: "external-agent".into(),
        input: json!({"prompt": "Hello"}),
        operation: Value::Null,
        policy_context: json!({}),
        user_question_resume: None,
        effective_effort: None,
        quota_replay: None,
        accepted_material: None,
    };
    for (harness, driver, chosen) in [("claude-code", "anthropic-cli", "claude-opus-4-8"), ("codex", "codex", "gpt-5.5")] {
        let model = |id: &str| Reservation {
            facts: ModelFacts {
                choice: ModelChoice { connection_id: CONNECTION.into(), driver_id: driver.into(), model_id: id.into(), harness_id: harness.into() },
                account: Value::Null,
                bound_usage: BoundUsage::Unknown,
                model: json!({}),
                connection: json!({"connectionId": CONNECTION, "driverId": driver, "signedIn": true}),
                credential_generation: "7".into(),
            },
            executable: PathBuf::from("/nonexistent/cli"),
            environment: BTreeMap::new(),
            workspace: workspace.clone(),
        };
        let identity = if harness == "codex" {
            NativeIdentity::Codex { thread_id: "thread".into(), turn_id: "turn".into() }
        } else {
            NativeIdentity::Claude { session_id: "session".into() }
        };
        let done = ActorResult { identity: Some(identity), answer: String::new(), outcome: ActorOutcome::Completed, usage: None, context: None };
        let (default, chosen) = (model(""), model(chosen));
        let continuity = sources.conversation(&ctx, &scope, &default).unwrap().continuity;
        assert!(matches!((harness, &continuity), ("codex", Continuity::Fresh) | ("claude-code", Continuity::ClaudeStart { .. })), "{harness}");
        sources.persist_result(&ctx, &scope, &request, &default, &done, None).unwrap();
        assert!(sources.conversation(&ctx, &scope, &chosen).is_err(), "{harness}");
        assert!(sources.persist_result(&ctx, &scope, &request, &chosen, &done, None).is_err(), "{harness}");
    }
}
