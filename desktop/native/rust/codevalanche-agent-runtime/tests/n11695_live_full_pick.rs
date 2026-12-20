//! n11695 (Maintainer, 16 Nov 2026): a permission picked while the agent works
//! behaves as in the CLI started from PowerShell. Claude Code takes the mode
//! live (`set_permission_mode`, Shift+Tab in its terminal), so once it said
//! yes the turn's questions follow the new mode: on full the app answers them
//! as the CLI would not ask, on ask the owner's card is back. (Codex keeps the
//! running turn's mode by design: "The running turn keeps its own." The app
//! adds nothing there; `permission_without_worker` answers next_turn.)
include!("support/run_runtime.rs");

use std::path::PathBuf;
use std::time::{Duration, Instant};

struct FixtureCliModel(ModelFacts, PathBuf);
impl ModelReservation for FixtureCliModel {
    fn facts(&self) -> &ModelFacts {
        &self.0
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial { executable: self.1.join("fixture-cli"), args: args.to_vec(), cwd: self.1.clone(), environment: Default::default() })
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
struct FixtureCliAi(PathBuf);
impl NativeAiPort for FixtureCliAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("admission must not invoke model")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        Ok(ModelAdmission::Ready(Arc::new(FixtureCliModel(
            ModelFacts {
                choice: request.choice.clone(),
                account: Value::Null,
                bound_usage: BoundUsage::Unknown,
                model: Value::Null,
                connection: Value::Null,
                credential_generation: "fixture".into(),
            },
            self.0.clone(),
        ))))
    }
}
struct ClaudeMode(Arc<Owners>, &'static str);
impl ActorPlanOwner for ClaudeMode {
    fn observe_result(&self, c: &AgentContext, s: &RunScope, r: &NativeToolRequest, m: &dyn ModelReservation, a: &ActorResult) -> AgentResult<()> {
        self.0.observe_result(c, s, r, m, a)
    }
    fn prepare(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, _: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        Ok(NativeActorPlan::Claude(codevalanche_agent_runtime::actors::claude::ClaudeRun {
            helper: self.0.root.join("helper"),
            launch_options: json!({"model": "claude-sonnet-4-5", "permissionMode": self.1}),
            collector_options: json!({}),
            initial_input: json!({}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        }))
    }
}


/// The CLI: waits for the owner's pick while working and takes it live (as
/// Claude Code answers `set_permission_mode`), then asks to run a command and
/// reports the answer it receives.
struct CliTakesPickThenAsks {
    report: Mutex<std::sync::mpsc::Sender<Value>>,
}
impl ActorFactory for CliTakesPickThenAsks {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel::<ActorCompletion>();
        let report = self.report.lock().unwrap().clone();
        std::thread::spawn(move || {
            let _keep = done;
            while let Ok(envelope) = inbox.commands.recv_timeout(Duration::from_secs(30)) {
                match envelope.command {
                    codevalanche_agent_runtime::actors::ControlCommand::Permission { mode, .. } => {
                        let _ = envelope.reply.try_send(codevalanche_agent_runtime::actors::ControlReply::Accepted);
                        let _ = report.send(json!({"picked": mode}));
                        let _ = resources.sink.commit(json!({"kind": "native_request", "id": "q1", "method": "can_use_tool",
                            "params": {"tool_name": "Bash", "input": {"command": "echo after the pick"}, "tool_use_id": "tu_q1"}}));
                    }
                    codevalanche_agent_runtime::actors::ControlCommand::Respond { id, result, .. } => {
                        let _ = envelope.reply.try_send(codevalanche_agent_runtime::actors::ControlReply::Accepted);
                        let _ = report.send(json!({"id": id, "result": result}));
                    }
                    _ => {}
                }
            }
        });
        Ok(RunningActor { handle, completion })
    }
}

fn run_on(mode: &'static str, name: &str) -> (Arc<NativeRuntime>, AgentContext, String, std::sync::mpsc::Receiver<Value>) {
    let (sender, report) = std::sync::mpsc::channel();
    let cli = CliTakesPickThenAsks { report: Mutex::new(sender) };
    let (temp, mut rt, mut ctx, _, log) = execution_fixture(Arc::new(cli), false);
    let root = temp.path().to_path_buf();
    std::mem::forget(temp);
    ctx.request_id = format!("request_n11695_{name}");
    let owners = Arc::new(Owners { log, root: root.clone() });
    let services = &mut Arc::get_mut(&mut rt).expect("not yet shared").services;
    services.plans = Arc::new(ClaudeMode(owners, mode));
    services.ai = Arc::new(FixtureCliAi(root.clone()));
    let run = rt.admit(&ctx, &json!({"action": "start_run", "serverRunId": format!("run_n11695_{name}"),
        "workspace": {"id": "workspace_fixture", "rootRef": format!("local:{}", root.display()), "conversationId": format!("conversation_{name}")},
        "acceptedPrompt": "Work"})).unwrap().run_id;
    let input = json!({"prompt": "Work", "displayPrompt": "Work", "selectedModelId": "fixture:claude-sonnet-4-5",
        "modelChoice": {"connectionId": "fixture", "driverId": "fixture", "modelId": "claude-sonnet-4-5", "harnessId": "claude-code"}});
    rt.request_tool(&ctx, &run, &json!({"capabilityId": "external_agent.run", "providerId": "external-agent", "toolInput": input})).unwrap();
    rt.execute(&ctx, &run).unwrap();
    (rt, ctx, run, report)
}

fn choice() -> codevalanche_agent_runtime::ports::ModelChoice {
    codevalanche_agent_runtime::ports::ModelChoice { connection_id: "fixture".into(), driver_id: "fixture".into(), model_id: "claude-sonnet-4-5".into(), harness_id: "claude-code".into() }
}

fn cards(rt: &NativeRuntime, run: &str) -> Vec<Value> {
    rt.store.read_run(run).unwrap().into_iter().filter(|e| e["kind"] == "approval.requested").map(|e| e["payload"].clone()).collect()
}

fn pick(rt: &Arc<NativeRuntime>, ctx: &AgentContext, run: &str, mode: &str) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        // The turn's CLI is up once the run executes; until then the pick is the next turn's.
        if rt.permission_mode(ctx, run, choice(), mode.into()).unwrap() == codevalanche_agent_runtime::actors::ControlReply::Accepted {
            return;
        }
        assert!(Instant::now() < deadline, "n11695: Claude Code ia modul în timpul lucrului");
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Started on "ask", Full picked while working: Claude Code takes it live.
/// 1.1.70 review #3: a question Claude Code still asks on full (an `ask`
/// rule, a protected path) is the owner's card, as in its terminal; the app
/// never answers it in the owner's place.
#[test]
fn n11695_claude_full_picked_while_working_forwards_what_the_cli_still_asks() {
    let (rt, ctx, run, report) = run_on("default", "full");
    pick(&rt, &ctx, &run, "bypassPermissions");
    assert_eq!(report.recv_timeout(Duration::from_secs(10)).unwrap()["picked"], "bypassPermissions");
    let deadline = Instant::now() + Duration::from_secs(10);
    while cards(&rt, &run).is_empty() {
        assert!(Instant::now() < deadline, "1.1.70 #3: întrebarea pusă de CLI pe Full ajunge la om");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(report.recv_timeout(Duration::from_millis(300)).is_err(), "1.1.70 #3: aplicația nu răspunde în locul omului");
}

/// Started on Full, "ask" picked while working: the owner's card is back and
/// nothing is answered in the owner's place.
#[test]
fn n11695_claude_ask_picked_while_working_brings_the_card_back() {
    let (rt, ctx, run, report) = run_on("bypassPermissions", "asks");
    pick(&rt, &ctx, &run, "default");
    assert_eq!(report.recv_timeout(Duration::from_secs(10)).unwrap()["picked"], "default");
    let deadline = Instant::now() + Duration::from_secs(10);
    while cards(&rt, &run).is_empty() {
        assert!(Instant::now() < deadline, "n11695: după Ask luat live, cardul trebuie să apară");
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(report.recv_timeout(Duration::from_millis(300)).is_err(), "n11695: pe Ask, aplicația nu răspunde în locul omului");

    let before = rt.store.read_run(&run).unwrap();
    let requested = before.iter().find(|e| e["kind"] == "approval.requested").unwrap();
    let revision = requested["seq"].as_u64().unwrap();
    let mut decision = json!({"approvalId":requested["payload"]["approvalId"],"scope":"terminal.exec","grant":"deny",
        "expectedRequestEventRef":format!("native-request:{run}:{revision}"),"expectedRequestRevision":revision + 1});
    assert_eq!(rt.approve(&ctx, &run, &decision).err().unwrap().code, "codevalanche_agent_approval_not_pending");
    assert_eq!(rt.store.read_run(&run).unwrap(), before);
    assert!(report.try_recv().is_err(), "the live actor receives no answer for a stale card");

    decision["expectedRequestRevision"] = json!(revision);
    rt.approve(&ctx, &run, &decision).unwrap();
    assert_eq!(report.recv_timeout(Duration::from_secs(10)).unwrap()["id"], "q1");
}
