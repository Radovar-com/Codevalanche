use codevalanche_agent_process::HelperRunner;
use codevalanche_agent_runtime::ports::{LaunchMaterial, ModelFacts, ModelReservation};
use codevalanche_agent_runtime::{actors::{self, *}, AgentResult};
use serde_json::{json, Value};
use std::{path::Path, sync::{Arc, Mutex}, time::Duration};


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
/// How the first starts of the fake CLI fail.
#[derive(Clone, Copy)]
enum Fails { Silent, DiesAtInitialize, DiesAtTurn }
/// Every start appends to `spawns.log`; the first `silent` starts fail that way.
/// Every request method the CLI receives goes to `methods.log`.
fn script(dir: &Path, silent: usize, fails: Fails, delay_ms: u32) -> std::path::PathBuf {
    let script = dir.join("protocol.cjs");
    let dies_at = match fails { Fails::Silent => "", Fails::DiesAtInitialize => "initialize", Fails::DiesAtTurn => "turn/start" };
    std::fs::write(&script, format!(r#"
const fs = require('node:fs'), path = require('node:path');
const spawns = path.join(__dirname, 'spawns.log'), methods = path.join(__dirname, 'methods.log');
fs.appendFileSync(spawns, 'spawn\n');
if ({delay_ms}) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,{delay_ms});
const failing = fs.readFileSync(spawns, 'utf8').trim().split('\n').length <= {silent}, diesAt = '{dies_at}', silent = failing && !diesAt;
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
require('node:readline').createInterface({{input:process.stdin}}).on('line', line => {{
 const request = JSON.parse(line); if (request.method) fs.appendFileSync(methods, request.method + '\n');
 if (failing && request.method === diesAt) process.exit(1);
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
fn launch_codex(dir: &Path, silent: usize, fails: Fails, delay_ms: u32) -> (RunningActor, Arc<Sink>) {
    let script = script(dir, silent, fails, delay_ms);
    let sink = Arc::new(Sink::default());
    let base = support::resources(dir, runner(), Arc::new(support::Sink::default()));
    let resources = ActorResources { model: Arc::new(NodeModel(base.model.clone())), sink: sink.clone(), ..base };
    (actors::codex::spawn(resources, config(&script), 4), sink)
}
