// A turn Claude Code starts by itself in a parked child becomes a run of its
// own (Node _claudeHarnessTurnRuns.ts / claudeCliBackgroundWorkLifecycle.ts).
include!("support/run_runtime.rs");
#[path = "support/actors.rs"]
mod native_support;
struct Recorded {
    owners: Arc<Owners>,
    writes: Arc<Mutex<Vec<(String, String, String, Value)>>>,
}
impl ConversationOwner for Recorded {
    fn archive_deletions(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Vec<ArchiveDeletion>> {
        self.owners.archive_deletions(c, s)
    }
    fn read_scope(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.owners.read_scope(c, w, id, key)
    }
    fn resolve(&self, c: &AgentContext, w: &str, id: Option<&str>, key: Option<&str>) -> AgentResult<RunScope> {
        self.owners.resolve(c, w, id, key)
    }
    fn persist(&self, c: &AgentContext, w: &TranscriptWrite) -> AgentResult<()> {
        self.writes.lock().unwrap().push((w.run_id.clone(), w.role.clone(), w.text.clone(), w.metadata.clone()));
        self.owners.persist(c, w)
    }
}
/// By run: what `keeps_process` said while the turn settled, and the probe.
type Kept = Arc<Mutex<Vec<(String, bool, codevalanche_agent_runtime::actors::controls::LeftRunning)>>>;
struct ProcessOwner {
    kept: Kept,
    model: Arc<dyn ModelReservation>,
    runner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    authority: Arc<dyn ActorAuthority>,
    protocol: &'static str,
    transfers: Arc<std::sync::atomic::AtomicUsize>,
}
// Fixture protocol owner only; real desktop custody is separately qualified by
// the UpdateAuthority tests. This counter proves runtime uses the handoff seam.
struct FixtureTransfer {
    authority: Arc<dyn ActorAuthority>,
    count: Arc<std::sync::atomic::AtomicUsize>,
}
impl codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority for FixtureTransfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        self.authority.assert_current()?;
        let guard = self.authority.before_setup().map_err(|_| {
            AgentError::new(409, "fixture_transfer_refused", "fixture_transfer_refused")
        })?;
        self.count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(guard)
    }
}
impl NativeAiPort for ProcessOwner {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        Ok(self.model.facts().clone())
    }
    fn acquire(&self, _: &AgentContext, r: &AcquireModel) -> AgentResult<ModelAdmission> {
        assert_eq!(r.choice, self.model.facts().choice);
        Ok(ModelAdmission::Ready(self.model.clone()))
    }
}
struct ProcessReservation {
    kept: Kept,
    binding: Value,
    runner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    authority: Arc<dyn ActorAuthority>,
}
impl RunReservation for ProcessReservation {
    fn binding(&self) -> Value {
        self.binding.clone()
    }
    fn initial_policy(&self) -> AgentResult<Value> {
        Ok(json!({"permissionMode":"ask","permissionSnapshot":[],"fullAccessAuthority":null}))
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.authority.assert_current()
    }
    fn request_stop(&self, _: bool) -> AgentResult<()> {
        Ok(())
    }
    fn revoke(&self) -> AgentResult<()> {
        Ok(())
    }
    fn actor_authority(&self) -> Arc<dyn ActorAuthority> {
        self.authority.clone()
    }
    fn helper_runner(&self) -> Arc<dyn codevalanche_agent_process::HelperRunner> {
        self.runner.clone()
    }
    fn authorize_effect(&self, _: &str, _: &Value) -> AgentResult<()> {
        self.authority.assert_current()
    }
    fn keeps_process(&self, left: codevalanche_agent_runtime::actors::controls::LeftRunning) {
        self.kept.lock().unwrap().push((self.binding["runId"].as_str().unwrap().into(), left(), left));
    }
    fn settle(&self, closed: bool, retained: bool) -> AgentResult<()> {
        assert!(closed || retained);
        Ok(())
    }
}
impl NativeRunHost for ProcessOwner {
    fn retained_handoff(
        &self,
        _: &AgentContext,
        previous: &dyn RunReservation,
        next: &dyn RunReservation,
    ) -> AgentResult<Box<dyn codevalanche_agent_runtime::actors::parked::RetainedHandoffAuthority>>
    {
        assert_ne!(previous.binding()["runId"], next.binding()["runId"]);
        Ok(Box::new(FixtureTransfer {
            authority: self.authority.clone(),
            count: self.transfers.clone(),
        }))
    }
    fn lock_admission(
        &self,
        _: &AgentContext,
        _: &RunScope,
    ) -> AgentResult<Box<dyn AdmissionGuard>> {
        Ok(Box::new(Guard))
    }
    fn reserve(
        &self,
        _: &AgentContext,
        r: &AdmissionRequest,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Ok(Arc::new(ProcessReservation {
            kept: self.kept.clone(),
            binding: json!({"generation":"11111111-1111-4111-8111-111111111111","operationId":format!("fixture-operation:{}",r.run_id),"journalLogId":"fixture-journal","tenantId":r.scope.tenant_id,"userId":r.scope.actor_id,"origin":"studio","runId":r.run_id,"admissionRequestId":r.admission_request_id,"requestSha256":r.request_sha256,"workspaceId":r.scope.workspace_id,"conversationId":r.scope.conversation_id}),
            runner: self.runner.clone(),
            authority: self.authority.clone(),
        }))
    }
    fn recover(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &Value,
    ) -> AgentResult<Arc<dyn RunReservation>> {
        Err(AgentError::new(
            409,
            "fixture_recovery_refused",
            "fixture_recovery_refused",
        ))
    }
}
impl ActorPlanOwner for ProcessOwner {
    fn observe_result(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &NativeToolRequest,
        _: &dyn ModelReservation,
        _: &codevalanche_agent_runtime::actors::ActorResult,
    ) -> AgentResult<()> {
        Ok(())
    }
    fn prepare(
        &self,
        _: &AgentContext,
        _: &RunScope,
        _: &dyn ModelReservation,
        _: &NativeToolRequest,
    ) -> AgentResult<NativeActorPlan> {
        Ok(if self.protocol.starts_with("codex") {
            NativeActorPlan::Codex(codevalanche_agent_runtime::actors::codex::CodexRun {
                startup: Default::default(),
                operation: codevalanche_agent_runtime::actors::codex::CodexOperation::Turn,
                helper: native_support::helper(),
                args: vec!["codex".into()],
                initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
                thread: codevalanche_agent_runtime::actors::codex::ThreadAction::Start(
                    json!({"model":"fixture-model"}),
                ),
                turn: json!({"input":[{"type":"text","text":"fixture","text_elements":[]}]}),
                known_secrets: vec![],
                base_time_ms: 0,
                image_store: Box::new(|| {
                    Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
                }),
                plugin: None,
            })
        } else {
            NativeActorPlan::Claude(codevalanche_agent_runtime::actors::claude::ClaudeRun {
                helper: native_support::helper(),
                launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":[self.protocol]}),
                collector_options: json!({}),
                initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
                accepts_effort: true,
                mcp: None,
                parked: None,
                plugin: None,
            })
        })
    }
}

#[test]
fn parked_inbox_follows_the_node_lifecycle_order() {
    let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(1);
    let note = |status: &str, summary: &str| json!({"type":"system","subtype":"task_notification","task_id":"t","status":status,"summary":summary});
    let init = json!({"type":"system","subtype":"init","session_id":"s"});
    let result = json!({"type":"result","subtype":"success"});
    // Not parked: nothing is observed.
    assert!(inbox.observe_parked_frame(&init, false).is_none());
    assert!(!inbox.harness_turn_holds());
    // No host: a notification sets no expectation, its turn holds only while busy.
    assert!(inbox.observe_parked_frame(&note("completed", "done"), true).is_none());
    assert!(!inbox.harness_turn_holds());
    assert!(inbox.observe_parked_frame(&init, true).is_none());
    assert!(inbox.harness_turn_holds(), "a busy parked CLI is not drained");
    inbox.observe_parked_frame(&result, true);
    assert!(!inbox.harness_turn_holds());
    // With a host: bounded expectation, notices in order, capped, trimmed.
    handle.enable_harness_turns();
    inbox.observe_parked_frame(&note("running", "not an end"), true);
    assert!(inbox.harness_turn_holds(), "any notification waits for the turn it wakes");
    for i in 0..20 {
        inbox.observe_parked_frame(&note("completed", &format!("  ended {i} ")), true);
    }
    inbox.observe_parked_frame(&note("failed", "   "), true);
    let started = inbox.observe_parked_frame(&init, true).expect("init opens the turn");
    assert_eq!(started["kind"], "harness_turn");
    assert_eq!(started["sessionId"], "s");
    let notices = started["notices"].as_array().unwrap();
    assert_eq!(notices.len(), 16);
    assert_eq!(notices[0], json!({"taskId":"t","status":"completed","summary":"ended 0"}));
    // A second init during the same turn opens nothing.
    assert!(inbox.observe_parked_frame(&init, true).is_none());
    inbox.observe_parked_frame(&result, true);
    assert!(inbox.harness_turn_holds(), "the run opened for the turn holds the child");
    handle.end_harness_turn();
    assert!(!inbox.harness_turn_holds());
    // Adoption ends the park: the host must be captured again.
    inbox.adopted();
    assert!(inbox.observe_parked_frame(&init, true).is_none());
    assert_eq!(
        harness_turns::harness_turn_prompt(&json!([{"summary":" a "},{"summary":""},{"summary":"b"}])),
        "a\nb"
    );
    assert_eq!(harness_turns::harness_turn_prompt(&json!([])), "Started by Claude Code");
}

#[test]
fn a_turn_the_parked_cli_starts_by_itself_becomes_its_own_adopting_run() {
    harness_turn_case(false, None);
}
#[test]
fn a_parked_turn_waiting_on_permission_hands_that_request_to_its_run() {
    harness_turn_case(true, None);
}
#[test]
fn an_empty_native_notice_marks_only_the_generated_fallback() {
    harness_turn_case(false, Some(""));
}
#[test]
fn a_real_native_notice_identical_to_the_fallback_is_not_marked() {
    harness_turn_case(false, Some("Started by Claude Code"));
}
#[test]
fn public_tool_input_cannot_forge_the_server_fallback_annotation() {
    let (_temp, runtime, ctx, run, _) = execution_fixture(Arc::new(ParkedActor), false);
    runtime.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolCallId":"forged",
        "toolInput":{"harnessTurn":true,"harnessTurnPromptFallback":true,"displayPrompt":"Owner words","prompt":"Owner words"}})).unwrap();
    let state = runtime.state(&ctx, &run).unwrap().try_value().unwrap();
    let tool = state["toolCalls"].as_array().unwrap().iter().find(|tool| tool["toolCallId"] == "forged").unwrap();
    assert!(tool["input"].get("harnessTurnPromptFallback").is_none());
}
/// Every event of a turn is flushed to the disk before the next one. Four turns at once share that one disk,
/// and on a slow machine none of them settles in time; one after another each has it to itself.
static DISK: Mutex<()> = Mutex::new(());
fn harness_turn_case(permission: bool, notice: Option<&str>) {
    let _disk = DISK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let temp = native_support::temporary();
    let log = Arc::new(Mutex::new(vec![]));
    let ordinary = Arc::new(Owners { log: log.clone(), root: temp.path().into() });
    let writes = Arc::new(Mutex::new(vec![]));
    let conversations = Arc::new(Recorded { owners: ordinary.clone(), writes: writes.clone() });
    let (runner, _captured, release) = native_support::runner();
    release.send(true).unwrap();
    let helper_closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let runner = Arc::new(ObservedHelperClosure { inner: runner, closed: helper_closed.clone() });
    let stdin_log = temp.path().join("fixture-stdin.log");
    let mut environment = native_support::environment();
    environment.insert("FN3_FIXTURE_TASK_WAKE_MS".into(), "400".into());
    environment.insert("FN3_FIXTURE_LOG".into(), stdin_log.display().to_string());
    if let Some(notice) = notice {
        environment.insert("FN3_FIXTURE_TASK_WAKE_SUMMARY".into(), notice.into());
    }
    if permission {
        environment.insert("FN3_FIXTURE_TASK_WAKE_PERMISSION".into(), "1".into());
    }
    let resources = native_support::resources_with_environment(
        temp.path(),
        runner,
        Arc::new(native_support::Sink::default()),
        environment,
    );
    let process = Arc::new(ProcessOwner {
        kept: Kept::default(),
        model: resources.model.clone(),
        runner: resources.runner.clone(),
        authority: resources.authority.clone(),
        protocol: "claude-bg",
        transfers: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
    });
    let now = "2026-10-28T13:00:00.000Z";
    let store = RuntimeStore::open(JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    })
    .unwrap();
    let rt = NativeRuntime::new(
        store,
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(ordinary.clone())),
            quota: Arc::new(quota::QuotaService::new(ordinary.clone())),
            ai: process.clone(),
            host: process.clone(),
            plans: process.clone(),
            actors: Arc::new(NativeActors),
            conversations,
            queue: ordinary.clone(),
            effects: ordinary.clone(),
            artifacts: ordinary.clone(),
            receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                persistence: receipts::ReceiptStore::open(
                    temp.path(),
                    receipts::ReceiptKey::new("fixture-secret-never-production-1234567890".into()).unwrap(),
                )
                .unwrap(),
            }),
        },
        Arc::new(RealClock),
    );
    let ctx = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: temp.path().into(),
            profile_dir: temp.path().into(),
            home_dir: temp.path().into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: now.into(),
            authorization: None,
        },
        request_id: "request_native".into(),
        now: now.into(),
    };
    let root_ref = format!("local:{}", temp.path().display());
    let engine = json!({"selectedModelId":"fixture-model"});
    let run = rt.admit(&ctx, &json!({"action":"start_run","workspace":{"id":"workspace_fixture","rootRef":root_ref,"conversationId":"conversation_fixture"},"goal":"Fixture run","engine":engine})).unwrap().run_id;
    let choice = json!({"connectionId":"fixture-account","driverId":"fixture-driver","modelId":"fixture-model","harnessId":"fixture-harness"});
    let original_input = json!({"prompt":"Fixture run","displayPrompt":"Fixture run","workspaceRoot":temp.path().display().to_string(),"selectedModelId":"fixture-model","modelChoice":choice,"reasoningEffort":"high","nativePermission":{"value":"default"},"attachments":[]});
    rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":original_input})).unwrap();
    rt.execute(&ctx, &run).unwrap();
    wait_harness_phase("initial approval", || rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"] == "waiting_approval");
    let approval = rt.store.read_run(&run).unwrap().into_iter().find(|e| e["kind"] == "approval.requested").unwrap()["payload"].clone();
    rt.approve(&ctx, &run, &json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
    let status = wait_settled(&rt, &ctx, &run);
    assert!(status.publication_error.is_none(), "{status:?}");
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "finished");

    // The CLI's own turn opens a second run in the same conversation.
    let find = || {
        rt.store.list_runs_for_wire().unwrap().into_iter().find_map(|state| {
            let state = state.try_value().unwrap();
            (state["runId"] != json!(run)).then(|| state["runId"].as_str().unwrap().to_owned())
        })
    };
    wait_harness_phase("autonomous turn adoption", || find().is_some());
    let turn = find().unwrap();
    if permission {
        // The request the CLI made before any run took its turn reaches that run.
        wait_harness_phase("adopted turn approval", || {
            rt.state(&ctx, &turn).unwrap().try_value().unwrap()["status"] == "waiting_approval"
        });
        let approval = rt.store.read_run(&turn).unwrap().into_iter().find(|e| e["kind"] == "approval.requested").unwrap()["payload"].clone();
        assert_eq!(approval["scope"], "terminal.exec");
        assert_eq!(
            rt.store.read_run(&run).unwrap().iter().filter(|e| e["kind"] == "approval.requested").count(),
            1,
            "the parking run never receives the turn's request"
        );
        rt.approve(&ctx, &turn, &json!({"approvalId":approval["approvalId"],"scope":"terminal.exec","grant":"auto"})).unwrap();
    }
    wait_harness_phase("adopted turn completed", || {
        let state = rt.state(&ctx, &turn).unwrap().try_value().unwrap();
        state["status"] == "finished" && !rt.execution_status(&ctx, &turn).unwrap().running
    });
    let events = rt.store.read_run(&turn).unwrap();
    let started = &events[0]["payload"];
    assert_eq!(events[0]["kind"], "run.started");
    assert_eq!(started["actor"], json!({"id":"fixture-user","kind":"local_user"}));
    assert_eq!(started["workspace"]["conversationId"], "conversation_fixture");
    assert_eq!(started["goal"], Value::Null);
    assert_eq!(started["engine"], engine);
    let fallback = notice == Some("");
    let prompt = notice.filter(|notice| !notice.is_empty()).unwrap_or(if fallback { "Started by Claude Code" } else { "Background command \"sleep 6\" completed (exit code 0)" });
    let requested = events.iter().find(|e| e["kind"] == "tool.requested").unwrap();
    assert_eq!(requested["payload"]["toolCallId"], format!("harness_turn_external_{turn}"));
    assert_eq!(requested["payload"]["capabilityId"], "external_agent.run");
    assert_eq!(requested["payload"]["providerId"], "external-agent");
    let mut carried = original_input.clone();
    carried.as_object_mut().unwrap().remove("attachments");
    carried["prompt"] = json!(prompt);
    carried["displayPrompt"] = json!(prompt);
    carried["harnessTurn"] = json!(true);
    if fallback { carried["harnessTurnPromptFallback"] = json!(true); }
    assert_eq!(requested["payload"]["input"], carried, "only the kept-child settings are carried");
    let resolved = events.iter().find(|e| e["kind"] == "tool.resolved").expect("the adopted turn resolves");
    assert_eq!(resolved["payload"]["output"]["assistantMessage"], "harness turn answer");
    assert_eq!(
        process.transfers.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "the turn's run adopts the same child through the handoff seam"
    );
    // Its opening row is the harness's notice, marked as not the person's.
    let writes = writes.lock().unwrap().clone();
    let users = writes.iter().filter(|w| w.0 == turn && w.1 == "user").collect::<Vec<_>>();
    assert!(!users.is_empty());
    for (_, _, text, metadata) in &users {
        assert_eq!(text, prompt);
        assert_eq!(metadata["title"], "Harness turn", "{metadata}");
        assert_eq!(metadata["promptOrigin"], "harness_turn");
        assert_eq!(metadata.get("promptBodyKind").and_then(Value::as_str), if fallback { Some("harness_turn_fallback") } else { None });
    }
    assert!(writes.iter().any(|w| w.0 == turn && w.1 == "assistant" && w.2.contains("harness turn answer")), "{writes:?}");
    assert!(writes.iter().filter(|w| w.0 == run && w.1 == "user").all(|w| w.3["title"] == "Prompt" && w.3.get("promptOrigin").is_none()));
    // Nothing is written into the child for a turn it began itself.
    // Completion preserves conversation custody; only explicit Stop closes
    // the child. The task/adoption/answer assertions above remain unchanged.
    wait_harness_phase("completed child retained", || rt.execution_status(&ctx, &turn).unwrap().retained);
    assert!(!rt.execution_status(&ctx, &turn).unwrap().running);
    // The host learns with each turn's end whether its CLI left work running:
    // the background task did, the turn that reported its end left nothing.
    {
        let kept = process.kept.lock().unwrap();
        assert!(kept.iter().any(|(id, left, _)| *id == run && *left), "the task still ran");
        assert!(kept.iter().any(|(id, _, _)| *id == turn));
        assert!(kept.iter().all(|(_, _, left)| !left()), "nothing is left running");
    }
    // S37-04 (R13 A): reading the harness turn never stops anything. The
    // second read of a GET (`dropped`) can find the actor kept after the
    // first one did not (a turn's answer kept its CLI in between): the CLI
    // and its helper stay alive and no closure is reported.
    let manifest = json!({"id":"workspace_fixture","rootDir":temp.path().display().to_string()});
    let read = codevalanche_agent_runtime::workspace::ports::Scope { ctx: &ctx.projects, manifest: &manifest, conversation_id: "conversation_fixture" };
    use codevalanche_agent_runtime::workspace::ports::HarnessTurnOwner;
    let kept = rt.retained(&read).unwrap();
    assert!(kept.kept, "the completed adopted turn keeps its CLI");
    assert_eq!(kept.run_id.as_deref(), Some(turn.as_str()));
    let dropped = rt.dropped(&read).unwrap();
    let after_read = std::time::Instant::now();
    while after_read.elapsed() < std::time::Duration::from_millis(1500) {
        assert!(!helper_closed.load(std::sync::atomic::Ordering::Acquire), "a read closed the kept CLI's helper (S37-04)");
        assert!(rt.execution_status(&ctx, &turn).unwrap().retained, "a read retired the kept CLI (S37-04)");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert!(dropped.is_none(), "a kept CLI is not dropped work, and no closure is claimed");
    let stdin = std::fs::read_to_string(&stdin_log).unwrap();
    let user_frames = stdin
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|f| f["type"] == "user")
        .count();
    assert_eq!(user_frames, 1, "{stdin}");
    let decisions = stdin
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter(|f| f["type"] == "control_response" && f["response"]["request_id"] == "harness-permission")
        .count();
    assert_eq!(decisions, usize::from(permission), "{stdin}");
    let stopped = rt.cancel_with_outcome(&ctx, &turn, "fixture user Stop after autonomous turn").unwrap();
    assert!(stopped.answer_kept, "Stop must preserve the completed adopted answer");
    stopped.result.unwrap();
    // S4.1: Stop ends the turn's processes; the retained CLI and its helper
    // live on. S4.3: closing the agent (revocation) closes the helper.
    let after_stop = std::time::Instant::now();
    while after_stop.elapsed() < std::time::Duration::from_secs(2) {
        assert!(!helper_closed.load(std::sync::atomic::Ordering::Acquire), "Stop closed the retained CLI's helper (S4.1)");
        assert!(rt.execution_status(&ctx, &turn).unwrap().retained, "Stop dropped the retained CLI (S4.1)");
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    assert_eq!(rt.state(&ctx, &turn).unwrap().try_value().unwrap()["status"], "finished");
    rt.revoke(&turn).unwrap();
    wait_harness_phase("closing the agent closes the helper", || {
        helper_closed.load(std::sync::atomic::Ordering::Acquire)
            && !rt.execution_status(&ctx, &turn).unwrap().retained
    });
    // Witness: once the agent is really closed, a read finds nothing kept.
    assert!(!rt.retained(&read).unwrap().kept);
    assert_eq!(rt.state(&ctx, &turn).unwrap().try_value().unwrap()["status"], "finished");
}

fn wait_harness_phase(phase: &str, ready: impl Fn() -> bool) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !ready() {
        assert!(std::time::Instant::now() < deadline, "harness-turn fixture timed out during {phase}");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

struct ObservedHelperClosure {
    inner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    closed: Arc<std::sync::atomic::AtomicBool>,
}
impl codevalanche_agent_process::HelperRunner for ObservedHelperClosure {
    fn run(
        &self,
        command: &mut std::process::Command,
        timeout: std::time::Duration,
        max_output: usize,
        cancel: &std::sync::atomic::AtomicBool,
        started: std::sync::mpsc::SyncSender<Result<(), codevalanche_agent_process::ProbeError>>,
    ) -> Result<codevalanche_agent_process::ProbeOutput, codevalanche_agent_process::ProbeError> {
        let result = self.inner.run(command, timeout, max_output, cancel, started);
        // FixtureRunner returns only after terminating its owned process and
        // joining both pipe readers: this observes closure, not a Stop request.
        self.closed.store(true, std::sync::atomic::Ordering::Release);
        result
    }
}
