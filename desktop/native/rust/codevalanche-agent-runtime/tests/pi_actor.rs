//! L5g item 2: the Pi run, end to end over a scripted child. The Pi client and
//! the admission are replayed against Node's own answers (`pi_client.rs`,
//! `pi_admission.rs`); this drives the real actor, process and runtime pieces
//! over `examples/fn3_pi_probe.rs`: the order of the commands Pi gets, the
//! cards the person is shown, what the answers do, Stop, resume and the ways a
//! run ends. Needs FN3_TEST_ROOT, FN3_AGENT_HELPER and FN3_ACTOR_FIXTURE (the
//! probe is built beside it, or FN3_PI_FIXTURE).
#![cfg(unix)]
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    acp_connections::session,
    actors::{self, controls::ControlCommand, pi::PiRun, ActorOutcome},
    dedicated::{Credentials, Lease},
    pi::admission::{admit, Admitted, Request},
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
        Some(Lease { environment: BTreeMap::from([("OPENAI_API_KEY".to_owned(), KEY.to_owned())]) })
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
    match std::env::var_os("FN3_PI_FIXTURE") {
        Some(path) => path.into(),
        None => support::fixture().with_file_name(format!("fn3_pi_probe{}", std::env::consts::EXE_SUFFIX)),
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
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/pi-admission-node.json");
    let oracle: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("frozen Node fixture tests/fixtures/fn3-agent-runtime/pi-admission-node.json")).unwrap();
    let run = oracle["runs"].as_array().unwrap().iter().find(|r| r["name"] == "admitted").cloned().unwrap();
    let temp = support::temporary();
    let dir = temp.path().to_path_buf();
    let root = dir.to_string_lossy().into_owned();
    let place = |text: &str| text.replace("$ROOT", &root);
    std::fs::create_dir_all(dir.join("work")).unwrap();
    std::fs::create_dir_all(dir.join("bin")).unwrap();
    std::fs::write(dir.join("bin/node"), "#!/bin/sh\n").unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir.join("bin/node"), std::fs::Permissions::from_mode(0o755)).unwrap();
    }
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

fn text(delta: &str) -> Value {
    json!({"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":delta}})
}
fn tool_end(id: &str, name: &str, input: Value) -> Value {
    json!({"type":"message_end","message":{"role":"assistant","stopReason":"toolUse","content":[{"type":"toolCall","id":id,"name":name,"arguments":input}]}})
}
fn end(reason: &str) -> Value {
    json!({"type":"message_end","message":{"role":"assistant","stopReason":reason,"content":[{"type":"text","text":"x"}]}})
}
fn settled(aborted: bool) -> Value {
    json!({"type":"agent_settled","aborted":aborted})
}
fn select(ui: &str, title: &str, options: &[&str]) -> Value {
    json!({"type":"extension_ui_request","id":ui,"method":"select","title":title,"options":options})
}

struct Ran {
    done: actors::ActorCompletion,
    sink: Arc<support::Sink>,
    frames: Vec<Value>,
    cards: Vec<Value>,
    record: Option<Value>,
}
/// What the person does with each card, in order: `{"decision": ..}` or `{"pick": option}` or `{"ignore": true}`.
fn run(world: &World, admitted: Admitted, steps: Vec<Value>, extra: Value, decisions: Vec<Value>) -> Ran {
    let dir = &world.dir;
    let session_file = admitted.home.join("pi/sessions/s1.jsonl");
    let mut script = json!({
        "runId": admitted.run_id, "connectionId": admitted.connection_id,
        "state": {"sessionId":"sess-pi-1","isStreaming":false,"isCompacting":false,"pendingMessageCount":0,"model":{"provider":"openai","id":"m1"},"sessionFile":session_file},
        "models": [{"provider":"openai","id":"m1"},{"provider":"openai","id":"m2"}],
        "steps": steps,
    });
    for (key, value) in extra.as_object().cloned().unwrap_or_default() {
        script[key] = value;
    }
    let script_path = dir.join("pi-script.json");
    std::fs::write(&script_path, script.to_string()).unwrap();
    let log = dir.join("pi-frames.log");
    let _ = std::fs::remove_file(&log);
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(dir, runner, sink.clone());
    let env = BTreeMap::from([
        ("FN3_PI_SCRIPT".to_owned(), script_path.to_string_lossy().into_owned()),
        ("FN3_FIXTURE_LOG".to_owned(), log.to_string_lossy().into_owned()),
    ]);
    resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env });
    let home = admitted.session_home.clone();
    let prompt = "  Exact %LITERAL% prompt\n".to_owned();
    let actor = actors::pi::spawn(
        resources,
        PiRun { helper: support::helper(), run_id: admitted.run_id.clone(), admitted, prompt, request_timeout: Duration::from_secs(5), reactions: None },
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
            let result = if event["method"] == "extension_ui_request" {
                let card = &event["params"]["card"];
                let option = card["questions"][0]["options"].as_array().and_then(|o| o.iter().find(|o| o["label"] == decision["pick"])).map(|o| o["id"].clone());
                let answers = match option {
                    Some(id) => json!({"q1": {"selectedOptionIds": [id]}}),
                    None => json!({"q1": {"freeText": decision["pick"]}}),
                };
                actors::pi::question_response(&event["params"], &answers)
            } else {
                json!({"decision": decision["decision"].as_str().unwrap_or("allow_once")})
            };
            let reply = actor.handle.submit(ControlCommand::Respond { id: event["id"].clone(), result, error: None }).expect("submitted");
            let _ = reply.recv_timeout(Duration::from_secs(5));
        }
    };
    let frames = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let record = std::fs::read_to_string(home.join("session.json")).ok().and_then(|t| serde_json::from_str(&t).ok());
    Ran { done, sink, frames, cards, record }
}
impl Ran {
    fn commands(&self) -> Vec<String> {
        self.frames.iter().filter_map(|f| f["type"].as_str().map(str::to_owned)).collect()
    }
    fn answers(&self) -> Vec<Value> {
        self.frames.iter().filter(|f| f["type"] == "extension_ui_response").cloned().collect()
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
    fn failure_message(&self) -> Option<String> {
        self.events().iter().rev().find(|e| e["kind"] == "failure_message").and_then(|e| e["message"].as_str().map(str::to_owned))
    }
    fn assert_clean(&self) {
        assert!(self.done.closure_confirmed, "the child's tree is closed");
        let everything = json!({"events": self.events().iter().filter(|e| e["kind"] != "native_request").collect::<Vec<_>>(), "cards": self.cards}).to_string();
        assert!(!everything.contains(KEY), "the key never leaves the run");
    }
}

#[test]
fn a_plain_answer_goes_through_pi_in_nodes_order() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let ran = run(&world, admitted, vec![json!({"emit": text("Hel")}), json!({"emit": text("lo")}), json!({"emit": end("stop")}), json!({"emit": settled(false)})], json!({}), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    let (outcome, answer) = ran.result();
    assert!(matches!(outcome, ActorOutcome::Completed));
    assert_eq!(answer, "Hello");
    let commands = ran.commands();
    let position = |name: &str| commands.iter().position(|c| c == name).unwrap_or_else(|| panic!("no {name} in {commands:?}"));
    assert_eq!(commands[0], "get_state", "{commands:?}");
    assert!(position("get_state") < position("get_available_models") && position("get_available_models") < position("set_model") && position("set_model") < position("prompt"), "{commands:?}");
    assert_eq!(commands.last().map(String::as_str), Some("prompt"));
    let prompt = ran.frames.iter().find(|f| f["type"] == "prompt").unwrap();
    assert_eq!(prompt["message"], "  Exact %LITERAL% prompt\n", "the words go exactly as given");
    let model = ran.frames.iter().find(|f| f["type"] == "set_model").unwrap();
    assert_eq!((model["provider"].as_str(), model["modelId"].as_str()), (Some("openai"), Some("m1")));
    assert_eq!(ran.deltas(), vec!["Hel", "lo"]);
    // The conversation's Pi session is recorded, with its file.
    let record = ran.record.clone().expect("a session record");
    assert_eq!(record["driverId"], "pi");
    assert_eq!(record["sessionId"], "sess-pi-1");
    assert!(record["sessionFile"].as_str().unwrap().ends_with("pi/sessions/s1.jsonl"));
    ran.assert_clean();
}

#[test]
fn pis_own_confirm_reaches_the_owner_as_it_asks_and_the_answer_goes_back() {
    // n10 NATIV (Pi V3 N1): a Pi that asks (no `--no-approve`, or an extension
    // of its own) asks the owner, as it would in its terminal: its own title and
    // words, and his yes or no goes back as Pi's `confirmed`.
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for (decision, confirmed) in [("allow_once", true), ("deny", false)] {
        let world = world();
        let admitted = world.admit(&Key).unwrap();
        let steps = vec![
            json!({"emit": {"type":"extension_ui_request","id":"ui-c","method":"confirm","title":"Run this command?","message":"rm -rf build"}}),
            json!({"await": 1}),
            json!({"emit": text("done")}),
            json!({"emit": end("stop")}),
            json!({"emit": settled(false)}),
        ];
        let ran = run(&world, admitted, steps, json!({}), vec![json!({"decision": decision})]);
        assert_eq!(ran.done.failure, None, "{decision}: {:?}", ran.events());
        assert_eq!(ran.answers(), vec![json!({"type":"extension_ui_response","id":"ui-c","confirmed":confirmed})], "{decision}");
        assert_eq!(ran.cards.len(), 1, "{decision}");
        assert_eq!(ran.cards[0]["method"], "confirm/ui-c");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["harnessId"], "pi");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["title"], "Run this command?");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["commandPreview"], "rm -rf build");
        ran.assert_clean();
    }
}

#[test]
fn a_long_confirm_is_still_asked_with_all_its_words() {
    // RV1 N4: the terminal would show it; the card shows it, never cancels it unseen.
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let long = "x".repeat(5000);
    let steps = vec![
        json!({"emit": {"type":"extension_ui_request","id":"ui-l","method":"confirm","title":"Apply?","message":long}}),
        json!({"await": 1}),
        json!({"emit": end("stop")}),
        json!({"emit": settled(false)}),
    ];
    let ran = run(&world, admitted, steps, json!({}), vec![json!({"decision": "allow_once"})]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert_eq!(ran.cards.len(), 1);
    // The card clamps it to two lines with "…" and holds every word for the full view.
    assert_eq!(ran.cards[0]["card"]["nativeRequest"]["commandPreview"], long.as_str());
    assert_eq!(ran.answers(), vec![json!({"type":"extension_ui_response","id":"ui-l","confirmed":true})]);
    ran.assert_clean();
}

#[test]
fn pis_own_timeout_on_its_confirm_takes_the_card_away() {
    // RV1 N6: Pi gives its question a timeout; when it passes, the card goes.
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let steps = vec![
        json!({"emit": {"type":"extension_ui_request","id":"ui-t","method":"confirm","title":"Continue?","message":"","timeout":300}}),
        json!({"await": 1}),
        json!({"emit": end("stop")}),
        json!({"emit": settled(false)}),
    ];
    let ran = run(&world, admitted, steps, json!({}), vec![json!({"ignore": true})]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert_eq!(ran.cards.len(), 1);
    assert!(ran.events().iter().any(|e| e["kind"] == "native_request_withdrawn"), "{:?}", ran.events());
    assert_eq!(ran.answers(), vec![json!({"type":"extension_ui_response","id":"ui-t","cancelled":true})]);
    ran.assert_clean();
}

#[test]
fn a_tool_call_runs_as_in_pis_cli_with_no_app_hook_and_no_card() {
    // n10 NATIV (Pi V3): Pi is launched as its CLI runs (`--no-approve`); no
    // app hook announces itself and no card stands between Pi and its tools.
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let steps = vec![
        json!({"emit": tool_end("call-1", "bash", json!({"command": "ls"}))}),
        json!({"emit": {"type":"tool_execution_start","toolCallId":"call-1","toolName":"bash","args":{"command":"ls"}}}),
        json!({"emit": {"type":"tool_execution_end","toolCallId":"call-1","toolName":"bash","result":{"content":[{"type":"text","text":"a.txt"}]},"isError":false}}),
        json!({"emit": text("done")}),
        json!({"emit": end("stop")}),
        json!({"emit": settled(false)}),
    ];
    let ran = run(&world, admitted, steps, json!({}), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert!(ran.cards.is_empty(), "no app card: {:?}", ran.cards);
    assert!(ran.answers().is_empty(), "nothing is answered for Pi: {:?}", ran.answers());
    let (outcome, answer) = ran.result();
    assert!(matches!(outcome, ActorOutcome::Completed));
    assert_eq!(answer, "done");
    assert!(ran.events().iter().any(|e| e["kind"] == "evidence"), "the tool call is still shown");
    ran.assert_clean();
}

#[test]
fn a_question_is_a_card_and_the_choice_is_the_option() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let steps = vec![
        json!({"emit": select("ui-q", "Pick a colour", &["red", "blue"])}),
        json!({"await": 1}),
        json!({"emit": end("stop")}),
        json!({"emit": settled(false)}),
    ];
    let ran = run(&world, admitted, steps, json!({}), vec![json!({"pick": "blue"})]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert_eq!(ran.answers(), vec![json!({"type":"extension_ui_response","id":"ui-q","value":"blue"})]);
    let card = &ran.cards[0]["params"]["card"];
    assert_eq!(card["questions"][0]["prompt"], "Pick a colour");
    assert_eq!(card["questions"][0]["allowOther"], false);
    ran.assert_clean();
}

#[test]
fn stop_cancels_the_open_dialog_then_asks_pi_to_abort() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let steps = vec![
        json!({"emit": select("ui-1", "Pick a colour", &["red", "blue"])}),
        json!({"delay": 200}),
        json!({"stop": true}),
        json!({"await": 1}),
    ];
    let ran = run(&world, admitted, steps, json!({"onAbort": [{"emit": end("aborted")}, {"emit": settled(true)}]}), vec![json!({"ignore": true})]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert!(matches!(ran.result().0, ActorOutcome::Stopped), "{:?}", ran.events());
    assert_eq!(ran.answers(), vec![json!({"type":"extension_ui_response","id":"ui-1","cancelled":true})]);
    let commands = ran.commands();
    let cancel = commands.iter().position(|c| c == "extension_ui_response").unwrap();
    let abort = commands.iter().position(|c| c == "abort").expect("Pi is asked to abort");
    assert!(cancel < abort, "the dialog is cancelled before the abort: {commands:?}");
    ran.assert_clean();
}

#[test]
fn a_stored_session_is_resumed_not_recreated() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let first = world.admit(&Key).unwrap();
    let file = first.home.join("pi/sessions/s1.jsonl");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "{}\n").unwrap();
    session::write_session_for(&first.session_home, &first.session_binding, "pi", "sess-pi-1", Some((&file.to_string_lossy(), &first.home))).unwrap();
    let admitted = world.admit(&Key).unwrap();
    assert_eq!(admitted.stored_session.as_ref().map(|s| s.0.as_str()), Some("sess-pi-1"));
    let ran = run(&world, admitted, vec![json!({"emit": text("again")}), json!({"emit": end("stop")}), json!({"emit": settled(false)})], json!({}), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    let switch = ran.frames.iter().find(|f| f["type"] == "switch_session").expect("the stored session is switched to");
    assert_eq!(switch["sessionPath"], file.to_string_lossy().as_ref());
    assert_eq!(ran.result().1, "again");
    ran.assert_clean();
}

#[test]
fn a_session_pi_will_not_switch_to_refuses_the_run() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let first = world.admit(&Key).unwrap();
    let file = first.home.join("pi/sessions/s1.jsonl");
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, "{}\n").unwrap();
    session::write_session_for(&first.session_home, &first.session_binding, "pi", "sess-pi-1", Some((&file.to_string_lossy(), &first.home))).unwrap();
    let admitted = world.admit(&Key).unwrap();
    let ran = run(&world, admitted, vec![], json!({"switchRefused": true}), vec![]);
    assert_eq!(ran.done.failure.as_deref(), Some("pi_session_unconfirmed"), "{:?}", ran.events());
    assert!(!ran.commands().contains(&"prompt".to_owned()), "nothing is sent to an unconfirmed session");
    ran.assert_clean();
}

#[test]
fn a_handled_command_and_an_early_exit_end_the_run_with_nodes_codes() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let ran = run(&world, admitted, vec![], json!({"promptReply": {"disposition": "handled"}}), vec![]);
    assert_eq!(ran.done.failure.as_deref(), Some("pi_prompt_handled"), "{:?}", ran.events());
    ran.assert_clean();

    let world = self::world();
    let admitted = world.admit(&Key).unwrap();
    let ran = run(&world, admitted, vec![json!({"emit": text("par")}), json!({"exit": {"stderr": "boom"}})], json!({}), vec![]);
    assert!(ran.done.failure.is_some(), "an exit before the turn settled is a failure: {:?}", ran.events());
    assert!(matches!(ran.result().0, ActorOutcome::Failed(_)));
    ran.assert_clean();
}

#[test]
fn without_a_leased_key_the_run_is_refused_before_any_process() {
    let world = world();
    assert_eq!(world.admit(&codevalanche_agent_runtime::dedicated::NoCredentials).unwrap_err(), "pi_key_binding_unqualified");
}

#[test]
fn the_tokens_of_a_turn_are_those_pi_counted_for_each_of_its_model_requests() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let counted = |mut frame: Value, usage: Value| {
        frame["message"]["usage"] = usage;
        json!({"emit": frame})
    };
    let first = json!({"input":100,"output":20,"cacheRead":50,"cacheWrite":5,"reasoning":7,"totalTokens":175});
    let last = json!({"input":30,"output":4,"cacheRead":150,"cacheWrite":0,"totalTokens":184});
    let answer = |last: Value| vec![counted(tool_end("t1", "bash", json!({"command":"ls"})), first.clone()), json!({"emit": text("done")}), counted(end("stop"), last), json!({"emit": settled(false)})];
    let of = |steps: Vec<Value>| {
        let world = world();
        let admitted = world.admit(&Key).unwrap();
        let ran = run(&world, admitted, steps, json!({}), vec![]);
        assert_eq!(ran.done.failure, None, "{:?}", ran.events());
        let results = ran.sink.1.lock().unwrap();
        results.last().unwrap().usage.clone()
    };
    assert_eq!(of(answer(last)), Some(json!({"inputTokens":130,"outputTokens":24,"cacheReadInputTokens":200,"cacheCreationInputTokens":5,"reasoningOutputTokens":7})));
    // A provider that counts nothing sends zeros: that is not "0 tokens".
    let zeros = json!({"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0});
    assert_eq!(of(vec![json!({"emit": text("done")}), counted(end("stop"), zeros), json!({"emit": settled(false)})]), None);
}

#[test]
fn a_failed_pi_turn_keeps_the_reason_it_gave() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let mut failed = end("error");
    failed["message"]["errorMessage"] = json!("the model refused");
    let ran = run(&world, admitted, vec![json!({"emit": failed}), json!({"emit": settled(false)})], json!({}), vec![]);
    assert_eq!(ran.done.failure.as_deref(), Some("pi_turn_failed"), "{:?}", ran.events());
    assert_eq!(ran.failure_message().as_deref(), Some("the model refused"));
    ran.assert_clean();
}
