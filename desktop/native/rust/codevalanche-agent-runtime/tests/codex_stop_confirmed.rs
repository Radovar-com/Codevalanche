//! N10 for Codex. A Stop writes `turn/interrupt`; an app-server that does not end
//! the turn goes on writing files. Until it does, the stop may not count as confirmed (takeover!).
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{actors::{self, ActorEventSink}, ports::*, AgentResult};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};

struct Model { facts: ModelFacts, root: PathBuf, script: PathBuf, env: std::collections::BTreeMap<String, String> }
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts { &self.facts }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn admit_turn(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let node = std::env::var_os("FN3_TEST_NODE").map(PathBuf::from).expect("FN3_TEST_NODE");
        Ok(LaunchMaterial { executable: node, args: vec![self.script.to_string_lossy().into_owned()], cwd: self.root.clone(), environment: self.env.clone() })
    }
}
struct Kept(support::Sink);
impl ActorEventSink for Kept {
    fn retain_idle_process(&self) -> bool { true }
    fn result(&self, result: actors::ActorResult) -> AgentResult<()> { self.0.result(result) }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
}

struct Run { temp: tempfile::TempDir, sink: Arc<Kept>, actor: actors::RunningActor }
impl Run {
    fn size(&self) -> u64 { self.size_of("work") }
    fn size_of(&self, name: &str) -> u64 { std::fs::metadata(self.temp.path().join(name).with_extension("txt")).map_or(0, |m| m.len()) }
}
fn stopped(obeys: bool) -> Run { stopped_on(obeys, false) }
/// `commands`: as Codex 0.179.0, the interrupt ends the turn and leaves its commands running.
fn stopped_on(obeys: bool, commands: bool) -> Run { stopped_with(obeys, commands, "") }
/// `helpers`: agents the turn started, each writing its own file: "" none, "end" ones that end a
/// little after their interrupt (one of them starts as the Stop arrives), "deaf" one that never does.
fn stopped_with(obeys: bool, commands: bool, helpers: &str) -> Run {
    let temp = support::temporary();
    let script = temp.path().join("codex_deaf.cjs");
    std::fs::write(&script, format!("const OBEYS = {obeys}, COMMANDS = {commands}, HELPERS = '{helpers}';\n") + r#"
const fs = require('node:fs');
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
const writes = file => setInterval(() => fs.appendFileSync(file, 'x'), 50);
const helpers = {};
const helper = name => {
  helpers[name] = writes(name + '.txt');
  send({ method: 'turn/started', params: { threadId: name, turn: { id: name + '_1', status: 'inProgress' } } });
  if (name !== 'child') return;
  helpers.command = writes('command.txt');
  send({ method: 'item/started', params: { threadId: name, turnId: name + '_1', item: { type: 'commandExecution', id: 'h9', processId: '9', command: 'x', cwd: '.', status: 'inProgress', commandActions: [] } } });
};
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line);
  if (r.method === 'initialize') send({ id: r.id, result: { userAgent: 'codex-fixture' } });
  else if (r.method === 'account/read') send({ id: r.id, result: { account: { type: 'chatgpt', id: 'acct-a' } } });
  else if (r.method === 'permissionProfile/list') send({ id: r.id, result: { data: [{ id: ':read-only', description: null, allowed: true }], nextCursor: null } });
  else if (r.method === 'config/read') send({ id: r.id, result: { config: { approval_policy: 'on-request', approvals_reviewer: 'user' } } });
  else if (r.method === 'thread/start') send({ id: r.id, result: { thread: { id: 'thr' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' } });
  else if (r.method === 'turn/start') {
    send({ id: r.id, result: { turn: { id: 'turn_1', status: 'inProgress' } } });
    send({ method: 'item/agentMessage/delta', params: { threadId: 'thr', turnId: 'turn_1', itemId: 'i1', delta: 'working' } });
    const command = (processId, file) => {
      send({ method: 'item/started', params: { threadId: 'thr', turnId: 'turn_1', item: { type: 'commandExecution', id: 'c' + processId, processId, command: 'x', cwd: '.', status: 'inProgress', commandActions: [] } } });
      return setInterval(() => fs.appendFileSync(file, 'x'), 50);
    };
    if (COMMANDS) {
      global.jobs = { 7: command('7', 'server.txt') };
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr', turnId: 'turn_1', tokenUsage: { total: { totalTokens: 2 }, last: { totalTokens: 2 } } } });
      global.jobs[8] = command('8', 'work.txt');
      // The model speaks between two waits for the same command, as the real one does.
      const used = () => send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thr', turnId: 'turn_1', tokenUsage: { total: { totalTokens: 2 }, last: { totalTokens: 2 } } } });
      const says = id => send({ method: 'item/started', params: { threadId: 'thr', turnId: 'turn_1', item: { type: 'agentMessage', id, text: '' } } });
      used(); says('m1');
      send({ method: 'item/commandExecution/terminalInteraction', params: { threadId: 'thr', turnId: 'turn_1', itemId: 'c8', processId: '8', stdin: '' } });
      used(); says('m2');
    } else global.work = writes('work.txt');
    if (HELPERS) { helper('child'); helper('grandchild'); writes('clock.txt'); }
  } else if (r.method === 'thread/backgroundTerminals/terminate') {
    clearInterval(r.params.processId === '9' ? helpers.command : global.jobs[r.params.processId]);
    send({ id: r.id, result: { terminated: true } });
    // As Codex 0.179.0: the ended command's own last word, after the turn's.
    const { threadId, processId } = r.params;
    if (threadId === 'thr') setTimeout(() => send({ method: 'item/completed', params: { threadId, turnId: 'turn_1', item: { type: 'commandExecution', id: 'c' + processId, processId, command: 'x', cwd: '.', status: 'failed', commandActions: [], exitCode: -1 } } }), 100);
  } else if (r.method === 'turn/interrupt' && r.params.threadId !== 'thr') {
    const { threadId, turnId } = r.params;
    if (HELPERS === 'deaf' || turnId !== threadId + '_1') return;
    setTimeout(() => {
      clearInterval(helpers[threadId]);
      send({ id: r.id, result: {} });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'interrupted' } } });
    }, 300);
  } else if (r.method === 'turn/interrupt') {
    fs.writeFileSync('interrupt.txt', 'read');
    if (!OBEYS) return;
    clearInterval(global.work);
    if (HELPERS === 'end') helper('late');
    send({ id: r.id, result: {} });
    send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id: 'turn_1', status: 'interrupted' } } });
  }
});
"#).unwrap();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(Kept(support::Sink::default()));
    let mut resources = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
    resources.sink = sink.clone();
    resources.model = Arc::new(Model { facts: resources.model.facts().clone(), root: temp.path().into(), script, env: support::environment() });
    let actor = actors::codex::spawn(resources, actors::codex::CodexRun {
        startup: Default::default(), operation: actors::codex::CodexOperation::Turn,
        helper: support::helper(), args: vec![], initialize: json!({"clientInfo":{"name":"test","version":"1"}}),
        thread: actors::codex::ThreadAction::Start(json!({})), turn: json!({"input":[{"type":"text","text":"hi"}]}),
        known_secrets: vec![], base_time_ms: 0,
        image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)), plugin: None,
    }, 4);
    let run = Run { temp, sink, actor };
    support::wait_until(|| run.size() > 0);
    run.actor.handle.stop();
    support::wait_until(|| run.temp.path().join("interrupt.txt").exists());
    support::wait_until(|| run.sink.0 .1.lock().unwrap().iter().any(|r| r.outcome == actors::ActorOutcome::Stopped));
    run
}

#[test]
fn a_codex_that_works_on_after_the_interrupt_is_not_a_confirmed_stop() {
    let run = stopped(false);
    let at_the_stop = run.size();
    support::wait_until(|| run.size() > at_the_stop || !run.actor.handle.is_alive());
    let (grew, alive, unconfirmed) = (run.size() - at_the_stop, run.actor.handle.is_alive(), run.actor.handle.stop_unconfirmed());
    run.actor.handle.retire();
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(grew == 0 || unconfirmed, "the run says Stopped, alive={alive}, the CLI wrote {grew} bytes more, and the stop counts as confirmed");
}

/// The ordinary Stop: confirmed at once, and the CLI is kept past the deadline of a deaf one.
#[test]
fn a_codex_that_ends_the_turn_is_confirmed_and_kept() {
    let run = stopped(true);
    support::wait_until(|| run.actor.handle.is_retained() && !run.actor.handle.stop_unconfirmed());
    let ended = run.actor.completion.recv_timeout(Duration::from_secs(32));
    assert!(ended.is_err(), "the kept CLI was closed: {ended:?}");
    assert!(run.actor.handle.is_alive() && run.actor.handle.is_retained() && !run.actor.handle.stop_unconfirmed());
    run.actor.handle.retire();
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
}

/// 23 Dec 2026, real Codex on Windows: the chat said "stopped" and the command wrote for 47 s more.
#[test]
fn a_stop_of_codex_ends_the_command_it_was_on_and_keeps_an_earlier_server() {
    let run = stopped_on(true, true);
    support::wait_until(|| run.actor.handle.is_retained() && !run.actor.handle.stop_unconfirmed());
    // The server writes as often as the command did: it is the clock, and it has to stay.
    let server = || std::fs::metadata(run.temp.path().join("server.txt")).unwrap().len();
    let goes_on = || { let served = server(); support::wait_until(|| server() >= served + 8); };
    goes_on();
    let work = run.size();
    goes_on();
    assert_eq!(run.size(), work, "the command went on writing after the stop");
    // Its end is in the turn's record, or the conversation says that it may still be running.
    let ended = |process: &str| run.sink.0 .0.lock().unwrap().iter().map(Value::to_string)
        .filter(|e| e.contains("item/completed") && e.contains(&format!("c{process}")) && e.contains("stopped")).count();
    assert_eq!((ended("8"), ended("7")), (1, 0));
    run.actor.handle.retire();
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
}

/// Nobody presses again: a deaf one is closed by itself, so nothing waits for ever.
#[test]
fn a_deaf_codex_is_closed_after_a_while() {
    let run = stopped(false);
    let done = run.actor.completion.recv_timeout(Duration::from_secs(45)).unwrap();
    assert!(done.closure_confirmed, "{done:?}");
    assert_eq!((run.actor.handle.stop_unconfirmed(), run.actor.handle.is_alive()), (false, false));
}

const HELPERS: [&str; 4] = ["child", "grandchild", "command", "late"];

/// 25 Dec 2026, real Codex 0.179.0: the chat said "Stopped by you" and an agent it had started went
/// on through its whole list of steps. Codex interrupts one thread, never those it started.
#[test]
fn a_stop_ends_every_agent_of_the_conversation_before_it_says_stopped() {
    let run = stopped_with(true, false, "end");
    let at_the_stop = HELPERS.map(|name| run.size_of(name));
    let clock = run.size_of("clock");
    support::wait_until(|| run.size_of("clock") >= clock + 10);
    assert_eq!(HELPERS.map(|name| run.size_of(name)), at_the_stop, "{HELPERS:?} went on writing after \"stopped\"");
    assert!(at_the_stop[..3].iter().all(|size| *size > 0));
    support::wait_until(|| run.actor.handle.is_retained() && !run.actor.handle.stop_unconfirmed());
    assert!(run.actor.handle.is_alive(), "the CLI is kept for the next message");
    run.actor.handle.retire();
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
}

/// One that does not come back to the interrupt is closed with the conversation's CLI, and soon.
#[test]
fn an_agent_that_works_on_after_the_interrupt_is_closed_with_its_codex() {
    let run = stopped_with(true, false, "deaf");
    let at_the_stop = run.size_of("child");
    let done = run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(done.closure_confirmed && done.failure.is_none(), "{done:?}");
    assert_eq!(run.size_of("child"), at_the_stop, "it went on writing after \"stopped\"");
    assert_eq!((run.actor.handle.stop_unconfirmed(), run.actor.handle.is_alive()), (false, false));
}
