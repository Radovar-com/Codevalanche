//! L5i item 1: the Muse run, end to end over a scripted child. The Pi client and
//! the admission are replayed against Node's own answers (`muse_client.rs`,
//! `muse_admission.rs`); this drives the real actor, process and runtime pieces
//! over `examples/fn3_muse_probe.rs`: the order of the commands Muse gets, the
//! cards the person is shown, what the answers do, Stop, resume and the ways a
//! run ends. Needs FN3_TEST_ROOT, FN3_AGENT_HELPER and FN3_ACTOR_FIXTURE (the
//! probe is built beside it, or FN3_MUSE_FIXTURE).
#![cfg(unix)]
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    acp_connections::session,
    actors::{self, controls::ControlCommand, muse::MuseRun, ActorOutcome},
    dedicated::{Credentials, Lease},
    muse::admission::{admit, Admitted, Request},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
static SERIAL: Mutex<()> = Mutex::new(());
const KEY: &str = "synthetic-dedicated-key-0001";

struct Key;
impl Credentials for Key {
    fn lease(&self, _connection: &str, _provider: &str) -> Option<Lease> {
        Some(Lease { environment: BTreeMap::from([("META_API_KEY".to_owned(), KEY.to_owned())]) })
    }
}
struct Probe {
    inner: Arc<dyn ModelReservation>,
    executable: PathBuf,
    env: BTreeMap<String, String>,
}
impl ModelReservation for Probe {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.inner.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut material = self.inner.launch_material(args)?;
        material.executable = self.executable.clone();
        material.environment.extend(self.env.clone());
        Ok(material)
    }
}
fn probe_path() -> PathBuf {
    match std::env::var_os("FN3_MUSE_FIXTURE") {
        Some(path) => path.into(),
        None => support::fixture().with_file_name(format!("fn3_muse_probe{}", std::env::consts::EXE_SUFFIX)),
    }
}

/// The profile Node's admission oracle used for its admitted run, in a temporary folder.
struct World {
    _temp: tempfile::TempDir,
    dir: PathBuf,
    user_data: PathBuf,
    request: Value,
    env: BTreeMap<String, String>,
}
fn world() -> World {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/muse-admission-node.json");
    let oracle: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("frozen Node fixture tests/fixtures/fn3-agent-runtime/muse-admission-node.json")).unwrap();
    let run = oracle["runs"].as_array().unwrap().iter().find(|r| r["name"] == "admitted").cloned().unwrap();
    let temp = support::temporary();
    let dir = temp.path().to_path_buf();
    let root = dir.to_string_lossy().into_owned();
    let place = |text: &str| text.replace("$ROOT", &root);
    std::fs::create_dir_all(dir.join("work")).unwrap();
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    for (relative, content) in run["files"].as_object().unwrap() {
        let file = dir.join(relative);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, place(content.as_str().unwrap())).unwrap();
    }
    let user_data = dir.join("user-data");
    std::fs::write(user_data.join("acp-connections.json"), place(run["store"].as_str().unwrap())).unwrap();
    let request: Value = serde_json::from_str(&place(&run["request"].to_string())).unwrap();
    let env = BTreeMap::from([
        ("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned()),
        ("PATH".to_owned(), dir.join("bin").to_string_lossy().into_owned()),
    ]);
    World { _temp: temp, dir, user_data, request, env }
}
impl World {
    fn admit(&self, credentials: &dyn Credentials) -> Result<Admitted, String> {
        let workspace = self.dir.join("work");
        admit(
            &Request { input: &self.request["input"], policy_context: &self.request["policyContext"], run_id: self.request["runId"].as_str(), workspace: &workspace, env: &self.env },
            credentials,
        )
    }
}


const SESSION: &str = "sess-muse-1";
fn session_object() -> Value {
    json!({"sessionId": SESSION, "status": "idle", "activeTurnId": null, "providerId": "meta", "modelId": "m1"})
}
fn item(method: &str, item: Value) -> Value {
    json!({"jsonrpc": "2.0", "method": method, "params": {"sessionId": SESSION, "item": item}})
}
fn message(id: &str, status: &str, text: &str, revision: u64) -> Value {
    json!({"itemId": id, "turnId": "turn-1", "kind": "agentMessage", "revision": revision, "status": status, "text": text})
}
fn tool(approval: &str) -> Value {
    json!({"itemId": "i1", "turnId": "turn-1", "kind": "toolCall", "revision": 1, "status": "inProgress", "callId": "c1", "tool": "shell", "args": "{\"cmd\":\"ls\"}", "approvalId": approval})
}
fn delta(text: &str) -> Value {
    json!({"jsonrpc": "2.0", "method": "item/delta", "params": {"sessionId": SESSION, "itemId": "m1", "field": "text", "delta": text}})
}
fn done(terminal: &str) -> Value {
    json!({"jsonrpc": "2.0", "method": "turn/completed", "params": {"sessionId": SESSION, "turnId": "turn-1", "terminal": terminal}})
}
fn approval(source_index: u64) -> Value {
    json!({"jsonrpc": "2.0", "method": "approval/requested", "params": {
        "sessionId": SESSION, "turnId": "turn-1", "approvalId": "ap1", "itemId": "i1", "toolCallId": "c1", "toolName": "shell", "rawArgs": "{\"cmd\":\"ls\"}",
        "currentRequirementId": {"approvalId": "ap1", "sourceIndex": source_index}, "subject": {"kind": "shellCommand"},
        "availableChoices": [{"choiceId": "y", "decision": "approved", "scope": "once"}, {"choiceId": "ys", "decision": "approvedForSession", "scope": "session"}, {"choiceId": "n", "decision": "denied", "scope": "once"}]}})
}
fn answer_steps(text: &str) -> Vec<Value> {
    vec![
        json!({"emit": item("item/started", message("m1", "inProgress", "", 1))}),
        json!({"emit": delta(text)}),
        json!({"emit": item("item/completed", message("m1", "completed", text, 2))}),
        json!({"emit": done("completed")}),
    ]
}

struct Ran {
    done: actors::ActorCompletion,
    sink: Arc<support::Sink>,
    frames: Vec<Value>,
    cards: Vec<Value>,
    record: Option<Value>,
}
/// What the person does with each card, in order: `{"decision": ..}` or `{"ignore": true}`.
fn run(world: &World, admitted: Admitted, steps: Vec<Value>, extra: Value, decisions: Vec<Value>) -> Ran {
    let dir = &world.dir;
    let mut script = json!({
        "handshake": {"schema": {"version": 1, "fingerprint": codevalanche_agent_runtime::muse::client::FINGERPRINT}, "experimentalApi": false, "grantedCapabilities": [],
            "serverInfo": {"version": "1.4.11"}, "sessionDurability": "durable", "sandboxAvailability": "available", "museHome": admitted.home.join("muse")},
        "session": session_object(),
        "models": [{"providerId": "meta", "modelId": "m1"}, {"providerId": "meta", "modelId": "m2"}],
        "steps": steps,
    });
    for (key, value) in extra.as_object().cloned().unwrap_or_default() {
        script[key] = value;
    }
    let script_path = dir.join("muse-script.json");
    std::fs::write(&script_path, script.to_string()).unwrap();
    let log = dir.join("muse-frames.log");
    let _ = std::fs::remove_file(&log);
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(dir, runner, sink.clone());
    let env = BTreeMap::from([
        ("FN3_MUSE_SCRIPT".to_owned(), script_path.to_string_lossy().into_owned()),
        ("FN3_FIXTURE_LOG".to_owned(), log.to_string_lossy().into_owned()),
    ]);
    resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env });
    let home = admitted.session_home.clone();
    let prompt = "  Exact %LITERAL% prompt\n".to_owned();
    let actor = actors::muse::spawn(
        resources,
        MuseRun { project_full_access: false, helper: support::helper(), run_id: admitted.run_id.clone(), admitted, prompt, request_timeout: Duration::from_secs(5) },
        8,
    );
    let mut next = 0;
    let mut seen = HashSet::new();
    let mut cards = vec![];
    let end = Instant::now() + Duration::from_secs(25);
    let done = loop {
        if let Ok(done) = actor.completion.recv_timeout(Duration::from_millis(15)) {
            break done;
        }
        assert!(Instant::now() < end, "the run did not settle: {:?}", sink.0.lock().unwrap());
        if log.with_extension("stop").exists() && !actor.handle.stop_requested() {
            actor.handle.stop();
        }
        let events: Vec<Value> = sink.0.lock().unwrap().iter().filter(|e| e["kind"] == "native_request").cloned().collect();
        for event in events {
            if !seen.insert(event["id"].to_string()) {
                continue;
            }
            let decision = decisions.get(next).cloned().unwrap_or(json!({}));
            next += 1;
            cards.push(json!({"method": event["method"], "params": event["params"], "card": event["card"]}));
            if decision["ignore"] == true {
                continue;
            }
            let result = json!({"decision": decision["decision"].as_str().unwrap_or("allow_once")});
            let reply = actor.handle.submit(ControlCommand::Respond { id: event["id"].clone(), result, error: None }).expect("submitted");
            let _ = reply.recv_timeout(Duration::from_secs(5));
        }
    };
    let frames = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let record = std::fs::read_to_string(home.join("session.json")).ok().and_then(|t| serde_json::from_str(&t).ok());
    Ran { done, sink, frames, cards, record }
}
impl Ran {
    fn methods(&self) -> Vec<String> {
        self.frames.iter().filter_map(|f| f["method"].as_str().map(str::to_owned)).collect()
    }
    fn events(&self) -> Vec<Value> {
        self.sink.0.lock().unwrap().clone()
    }
    fn deltas(&self) -> Vec<String> {
        self.events()
            .iter()
            .filter(|e| e["kind"] == "stdout")
            .filter_map(|e| serde_json::from_str::<Value>(e["text"].as_str()?.trim()).ok())
            .filter(|v| v["done"] == false)
            .filter_map(|v| v["text"].as_str().map(str::to_owned))
            .collect()
    }
    fn result(&self) -> (ActorOutcome, String) {
        self.sink.1.lock().unwrap().last().map(|r| (r.outcome.clone(), r.answer.clone())).expect("a result")
    }
    fn assert_clean(&self) {
        assert!(self.done.closure_confirmed, "the child's tree is closed");
        let everything = json!({"events": self.events().iter().filter(|e| e["kind"] != "native_request").collect::<Vec<_>>(), "cards": self.cards}).to_string();
        assert!(!everything.contains(KEY), "the key never leaves the run");
    }
}

#[test]
fn a_plain_answer_goes_through_muse_in_nodes_order() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let ran = run(&world, admitted, answer_steps("Hello"), json!({}), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    let (outcome, answer) = ran.result();
    assert!(matches!(outcome, ActorOutcome::Completed));
    assert_eq!(answer, "Hello");
    let methods = ran.methods();
    assert_eq!(methods, vec!["initialize", "initialized", "session/start", "model/list", "session/setModel", "turn/start"], "{methods:?}");
    let prompt = ran.frames.iter().find(|f| f["method"] == "turn/start").unwrap();
    assert_eq!(prompt["params"]["input"][0]["text"], "  Exact %LITERAL% prompt\n", "the words go exactly as given");
    let model = ran.frames.iter().find(|f| f["method"] == "session/setModel").unwrap();
    assert_eq!((model["params"]["model"]["providerId"].as_str(), model["params"]["model"]["modelId"].as_str()), (Some("meta"), Some("m1")));
    assert_eq!(ran.deltas(), vec!["Hello"]);
    // The conversation's Muse session is recorded.
    let record = ran.record.clone().expect("a session record");
    assert_eq!(record["driverId"], "muse");
    assert_eq!(record["sessionId"], SESSION);
    ran.assert_clean();
}

#[test]
fn a_tool_approval_is_a_card_and_the_answer_is_the_choice_muse_offered() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for (decision, choice) in [("allow_once", "y"), ("allow_session", "ys"), ("deny", "n")] {
        let world = world();
        let admitted = world.admit(&Key).unwrap();
        let mut steps = vec![json!({"emit": item("item/started", tool("ap1"))}), json!({"emit": approval(0)}), json!({"await": 1})];
        steps.extend(answer_steps("done"));
        let ran = run(&world, admitted, steps, json!({}), vec![json!({"decision": decision})]);
        assert_eq!(ran.done.failure, None, "{decision}: {:?}", ran.events());
        let decided = ran.frames.iter().find(|f| f["method"] == "approval/decide").expect("the decision reaches Muse");
        assert_eq!(decided["params"]["choiceId"], choice, "{decision}");
        assert_eq!(decided["params"]["requirementId"], json!({"approvalId": "ap1", "sourceIndex": 0}));
        assert_eq!(ran.cards.len(), 1);
        assert_eq!(ran.cards[0]["method"], "approval/decide/ap1/0");
        assert_eq!(ran.cards[0]["card"]["scope"], "terminal.exec");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["harnessId"], "muse");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["title"], "shell");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["allowAlways"], json!({"scope": "session"}), "Muse offered it");
        // The tool call is evidence for the person.
        assert!(ran.events().iter().any(|e| e["kind"] == "evidence"), "{decision}");
        ran.assert_clean();
    }
}

#[test]
fn stop_withdraws_the_open_card_then_asks_muse_to_cancel() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let steps = vec![
        json!({"emit": item("item/started", tool("ap1"))}),
        json!({"emit": approval(0)}),
        json!({"delay": 200}),
        json!({"stop": true}),
        json!({"await": 1}),
    ];
    let ran = run(&world, admitted, steps, json!({"onCancel": [{"emit": done("cancelled")}]}), vec![json!({"ignore": true})]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert!(matches!(ran.result().0, ActorOutcome::Stopped), "{:?}", ran.events());
    assert!(ran.methods().contains(&"turn/cancel".to_owned()), "Muse is asked to cancel: {:?}", ran.methods());
    assert!(ran.events().iter().any(|e| e["kind"] == "native_request_withdrawn"), "the open card is withdrawn");
    ran.assert_clean();
}

#[test]
fn a_stored_session_is_resumed_and_a_different_one_refuses_the_run() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let first = world.admit(&Key).unwrap();
    session::write_session_for(&first.session_home, &first.session_binding, "muse", SESSION, None).unwrap();
    let admitted = world.admit(&Key).unwrap();
    assert_eq!(admitted.stored_session.as_deref(), Some(SESSION));
    let ran = run(&world, admitted, answer_steps("again"), json!({}), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    let resume = ran.frames.iter().find(|f| f["method"] == "session/resume").expect("the stored session is resumed");
    assert_eq!(resume["params"]["sessionId"], SESSION);
    assert_eq!(resume["params"]["excludeItems"], true);
    assert!(!ran.methods().contains(&"session/start".to_owned()));
    assert_eq!(ran.result().1, "again");
    ran.assert_clean();

    let admitted = world.admit(&Key).unwrap();
    let mut other = session_object();
    other["sessionId"] = json!("sess-other");
    let ran = run(&world, admitted, vec![], json!({"session": other}), vec![]);
    assert_eq!(ran.done.failure.as_deref(), Some("msp_session_unconfirmed"), "{:?}", ran.events());
    assert!(!ran.methods().contains(&"turn/start".to_owned()), "nothing is sent to an unconfirmed session");
    ran.assert_clean();
}

#[test]
fn the_ways_a_muse_run_ends_carry_nodes_codes() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let cases: Vec<(&str, Vec<Value>, Value, &str)> = vec![
        ("sandbox", vec![], json!({"handshake": {"schema": {"version": 1, "fingerprint": codevalanche_agent_runtime::muse::client::FINGERPRINT}, "experimentalApi": false, "grantedCapabilities": [], "serverInfo": {"version": "1"}, "sandboxAvailability": "unavailable", "museHome": "HOME/muse"}}), "muse_sandbox_unavailable"),
        ("profile", vec![], json!({"handshake": {"schema": {"version": 1, "fingerprint": codevalanche_agent_runtime::muse::client::FINGERPRINT}, "experimentalApi": false, "grantedCapabilities": [], "serverInfo": {"version": "1"}, "sandboxAvailability": "available", "museHome": "/elsewhere"}}), "muse_profile_binding_changed"),
        ("failed", vec![json!({"emit": done("failed")})], json!({}), "muse_turn_failed"),
        ("cancelled", vec![json!({"emit": done("cancelled")})], json!({}), "muse_cancelled"),
        ("cut_off", vec![json!({"emit": item("item/completed", json!({"itemId": "m1", "turnId": "turn-1", "kind": "agentMessage", "revision": 1, "status": "completed", "text": "x", "cutOff": true}))}), json!({"emit": done("completed")})], json!({}), "muse_turn_incomplete"),
        ("model", vec![], json!({"models": [{"providerId": "meta", "modelId": "other"}]}), "muse_model_unavailable"),
        ("schema", vec![], json!({"handshake": {"schema": {"version": 2}}}), "msp_schema_mismatch"),
    ];
    for (name, steps, extra, code) in cases {
        let world = world();
        let admitted = world.admit(&Key).unwrap();
        let mut extra = extra;
        if name == "sandbox" {
            extra["handshake"]["museHome"] = json!(admitted.home.join("muse"));
        }
        let ran = run(&world, admitted, steps, extra, vec![]);
        assert_eq!(ran.done.failure.as_deref(), Some(code), "{name}: {:?}", ran.events());
        assert!(matches!(ran.result().0, ActorOutcome::Failed(_)), "{name}");
        ran.assert_clean();
    }
}

#[test]
fn a_failed_muse_turn_keeps_the_reason_it_gave() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let mut failed = done("failed");
    failed["params"]["error"] = json!({"message": "the model refused"});
    let ran = run(&world, admitted, vec![json!({"emit": failed})], json!({}), vec![]);
    assert_eq!(ran.done.failure.as_deref(), Some("muse_turn_failed"));
    assert!(ran.events().contains(&json!({"kind":"failure_message","message":"the model refused"})), "{:?}", ran.events());
    ran.assert_clean();
}

#[test]
fn an_early_exit_ends_the_run_with_a_failure() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let ran = run(&world, admitted, vec![json!({"exit": {"stderr": "boom"}})], json!({}), vec![]);
    assert!(ran.done.failure.is_some(), "an exit before the turn settled is a failure: {:?}", ran.events());
    assert!(matches!(ran.result().0, ActorOutcome::Failed(_)));
    ran.assert_clean();
}

#[test]
fn without_a_leased_key_the_run_is_refused_before_any_process() {
    let world = world();
    assert_eq!(world.admit(&codevalanche_agent_runtime::dedicated::NoCredentials).unwrap_err(), "muse_key_binding_unqualified");
}
