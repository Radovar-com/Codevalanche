use codevalanche_agent_runtime::{actors::{self, *, parked::RetainedHandoffAuthority}, AgentError, AgentResult};
use codevalanche_agent_process::{HelperRunner, ProbeError, ProbeOutput, SetupGuard};
use codevalanche_agent_runtime::ports::{LaunchMaterial, ModelFacts, ModelReservation};
use serde_json::{json, Value};
use std::{process::Command, sync::{Arc, Mutex, atomic::AtomicBool, mpsc}, time::Duration};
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

#[derive(Default)]
struct CountSessionStarts(AtomicUsize);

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

#[test]
fn p23_codex_full_requires_an_executable_guard_before_starting_the_session() {
    let temp = support::temporary();
    let workspace = temp.path();
    let invalid_helper = workspace.join("not-an-executable.exe");
    std::fs::write(&invalid_helper, b"not a program").unwrap();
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

/// `/compact` carries no turn parameters; its thread names the folder.
#[test]
fn compact_in_full_starts_with_the_guard_of_its_thread() {
    let temp = support::temporary();
    let workspace = temp.path();
    for (cwd, starts) in [(json!(workspace), 1), (json!(null), 0)] {
        let mut request = config(&workspace.join("unused.cjs"), true);
        request.operation = actors::codex::CodexOperation::Compact;
        request.thread = actors::codex::ThreadAction::Resume(json!({
            "threadId": "fixture-thread", "permissions": ":danger-full-access", "cwd": cwd,
        }));
        request.turn = json!({});
        let runner = Arc::new(CountSessionStarts::default());
        let actor = actors::codex::spawn(support::resources(workspace, runner.clone(), Arc::new(support::Sink::default())), request, 4);
        let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
        assert_eq!(runner.0.load(Ordering::Relaxed), starts, "{:?}", done.failure);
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

/// The deletion guard may take minutes on a busy PC: the wait is shown, and
/// Stop reaches Codex during it instead of waiting for the answer.
#[test]
fn a_command_waiting_for_the_deletion_guard_is_shown_and_stop_ends_the_wait() {
    let temp = support::temporary();
    let script = temp.path().join("guarded.cjs");
    std::fs::write(&script, r#"
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
const at = {threadId:'fixture-thread',turnId:'fixture-turn'};
const said = key => JSON.parse(new RegExp(key+'("(?:[^"\\\\]|\\\\.)*")').exec(process.argv.join(' '))[1]);
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const request=JSON.parse(line); if(request.id===undefined)return;
 if(request.method==='hooks/list')return emit({id:request.id,result:{data:[{cwd:request.params.cwds[0],hooks:[{
  key:said('hooks.state={'),source:'sessionFlags',matcher:said('matcher='),eventName:'preToolUse',handlerType:'command',
  command:said('command='),currentHash:said('trusted_hash='),enabled:true,trustStatus:'trusted'}]}]}});
 emit({id:request.id,result:{userAgent:'fixture',thread:{id:at.threadId},turn:{id:at.turnId}}});
 if(request.method==='turn/start'){
  emit({method:'turn/started',params:{...at,turn:{id:at.turnId,status:'inProgress',items:[]}}});
  emit({method:'hook/started',params:{...at,run:{id:'pre-tool-use:0:fixture'}}});
 }
 if(request.method==='turn/interrupt'){
  require('node:fs').writeFileSync(__dirname+'/interrupted','');
  emit({method:'turn/completed',params:{...at,turn:{id:at.turnId,status:'interrupted',items:[]}}});
 }
});
"#).unwrap();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    // The app keeps the CLI after a Stop, so the interrupt has to arrive.
    let sink = Arc::new(RetainedSink::default());
    let resources = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
    let resources = ActorResources { model: Arc::new(NodeModel(resources.model.clone())), sink: sink.clone(), ..resources };
    let mut request = config(&script, false);
    request.turn = json!({"input":[],"permissions":":danger-full-access","cwd":temp.path()});
    let actor = actors::codex::spawn(resources, request, 4);
    let seen = |what: &[&str]| sink.events.lock().unwrap().iter().any(|event| { let text = event.to_string(); what.iter().all(|word| text.contains(word)) });
    support::wait_until(|| seen(&["codevalanche.agent_plan.v1", "guard"]));
    let stopped = std::time::Instant::now();
    actor.handle.stop();
    support::wait_until(|| seen(&["actor_parked"]));
    assert!(stopped.elapsed() < Duration::from_secs(5), "Stop ends the wait");
    support::wait_until(|| temp.path().join("interrupted").exists());
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(8)).unwrap().closure_confirmed);
}

/// Runs once inside the actor's next access check: after its loop looked for a
/// close, before it reads the CLI again.
#[derive(Default)]
struct BeforeReading(Mutex<Option<Box<dyn FnOnce() + Send>>>);
impl ActorAuthority for BeforeReading {
    fn before_setup(&self) -> std::io::Result<Box<dyn SetupGuard>> { Ok(Box::new(())) }
    fn assert_current(&self) -> AgentResult<()> {
        let act = self.0.lock().unwrap().take();
        if let Some(act) = act { act(); }
        Ok(())
    }
}
/// Says when the helper, and the CLI with it, is gone.
struct Gone(Arc<dyn HelperRunner>, Arc<AtomicBool>);
impl HelperRunner for Gone {
    fn run(&self, command: &mut Command, timeout: Duration, max: usize, cancel: &AtomicBool,
        started: mpsc::SyncSender<Result<(), ProbeError>>) -> Result<ProbeOutput, ProbeError> {
        let ended = self.0.run(command, timeout, max, cancel, started);
        self.1.store(true, std::sync::atomic::Ordering::Release);
        ended
    }
}
/// `mute`: `initialize` gets no answer. `finishes`: the turn ends by itself.
/// Otherwise it stays open after one piece of the answer, until `crash`.
const OPEN: &str = r#"
const fs=require('node:fs');
const emit=value=>process.stdout.write(JSON.stringify(value)+'\n');
const ids={threadId:'fixture-thread',turnId:'fixture-turn'};
fs.appendFileSync('starts','.');
setInterval(()=>{if(fs.existsSync('crash'))process.exit(3);},5);
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const request=JSON.parse(line); if(request.id===undefined)return;
 if(fs.existsSync('mute')){fs.writeFileSync('asked','');return;}
 emit({id:request.id,result:{userAgent:'fixture',thread:{id:'fixture-thread'},turn:{id:'fixture-turn'}}});
 if(request.method!=='turn/start')return;
 emit({method:'item/agentMessage/delta',params:{...ids,itemId:'answer',delta:'fixture answer'}});
 if(fs.existsSync('finishes'))emit({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:'fixture-turn',status:'completed',items:[]}}});
});
"#;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum At { Handshake, Answer, Parked }
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ends { Closed, Stopped, Crashed, CrashedThenClosed }

/// One Codex, ended at `at` in the gap where its actor reads the lost CLI before
/// the request; how it ended, its result, and how often its CLI was started.
fn ended(at: At, ends: Ends, kept: bool, unconfirmed: bool) -> (ActorCompletion, Option<String>, usize) {
    let temp = support::temporary();
    let script = temp.path().join("protocol.cjs");
    std::fs::write(&script, OPEN).unwrap();
    if at != At::Answer {
        std::fs::write(temp.path().join(if at == At::Parked { "finishes" } else { "mute" }), "").unwrap();
    }
    // Every start is let through: a CLI that dies at `initialize` has a second one.
    let (runner, captured, release) = support::runner();
    std::thread::spawn(move || while captured.recv().is_ok() {});
    std::thread::spawn(move || while release.send(true).is_ok() {});
    let gone = Arc::new(AtomicBool::new(false));
    let runner: Arc<dyn HelperRunner> = Arc::new(Gone(runner, gone.clone()));
    let runner: Arc<dyn HelperRunner> = if unconfirmed { Arc::new(CleanupFailure(runner)) } else { runner };
    let (single, retained) = (Arc::new(support::Sink::default()), Arc::new(RetainedSink::default()));
    let sink: Arc<dyn ActorEventSink> = if kept { retained.clone() } else { single.clone() };
    let access = Arc::new(BeforeReading::default());
    let resources = support::resources(temp.path(), runner, single.clone());
    let actor = actors::codex::spawn(ActorResources {
        model: Arc::new(NodeModel(resources.model.clone())), authority: access.clone(), sink, ..resources
    }, config(&script, false), 4);
    support::wait_until(|| at == At::Handshake && temp.path().join("asked").exists() || {
        let events = if kept { &retained.events } else { &single.0 };
        events.lock().unwrap().iter().any(|event| match at {
            At::Handshake => false,
            At::Answer => event.to_string().contains("fixture answer"),
            At::Parked => event["kind"] == "actor_parked",
        })
    });
    let (handle, crash) = (actor.handle.clone(), temp.path().join("crash"));
    *access.0.lock().unwrap() = Some(Box::new(move || {
        let lost = || support::wait_until(|| gone.load(std::sync::atomic::Ordering::Acquire));
        match ends {
            Ends::Closed => handle.retire(),
            Ends::Stopped => { handle.stop(); }
            Ends::Crashed | Ends::CrashedThenClosed => std::fs::write(crash, "").unwrap(),
        }
        lost();
        if ends == Ends::CrashedThenClosed { handle.retire(); }
    }));
    let done = actor.completion.recv_timeout(Duration::from_secs(10)).expect("the actor ends");
    let results = if kept { &retained.results } else { &single.1 };
    let outcome = results.lock().unwrap().pop().map(|result| match result.outcome {
        ActorOutcome::Completed => "completed".into(),
        ActorOutcome::Observed => "observed".into(),
        ActorOutcome::Stopped => "stopped".into(),
        ActorOutcome::Failed(code) => code,
    });
    (done, outcome, std::fs::read(temp.path().join("starts")).unwrap().len())
}

#[test]
fn a_codex_the_app_closes_or_stops_did_not_fail() {
    for (at, ends, kept) in [
        (At::Answer, Ends::Closed, false),
        (At::Answer, Ends::Closed, true),
        (At::Answer, Ends::Stopped, false),
        (At::Handshake, Ends::Closed, false),
        (At::Handshake, Ends::Closed, true),
        (At::Handshake, Ends::Stopped, false),
        (At::Parked, Ends::Closed, true),
    ] {
        let (done, outcome, starts) = ended(at, ends, kept, false);
        assert_eq!(done.failure, None, "{at:?} {ends:?} kept: {kept}");
        assert_eq!(starts, 1, "{at:?} {ends:?} kept: {kept}: not started again");
        assert!(done.closure_confirmed, "{at:?} {ends:?} kept: {kept}");
        let expected = if at == At::Parked { "completed" } else { "stopped" };
        assert_eq!(outcome.as_deref(), Some(expected), "{at:?} {ends:?} kept: {kept}");
    }
}

#[test]
fn a_codex_that_crashed_failed_even_if_the_app_then_closes_it() {
    for (at, ends) in [
        (At::Answer, Ends::Crashed),
        (At::Answer, Ends::CrashedThenClosed),
        (At::Handshake, Ends::Crashed),
        (At::Handshake, Ends::CrashedThenClosed),
    ] {
        let (done, outcome, starts) = ended(at, ends, false, false);
        assert_eq!(done.failure.as_deref(), Some("process_failed"), "{at:?} {ends:?}");
        // Dead before the prompt, it is tried once more, unless the app closes it.
        let twice = (at, ends) == (At::Handshake, Ends::Crashed);
        assert_eq!(starts, if twice { 2 } else { 1 }, "{at:?} {ends:?}");
        if at == At::Answer {
            assert_eq!(outcome.as_deref(), Some("process_failed"), "{ends:?}");
        }
    }
}

#[test]
fn a_closed_codex_that_cannot_be_shown_gone_is_still_reported() {
    for (at, kept) in [(At::Answer, false), (At::Answer, true), (At::Handshake, false), (At::Parked, true)] {
        let (done, _, starts) = ended(at, Ends::Closed, kept, true);
        assert_eq!(starts, 1, "{at:?} kept: {kept}");
        assert_eq!(done.failure.as_deref(), Some("process_failed"), "{at:?} kept: {kept}");
        assert!(!done.closure_confirmed, "{at:?} kept: {kept}");
    }
}
