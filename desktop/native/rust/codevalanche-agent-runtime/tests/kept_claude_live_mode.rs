//! A Claude Code process kept after its turn stays in the permission mode it
//! last took live (`set_permission_mode`), not in the one it was launched with.
//! The next message, and a turn the process starts by itself, follow that mode.
include!("support/run_runtime.rs");

use codevalanche_agent_runtime::actors::{claude::ClaudeRun, controls::control_channel, parked::RetainedHandoffAuthority, ControlCommand, ControlReply};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(10);

struct CliModel(ModelFacts, PathBuf);
impl ModelReservation for CliModel {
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
struct CliAi(PathBuf);
impl NativeAiPort for CliAi {
    fn metadata(&self, _: &AgentContext, _: &MetadataQuery) -> AgentResult<ModelFacts> {
        panic!("admission must not invoke model")
    }
    fn acquire(&self, _: &AgentContext, request: &AcquireModel) -> AgentResult<ModelAdmission> {
        Ok(ModelAdmission::Ready(Arc::new(CliModel(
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
struct Transfer;
impl RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
}
struct KeepingHost(Arc<dyn NativeRunHost>);
impl NativeRunHost for KeepingHost {
    fn retained_handoff(&self, _: &AgentContext, _: &dyn RunReservation, _: &dyn RunReservation) -> AgentResult<Box<dyn RetainedHandoffAuthority>> {
        Ok(Box::new(Transfer))
    }
    fn lock_admission(&self, c: &AgentContext, s: &RunScope) -> AgentResult<Box<dyn AdmissionGuard>> {
        self.0.lock_admission(c, s)
    }
    fn reserve(&self, c: &AgentContext, r: &AdmissionRequest) -> AgentResult<Arc<dyn RunReservation>> {
        // A native run identity of its own for each admission.
        let mut binding = self.0.reserve(c, r)?.binding();
        binding["runId"] = json!(r.run_id);
        Ok(Arc::new(Reservation { binding }))
    }
    fn recover(&self, c: &AgentContext, s: &RunScope, v: &Value) -> AgentResult<Arc<dyn RunReservation>> {
        self.0.recover(c, s, v)
    }
}
/// Launches Claude Code in the mode the message was sent with.
struct SentMode(Arc<Owners>);
impl ActorPlanOwner for SentMode {
    fn observe_result(&self, c: &AgentContext, s: &RunScope, r: &NativeToolRequest, m: &dyn ModelReservation, a: &ActorResult) -> AgentResult<()> {
        self.0.observe_result(c, s, r, m, a)
    }
    fn prepare(&self, _: &AgentContext, _: &RunScope, _: &dyn ModelReservation, request: &NativeToolRequest) -> AgentResult<NativeActorPlan> {
        Ok(NativeActorPlan::Claude(ClaudeRun {
            helper: self.0.root.join("helper"),
            launch_options: json!({"model": "claude-sonnet-4-5", "permissionMode": request.input["nativePermission"]["value"]}),
            collector_options: json!({}),
            initial_input: json!({}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        }))
    }
}

/// Answers each live pick, then ends the turn when told and stays kept with a
/// background command; `wakes` makes it start a turn of its own afterwards.
struct KeptCli {
    report: Mutex<mpsc::Sender<String>>,
    answer: ControlReply,
    wakes: bool,
    tells: &'static [&'static str],
    end_turn: Arc<std::sync::atomic::AtomicBool>,
}
impl ActorFactory for KeptCli {
    fn start(&self, resources: ActorResources, plan: NativeActorPlan) -> AgentResult<RunningActor> {
        let NativeActorPlan::Claude(plan) = plan else { panic!("a Claude Code plan") };
        let report = self.report.lock().unwrap().clone();
        report.send(format!("launched in {}", plan.launch_options["permissionMode"].as_str().unwrap())).unwrap();
        let (handle, inbox) = control_channel(4);
        let (done, completion) = mpsc::channel();
        let (answer, wakes, tells, end_turn) = (self.answer.clone(), self.wakes, self.tells, self.end_turn.clone());
        std::thread::spawn(move || {
            let mut parked = false;
            for mode in tells {
                inbox.observe_mode(&json!({"type": "system", "subtype": "status", "permissionMode": mode}));
            }
            while !inbox.retire_requested() {
                match inbox.commands.recv_timeout(Duration::from_millis(5)) {
                    Ok(envelope) => match envelope.command {
                        ControlCommand::Permission { mode, .. } => {
                            let _ = report.send(format!("asked for {mode}"));
                            let _ = envelope.reply.try_send(answer.clone());
                        }
                        ControlCommand::ClaudeHandoff(_) => {
                            let _ = envelope.reply.try_send(ControlReply::Accepted);
                            let _ = report.send("took the message in the kept process".into());
                        }
                        _ => {}
                    },
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                }
                if !parked && end_turn.load(std::sync::atomic::Ordering::SeqCst) {
                    parked = true;
                    inbox.set_retained(true);
                    inbox.completed_answer.store(true, std::sync::atomic::Ordering::Release);
                    resources.sink.commit(json!({"kind":"actor_parked","sessionId":"fixture-session","taskCount":1,"answer":"Done","answerComplete":true,
                        "result":{"answer":"Done","liveTasks":[{"id":"background-one","description":"fixture task"}]}})).unwrap();
                    if wakes {
                        resources.sink.commit(json!({"kind":"harness_turn","sessionId":"fixture-session","notices":[{"taskId":"background-one","status":"completed","summary":"fixture task ended"}]})).unwrap();
                    }
                }
            }
            let _ = done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: true, failure: None });
        });
        Ok(RunningActor { handle, completion })
    }
}

struct Chat {
    _temp: tempfile::TempDir,
    rt: Arc<NativeRuntime>,
    ctx: AgentContext,
    report: mpsc::Receiver<String>,
    end_turn: Arc<std::sync::atomic::AtomicBool>,
}
fn chat(answer: ControlReply, wakes: bool) -> Chat {
    chat_that_tells(answer, wakes, &[])
}
/// `tells`: the modes Claude Code says it is in, the one it started in first.
fn chat_that_tells(answer: ControlReply, wakes: bool, tells: &'static [&'static str]) -> Chat {
    let (sender, report) = mpsc::channel();
    let end_turn = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let cli = KeptCli { report: Mutex::new(sender), answer, wakes, tells, end_turn: end_turn.clone() };
    let (temp, mut rt, ctx, _, log) = execution_fixture_with_host(Arc::new(cli), false, |host| Arc::new(KeepingHost(host)));
    let root = temp.path().to_path_buf();
    let services = &mut Arc::get_mut(&mut rt).expect("not yet shared").services;
    services.plans = Arc::new(SentMode(Arc::new(Owners { log, root: root.clone() })));
    services.ai = Arc::new(CliAi(root));
    Chat { _temp: temp, rt, ctx, report, end_turn }
}
fn choice() -> codevalanche_agent_runtime::ports::ModelChoice {
    codevalanche_agent_runtime::ports::ModelChoice { connection_id: "fixture".into(), driver_id: "fixture".into(), model_id: "claude-sonnet-4-5".into(), harness_id: "claude-code".into() }
}
fn level(mode: &str) -> Value {
    json!({"contractId": "claude-code", "value": mode, "native": {"permissionMode": mode}})
}
impl Chat {
    fn send(&self, name: &str, mode: &str) -> String {
        let ctx = AgentContext { request_id: format!("request_{name}"), ..self.ctx.clone() };
        let run = self.rt.admit(&ctx, &json!({"action": "start_run", "serverRunId": format!("run_{name}"),
            "workspace": {"id": "workspace_fixture", "rootRef": format!("local:{}", self._temp.path().display()), "conversationId": "conversation_kept"},
            "acceptedPrompt": "Work"})).unwrap().run_id;
        self.rt.request_tool(&ctx, &run, &json!({"capabilityId": "external_agent.run", "providerId": "external-agent", "toolInput": {
            "prompt": "Work", "displayPrompt": "Work", "selectedModelId": "fixture:claude-sonnet-4-5", "nativePermission": level(mode),
            "modelChoice": {"connectionId": "fixture", "driverId": "fixture", "modelId": "claude-sonnet-4-5", "harnessId": "claude-code"}}})).unwrap();
        self.rt.execute(&ctx, &run).unwrap();
        run
    }
    fn heard(&self) -> String {
        self.report.recv_timeout(WAIT).expect("the CLI said something")
    }
    fn pick(&self, run: &str, mode: &str, expected: ControlReply) {
        let deadline = Instant::now() + WAIT;
        loop {
            // The turn's CLI is up once the run holds it; until then the pick is the next turn's.
            let reply = self.rt.permission_mode(&self.ctx, run, choice(), mode.into()).unwrap();
            if let Ok(asked) = self.report.try_recv() {
                assert_eq!((asked, reply), (format!("asked for {mode}"), expected));
                return;
            }
            assert!(Instant::now() < deadline, "the pick never reached the CLI");
            std::thread::park_timeout(Duration::from_millis(10));
        }
    }
    fn end_turn(&self, run: &str) {
        self.end_turn.store(true, std::sync::atomic::Ordering::SeqCst);
        wait_settled(&self.rt, &self.ctx, run);
    }
}

#[test]
fn a_message_sent_on_ask_never_enters_a_kept_process_that_is_on_full() {
    let chat = chat(ControlReply::Accepted, false);
    let first = chat.send("first", "default");
    assert_eq!(chat.heard(), "launched in default");
    chat.pick(&first, "bypassPermissions", ControlReply::Accepted);
    chat.end_turn(&first);
    chat.send("second", "default");
    assert_eq!(chat.heard(), "launched in default");
}

#[test]
fn a_pick_the_cli_never_answered_is_not_trusted_for_the_next_message() {
    let chat = chat(ControlReply::Indeterminate, false);
    let first = chat.send("first", "default");
    assert_eq!(chat.heard(), "launched in default");
    chat.pick(&first, "bypassPermissions", ControlReply::Indeterminate);
    chat.end_turn(&first);
    chat.send("second", "default");
    assert_eq!(chat.heard(), "launched in default");
}

#[test]
fn the_kept_process_takes_the_next_message_when_it_is_in_the_mode_sent() {
    for (picks, reply) in [(&[][..], ControlReply::Accepted), (&["bypassPermissions", "default"], ControlReply::Accepted), (&["bypassPermissions"], ControlReply::NextTurn)] {
        let chat = chat(reply.clone(), false);
        let first = chat.send("first", "default");
        assert_eq!(chat.heard(), "launched in default");
        for mode in picks {
            chat.pick(&first, mode, reply.clone());
        }
        chat.end_turn(&first);
        chat.send("second", "default");
        assert_eq!(chat.heard(), "took the message in the kept process", "{picks:?} {reply:?}");
    }
}

#[test]
fn a_kept_process_that_changed_its_mode_by_itself_does_not_take_the_next_message() {
    for (tells, sent, next) in [
        (&["default", "acceptEdits"][..], "default", "launched in default"),
        (&["plan", "default"], "plan", "launched in plan"),
        (&["default", "acceptEdits", "default"], "default", "took the message in the kept process"),
        // Its organization does not allow the mode asked for: it never changed since.
        (&["default"], "auto", "took the message in the kept process"),
    ] {
        let chat = chat_that_tells(ControlReply::Accepted, false, tells);
        let first = chat.send("first", sent);
        assert_eq!(chat.heard(), format!("launched in {sent}"));
        chat.end_turn(&first);
        chat.send("second", sent);
        assert_eq!(chat.heard(), next, "{tells:?}");
    }
}

#[test]
fn a_stricter_pick_made_after_the_turn_reaches_the_kept_process_and_a_wider_one_waits() {
    let chat = chat(ControlReply::Accepted, false);
    let first = chat.send("first", "acceptEdits");
    assert_eq!(chat.heard(), "launched in acceptEdits");
    chat.end_turn(&first);
    let pick = |mode: &str| chat.rt.permission_mode(&chat.ctx, &first, choice(), mode.into()).unwrap();
    assert_eq!(pick("bypassPermissions"), ControlReply::NextTurn);
    assert!(chat.report.try_recv().is_err(), "Full waits for the person's own message");
    assert_eq!(pick("default"), ControlReply::Accepted);
    assert_eq!(chat.heard(), "asked for default");
    // Wider than the mode it is in now, although the turn was sent with it.
    assert_eq!(pick("acceptEdits"), ControlReply::NextTurn);
    assert!(chat.report.try_recv().is_err(), "a wider mode waits for the person's own message");
    chat.send("second", "default");
    assert_eq!(chat.heard(), "launched in default");
}

/// A plan was approved, so Claude Code went on in a wider mode by itself. Every mode
/// stricter than that one still reaches it, also one wider than the plan mode it had.
#[test]
fn after_an_approved_plan_a_stricter_pick_still_reaches_the_kept_process() {
    let chat = chat_that_tells(ControlReply::Accepted, false, &["plan", "acceptEdits"]);
    let first = chat.send("first", "plan");
    assert_eq!(chat.heard(), "launched in plan");
    chat.end_turn(&first);
    let pick = |mode: &str| chat.rt.permission_mode(&chat.ctx, &first, choice(), mode.into()).unwrap();
    assert_eq!(pick("bypassPermissions"), ControlReply::NextTurn);
    assert!(chat.report.try_recv().is_err(), "Full waits for the person's own message");
    assert_eq!(pick("default"), ControlReply::Accepted);
    assert_eq!(chat.heard(), "asked for default");
}

#[test]
fn after_the_turn_no_pick_widens_the_mode_the_kept_process_is_in_now() {
    // Lowered while the turn went on.
    let chat = chat(ControlReply::Accepted, false);
    let first = chat.send("first", "bypassPermissions");
    assert_eq!(chat.heard(), "launched in bypassPermissions");
    chat.pick(&first, "plan", ControlReply::Accepted);
    chat.end_turn(&first);
    for mode in ["bypassPermissions", "acceptEdits", "default"] {
        assert_eq!(chat.rt.permission_mode(&chat.ctx, &first, choice(), mode.into()).unwrap(), ControlReply::NextTurn, "{mode}");
        assert!(chat.report.try_recv().is_err(), "{mode}");
    }
    // Lowered by Claude Code itself.
    let chat = chat_that_tells(ControlReply::Accepted, false, &["bypassPermissions", "plan"]);
    let first = chat.send("first", "bypassPermissions");
    assert_eq!(chat.heard(), "launched in bypassPermissions");
    chat.end_turn(&first);
    assert_eq!(chat.rt.permission_mode(&chat.ctx, &first, choice(), "default".into()).unwrap(), ControlReply::NextTurn);
    assert!(chat.report.try_recv().is_err());
    // Raised by the person while the turn went on, then back in the first mode by itself.
    let chat = chat_that_tells(ControlReply::Accepted, false, &["default"]);
    let first = chat.send("first", "default");
    assert_eq!(chat.heard(), "launched in default");
    chat.pick(&first, "bypassPermissions", ControlReply::Accepted);
    chat.end_turn(&first);
    for mode in ["bypassPermissions", "acceptEdits"] {
        assert_eq!(chat.rt.permission_mode(&chat.ctx, &first, choice(), mode.into()).unwrap(), ControlReply::NextTurn, "{mode}");
        assert!(chat.report.try_recv().is_err(), "{mode}");
    }
    assert_eq!(chat.rt.permission_mode(&chat.ctx, &first, choice(), "plan".into()).unwrap(), ControlReply::Accepted);
    assert_eq!(chat.heard(), "asked for plan");
    // The same, with every change told.
    let chat = chat_that_tells(ControlReply::Accepted, false, &["default", "bypassPermissions", "default"]);
    let first = chat.send("first", "default");
    assert_eq!(chat.heard(), "launched in default");
    chat.pick(&first, "bypassPermissions", ControlReply::Accepted);
    chat.end_turn(&first);
    assert_eq!(chat.rt.permission_mode(&chat.ctx, &first, choice(), "bypassPermissions".into()).unwrap(), ControlReply::NextTurn);
    assert!(chat.report.try_recv().is_err());
}

#[test]
fn a_turn_the_kept_process_starts_by_itself_keeps_the_mode_picked_while_it_worked() {
    let chat = chat(ControlReply::Accepted, true);
    let first = chat.send("first", "bypassPermissions");
    assert_eq!(chat.heard(), "launched in bypassPermissions");
    chat.pick(&first, "default", ControlReply::Accepted);
    chat.end_turn(&first);
    assert_eq!(chat.heard(), "took the message in the kept process");
    let deadline = Instant::now() + WAIT;
    let own = loop {
        let runs = chat.rt.store.listed_run_ids().unwrap();
        let own = runs.iter().filter_map(|run| chat.rt.store.read_run(run).ok()).flatten()
            .find(|e| e["kind"] == "tool.requested" && e["payload"]["input"]["harnessTurn"] == true);
        if let Some(event) = own {
            break event["payload"]["input"].clone();
        }
        assert!(Instant::now() < deadline, "the CLI's own turn has no run");
        std::thread::park_timeout(Duration::from_millis(10));
    };
    assert_eq!(own["nativePermission"], level("default"));
}
