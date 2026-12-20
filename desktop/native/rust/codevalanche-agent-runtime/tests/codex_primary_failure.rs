use codevalanche_agent_runtime::{actors::{self, *, parked::RetainedHandoffAuthority}, AgentError, AgentResult};
use codevalanche_agent_process::{HelperRunner, ProbeError, ProbeOutput, SetupGuard};
use codevalanche_agent_runtime::ports::{LaunchMaterial, ModelFacts, ModelReservation};
use serde_json::{json, Value};
use std::{process::Command, sync::{Arc, Mutex, atomic::AtomicBool, mpsc}, time::Duration};
#[cfg(windows)]
use std::sync::atomic::{AtomicUsize, Ordering};
#[path = "support/actors.rs"]
mod support;

struct CleanupFailure(Arc<dyn HelperRunner>);
impl HelperRunner for CleanupFailure {
    fn run(&self, command: &mut Command, timeout: Duration, max: usize, cancel: &AtomicBool,
        started: mpsc::SyncSender<Result<(), ProbeError>>) -> Result<ProbeOutput, ProbeError> {
        // The inner runner really closes containment; report unknown cleanup
        // afterwards so the actor must keep both failures and refuse success.
        let _ = self.0.run(command, timeout, max, cancel, started);
        Err(ProbeError::Containment)
    }
}

#[cfg(windows)]
#[derive(Default)]
struct CountSessionStarts(AtomicUsize);

#[cfg(windows)]
impl HelperRunner for CountSessionStarts {
    fn run(
        &self, _: &mut Command, _: Duration, _: usize, _: &AtomicBool,
        started: mpsc::SyncSender<Result<(), ProbeError>>,
    ) -> Result<ProbeOutput, ProbeError> {
        self.0.fetch_add(1, Ordering::Relaxed);
        let _ = started.send(Err(ProbeError::Spawn));
        Err(ProbeError::Spawn)
    }
}

#[cfg(windows)]
#[test]
fn p23_codex_full_requires_an_executable_guard_before_starting_the_session() {
    let temp = support::temporary();
    let workspace = temp.path();
    let invalid_helper = workspace.join("not-an-executable.exe");
    std::fs::write(&invalid_helper, b"not a Windows executable").unwrap();
    for (permissions, helper, cwd, allowed) in [
        (":danger-full-access", invalid_helper.clone(), Some(workspace), false),
        (":danger-full-access", support::helper(), None, false),
        (":danger-full-access", support::helper(), Some(workspace), true),
        (":workspace", invalid_helper, Some(workspace), true),
    ] {
        let mut request = config(&workspace.join("unused.cjs"), false);
        request.helper = helper;
        request.turn["permissions"] = json!(permissions);
        if let Some(cwd) = cwd {
            request.turn["cwd"] = json!(cwd);
        }
        let runner = Arc::new(CountSessionStarts::default());
        let actor = actors::codex::spawn(
            support::resources(workspace, runner.clone(), Arc::new(support::Sink::default())),
            request,
            4,
        );
        let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
        assert_eq!(runner.0.load(Ordering::Relaxed), usize::from(allowed));
        assert_eq!(
            done.failure.as_deref() == Some("codex_delete_guard_unavailable"),
            !allowed,
            "{:?}",
            done.failure,
        );
        assert!(done.closure_confirmed);
    }
}

#[derive(Default)]
struct RetainedSink { events: Mutex<Vec<Value>>, results: Mutex<Vec<ActorResult>> }
impl ActorEventSink for RetainedSink {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> AgentResult<()> { self.events.lock().unwrap().push(event); Ok(()) }
    fn result(&self, result: ActorResult) -> AgentResult<()> { self.results.lock().unwrap().push(result); Ok(()) }
}
struct RefusedTransfer;
impl RetainedHandoffAuthority for RefusedTransfer {
    fn transfer(&self) -> AgentResult<Box<dyn SetupGuard>> {
        Err(AgentError::new(409, "fixture_transfer_failed", "fixture_transfer_failed"))
    }
}
/// The fake Codex here is a Node script (`protocol.cjs`): it starts under
/// FN3_TEST_NODE, whatever FN3_ACTOR_FIXTURE names for the other actor tests
/// (the Rust probe there waits for a provider argument and never parks).
struct NodeModel(Arc<dyn ModelReservation>);
impl ModelReservation for NodeModel {
    fn facts(&self) -> &ModelFacts { self.0.facts() }
    fn assert_current(&self) -> AgentResult<()> { self.0.assert_current() }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut material = self.0.launch_material(args)?;
        material.executable = std::env::var_os("FN3_TEST_NODE").expect("set FN3_TEST_NODE to a Node executable").into();
        Ok(material)
    }
}
fn config(script: &std::path::Path, resumed: bool) -> actors::codex::CodexRun {
    actors::codex::CodexRun {
        startup: Default::default(), operation: actors::codex::CodexOperation::Turn,
        helper: support::helper(), args: vec![script.to_string_lossy().into_owned()],
        initialize: json!({}),
        thread: if resumed { actors::codex::ThreadAction::Resume(json!({"threadId":"fixture-thread"})) }
            else { actors::codex::ThreadAction::Start(json!({})) },
        turn: json!({"input":[]}), known_secrets: vec![], base_time_ms: 0,
        image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)), plugin: None,
    }
}
#[test]
fn t039_primary_transfer_failure_survives_failed_dispose_without_success() {
    let temp = support::temporary();
    let script = temp.path().join("protocol.cjs");
    std::fs::write(&script, r#"
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const request=JSON.parse(line); if(request.id===undefined)return;
 emit({id:request.id,result:{userAgent:'fixture',thread:{id:'fixture-thread'},turn:{id:'fixture-turn'}}});
 if(request.method==='turn/start'){
  emit({method:'item/completed',params:{threadId:'fixture-thread',turnId:'fixture-turn',item:{type:'agentMessage',id:'answer',text:'fixture answer'}}});
  emit({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:'fixture-turn',status:'completed',items:[]}}});
 }
});
"#).unwrap();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let runner: Arc<dyn HelperRunner> = Arc::new(CleanupFailure(runner));
    let resources = || {
        let resources = support::resources(temp.path(), runner.clone(), Arc::new(support::Sink::default()));
        ActorResources { model: Arc::new(NodeModel(resources.model.clone())), ..resources }
    };
    let first = Arc::new(RetainedSink::default());
    let actor = actors::codex::spawn(ActorResources { sink:first.clone(), ..resources() }, config(&script,false),4);
    support::wait_until(|| first.events.lock().unwrap().iter().any(|event| event["kind"]=="actor_parked"));
    let second = Arc::new(RetainedSink::default());
    let _reply=actor.handle.submit(ControlCommand::CodexHandoff(Box::new(actors::codex::CodexHandoff {
        resources:ActorResources {sink:second.clone(),..resources()}, authority:Box::new(RefusedTransfer), config:config(&script,true),
    }))).unwrap();
    let done=actor.completion.recv_timeout(Duration::from_secs(8)).expect("failed actor closes");
    assert!(!done.closure_confirmed, "failed cleanup never becomes confirmed closure");
    assert_eq!(done.failure.as_deref(),Some("fixture_transfer_failed"),"cleanup must not replace the primary failure");
    assert!(!second.results.lock().unwrap().iter().any(|result| matches!(result.outcome,ActorOutcome::Completed|ActorOutcome::Observed)));
    let diagnostics:Vec<Value>=second.events.lock().unwrap().iter()
        .filter(|event|event["kind"]=="evidence"&&event["entry"]["kind"]=="diagnostic")
        .filter_map(|event|serde_json::from_str(event["entry"]["content"].as_str().unwrap()).ok()).collect();
    let primary=diagnostics.iter().find(|entry|entry["role"]=="primary").expect("primary evidence before dispose");
    assert_eq!(primary["format"],"codevalanche.codex_actor_failure.v1");
    assert_eq!(primary["phase"],"adoption_transfer");
    assert_eq!(primary["code"],"fixture_transfer_failed");
    let cleanup=diagnostics.iter().find(|entry|entry["role"]=="cleanup").expect("separate cleanup evidence");
    assert_eq!(cleanup["phase"],"dispose");
    assert_eq!(cleanup["code"],"process_failed");
    let all=diagnostics.iter().map(Value::to_string).collect::<String>();
    assert!(!all.contains(&temp.path().to_string_lossy().to_string()));
    assert!(!all.contains("fixture answer"));
}
