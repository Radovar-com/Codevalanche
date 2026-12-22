//! A Codex CLI that never answers `initialize` is started again once, before
//! anything reached the model; a Stop in that silence starts nothing more.
use codevalanche_agent_process::HelperRunner;
use codevalanche_agent_runtime::ports::{LaunchMaterial, ModelFacts, ModelReservation};
use codevalanche_agent_runtime::{actors::{self, *}, AgentResult};
use serde_json::{json, Value};
use std::{path::Path, sync::{Arc, Mutex}, time::Duration};
#[path = "support/actors.rs"]
mod support;

/// The fake Codex is a Node script (as in `codex_primary_failure.rs`).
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
#[derive(Default)]
struct Sink { events: Mutex<Vec<Value>>, steps: Mutex<Vec<String>>, results: Mutex<Vec<ActorResult>> }
impl ActorEventSink for Sink {
    fn commit(&self, event: Value) -> AgentResult<()> { self.events.lock().unwrap().push(event); Ok(()) }
    fn result(&self, result: ActorResult) -> AgentResult<()> { self.results.lock().unwrap().push(result); Ok(()) }
    fn turn_start_step(&self, step: &str) { self.steps.lock().unwrap().push(step.into()); }
}
/// Every start appends to `spawns.log`; the first `silent` starts never answer.
/// Every request method the CLI receives goes to `methods.log`.
fn script(dir: &Path, silent: usize) -> std::path::PathBuf {
    let script = dir.join("protocol.cjs");
    std::fs::write(&script, format!(r#"
const fs = require('node:fs'), path = require('node:path');
const spawns = path.join(__dirname, 'spawns.log'), methods = path.join(__dirname, 'methods.log');
fs.appendFileSync(spawns, 'spawn\n');
const silent = fs.readFileSync(spawns, 'utf8').trim().split('\n').length <= {silent};
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
require('node:readline').createInterface({{input:process.stdin}}).on('line', line => {{
 const request = JSON.parse(line); if (request.method) fs.appendFileSync(methods, request.method + '\n');
 if (silent || request.id === undefined) return;
 emit({{id:request.id,result:{{userAgent:'fixture',thread:{{id:'fixture-thread'}},turn:{{id:'fixture-turn'}}}}}});
 if (request.method === 'turn/start') {{
  emit({{method:'item/completed',params:{{threadId:'fixture-thread',turnId:'fixture-turn',item:{{type:'agentMessage',id:'answer',text:'fixture answer'}}}}}});
  emit({{method:'turn/completed',params:{{threadId:'fixture-thread',turn:{{id:'fixture-turn',status:'completed',items:[]}}}}}});
 }}
}});
"#)).unwrap();
    script
}
fn config(script: &Path) -> actors::codex::CodexRun {
    actors::codex::CodexRun {
        startup: Default::default(), operation: actors::codex::CodexOperation::Turn,
        helper: support::helper(), args: vec![script.to_string_lossy().into_owned()],
        initialize: json!({}), thread: actors::codex::ThreadAction::Start(json!({})),
        turn: json!({"input":[]}), known_secrets: vec![], base_time_ms: 0,
        image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)), plugin: None,
    }
}
/// A runner that lets every start through (the fixture's channels hold one).
fn runner() -> Arc<dyn HelperRunner> {
    let (runner, captured, release) = support::runner();
    std::thread::spawn(move || while captured.recv().is_ok() {});
    std::thread::spawn(move || while release.send(true).is_ok() {});
    runner
}
/// The longest a hosted machine may need to start and close the scripted programs; a normal run ends in a few seconds.
const HOSTED_MACHINE_WAIT: Duration = Duration::from_secs(60);
fn lines(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path).unwrap_or_default().lines().map(str::to_owned).collect()
}
fn start(dir: &Path, silent: usize) -> (RunningActor, Arc<Sink>) {
    std::env::set_var("CODEVALANCHE_TEST_CODEX_STARTUP_MS", "800");
    let script = script(dir, silent);
    let sink = Arc::new(Sink::default());
    let base = support::resources(dir, runner(), Arc::new(support::Sink::default()));
    let resources = ActorResources { model: Arc::new(NodeModel(base.model.clone())), sink: sink.clone(), ..base };
    (actors::codex::spawn(resources, config(&script), 4), sink)
}

#[test]
fn a_silent_initialize_starts_the_cli_again_once_and_the_turn_runs() {
    let temp = support::temporary();
    let (actor, sink) = start(temp.path(), 1);
    let done = actor.completion.recv_timeout(HOSTED_MACHINE_WAIT).expect("actor ends");
    assert_eq!(done.failure, None, "the second CLI answers, so the run succeeds");
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 2, "one restart, no more");
    let methods = lines(&temp.path().join("methods.log"));
    assert_eq!(methods.iter().filter(|m| *m == "initialize").count(), 2);
    assert_eq!(methods.iter().filter(|m| *m == "turn/start").count(), 1, "the prompt reaches the model once");
    assert_eq!(methods.iter().filter(|m| *m == "initialized").count(), 1);
    assert!(sink.steps.lock().unwrap().iter().any(|s| s == "cli_respawned_after_initialize_timeout"));
    assert!(sink.results.lock().unwrap().iter().any(|r| matches!(r.outcome, ActorOutcome::Completed)));
}

#[test]
fn a_cli_silent_twice_fails_as_a_startup_timeout_after_one_restart() {
    let temp = support::temporary();
    let (actor, _sink) = start(temp.path(), 2);
    let done = actor.completion.recv_timeout(HOSTED_MACHINE_WAIT).expect("actor ends");
    assert_eq!(done.failure.as_deref(), Some("codex_startup_timeout"));
    assert!(done.closure_confirmed, "both silent CLIs are closed");
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 2);
    assert!(!lines(&temp.path().join("methods.log")).iter().any(|m| m == "turn/start"));
}

#[test]
fn a_stop_during_the_silence_starts_nothing_again() {
    let temp = support::temporary();
    let (actor, sink) = start(temp.path(), 1);
    support::wait_until(|| lines(&temp.path().join("methods.log")).iter().any(|m| m == "initialize"));
    let _ = actor.handle.stop();
    let _ = actor.completion.recv_timeout(HOSTED_MACHINE_WAIT).expect("actor ends");
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 1, "a Stop is never followed by a restart");
    assert!(!sink.steps.lock().unwrap().iter().any(|s| s == "cli_respawned_after_initialize_timeout"));
    assert!(!lines(&temp.path().join("methods.log")).iter().any(|m| m == "turn/start"));
}
