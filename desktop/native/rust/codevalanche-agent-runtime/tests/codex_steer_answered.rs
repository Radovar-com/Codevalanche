//! A message sent while Codex finishes: Codex accepts it, and the turn ends with nobody answering.
//! Through the real actor and an app-server script that echoes a message by the id it was sent
//! with, as Codex 0.179.0 does. One more turn answers it, once, and "Read by the agent" is said once.
#[allow(dead_code)]
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{actors::{self, ControlCommand, ControlReply}, ports::*, AgentResult};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};

const APP_SERVER: &str = r#"
const fs = require('node:fs');
const send = f => process.stdout.write(JSON.stringify(f) + '\n');
let turn = 0;
const at = () => ({ threadId: 'thr', turnId: 'turn_' + turn });
const item = (method, item) => send({ method, params: { ...at(), item } });
const echo = (id, content) => { for (const m of ['item/started', 'item/completed']) item(m, { type: 'userMessage', id: 'u' + id, clientId: id, content }); };
const say = text => { const i = { type: 'agentMessage', id: 'a' + turn + text, text: '' }; item('item/started', i);
  send({ method: 'item/agentMessage/delta', params: { ...at(), itemId: i.id, delta: text } }); item('item/completed', { ...i, text }); };
const end = () => send({ method: 'turn/completed', params: { threadId: 'thr', turn: { id: 'turn_' + turn, status: 'completed' } } });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const r = JSON.parse(line), p = r.params;
  if (r.method === 'initialize') send({ id: r.id, result: { userAgent: 'codex-fixture' } });
  else if (r.method === 'account/read') send({ id: r.id, result: { account: { type: 'chatgpt', id: 'acct-a' } } });
  else if (r.method === 'thread/start') send({ id: r.id, result: { thread: { id: 'thr' } } });
  else if (r.method === 'turn/start') {
    turn += 1;
    fs.appendFileSync('turns.log', JSON.stringify(p) + '\n');
    send({ id: r.id, result: { turn: { id: 'turn_' + turn, status: 'inProgress' } } });
    echo(p.clientUserMessageId ?? null, p.input);
    say(turn === 1 ? 'first answer' : 'second answer');
    if (turn > 1) end();
  } else if (r.method === 'turn/steer') {
    const accept = () => send({ id: r.id, result: { turnId: 'turn_1' } });
    if (MODE === 'refused') { end(); return send({ id: r.id, error: { code: -32600, message: 'no active turn to steer' } }); }
    if (MODE === 'late') { echo(p.clientUserMessageId, p.input); end(); return accept(); }
    accept();
    if (MODE !== 'dropped') echo(p.clientUserMessageId, p.input);
    if (MODE === 'answered') say('second answer');
    end();
  }
});
"#;

struct Node { inner: Arc<dyn ModelReservation>, root: PathBuf, env: std::collections::BTreeMap<String, String> }
impl ModelReservation for Node {
    fn facts(&self) -> &ModelFacts { self.inner.facts() }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn admit_turn(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, _: &[String]) -> AgentResult<LaunchMaterial> {
        let node = std::env::var_os("FN3_TEST_NODE").map(PathBuf::from).expect("FN3_TEST_NODE");
        Ok(LaunchMaterial { executable: node, args: vec![self.root.join("codex.cjs").to_string_lossy().into_owned()], cwd: self.root.clone(), environment: self.env.clone() })
    }
}

/// What the sender was told, the input of every turn, the pickups, and the answer.
fn message_at_the_end(mode: &str) -> (ControlReply, Vec<Value>, Vec<Value>, String) {
    let temp = support::temporary();
    std::fs::write(temp.path().join("codex.cjs"), format!("const MODE = '{mode}';\n{APP_SERVER}")).unwrap();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(temp.path(), runner, sink.clone());
    resources.model = Arc::new(Node { inner: resources.model.clone(), root: temp.path().into(), env: support::environment() });
    let actor = actors::codex::spawn(resources, actors::codex::CodexRun {
        startup: Default::default(), operation: actors::codex::CodexOperation::Turn, helper: support::helper(), args: vec![],
        initialize: json!({"clientInfo":{"name":"test","version":"1"}}),
        thread: actors::codex::ThreadAction::Start(json!({})),
        turn: json!({"model":"fixture-model","input":[{"type":"text","text":"initial"}]}),
        known_secrets: vec![], base_time_ms: 0,
        image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)), plugin: None,
    }, 4);
    support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e.to_string().contains("first answer")));
    let reply = actor.handle.submit(ControlCommand::Steer { text: "and this too".into(), expected_turn_id: "turn_1".into(), client_message_id: Some("m1".into()), attachments: vec![] })
        .unwrap().recv_timeout(Duration::from_secs(5)).unwrap();
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(done.closure_confirmed && done.failure.is_none(), "{mode}: {done:?}");
    let turns = std::fs::read_to_string(temp.path().join("turns.log")).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let events = sink.0.lock().unwrap().clone();
    let delivered = events.iter().position(|e| e["kind"] == "steer_ack");
    let pickups = events.iter().enumerate().filter(|(_, e)| e["kind"] == "steer_picked_up").map(|(at, e)| {
        assert!(delivered.is_some_and(|d| d < at), "{mode}: read before it was delivered");
        e["pickup"].clone()
    }).collect();
    let answer = sink.1.lock().unwrap()[0].answer.clone();
    (reply, turns, pickups, answer)
}

#[test]
fn a_message_codex_read_as_it_finished_gets_one_answer() {
    for mode in ["recorded", "late"] {
        let (reply, turns, pickups, answer) = message_at_the_end(mode);
        assert_eq!(reply, ControlReply::Accepted, "{mode}");
        assert_eq!(turns.len(), 2, "{mode}: {turns:?}");
        assert!(!turns[1].to_string().contains("and this too"), "{mode}: Codex has the words already");
        assert_eq!(turns[1]["model"], "fixture-model");
        assert_eq!(answer, "first answer\n\nsecond answer", "{mode}");
        assert_eq!(pickups, [json!({"source":"codex_cli","messageId":"m1","deliveredTurnId":"turn_1","turnId":"turn_1","sameTurn":true,"evidenceKind":"native_user_message_replay"})], "{mode}");
    }
}

#[test]
fn a_message_codex_took_and_never_read_is_sent_again_as_the_next_turn() {
    let (reply, turns, pickups, answer) = message_at_the_end("dropped");
    assert_eq!(reply, ControlReply::Accepted);
    assert_eq!(turns.len(), 2, "{turns:?}");
    assert_eq!((&turns[1]["input"][0]["text"], &turns[1]["clientUserMessageId"]), (&json!("and this too"), &json!("m1")));
    assert_eq!(answer, "first answer\n\nsecond answer");
    assert_eq!(pickups.len(), 1);
    assert_eq!((&pickups[0]["turnId"], &pickups[0]["sameTurn"]), (&json!("turn_2"), &json!(false)));
}

#[test]
fn an_answered_message_gets_no_second_turn() {
    let (reply, turns, pickups, answer) = message_at_the_end("answered");
    assert_eq!((reply, turns.len(), pickups.len()), (ControlReply::Accepted, 1, 1));
    assert_eq!(answer, "first answer\n\nsecond answer");
}

#[test]
fn a_refused_message_stays_with_its_sender() {
    let (reply, turns, pickups, answer) = message_at_the_end("refused");
    assert_eq!((reply, turns.len(), pickups.len()), (ControlReply::Refused("turn_rejected".into()), 1, 0));
    assert_eq!(answer, "first answer");
}
