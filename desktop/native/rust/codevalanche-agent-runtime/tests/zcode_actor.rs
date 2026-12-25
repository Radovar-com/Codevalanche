//! L5g: the ZCode run against Node. `scripts/fn3/zcode-oracle.mts` ran Node's
//! real provider over scripted app-server conversations; this drives the real
//! actor against the same scripts (`examples/fn3_zcode_probe.rs`) and compares
//! the requests it made, the answers it gave to the server, what it emitted
//! and how the run ended. Needs FN3_TEST_ROOT, FN3_AGENT_HELPER and
//! FN3_ACTOR_FIXTURE (the probe is built beside it, or FN3_ZCODE_FIXTURE).
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, controls::ControlCommand, zcode::ZCodeRun, ActorEventSink, ActorOutcome, ActorResult},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    zcode::{
        admission::{admit, Admitted, Request},
        contract,
        install::Installation,
        session,
    },
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[cfg(unix)]
#[path = "support/child_witness.rs"]
mod child_witness;
static SERIAL: Mutex<()> = Mutex::new(());

fn oracle() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../../tests/fixtures/fn3-agent-runtime/zcode-node.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("frozen Node fixture tests/fixtures/fn3-agent-runtime/zcode-node.json")).unwrap()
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
    match std::env::var_os("FN3_ZCODE_FIXTURE") {
        Some(path) => path.into(),
        None => support::fixture().with_file_name(format!("fn3_zcode_probe{}", std::env::consts::EXE_SUFFIX)),
    }
}

fn installation(dir: &Path) -> Installation {
    Installation {
        ready: true,
        bundle_path: dir.join("zcode.cjs"),
        provider_config_path: dir.join("config.json"),
        builtin_provider_config_path: dir.join("zcode-builtin.json"),
        version: "0.16.9".into(),
        from_bundle: true,
        runtime: None,
        reason: None,
    }
}
fn request_of(workspace: &Path, run: &str, setup: &Value) -> (Value, Value) {
    let model = setup["model"].as_str().unwrap_or("glm-5.2");
    let mode = match &setup["mode"] {
        Value::Null => json!({"contractId":"zcode","value":"codevalanche:harness-default","native":{"mode":"codevalanche:harness-default"}}),
        mode => json!({"contractId":"zcode","value":mode,"native":{"mode":mode}}),
    };
    let mut input = json!({"workspaceRoot":workspace,"prompt":format!("  Exact %LITERAL% {run}\n"),"selectedModelId":format!("zai-plan:{model}"),"nativePermission":mode});
    if !setup["effort"].is_null() {
        input["reasoningEffort"] = setup["effort"].clone();
    }
    let policy = json!({"workspace":{"id":"project","conversationId":"conversation","rootRef":format!("local:{}",workspace.display())},"modelChoice":{"connectionId":contract_connection(),"driverId":"zai-plan","harnessId":"zcode","modelId":model}});
    (input, policy)
}
fn contract_connection() -> String {
    codevalanche_agent_runtime::zcode::admission::expected_connection_id()
}
fn admit_with(dir: &Path, workspace: &Path, user_data: &Path, input: &Value, policy: &Value, key: &str) -> Result<Admitted, codevalanche_agent_runtime::zcode::admission::Refusal> {
    let env: BTreeMap<String, String> = [("CODEVALANCHE_DESKTOP_USER_DATA_DIR".to_owned(), user_data.to_string_lossy().into_owned())].into();
    let installation = installation(dir);
    admit(
        &Request { input, policy_context: policy, run_id: Some("run"), workspace, env: &env },
        &|| installation.clone(),
        &|_| Ok(key.to_owned()),
    )
}

struct OwnedSink(Arc<support::Sink>);
impl ActorEventSink for OwnedSink {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
    fn result(&self, result: ActorResult) -> AgentResult<()> { self.0.result(result) }
}
struct Ran {
    done: actors::ActorCompletion,
    sink: Arc<support::Sink>,
    frames: Vec<Value>,
    cards: Vec<Value>,
    user_data: PathBuf,
    workspace: PathBuf,
    binding: String,
    records: Vec<String>,
    config_left: bool,
    parked: bool,
}
const KEY: &str = "synthetic-zcode-key-0001";

fn normalize(value: &Value, workspace: &Path, binding: &str) -> Value {
    let text = value.to_string().replace(&workspace.to_string_lossy().replace('\\', "\\\\"), "$ROOT");
    let mut value: Value = serde_json::from_str(&text).unwrap();
    fn walk(value: &mut Value, binding: &str) {
        match value {
            Value::String(s) if s == binding => *s = "$BINDING".into(),
            Value::Array(items) => items.iter_mut().for_each(|v| walk(v, binding)),
            Value::Object(map) => map.values_mut().for_each(|v| walk(v, binding)),
            _ => {}
        }
    }
    walk(&mut value, binding);
    value
}
fn fixture_normalized(value: &Value) -> Value {
    // The oracle's binding is a 64-hex digest that depends on its own temporary paths.
    fn walk(value: &mut Value) {
        match value {
            Value::String(s) if s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()) => *s = "$BINDING".into(),
            Value::Array(items) => items.iter_mut().for_each(walk),
            Value::Object(map) => map.values_mut().for_each(walk),
            _ => {}
        }
    }
    let mut value = value.clone();
    walk(&mut value);
    value
}

fn run_scenario(scenario: &Value) -> Ran {
    run_scenario_with(scenario, false)
}
fn run_scenario_with(scenario: &Value, peers: bool) -> Ran {
    run_scenario_policy(scenario, peers, false)
}
fn run_scenario_policy(scenario: &Value, peers: bool, retained: bool) -> Ran {
    let tmp = support::temporary();
    let dir = tmp.path().to_path_buf();
    let workspace = dir.join("work");
    let user_data = dir.join("user-data");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&user_data).unwrap();
    std::fs::write(dir.join("zcode.cjs"), "x").unwrap();
    let setup = &scenario["setup"];
    let name = scenario["name"].as_str().unwrap();
    let run_id = format!("run-{name}");
    let (input, policy) = request_of(&workspace, &run_id, setup);
    let mut admitted = admit_with(&dir, &workspace, &user_data, &input, &policy, KEY).unwrap_or_else(|e| panic!("{name}: {e:?}"));
    if setup["stored"] == true {
        session::write_session(&admitted.home, &admitted.binding, "sess_scripted_0001").unwrap();
        admitted = admit_with(&dir, &workspace, &user_data, &input, &policy, KEY).unwrap();
    }
    let binding = admitted.binding.clone();
    let script = dir.join("script.json");
    std::fs::write(&script, scenario["script"].to_string()).unwrap();
    let log = dir.join("frames.log");
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(&dir, runner, sink.clone());
    if retained { resources.sink = Arc::new(OwnedSink(sink.clone())); }
    let env: BTreeMap<String, String> = [
        ("FN3_ZCODE_SCRIPT".to_owned(), script.to_string_lossy().into_owned()),
        ("FN3_FIXTURE_LOG".to_owned(), log.to_string_lossy().into_owned()),
    ]
    .into();
    resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env });
    let prompt = input["prompt"].as_str().unwrap().to_owned();
    let actor = actors::zcode::spawn(
        resources,
        ZCodeRun {
            helper: support::helper(),
            admitted,
            prompt,
            run_id,
            admission_timeout: setup["admissionTimeoutMs"].as_u64().map(Duration::from_millis).unwrap_or(actors::zcode::ADMISSION_TIMEOUT),
            can_ask: scenario["setup"]["canAsk"] != json!(false),
            mcp: peers.then(|| {
                std::fs::create_dir_all(dir.join("peer-base")).unwrap();
                use codevalanche_claude_permission_bridge::host::RunOptions;
                let mut options = RunOptions::new(dir.join("peer-base"), PathBuf::from("/opt/codevalanche/peer-server"), "run-peers").enable("CODEVALANCHE_PEER_TOOLS_ENABLED");
                options.server_name = "codevalanche_peer".into();
                actors::mcp::McpOwner::prepare(options, Arc::new(|_, _| Ok(json!({})))).expect("the bridge starts")
            }),
        },
        8,
    );
    // The person: answers each card in the scenario's order, and presses Stop when the script says so.
    let decisions: Vec<Value> = scenario["decisions"].as_array().cloned().unwrap_or_default();
    let mut next = 0;
    let mut seen = HashSet::new();
    let mut cards = vec![];
    let end = Instant::now() + Duration::from_secs(20);
    let mut parked = false;
    let mut stop_owner = None;
    let done = loop {
        if let Ok(done) = actor.completion.recv_timeout(Duration::from_millis(15)) {
            break done;
        }
        assert!(Instant::now() < end, "{name}: the run did not settle");
        if retained && !parked && actor.handle.is_retained() {
            parked = true;
            assert!(actor.handle.is_alive());
            assert!(actor.completion.try_recv().is_err());
            // n10 NATIV / B2-stop2: after the answer, Stop ends nothing the
            // agent started (as in the CLI); only closing the agent does.
            actor.handle.stop();
            assert!(actor.completion.recv_timeout(Duration::from_secs(1)).is_err(), "{name}: dupa raspuns, Stop nu inchide procesul agentului (regula nativa, regula fara oprire)");
            assert!(actor.handle.is_retained(), "{name}: dupa Stop procesul ramane pastrat (regula nativa)");
            actor.handle.retire();
        }
        if log.with_extension("stop").exists() && !actor.handle.stop_requested() {
            stop_owner = Some(stop_trace::press(&actor.handle, "zcode", "session/stop", "written"));
        }
        let events: Vec<Value> = sink.0.lock().unwrap().iter().filter(|e| e["kind"] == "native_request").cloned().collect();
        for event in events {
            let id = event["id"].to_string();
            if !seen.insert(id) {
                continue;
            }
            let params = &event["params"];
            if scenario["setup"]["hold"] == true && event["method"] == "interaction/requestUserInput" {
                // The person leaves the card; ZCode settles it itself.
                let card = actors::zcode::question_card(params).unwrap();
                cards.push(json!({"requestId":card["requestId"],"questions":card["questions"]}));
                continue;
            }
            let decision = decisions.get(next).cloned().unwrap_or(json!({}));
            next += 1;
            let result = if event["method"] == "interaction/requestUserInput" && params["schema"]["interaction"] != "plan_approval" {
                let card = actors::zcode::question_card(params).unwrap();
                cards.push(json!({"requestId":card["requestId"],"questions":card["questions"]}));
                actors::zcode::question_response(params, &card["questions"], &decision["answers"])
            } else {
                cards.push(json!({"approval":{"scope":event["card"]["scope"],"reason":params.get("reason"),"nativeRequest":event["card"]["nativeRequest"]}}));
                json!({"decision": decision["decision"].as_str().unwrap_or("allow_once")})
            };
            let reply = actor.handle.submit(ControlCommand::Respond { id: event["id"].clone(), result, error: None }).expect("submitted");
            let _ = reply.recv_timeout(Duration::from_secs(5));
        }
    };
    let frames = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    if let Some(owner) = stop_owner {
        let refused = scenario["script"]["replies"]["session/stop"][0]["error"] == true;
        owner.reply("zcode", "session/stop", if refused { "refused" } else { "accepted" });
    }
    // Read the run's files before the temporary directory goes.
    let records: Vec<String> = std::fs::read_dir(user_data.join("zcode-native-sessions"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|d| serde_json::from_str::<Value>(&std::fs::read_to_string(d.path().join("session.json")).ok()?).ok()?["sessionId"].as_str().map(str::to_owned))
        .collect();
    let config_left = walk(&user_data).into_iter().any(|p| p.ends_with("provider_config.json"));
    Ran { done, sink, frames, cards, user_data, workspace, binding, records, config_left, parked }
}

fn walk(dir: &Path) -> Vec<PathBuf> {
    let mut out = vec![];
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            out.extend(walk(&path));
        } else {
            out.push(path);
        }
    }
    out
}

#[test]
fn the_peer_and_wake_tools_are_offered_as_the_session_is_created() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let oracle = oracle();
    let scenario = oracle["runs"].as_array().unwrap().iter().find(|r| r["name"] == "fresh_success").unwrap();
    let plain = run_scenario(scenario);
    assert!(plain.frames[0]["params"].get("mcpServers").is_none(), "no tools offered, none sent");
    let offered = run_scenario_with(scenario, true);
    assert_eq!(offered.done.failure, None);
    let create = offered.frames.iter().find(|f| f["method"] == "session/create").expect("session/create");
    let servers = create["params"]["mcpServers"].as_array().expect("the server list");
    assert_eq!(servers.len(), 1);
    let server = &servers[0];
    assert_eq!((server["name"].as_str(), server["command"].as_str(), server["isolation"].as_str()), (Some("codevalanche_peer"), Some("/opt/codevalanche/peer-server"), Some("session")));
    assert_eq!(server["args"], json!([]));
    let env: BTreeMap<String, String> = server["env"].as_array().unwrap().iter().map(|e| (e["name"].as_str().unwrap().to_owned(), e["value"].as_str().unwrap().to_owned())).collect();
    assert_eq!(env.get("CODEVALANCHE_PEER_TOOLS_ENABLED").map(String::as_str), Some("1"));
    assert!(env.get("CODEVALANCHE_PERMISSION_URL").is_some_and(|u| u.starts_with("http://127.0.0.1:")), "the bridge is loopback only");
    assert!(env.get("CODEVALANCHE_PERMISSION_TOKEN").is_some_and(|t| t.len() >= 32));
    // The rest of the conversation is the plain one.
    let mut calls = offered.frames.iter().filter(|f| f.get("method").is_some()).cloned().collect::<Vec<_>>();
    calls[0]["params"].as_object_mut().unwrap().remove("mcpServers");
    let plain_calls: Vec<Value> = plain.frames.iter().filter(|f| f.get("method").is_some()).cloned().collect();
    assert_eq!(calls.iter().map(|c| c["method"].clone()).collect::<Vec<_>>(), plain_calls.iter().map(|c| c["method"].clone()).collect::<Vec<_>>());
}

#[test]
fn conversation_owned_zcode_keeps_the_child_after_native_answer_and_stop_until_closed() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let oracle = oracle();
    let scenario = oracle["runs"].as_array().unwrap().iter().find(|r| r["name"] == "fresh_success").unwrap();
    let ran = run_scenario_policy(scenario, false, true);
    assert!(ran.parked);
    assert!(ran.done.closure_confirmed);
    assert!(ran.done.answered_at_stop);
    assert!(!ran.config_left);
}

/// n10 NATIV / B2-stop4 (RV2b N1): the next turn of the conversation goes into
/// the held ZCode (`session/send` in the same session), as the native CLI
/// takes the next message. Three turns leave one CLI.
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> { Ok(Box::new(())) }
}
#[test]
fn n10_nativ_three_turns_of_zcode_leave_one_cli() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let oracle = oracle();
    let scenario = oracle["runs"].as_array().unwrap().iter().find(|r| r["name"] == "fresh_success").unwrap();
    let tmp = support::temporary();
    let dir = tmp.path().to_path_buf();
    let workspace = dir.join("work");
    let user_data = dir.join("user-data");
    std::fs::create_dir_all(&workspace).unwrap();
    std::fs::create_dir_all(&user_data).unwrap();
    std::fs::write(dir.join("zcode.cjs"), "x").unwrap();
    let (input, policy) = request_of(&workspace, "run-fresh_success", &scenario["setup"]);
    let admitted = admit_with(&dir, &workspace, &user_data, &input, &policy, KEY).unwrap();
    std::fs::write(dir.join("script.json"), scenario["script"].to_string()).unwrap();
    let launches = dir.join("launches.txt");
    let resources_for = |sink: Arc<support::Sink>| {
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let mut resources = support::resources(&dir, runner, sink.clone());
        resources.sink = Arc::new(OwnedSink(sink));
        let env: BTreeMap<String, String> = [
            ("FN3_ZCODE_SCRIPT".to_owned(), dir.join("script.json").to_string_lossy().into_owned()),
            ("FN3_FIXTURE_LOG".to_owned(), dir.join("frames.log").to_string_lossy().into_owned()),
            ("FN3_FIXTURE_NATIVE_LAUNCHES".to_owned(), launches.to_string_lossy().into_owned()),
        ].into();
        resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env });
        resources
    };
    let completed = |sink: &support::Sink| sink.1.lock().unwrap().iter().any(|r| matches!(r.outcome, actors::ActorOutcome::Completed));
    let first = Arc::new(support::Sink::default());
    let actor = actors::zcode::spawn(resources_for(first.clone()), ZCodeRun {
        helper: support::helper(), admitted, prompt: input["prompt"].as_str().unwrap().to_owned(), run_id: "run-fresh_success".into(),
        admission_timeout: actors::zcode::ADMISSION_TIMEOUT, can_ask: true, mcp: None,
    }, 8);
    support::wait_until(|| actor.handle.is_retained() && completed(&first));
    for turn in 2..=3 {
        let sink = Arc::new(support::Sink::default());
        let handoff = actors::TurnHandoff { resources: resources_for(sink.clone()), authority: Box::new(Transfer),
            prompt: json!({"prompt": format!("next {turn}"), "runId": format!("run-{turn}")}), mcp: None };
        let reply = actor.handle.submit(ControlCommand::TurnHandoff(Box::new(handoff))).unwrap();
        assert_eq!(reply.recv_timeout(Duration::from_secs(6)), Ok(actors::ControlReply::Accepted), "zcode: B2-stop4: CLI-ul pastrat primeste mesajul {turn} (regula nativa)");
        support::wait_until(|| completed(&sink) && actor.handle.is_retained());
    }
    let started = std::fs::read_to_string(&launches).unwrap_or_default().lines().count();
    let sends = std::fs::read_to_string(dir.join("frames.log")).unwrap_or_default().lines().filter(|l| l.contains("\"session/send\"")).count();
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(8)).expect("inchiderea agentului").closure_confirmed);
    assert_eq!((started, sends), (1, 3), "zcode: B2-stop4: trei mesaje in aceeasi sesiune lasa un singur CLI, ca in CLI-ul nativ (regula nativa)");
}

#[path = "support/stop_trace.rs"]
mod stop_trace;

#[test]
fn p27_zcode_stop_uses_only_the_native_session_id() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let oracle = oracle();
    let scenario = oracle["runs"].as_array().unwrap().iter().find(|r| r["name"] == "stop_after_turn_started").unwrap();
    let ran = run_scenario(scenario);
    let params = &ran.frames.iter().find(|f| f["method"] == "session/stop").unwrap()["params"];
    assert_eq!(params.as_object().unwrap().len(), 1);
    assert!(params["sessionId"].is_string());
}

#[test]
fn p27_zcode_rpc_refusal_is_distinct_from_a_successful_write() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let oracle = oracle();
    let mut scenario = oracle["runs"].as_array().unwrap().iter().find(|r| r["name"] == "stop_after_turn_started").unwrap().clone();
    scenario["script"]["replies"]["session/stop"] = json!([{"error":true}]);
    let ran = run_scenario(&scenario);
    assert_eq!(ran.frames.iter().filter(|v| v["method"] == "session/stop").count(), 1);
}

/// V16: ZCode's app-server is given the plan key by the actor's own request,
/// never through its environment.
#[test]
#[cfg(unix)]
fn zcodes_process_holds_nothing_of_the_apps_own() {
    let person = BTreeMap::from([("PATH".to_owned(), "/usr/bin:/bin".to_owned())]);
    let child = codevalanche_agent_runtime::zcode::install::safe_environment(&child_witness::inside_the_app(&person));
    assert_eq!(child_witness::reached(&child, &[]), Vec::<String>::new());
    assert!(child.contains_key("V16_PERSONS_OWN"));
}

#[test]
fn a_zcode_card_whose_input_is_cut_says_so() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let oracle = oracle();
    let long = oracle["runs"].as_array().unwrap().iter().find_map(|run| {
        let mut run = run.clone();
        let steps = run["script"].to_string();
        (steps.contains("interaction/requestPermission") && run["decisions"].is_array()).then(|| {
            fn widen(value: &mut Value) {
                if value["method"] == "interaction/requestPermission" {
                    value["params"]["input"] = json!({"command": format!("echo {} && rm -rf /srv", "a".repeat(3000))});
                }
                match value {
                    Value::Array(items) => items.iter_mut().for_each(widen),
                    Value::Object(map) => map.values_mut().for_each(widen),
                    _ => {}
                }
            }
            widen(&mut run["script"]);
            run
        })
    }).expect("a scenario with a permission card");
    let ran = run_scenario(&long);
    let preview = ran.cards[0]["approval"]["nativeRequest"]["commandPreview"].as_str().unwrap();
    assert!(preview.ends_with('…'), "the end of the command is missing and nothing says so");
}
