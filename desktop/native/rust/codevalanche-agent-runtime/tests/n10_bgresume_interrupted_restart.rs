// "Reia singură" (Maintainer, 16 Nov 2026), the case the parked ledger does not
// see: the app is closed while the agent is still INSIDE its turn (waiting on
// its background command with `sleep` / BashOutput, or running a command in
// the turn itself). The turn never parked; at the next start the startup
// reconciliation writes the run `interrupted` ("Codevalanche restarted while
// the external agent was running."), and before this pass nothing resumed it:
// it waited for the owner's Continue. Now the same boot pass starts ONE normal
// turn in the same conversation that tells the agent the app closed during its
// turn, what it was running, and to check what was produced and continue.
//
// The restart is simulated as it happens: the run's tool was started by one
// runtime instance (the previous app process), a NEW runtime over the same
// journal (this process) reconciles it at startup, then runs the pass.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::actors::parked::{NativeParkedLedger, ParkedTrace, ProcessLiveness};
use codevalanche_agent_runtime::runtime::{
    operations,
    restart_resume::{self, ResumeScope},
    startup_reconciliation::Options,
};

const COMMAND: &str = "mkdir -p fise && for i in $(seq -w 1 30); do echo $i > fise/fisa-$i.txt; sleep 20; done";
const WAIT: &str = "sleep 60 && ls fise | wc -l";
const AT: &str = "2026-10-28T13:00:01.000Z";

struct Clock;
impl codevalanche_agent_runtime::RuntimeClock for Clock {
    fn now(&self) -> String {
        "2000-01-01T00:00:00.000Z".into()
    }
    fn unix_ms(&self) -> u64 {
        0
    }
}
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

fn ms(ts: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(ts).unwrap().timestamp_millis()
}
fn tool_of(rt: &NativeRuntime, run: &str) -> Value {
    rt.store.read_run(run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone()
}
/// The previous process: the run's CLI turn started, launched the generator
/// in the background, and was waiting on it inside the turn.
fn working_in_the_previous_process(rt: &NativeRuntime, run: &str) {
    let tool = tool_of(rt, run);
    let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
    operations::append_tool(&rt.store, run, "tool.started", &ids, AT, tool["operation"]["ownerId"].as_str().unwrap(), tool["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
    let frames = [
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_gen","name":"Bash","input":{"command":COMMAND,"description":"Generate the 30 fise","run_in_background":true}}]}}),
        json!({"type":"system","subtype":"task_started","task_id":"bash_gen","tool_use_id":"toolu_gen","description":COMMAND,"task_type":"local_bash","is_backgrounded":true}),
        json!({"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_wait","name":"Bash","input":{"command":WAIT,"description":"Wait for the fise"}}]}}),
    ];
    for frame in frames {
        let mut entry = ids.clone();
        entry["kind"] = json!("stream_json");
        entry["content"] = json!(frame.to_string());
        rt.store.append(run, "evidence.added", &entry, "2026-10-28T13:00:02.000Z").unwrap();
    }
}
/// The app closed and started again: a new runtime (a new process's
/// instance) over the same journal.
fn restart(rt: Arc<NativeRuntime>) -> Arc<NativeRuntime> {
    // A finished execution's thread lets go of the runtime a moment later.
    let waited = std::time::Instant::now();
    while Arc::strong_count(&rt) > 1 && waited.elapsed() < std::time::Duration::from_secs(10) {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let NativeRuntime { store, services, clock, .. } = Arc::try_unwrap(rt).ok().expect("fixture has one runtime owner");
    NativeRuntime::new(store, services, clock)
}
fn reconcile_at_startup(rt: &Arc<NativeRuntime>) {
    let report = rt.run_startup_reconciliation("interactive", &Options { now_ms: Some(ms("2026-10-28T13:05:00.000Z")), ..Default::default() });
    assert!(report["reconciled"].as_u64().unwrap_or(0) >= 1, "{report}");
}
fn ledger_of(temp: &tempfile::TempDir) -> NativeParkedLedger {
    NativeParkedLedger::new(temp.path().into(), 7, "this-process".into(), Arc::new(Clock), Arc::new(Gone), Arc::new(NoTrace)).unwrap()
}
/// The fixture's run interrupted by the app's restart, seen from the new process.
fn interrupted() -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String, NativeParkedLedger) {
    let (temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    working_in_the_previous_process(&rt, &run);
    let rt = restart(rt);
    reconcile_at_startup(&rt);
    let state = rt.state(&ctx, &run).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "interrupted", "{state}");
    let ledger = ledger_of(&temp);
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
fn outcomes_of(outcomes: &[restart_resume::ResumeOutcome]) -> Vec<&str> {
    outcomes.iter().map(|o| o.outcome.as_str()).collect()
}

#[test]
fn n10_bgresume_interrupted_01_a_turn_the_close_cut_is_resumed_once_and_told_what_it_was_running() {
    let (_temp, rt, ctx, interrupted_run, ledger) = interrupted();
    let tenants = vec!["tenant_fixture".to_owned()];
    let asked = Mutex::new(Vec::<String>::new());
    let veto = |workspace: &str, conversation: &str, run: &str| {
        asked.lock().unwrap().push(format!("{workspace}/{conversation}/{run}"));
        false
    };
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&veto) };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert_eq!(outcomes_of(&outcomes), ["started"], "{outcomes:?}");
    assert_eq!(*asked.lock().unwrap(), [format!("workspace_fixture/conversation_fixture/{interrupted_run}")], "the host is asked about the run");
    let resumed = outcomes[0].run_id.clone().unwrap();
    assert_ne!(resumed, interrupted_run);
    wait_settled(&rt, &ctx, &resumed);

    // A normal turn of the same conversation, with the interrupted turn's
    // settings, whose words are the app's fact and ask the agent to continue.
    let input = external_input(&rt, &resumed);
    assert!(restart_resume::is_restart_resume_input(&input), "{input}");
    assert_eq!(input["modelChoice"]["harnessId"], "claude-code", "{input}");
    let prompt = input["prompt"].as_str().unwrap();
    assert!(prompt.starts_with("[Codevalanche] The app was closed and started again"), "{prompt}");
    assert!(prompt.contains("in the middle of this turn"), "{prompt}");
    assert!(prompt.contains(&format!("`{WAIT}` (Wait for the fise)")), "names what it was running: {prompt}");
    assert!(prompt.contains(&format!("`{COMMAND}` (Generate the 30 fise)")), "names its background command: {prompt}");
    assert!(prompt.contains("Check what was already produced"), "{prompt}");
    assert!(prompt.contains("continue your task"), "{prompt}");
    assert!(prompt.contains("Only say you are done when the whole task is done."), "{prompt}");
    let state = rt.state(&ctx, &resumed).unwrap().try_value().unwrap();
    assert_eq!(state["workspace"]["conversationId"], "conversation_fixture");
    assert_eq!(state["status"], "finished", "{state}");

    // No card is left: the interrupted run is closed, pointing at the new one.
    let old = rt.state(&ctx, &interrupted_run).unwrap().try_value().unwrap();
    assert_eq!(old["status"], "cancelled", "{old}");
    assert_eq!(old["recovery"]["handoffRunId"], resumed.as_str(), "{old}");
    assert_eq!(old["recovery"]["lastDecision"], "continue", "{old}");
    assert!(
        rt.store.read_run(&interrupted_run).unwrap().iter().any(|e| e["kind"] == "run.cancel.requested" && e["payload"]["reason"] == "recovery_continued_in_new_run"),
        "closed as continued in a new run"
    );

    // Once: a second pass (a poll) starts nothing.
    assert!(rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap().is_empty());
    assert_eq!(conversation_runs(&rt).len(), 2, "the interrupted run and ONE resume turn");
    // Nor does the next restart.
    let rt = restart(rt);
    assert!(rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap().is_empty());
    assert_eq!(conversation_runs(&rt).len(), 2);
}

#[test]
fn n10_bgresume_interrupted_02_the_mark_is_written_before_the_start_and_holds_across_a_crash() {
    // A crash after the mark and before the start: the next pass starts nothing.
    let (_temp, rt, ctx, run, ledger) = interrupted();
    assert!(ledger.mark_interrupted_resume(&run, "started", None).unwrap());
    assert!(!ledger.mark_interrupted_resume(&run, "started", None).unwrap(), "written once");
    let tenants = vec!["tenant_fixture".to_owned()];
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&|_, _, _| false) };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert!(outcomes.iter().all(|o| o.outcome != "started"), "{outcomes:?}");
    assert_eq!(conversation_runs(&rt).len(), 1);

    // A started resume writes its mark before the turn exists, with the run after.
    let (_temp, rt, ctx, run, ledger) = interrupted();
    let tenants = vec!["tenant_fixture".to_owned()];
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&|_, _, _| false) };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert_eq!(outcomes_of(&outcomes), ["started"]);
    let mark = ledger.interrupted_resume(&run).unwrap().expect("the decision is written");
    assert_eq!(mark["outcome"], "started");
    assert_eq!(mark["resumeRunId"].as_str(), outcomes[0].run_id.as_deref());
    wait_settled(&rt, &ctx, outcomes[0].run_id.as_deref().unwrap());
}

#[test]
fn n10_bgresume_interrupted_03_never_for_a_veto_a_stop_a_newer_message_or_a_cut_of_this_process() {
    let tenants = vec!["tenant_fixture".to_owned()];

    // The host vetoes (a project agent the engine drives, stopped or closed;
    // the Coordinator's own wake): final for this run.
    let (_temp, rt, ctx, run, ledger) = interrupted();
    let vetoed = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&|_, _, _| true) };
    assert_eq!(outcomes_of(&rt.resume_work_stopped_by_restart(&ledger, &vetoed).unwrap()), ["declined_by_host"]);
    assert_eq!(conversation_runs(&rt).len(), 1, "nothing started");
    let free = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&|_, _, _| false) };
    assert!(rt.resume_work_stopped_by_restart(&ledger, &free).unwrap().is_empty(), "settled once");
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "interrupted", "left to the owner");

    // Without the host's interrupted-run veto the pass leaves interrupted runs alone.
    let (_temp, rt, ctx, _, ledger) = interrupted();
    let off = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: None };
    assert!(rt.resume_work_stopped_by_restart(&ledger, &off).unwrap().is_empty());
    assert_eq!(conversation_runs(&rt).len(), 1);

    // The owner pressed Stop before the app closed: their Stop stands.
    let (temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    working_in_the_previous_process(&rt, &run);
    codevalanche_agent_runtime::runtime::cancel_journal(&rt.store, &run, "user", "2026-10-28T13:00:03.000Z").unwrap();
    let rt = restart(rt);
    reconcile_at_startup(&rt);
    let ledger = ledger_of(&temp);
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&|_, _, _| false) };
    assert!(rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap().iter().all(|o| o.outcome != "started"));
    assert_eq!(conversation_runs(&rt).len(), 1);

    // The owner wrote after the restart: their turn is the conversation's newest.
    let (temp, rt, ctx, _, ledger) = interrupted();
    rt.admit(&AgentContext { request_id: "request_owner_after".into(), ..ctx.clone() }, &json!({"action":"start_run","serverRunId":"run_owner_after","workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",temp.path().display()),"conversationId":"conversation_fixture"},"goal":"x","acceptedPrompt":"x"})).unwrap();
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&|_, _, _| false) };
    assert!(rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap().iter().all(|o| o.outcome != "started"));
    assert_eq!(conversation_runs(&rt).len(), 2, "only the owner's own turn");

    // Cut in THIS process (no restart in between): never this pass's business.
    let (temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    working_in_the_previous_process(&rt, &run);
    // The same process, a new instance id never seen: the tool was started by it.
    reconcile_at_startup(&rt);
    let ledger = ledger_of(&temp);
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&|_, _, _| false) };
    assert!(rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap().is_empty());
    assert_eq!(conversation_runs(&rt).len(), 1);
}

/// The owner had answered an automation's agent and the answer waited its turn when the
/// app closed: the turn that carries the answer is the one that goes on, not a resume
/// that knows nothing of it.
#[test]
fn a_turn_whose_answer_is_still_on_its_way_is_not_resumed_without_it() {
    use codevalanche_agent_runtime::runtime::answer_turn::{AnswerTurn, AnswerTurns};
    struct Kept(String);
    impl AnswerTurns for Kept {
        fn arrives(&self, _: &str, _: &str, _: &Value) -> AnswerTurn {
            AnswerTurn::Free
        }
        fn done(&self, _: &str, _: &str, _: bool) {}
        fn keeps(&self, run_id: &str) -> bool {
            run_id == self.0
        }
    }
    let tenants = vec!["tenant_fixture".to_owned()];
    let (_temp, rt, ctx, run, ledger) = interrupted();
    rt.set_answer_turns(Box::new(Kept(run.clone())));
    let scope = ResumeScope { base: &ctx.projects, tenants: &tenants, veto: &|_, _| false, interrupted_veto: Some(&|_, _, _| false) };
    let outcomes = rt.resume_work_stopped_by_restart(&ledger, &scope).unwrap();
    assert!(outcomes.is_empty(), "{outcomes:?}");
    assert_eq!(conversation_runs(&rt).len(), 1, "nothing started");
    assert_eq!(rt.state(&ctx, &run).unwrap().try_value().unwrap()["status"], "interrupted");
}
