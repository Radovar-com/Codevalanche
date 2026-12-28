//! L5i item 2: the OpenCode run, end to end over a scripted server. The client
//! and the admission are replayed against Node's own answers (`opencode_client.rs`,
//! `opencode_admission.rs`); this drives the real actor, process, sockets and
//! runtime pieces over `examples/fn3_opencode_probe.rs`: the requests OpenCode
//! gets and in what order, the cards the person is shown, what the answers do,
//! Stop and the ways a run ends. Needs FN3_TEST_ROOT, FN3_AGENT_HELPER and
//! FN3_ACTOR_FIXTURE (the probe is built beside it, or FN3_OPENCODE_FIXTURE).
#![cfg(unix)]
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    acp_connections::session,
    actors::{self, controls::ControlCommand, opencode::OpenCodeRun, ActorOutcome},
    dedicated::{Credentials, Lease},
    opencode::admission::{admit, Admitted, Request},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
static SERIAL: Mutex<()> = Mutex::new(());
const KEY: &str = "synthetic-dedicated-key-0001";

/// As the app makes it: new for every run.
static PASSWORD: LazyLock<String> = LazyLock::new(|| format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()));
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
    match std::env::var_os("FN3_OPENCODE_FIXTURE") {
        Some(path) => path.into(),
        None => support::fixture().with_file_name(format!("fn3_opencode_probe{}", std::env::consts::EXE_SUFFIX)),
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
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/opencode-admission-node.json");
    let oracle: Value = serde_json::from_str(&std::fs::read_to_string(path).expect("frozen Node fixture tests/fixtures/fn3-agent-runtime/opencode-admission-node.json")).unwrap();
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
            &PASSWORD,
        )
    }
}



fn assistant(finish: bool) -> Value {
    let mut info = json!({"id": "msg_a1", "sessionID": "ses_fake1", "role": "assistant", "parentID": "$MSG", "providerID": "openai", "modelID": "m1", "time": {}});
    if finish {
        info["time"] = json!({"completed": 5});
        info["finish"] = json!("stop");
    }
    json!({"type": "message.updated", "properties": {"sessionID": "ses_fake1", "info": info}})
}
fn part(text: &str) -> Value {
    json!({"type": "message.part.updated", "properties": {"sessionID": "ses_fake1", "part": {"id": "prt_1", "sessionID": "ses_fake1", "messageID": "msg_a1", "type": "text", "text": text}}})
}
fn answer_steps(text: &str) -> Vec<Value> {
    vec![json!({"emit": assistant(false)}), json!({"emit": part(text)}), json!({"emit": assistant(true)})]
}
fn permission_request() -> Value {
    json!({"id": "per_1", "sessionID": "ses_fake1", "permission": "bash", "patterns": ["ls"], "always": [], "metadata": {"cmd": "ls"}})
}
/// The same question, with a pattern OpenCode would stop asking about.
fn permission_with_always() -> Value {
    let mut request = permission_request();
    request["always"] = json!(["ls *", "*"]);
    request
}
fn permission_asked() -> Value {
    json!({"type": "permission.asked", "properties": permission_request()})
}

struct Ran {
    done: actors::ActorCompletion,
    sink: Arc<support::Sink>,
    requests: Vec<Value>,
    cards: Vec<Value>,
    record: Option<Value>,
}
/// The app's reaction tool, as a run is given it.
fn reaction_tool(root: &Path) -> actors::mcp::McpOwner {
    let options = codevalanche_claude_permission_bridge::host::RunOptions::new(root, "tools-server".into(), "run").enable("CODEVALANCHE_REACTION_TOOL_ENABLED");
    actors::mcp::McpOwner::prepare(options, Arc::new(|_, _| Ok(json!({})))).unwrap()
}
/// What the person does with each card, in order: `{"decision": ..}` or `{"ignore": true}`.
fn run(world: &World, admitted: Admitted, steps: Vec<Value>, extra: Value, decisions: Vec<Value>) -> Ran {
    let dir = &world.dir;
    let extra_reactions = extra["reactions"] == true;
    let mut script = json!({"version": "1.19.3", "provider": "openai", "connected": ["openai"], "directory": admitted.cwd, "steps": steps});
    for (key, value) in extra.as_object().cloned().unwrap_or_default() {
        script[key] = value;
    }
    let script_path = dir.join("opencode-script.json");
    std::fs::write(&script_path, script.to_string()).unwrap();
    let log = dir.join("opencode-requests.log");
    let _ = std::fs::remove_file(&log);
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(dir, runner, sink.clone());
    // What the reservation hands the process: the admitted run's own environment (the password).
    let mut env = admitted.environment.clone();
    env.extend([
        ("FN3_OPENCODE_SCRIPT".to_owned(), script_path.to_string_lossy().into_owned()),
        ("FN3_FIXTURE_LOG".to_owned(), log.to_string_lossy().into_owned()),
    ]);
    resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env });
    let reactions = (extra_reactions).then(|| reaction_tool(dir));
    let home = admitted.session_home.clone();
    let prompt = "  Exact %LITERAL% prompt\n".to_owned();
    let actor = actors::opencode::spawn(resources, OpenCodeRun { reactions, helper: support::helper(), run_id: admitted.run_id.clone(), admitted, prompt, can_ask: true }, 8);
    let mut next = 0;
    let mut seen = HashSet::new();
    let mut cards = vec![];
    let end = Instant::now() + Duration::from_secs(40);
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
            cards.push(json!({"method": event["method"], "params": event["params"], "card": event["card"], "id": event["id"]}));
            if decision["ignore"] == true {
                continue;
            }
            let result = if decision.get("answers").is_some() { actors::opencode::question_response(&json!({"questions": event["params"]["card"]["questions"]}), &decision["answers"]) } else { json!({"decision": decision["decision"].as_str().unwrap_or("allow_once")}) };
            let reply = actor.handle.submit(ControlCommand::Respond { id: event["id"].clone(), result, error: None }).expect("submitted");
            let _ = reply.recv_timeout(Duration::from_secs(5));
        }
    };
    let requests = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let record = std::fs::read_to_string(home.join("session.json")).ok().and_then(|t| serde_json::from_str(&t).ok());
    Ran { done, sink, requests, cards, record }
}
impl Ran {
    fn paths(&self) -> Vec<String> {
        self.requests.iter().map(|r| format!("{} {}", r["method"].as_str().unwrap(), r["path"].as_str().unwrap())).collect()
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
        assert!(!everything.contains(PASSWORD.as_str()), "the server's password never leaves the run");
        assert!(self.requests.iter().all(|r| r["authorized"] == true), "every request carries the server's password");
    }
}

#[test]
fn a_plain_answer_goes_through_opencode_in_nodes_order() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let ran = run(&world, admitted, answer_steps("Hello"), json!({}), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    let (outcome, answer) = ran.result();
    assert!(matches!(outcome, ActorOutcome::Completed));
    assert_eq!(answer, "Hello");
    assert_eq!(
        ran.paths(),
        vec![
            "GET /global/health", "GET /config", "GET /provider", "GET /config", "POST /session", "GET /session/ses_fake1", "GET /config", "GET /event",
            "POST /session/ses_fake1/prompt_async"
        ],
        "{:?}",
        ran.paths()
    );
    let prompt = ran.requests.iter().find(|r| r["path"].as_str().unwrap().ends_with("/prompt_async")).unwrap();
    assert_eq!(prompt["body"]["parts"][0]["text"], "  Exact %LITERAL% prompt\n", "the words go exactly as given");
    assert_eq!(prompt["body"]["model"], json!({"providerID": "openai", "modelID": "m1"}));
    assert_eq!(ran.deltas(), vec!["Hello"]);
    // The conversation's OpenCode session is recorded.
    let record = ran.record.clone().expect("a session record");
    assert_eq!(record["driverId"], "opencode");
    assert_eq!(record["sessionId"], "ses_fake1");
    ran.assert_clean();
}

#[test]
fn a_resumed_conversation_reads_its_own_session_and_creates_none() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let first = world.admit(&Key).unwrap();
    session::write_session_for(&first.session_home, &first.session_binding, "opencode", "ses_fake1", None).unwrap();
    let admitted = world.admit(&Key).unwrap();
    assert_eq!(admitted.stored_session.as_deref(), Some("ses_fake1"));
    let ran = run(&world, admitted, answer_steps("Again"), json!({}), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert!(!ran.paths().contains(&"POST /session".to_owned()), "{:?}", ran.paths());
    assert!(ran.paths().contains(&"GET /session/ses_fake1".to_owned()));
    ran.assert_clean();
}

#[test]
fn a_permission_is_a_card_and_the_answer_is_what_opencode_is_told() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    // OpenCode offered nothing to remember with `permission_request`: "always" stays one time.
    for (decision, reply, request) in [("allow_once", "once", permission_with_always()), ("allow_session", "always", permission_with_always()),
        ("deny", "reject", permission_with_always()), ("allow_session", "once", permission_request())] {
        let world = world();
        let admitted = world.admit(&Key).unwrap();
        let mut steps = vec![json!({"emit": assistant(false)}), json!({"emit": {"type": "permission.asked", "properties": request}}), json!({"await": 1})];
        steps.extend(answer_steps("done"));
        let ran = run(&world, admitted, steps, json!({"permissions": [request]}), vec![json!({"decision": decision})]);
        assert_eq!(ran.done.failure, None, "{decision}: {:?}", ran.events());
        let told = ran.requests.iter().find(|r| r["path"] == "/permission/per_1/reply").expect("the answer reaches OpenCode");
        assert_eq!(told["body"], json!({"reply": reply}), "{decision}");
        assert_eq!(ran.cards.len(), 1);
        let offered = request["always"].as_array().is_some_and(|rules| !rules.is_empty());
        let card = &ran.cards[0]["card"]["nativeRequest"];
        assert_eq!(card.get("allowAlways"), offered.then(|| json!({"scope": "session", "rules": ["bash(ls *)", "bash"]})).as_ref());
        assert_eq!(ran.cards[0]["card"]["scope"], "terminal.exec");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["harnessId"], "opencode");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["title"], "bash");
        assert_eq!(ran.cards[0]["card"]["nativeRequest"]["commandPreview"], json!({"patterns": ["ls"], "metadata": {"cmd": "ls"}}).to_string());
        ran.assert_clean();
    }
}

#[test]
fn a_question_card_carries_the_choices_and_the_answer_goes_back_as_labels() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let request = json!({"id": "que_1", "sessionID": "ses_fake1", "questions": [{"question": "Pick", "options": [{"label": "A"}, {"label": "B"}], "multiple": false, "custom": true}]});
    let mut steps = vec![json!({"emit": assistant(false)}), json!({"emit": {"type": "question.asked", "properties": request}}), json!({"await": 1})];
    steps.extend(answer_steps("done"));
    let ran = run(&world, admitted, steps, json!({"questions": [request]}), vec![json!({"answers": {"q1": {"selectedOptionIds": ["o2"]}}})]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert_eq!(ran.cards[0]["method"], "question.asked");
    assert_eq!(ran.cards[0]["params"]["card"]["questions"][0]["prompt"], "Pick");
    assert_eq!(ran.cards[0]["params"]["card"]["questions"][0]["options"][1], json!({"id": "o2", "label": "B"}));
    let told = ran.requests.iter().find(|r| r["path"] == "/question/que_1/reply").expect("the answer reaches OpenCode");
    assert_eq!(told["body"], json!({"answers": [["B"]]}));
    ran.assert_clean();
}

#[test]
fn stop_withdraws_the_open_card_then_asks_opencode_to_abort() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let steps = vec![json!({"emit": assistant(false)}), json!({"emit": permission_asked()}), json!({"delay": 200}), json!({"stop": true}), json!({"await": 1})];
    let ran = run(&world, admitted, steps, json!({"permissions": [permission_request()]}), vec![json!({"ignore": true})]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    assert!(matches!(ran.result().0, ActorOutcome::Stopped), "{:?}", ran.events());
    assert!(ran.paths().contains(&"POST /session/ses_fake1/abort".to_owned()), "OpenCode is asked to abort: {:?}", ran.paths());
    assert!(ran.events().iter().any(|e| e["kind"] == "native_request_withdrawn"), "the open card is withdrawn");
    ran.assert_clean();
}

#[test]
fn a_changed_install_or_a_missing_sign_in_ends_the_run_with_nodes_codes() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for (extra, code) in [(json!({"version": "1.19.2"}), "opencode_version_changed"), (json!({"connected": []}), "opencode_authentication_required")] {
        let world = world();
        let admitted = world.admit(&Key).unwrap();
        let ran = run(&world, admitted, vec![], extra, vec![]);
        assert_eq!(ran.done.failure.as_deref(), Some(code), "{:?}", ran.events());
        assert!(matches!(ran.result().0, ActorOutcome::Failed(_)));
        assert!(!ran.paths().iter().any(|p| p.ends_with("/prompt_async")), "no prompt is sent");
        ran.assert_clean();
    }
}

#[test]
fn a_native_error_fails_the_turn_and_a_truncated_finish_is_not_a_success() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let mut info = assistant(true);
    info["properties"]["info"]["finish"] = json!("length");
    let ran = run(&world, admitted, vec![json!({"emit": assistant(false)}), json!({"emit": part("cut")}), json!({"emit": info})], json!({}), vec![]);
    assert_eq!(ran.done.failure.as_deref(), Some("opencode_turn_incomplete"), "{:?}", ran.events());
    ran.assert_clean();
}

#[test]
fn the_tokens_of_a_turn_are_those_opencode_counted_for_each_of_its_messages() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let message = |id: &str, finish: &str, tokens: Value| {
        let mut event = assistant(true);
        let info = &mut event["properties"]["info"];
        info["id"] = json!(id);
        info["finish"] = json!(finish);
        info["tokens"] = tokens;
        json!({"emit": event})
    };
    let zeros = json!({"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}});
    let used = json!({"input":100,"output":20,"reasoning":7,"cache":{"read":50,"write":5}});
    let steps = vec![
        message("msg_a0", "tool-calls", zeros),
        message("msg_a0", "tool-calls", used.clone()),
        // The same message told again counts once.
        message("msg_a0", "tool-calls", used),
        json!({"emit": assistant(false)}),
        json!({"emit": part("done")}),
        message("msg_a1", "stop", json!({"input":30,"output":4,"reasoning":0,"cache":{"read":150,"write":0}})),
    ];
    let ran = run(&world, admitted, steps, json!({}), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.events());
    let results = ran.sink.1.lock().unwrap();
    assert_eq!(
        results.last().unwrap().usage,
        Some(json!({"inputTokens":130,"outputTokens":31,"cacheReadInputTokens":200,"cacheCreationInputTokens":5,"reasoningOutputTokens":7}))
    );
}

#[test]
fn a_session_error_keeps_the_reason_opencode_gave() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let world = world();
    let admitted = world.admit(&Key).unwrap();
    let error = json!({"type": "session.error", "properties": {"sessionID": "ses_fake1", "error": {"name": "APIError", "data": {"message": "the model refused", "statusCode": 400}}}});
    let ran = run(&world, admitted, vec![json!({"emit": assistant(false)}), json!({"emit": error})], json!({}), vec![]);
    assert_eq!(ran.done.failure.as_deref(), Some("opencode_native_error"), "{:?}", ran.events());
    assert!(ran.events().contains(&json!({"kind":"failure_message","message":"the model refused"})), "{:?}", ran.events());
    ran.assert_clean();
}

/// OpenCode starts with the app's server in its configuration, and only then.
#[test]
fn opencode_is_started_with_the_apps_reaction_tool() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for offered in [true, false] {
        let world = world();
        let admitted = world.admit(&Key).unwrap();
        let ran = run(&world, admitted, answer_steps("done"), json!({"reactions": offered}), vec![]);
        assert_eq!(ran.done.failure, None, "{:?}", ran.sink.0.lock().unwrap());
        let started = ran.requests.iter().find_map(|request| request.get("configured"));
        assert_eq!(started.is_some(), offered);
        if let Some(content) = started {
            assert_eq!(content["mcp"]["codevalanche_peer"]["command"], json!(["tools-server"]));
            assert_eq!(content["permission"], json!({"*": "ask", "codevalanche_peer_codevalanche_react": "allow"}));
        }
    }
}
