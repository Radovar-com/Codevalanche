// "Reia singură" (Maintainer, 16 Nov 2026, 20:37Z): after a restart, an agent
// whose background command the app's closing stopped is started again by the
// app, once, in the same conversation, and told which command stopped. Before
// this, 1.1.69.7 only wrote "Background work stopped when Codevalanche
// restarted … Ask the agent to start it again" and the work waited.
//
// The restart is simulated as it happens: the run that kept the CLI ended
// (its turn finished with the command in the background), the kept process's
// ledger row belongs to an owner whose process is gone, and a new ledger owner
// (this process) runs the boot pass.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::actors::parked::{NativeParkedLedger, ParkedTrace, ProcessLiveness};
use codevalanche_agent_runtime::runtime::restart_resume::{self, ResumeScope};

const COMMAND: &str = "mkdir -p fise && for i in $(seq -w 1 30); do echo $i > fise/fisa-$i.txt; sleep 20; done";

/// A Claude turn that started the generator in the background and answered.
struct BackgroundActor;
impl ActorFactory for BackgroundActor {
    fn start(&self, resources: ActorResources, _: NativeActorPlan) -> AgentResult<RunningActor> {
        let (handle, _inbox) = codevalanche_agent_runtime::actors::controls::control_channel(4);
        let (done, completion) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let tool_use = json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_gen","name":"Bash","input":{"command":COMMAND,"description":"Generate the 30 fise","run_in_background":true}}]}});
            let started = json!({"type":"system","subtype":"task_started","task_id":"bash_gen","tool_use_id":"toolu_gen","description":COMMAND,"task_type":"local_bash","is_backgrounded":true});
            for frame in [tool_use, started] {
                resources.sink.commit(json!({"type":"evidence","kind":"stream_json","content":frame})).unwrap();
            }
            resources.sink.commit(json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","text":"Generating in the background."}})).unwrap();
            done.send(ActorCompletion { closure_confirmed: true, answered_at_stop: false, failure: None }).unwrap();
        });
        Ok(RunningActor { handle, completion })
    }
}
struct Clock;
impl codevalanche_agent_runtime::RuntimeClock for Clock {
    fn now(&self) -> String {
        "2000-01-01T00:00:00.000Z".into()
    }
    fn unix_ms(&self) -> u64 {
        0
    }
}
/// The previous app's process is gone.
struct Gone;
impl ProcessLiveness for Gone {
    fn alive(&self, _: u32) -> AgentResult<bool> {
        Ok(false)
    }
}
struct NoTrace;
impl ParkedTrace for NoTrace {
    fn trace(&self, _: &str, _: &str, _: Value) {}
}

/// The fixture's run, ended, with the previous process's row of its kept CLI.
fn restarted(reason: Option<&str>) -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String, NativeParkedLedger) {
    let (temp, rt, ctx, run, _) = execution_fixture(Arc::new(BackgroundActor), false);
    rt.execute(&ctx, &run).unwrap();
    wait_settled(&rt, &ctx, &run);
    let ledger = NativeParkedLedger::new(temp.path().into(), 7, "this-process".into(), Arc::new(Clock), Arc::new(Gone), Arc::new(NoTrace)).unwrap();
    let mut row = json!({"v":1,"state":"parked","sessionId":"claude-session-1","runId":run,"workspaceId":"workspace_fixture","conversationId":"conversation_fixture",
        "taskCount":1,"ownerPid":424242,"ownerToken":"previous-process","parkedAt":"2026-11-16T20:50:00.000Z","droppedAt":null,
        "tasks":[{"id":"bash_gen","startedAt":"2026-11-16T20:49:30.000Z"}]});
    if let Some(reason) = reason {
        row["state"] = json!("dropped");
        row["droppedAt"] = json!("2026-11-16T20:55:00.000Z");
        row["droppedReason"] = json!(reason);
        row["closureConfirmed"] = json!(true);
    }
    std::fs::write(ledger.record_path("claude-session-1").unwrap(), row.to_string()).unwrap();
    (temp, rt, ctx, run, ledger)
}

fn conversation_runs(rt: &NativeRuntime) -> Vec<Value> {
    rt.store
        .list_runs_for_wire()
        .unwrap()
        .iter()
        .map(|r| r.try_value().unwrap())
        .filter(|v| v["workspace"]["conversationId"] == "conversation_fixture")
        .collect()
}

fn external_input(rt: &NativeRuntime, run: &str) -> Value {
    rt.store
        .read_run(run)
        .unwrap()
        .into_iter()
        .rev()
        .find(|e| e["kind"] == "tool.requested" && e["payload"]["capabilityId"] == "external_agent.run")
        .map(|e| e["payload"]["input"].clone())
        .expect("the resume turn asked its CLI")
}

#[test]
fn n10_bgresume_runtime_01_the_boot_pass_starts_one_turn_that_names_the_stopped_command() {
    let (_temp, rt, ctx, parking, ledger) = restarted(None);
    let tenants = vec!["tenant_fixture".to_owned()];
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: None };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert_eq!(outcomes.len(), 1, "{outcomes:?}");
    assert_eq!(outcomes[0].outcome, "started", "{outcomes:?}");
    let resumed = outcomes[0].run_id.clone().unwrap();
    assert_ne!(resumed, parking);
    wait_settled(&rt, &ctx, &resumed);

    // A normal turn of the same conversation, with the parking run's settings,
    // whose words are the app's fact and ask the agent to continue.
    let input = external_input(&rt, &resumed);
    assert_eq!(input[restart_resume::INPUT_FIELD], true, "{input}");
    assert_eq!(input["modelChoice"]["harnessId"], "claude-code", "{input}");
    let prompt = input["prompt"].as_str().unwrap();
    assert!(prompt.contains(&format!("`{COMMAND}` (Generate the 30 fise), running since 2026-11-16T20:49:30.000Z")), "{prompt}");
    assert!(prompt.contains("continue your task"), "{prompt}");
    assert!(restart_resume::is_restart_resume_input(&input));
    let state = rt.state(&ctx, &resumed).unwrap().try_value().unwrap();
    assert_eq!(state["workspace"]["conversationId"], "conversation_fixture");
    assert_eq!(state["status"], "finished", "{state}");

    // Once: a second pass (a poll, or the next restart) starts nothing.
    assert!(rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap().is_empty());
    assert_eq!(conversation_runs(&rt).len(), 2, "the parking run and ONE resume turn");
    // The note says the agent was told, not "ask the agent".
    let dropped = ledger.conversation_dropped_work("workspace_fixture", "conversation_fixture").unwrap().unwrap();
    assert!(dropped.resumed, "{dropped:?}");
    assert_eq!(dropped.reason, "process_ended");
}

#[test]
fn n10_bgresume_runtime_02_a_public_tool_request_cannot_claim_the_resume_mark() {
    let (_temp, rt, ctx, _, _) = restarted(None);
    let run = rt.admit(&AgentContext { request_id: format!("request_{}", rand_id()), ..ctx.clone() }, &json!({"action":"start_run","serverRunId":rand_id(),"workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",_temp.path().display()),"conversationId":"conversation_other"},"goal":"x","acceptedPrompt":"x"})).unwrap().run_id;
    rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"x",restart_resume::INPUT_FIELD:true}})).unwrap();
    assert!(external_input(&rt, &run).get(restart_resume::INPUT_FIELD).is_none());
}

#[test]
fn n10_bgresume_runtime_03_never_for_a_stop_a_veto_or_work_the_app_stopped_for_a_reason() {
    // The host vetoes (a project agent stopped, closed or deleted).
    let (_temp, rt, ctx, _, ledger) = restarted(None);
    let tenants = vec!["tenant_fixture".to_owned()];
    let vetoed = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| true, interrupted_veto: None };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &vetoed).unwrap();
    assert_eq!(outcomes.iter().map(|o| o.outcome.as_str()).collect::<Vec<_>>(), ["declined_by_host"]);
    assert_eq!(conversation_runs(&rt).len(), 1, "nothing started");
    assert!(!ledger.conversation_dropped_work("workspace_fixture", "conversation_fixture").unwrap().unwrap().resumed);

    // The owner stopped the run that kept the CLI: their Stop stands.
    let (temp, rt, ctx, _, ledger) = restarted(None);
    let stopped = rt.admit(&AgentContext { request_id: format!("request_{}", rand_id()), ..ctx.clone() }, &json!({"action":"start_run","serverRunId":rand_id(),"workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_stopped"},"goal":"x","acceptedPrompt":"x"})).unwrap().run_id;
    rt.request_tool(&ctx, &stopped, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"x","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}})).unwrap();
    rt.cancel(&ctx, &stopped, "user").unwrap();
    std::fs::remove_file(ledger.record_path("claude-session-1").unwrap()).unwrap();
    let row = json!({"v":1,"state":"parked","sessionId":"claude-session-2","runId":stopped,"workspaceId":"workspace_fixture","conversationId":"conversation_stopped",
        "taskCount":1,"ownerPid":424242,"ownerToken":"previous-process","parkedAt":"1999-12-31T23:00:00.000Z","droppedAt":null});
    std::fs::write(ledger.record_path("claude-session-2").unwrap(), row.to_string()).unwrap();
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: None };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert_eq!(outcomes.iter().map(|o| o.outcome.as_str()).collect::<Vec<_>>(), ["stopped_by_owner"]);
    assert!(rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap().is_empty(), "settled once");

    // Work this app stopped because the account changed keeps its own note.
    let (_temp, rt, ctx, _, ledger) = restarted(Some("account_changed"));
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: None };
    assert!(rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap().is_empty());
    assert_eq!(conversation_runs(&rt).len(), 1);
}

#[test]
fn n10_bgresume_runtime_04_a_run_still_open_in_the_conversation_defers_the_resume() {
    let (_temp, rt, ctx, _, ledger) = restarted(None);
    let open = rt.admit(&AgentContext { request_id: format!("request_{}", rand_id()), ..ctx.clone() }, &json!({"action":"start_run","serverRunId":rand_id(),"workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",_temp.path().display()),"conversationId":"conversation_fixture"},"goal":"x","acceptedPrompt":"x"})).unwrap().run_id;
    let tenants = vec!["tenant_fixture".to_owned()];
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: None };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert_eq!(outcomes.iter().map(|o| o.outcome.as_str()).collect::<Vec<_>>(), ["deferred"]);
    assert_eq!(ledger.stopped_by_restart().unwrap().len(), 1, "a deferred row is asked again");
    rt.cancel(&ctx, &open, "user").unwrap();
    // That run started after the restart's sweep: someone moved the conversation on.
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert_eq!(outcomes.len(), 1);
    assert_ne!(outcomes[0].outcome, "started", "{outcomes:?}");
}

fn rand_id() -> String {
    static N: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    format!("run_extra_{}", N.fetch_add(1, std::sync::atomic::Ordering::SeqCst))
}

/// 1.1.70.3 Astra #5: Plan picked while the agent worked (Claude Code took it
/// live) is the level of the turn that resumes its stopped background work,
/// not the level the turn started with.
#[test]
fn n10_bgresume_runtime_05_the_resume_keeps_the_level_picked_while_it_worked() {
    let (_temp, rt, ctx, parking, ledger) = restarted(None);
    let plan = json!({"contractId":"claude-code","value":"plan","native":{"permissionMode":"plan"}});
    ledger.note_live_permission(&parking, &plan).unwrap();
    let tenants = vec!["tenant_fixture".to_owned()];
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: None };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert_eq!(outcomes.len(), 1, "{outcomes:?}");
    let resumed = outcomes[0].run_id.clone().expect("a resume turn");
    let input = external_input(&rt, &resumed);
    assert_eq!(input["nativePermission"], plan, "{input}");
    // Another CLI's level never crosses over.
    let mut codex = json!({"modelChoice":{"harnessId":"claude-code"}});
    restart_resume::take_live_level(&mut codex, Some(json!({"contractId":"codex","value":":read-only"})));
    assert!(codex["nativePermission"].is_null(), "{codex}");
}
