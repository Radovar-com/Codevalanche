//! L5d: the ACP connection actor against a scripted agent child
//! (`examples/fn3_acp_agent_probe.rs`): the client sequence Node runs, with
//! Node's error codes. Needs FN3_TEST_ROOT, FN3_AGENT_HELPER, FN3_ACTOR_FIXTURE
//! (the probe is built beside it, or FN3_ACP_FIXTURE).
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    acp_connections::{admission::Admitted, admission::SessionScope, policy::AuthMethod},
    actors::{self, acp_connection::AcpConnectionRun, controls::ControlCommand, ActorOutcome, NativeIdentity},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
static SERIAL: Mutex<()> = Mutex::new(());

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
    match std::env::var_os("FN3_ACP_FIXTURE") {
        Some(path) => path.into(),
        None => support::fixture().with_file_name(format!("fn3_acp_agent_probe{}", std::env::consts::EXE_SUFFIX)),
    }
}
const CONNECTION: &str = "cvconn_00000000-0000-4000-8000-000000000001";

/// A profile with one stored connection at revision 1.
fn profile(root: &Path) -> PathBuf {
    let user_data = root.join("user-data");
    std::fs::create_dir_all(&user_data).unwrap();
    let entry = json!({
        "schemaVersion":1,"requestId":"00000000-0000-4000-9000-000000000001","agentId":"manual:agent","label":"Agent",
        "registryRevision":null,"requestFingerprint":"a".repeat(64),"connectionId":CONNECTION,"revision":1,
        "enabledForNewRuns":true,"state":"initialized","detached":false,
        "launch":{"command":"/opt/agent","args":["--acp"],"environment":{},"credentialConnectionId":null},
        "installation":null,
        "probe":{"protocolVersion":1,"agentInfo":{"name":"x","version":"1"},"agentCapabilities":{"loadSession":true},"authMethods":[],"observedAt":1,"sessionCreated":true},
        "error":null
    });
    std::fs::write(user_data.join("acp-connections.json"), json!({"schemaVersion":1,"entries":[entry]}).to_string()).unwrap();
    user_data
}
fn admitted(user_data: &Path, workspace: &Path) -> Admitted {
    Admitted {
        connection_id: CONNECTION.into(),
        agent_id: "manual:agent".into(),
        revision: 1,
        user_data: user_data.into(),
        command: PathBuf::from("/opt/agent"),
        args: vec![],
        held: vec![],
        environment: BTreeMap::new(),
        cwd: workspace.into(),
        grok_own_key: false,
        credential_provider_id: None,
        authenticated_method_id: None,
        probe_auth_methods: vec![],
        probe_accepts_images: false,
        model_id: None,
        effort: None,
        mode_id: None,
        cursor: false,
        session: Some(SessionScope {
            workspace_id: "ws-1".into(),
            conversation_id: "conv-1".into(),
            workspace_root: workspace.into(),
            connection_id: CONNECTION.into(),
            actor_kind: "local_user".into(),
            actor_id: "actor-1".into(),
            account_id: None,
        }),
    }
}
struct Setup {
    env: Vec<(&'static str, String)>,
    tweak: Box<dyn Fn(&mut Admitted)>,
    resume: Option<String>,
    /// f96: the run is offered the app's tools.
    tools: bool,
    /// f97: the person's own servers.
    plugins: Value,
}
impl Default for Setup {
    fn default() -> Self {
        Self { env: vec![], tweak: Box::new(|_| {}), resume: None, tools: false, plugins: json!({}) }
    }
}
/// f96: the app's tools server for `run_id`, as the plan prepares it.
fn tools_for(root: &Path, run_id: &str) -> actors::mcp::McpOwner {
    use codevalanche_claude_permission_bridge::host::RunOptions;
    let base = root.join(format!("tools-{run_id}"));
    std::fs::create_dir_all(&base).unwrap();
    let mut options = RunOptions::new(base, PathBuf::from("/opt/codevalanche/peer-server"), run_id).enable("CODEVALANCHE_PEER_TOOLS_ENABLED");
    options.server_name = actors::acp_connection::MCP_SERVER_NAME.into();
    actors::mcp::McpOwner::prepare(options, Arc::new(|_, _| Ok(json!({})))).expect("the bridge starts")
}
struct Ran {
    done: actors::ActorCompletion,
    sink: Arc<support::Sink>,
    frames: Vec<Value>,
}
impl Ran {
    fn methods(&self) -> Vec<String> {
        self.frames.iter().filter_map(|f| f["method"].as_str().map(str::to_owned)).collect()
    }
    fn frame(&self, method: &str) -> Value {
        self.frames.iter().find(|f| f["method"] == method).cloned().unwrap_or_else(|| panic!("no {method} frame in {:?}", self.methods()))
    }
    fn answer_deltas(&self) -> String {
        self.sink
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "stdout")
            .filter_map(|e| serde_json::from_str::<Value>(e["text"].as_str()?.trim()).ok())
            .filter(|d| d["format"] == "codevalanche.assistant_delta.v1" && d["done"] == false)
            .map(|d| d["text"].as_str().unwrap_or("").to_owned())
            .collect()
    }
    fn result(&self) -> actors::ActorResult {
        let results = self.sink.1.lock().unwrap();
        let last = results.last().expect("a result");
        actors::ActorResult { identity: last.identity.clone(), answer: last.answer.clone(), outcome: last.outcome.clone(), usage: None, context: None }
    }
}
fn start(root: &Path, user_data: &Path, setup: &Setup, log: &Path) -> (Arc<support::Sink>, actors::RunningActor) {
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(root, runner, sink.clone());
    let mut env: BTreeMap<String, String> = setup.env.iter().map(|(k, v)| ((*k).to_owned(), v.clone())).collect();
    env.insert("FN3_FIXTURE_LOG".into(), log.to_string_lossy().into_owned());
    resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env });
    let workspace = root.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let mut admission = admitted(user_data, &workspace);
    (setup.tweak)(&mut admission);
    let actor = actors::acp_connection::spawn(
        resources,
        AcpConnectionRun { project_full_access: false,
            helper: support::helper(),
            admitted: admission,
            prompt: "hello".into(),
            run_id: "run-1".into(),
            client_version: "9.9.9".into(),
            resume: setup.resume.clone(),
            mcp: setup.tools.then(|| tools_for(root, "run-1")),
            plugin_servers: setup.plugins.clone(),
        },
        4,
    );
    (sink, actor)
}
fn run_in(root: &Path, user_data: &Path, setup: Setup) -> Ran {
    let log = root.join(format!("frames-{}.log", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
    let (sink, actor) = start(root, user_data, &setup, &log);
    let done = match actor.completion.recv_timeout(Duration::from_secs(15)) {
        Ok(done) => done,
        Err(error) => {
            actor.handle.retire();
            let _ = actor.completion.recv_timeout(Duration::from_secs(5));
            panic!("the agent did not settle: {error}")
        }
    };
    let frames = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    Ran { done, sink, frames }
}
fn run(setup: Setup) -> Ran {
    let tmp = support::temporary();
    let user_data = profile(tmp.path());
    run_in(tmp.path(), &user_data, setup)
}
fn selector(category: &str, id: &str, current: &str) -> Value {
    json!({"configOptions":[{"id":id,"category":category,"type":"select","currentValue":current,"options":[{"value":"a","name":"A"},{"value":"b","name":"B"}]}]})
}

#[test]
fn a_fresh_run_follows_nodes_client_sequence_and_remembers_the_session() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let user_data = profile(tmp.path());
    let ran = run_in(tmp.path(), &user_data, Setup::default());
    assert_eq!(ran.done.failure, None, "{:?}", ran.done);
    assert!(ran.done.closure_confirmed);
    assert_eq!(ran.methods(), ["initialize", "session/new", "session/prompt"]);
    let init = ran.frame("initialize");
    assert_eq!(init["params"]["protocolVersion"], 1);
    assert_eq!(init["params"]["clientInfo"], json!({"name":"codevalanche","version":"9.9.9"}));
    assert_eq!(ran.frame("session/new")["params"]["mcpServers"], json!([]));
    let prompt = ran.frame("session/prompt");
    assert_eq!(prompt["params"]["sessionId"], "agent-session-1");
    assert_eq!(prompt["params"]["prompt"], json!([{"type":"text","text":"hello"}]));
    assert_eq!(ran.answer_deltas(), "answer:hello");
    let result = ran.result();
    assert!(matches!(result.outcome, ActorOutcome::Completed));
    assert_eq!(result.answer, "answer:hello");
    assert!(matches!(result.identity, Some(NativeIdentity::Acp { ref session_id }) if session_id == "agent-session-1"));
    let done = ran.sink.0.lock().unwrap().iter().filter_map(|e| serde_json::from_str::<Value>(e["text"].as_str()?.trim()).ok()).filter(|d| d["done"] == true).count();
    assert_eq!(done, 1);
    // The record is written for the conversation, and a second run loads it.
    let scope = admitted(&user_data, &tmp.path().join("workspace")).session.unwrap();
    assert_eq!(scope.prepare(&user_data).unwrap().session_id.as_deref(), Some("agent-session-1"));
    let again = run_in(tmp.path(), &user_data, Setup { resume: Some("agent-session-1".into()), ..Setup::default() });
    assert_eq!(again.done.failure, None, "{:?}", again.done);
    assert_eq!(again.methods(), ["initialize", "session/load", "session/prompt"]);
    assert_eq!(again.frame("session/load")["params"]["sessionId"], "agent-session-1");
    assert_eq!(again.frame("session/prompt")["params"]["sessionId"], "agent-session-1");
}

#[test]
fn an_agent_without_load_session_starts_a_new_one_and_writes_no_record() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let user_data = profile(tmp.path());
    let ran = run_in(tmp.path(), &user_data, Setup { env: vec![("FN3_ACP_CAPS", "{}".into())], ..Setup::default() });
    assert_eq!(ran.done.failure, None, "{:?}", ran.done);
    assert_eq!(ran.methods(), ["initialize", "session/new", "session/prompt"]);
    let scope = admitted(&user_data, &tmp.path().join("workspace")).session.unwrap();
    assert_eq!(scope.prepare(&user_data).unwrap().session_id, None);
    let refused = run_in(tmp.path(), &user_data, Setup { env: vec![("FN3_ACP_CAPS", "{}".into())], resume: Some("agent-session-1".into()), ..Setup::default() });
    assert_eq!(refused.done.failure.as_deref(), Some("acp_resume_unsupported"));
}

#[test]
fn model_and_mode_selection_use_the_config_selector_then_the_legacy_methods() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let by_selector = |extra: Value, env_more: Vec<(&'static str, String)>| {
        let mut env = vec![("FN3_ACP_SESSION_EXTRA", extra.to_string())];
        env.extend(env_more);
        run(Setup { env, tweak: Box::new(|a| a.model_id = Some("b".into())), ..Setup::default() })
    };
    let ran = by_selector(selector("model", "model", "a"), vec![]);
    assert_eq!(ran.done.failure, None, "{:?}", ran.done);
    assert_eq!(ran.methods(), ["initialize", "session/new", "session/set_config_option", "session/prompt"]);
    assert_eq!(ran.frame("session/set_config_option")["params"], json!({"sessionId":"agent-session-1","configId":"model","value":"b"}));
    // The agent answers with another value: Node refuses the unconfirmed selection.
    let unconfirmed = by_selector(selector("model", "model", "a"), vec![("FN3_ACP_UNCONFIRMED", "1".into())]);
    assert_eq!(unconfirmed.done.failure.as_deref(), Some("acp_selection_unconfirmed"));
    assert!(!unconfirmed.methods().contains(&"session/prompt".to_owned()));
    // A value the selector does not offer.
    let missing = run(Setup { env: vec![("FN3_ACP_SESSION_EXTRA", selector("model", "model", "a").to_string())], tweak: Box::new(|a| a.model_id = Some("zzz".into())), ..Setup::default() });
    assert_eq!(missing.done.failure.as_deref(), Some("acp_model_unavailable"));
    // Legacy methods.
    let legacy = run(Setup {
        env: vec![("FN3_ACP_SESSION_EXTRA", json!({"models":{"availableModels":[{"modelId":"m1"}]},"modes":{"availableModes":[{"id":"plan"}]}}).to_string())],
        tweak: Box::new(|a| {
            a.model_id = Some("m1".into());
            a.mode_id = Some("plan".into());
        }),
        ..Setup::default()
    });
    assert_eq!(legacy.done.failure, None, "{:?}", legacy.done);
    assert_eq!(legacy.methods(), ["initialize", "session/new", "session/set_model", "session/set_mode", "session/prompt"]);
    assert_eq!(legacy.frame("session/set_model")["params"]["modelId"], "m1");
    assert_eq!(legacy.frame("session/set_mode")["params"]["id"], "plan");
    let no_mode = run(Setup { tweak: Box::new(|a| a.mode_id = Some("plan".into())), ..Setup::default() });
    assert_eq!(no_mode.done.failure.as_deref(), Some("acp_mode_unavailable"));
}

#[test]
fn authentication_follows_what_the_admission_observed() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    // The agent now asks for a login the admission did not authorise.
    let required = run(Setup { env: vec![("FN3_ACP_AUTH", json!([{"id":"login","name":"Log in"}]).to_string())], ..Setup::default() });
    assert_eq!(required.done.failure.as_deref(), Some("acp_authentication_required"));
    assert_eq!(required.methods(), ["initialize"]);
    // The grok own-key path signs in headless before the session.
    let own_key = run(Setup {
        env: vec![("FN3_ACP_AUTH", json!([{"id":"xai.api_key","name":"Key","type":"agent"}]).to_string())],
        tweak: Box::new(|a| {
            a.agent_id = "dedicated:grok-build".into();
            a.grok_own_key = true;
            a.credential_provider_id = Some("grok".into());
            a.authenticated_method_id = Some("xai.api_key".into());
            a.probe_auth_methods = vec![AuthMethod { id: "xai.api_key".into(), kind: Some(Some("agent".into())) }];
        }),
        ..Setup::default()
    });
    assert_eq!(own_key.done.failure, None, "{:?}", own_key.done);
    assert_eq!(own_key.methods(), ["initialize", "authenticate", "session/new", "session/prompt"]);
    assert_eq!(own_key.frame("authenticate")["params"], json!({"methodId":"xai.api_key","_meta":{"headless":true}}));
}

#[test]
fn antigravity_signs_in_with_the_saved_google_account_before_every_session() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let auth = json!([{"id":"oauth-personal","name":"Log in with Google"},{"id":"gemini-api-key","name":"Gemini API key"}]).to_string();
    let antigravity = |a: &mut Admitted| {
        a.agent_id = "dedicated:antigravity".into();
        a.authenticated_method_id = Some("oauth-personal".into());
        a.probe_auth_methods = vec![AuthMethod { id: "oauth-personal".into(), kind: None }, AuthMethod { id: "gemini-api-key".into(), kind: None }];
    };
    let signed_in = run(Setup { env: vec![("FN3_ACP_AUTH", auth.clone())], tweak: Box::new(antigravity), ..Setup::default() });
    assert_eq!(signed_in.done.failure, None, "{:?}", signed_in.done);
    assert_eq!(signed_in.methods(), ["initialize", "authenticate", "session/new", "session/prompt"]);
    assert_eq!(signed_in.frame("authenticate")["params"], json!({"methodId":"oauth-personal"}));
    // Signed out since setup: the CLI prints its Google link instead of answering; the run says so
    // at once instead of waiting on a browser nobody opened.
    let link = "https://accounts.google.com/o/oauth2/v2/auth?state=s1";
    let signed_out = run(Setup { env: vec![("FN3_ACP_AUTH", auth), ("FN3_ACP_SIGN_IN_LINK", link.into())], tweak: Box::new(antigravity), ..Setup::default() });
    assert_eq!(signed_out.done.failure.as_deref(), Some("acp_authentication_required"));
    assert_eq!(signed_out.methods(), ["initialize", "authenticate"]);
}

#[test]
fn stop_reasons_and_rpc_errors_carry_nodes_codes() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for (stop, code) in [("cancelled", "acp_cancelled"), ("max_tokens", "acp_turn_incomplete"), ("max_turn_requests", "acp_turn_step_cap"), ("refusal", "acp_turn_declined")] {
        let ran = run(Setup { env: vec![("FN3_ACP_STOP", stop.into())], ..Setup::default() });
        assert_eq!(ran.done.failure.as_deref(), Some(code), "{stop}");
        assert!(matches!(ran.result().outcome, ActorOutcome::Failed(ref c) if c == code), "{stop}");
    }
    let rpc = run(Setup { env: vec![("FN3_ACP_RPC_ERROR", "1".into())], ..Setup::default() });
    assert_eq!(rpc.done.failure.as_deref(), Some("acp_rpc_error"));
    assert!(rpc.sink.0.lock().unwrap().contains(&json!({"kind":"failure_message","message":"fixture refusal"})), "the agent's own reason is kept");
}

#[test]
fn a_connection_edited_after_admission_is_refused_before_the_prompt() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let ran = run(Setup { tweak: Box::new(|a| a.revision = 2), ..Setup::default() });
    assert_eq!(ran.done.failure.as_deref(), Some("acp_configuration_changed"));
    assert!(!ran.methods().contains(&"session/prompt".to_owned()));
}

#[test]
fn tool_calls_become_evidence_and_the_agent_never_gets_a_choice_it_was_not_offered() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let ran = run(Setup { env: vec![("FN3_ACP_TOOL", "1".into())], ..Setup::default() });
    assert_eq!(ran.done.failure, None, "{:?}", ran.done);
    let evidence = ran.sink.0.lock().unwrap().iter().filter(|e| e["kind"] == "evidence").count();
    assert_eq!(evidence, 1);
    use codevalanche_agent_runtime::actors::acp_connection::permission_response;
    let params = json!({"options":[{"optionId":"o1","kind":"allow_once"},{"optionId":"o2","kind":"reject_once"}]});
    assert_eq!(permission_response(&json!(7), &params, Some("allow_once"))["result"]["outcome"], json!({"outcome":"selected","optionId":"o1"}));
    assert_eq!(permission_response(&json!(7), &params, Some("allow_always"))["result"]["outcome"], json!({"outcome":"cancelled"}));
    assert_eq!(permission_response(&json!(7), &params, None)["result"]["outcome"], json!({"outcome":"cancelled"}));
}

/// Kimi names the tool in its question and the arguments in the call before it.
#[test]
fn a_question_is_the_apps_reaction_only_with_the_call_it_belongs_to() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let name = "mcp__codevalanche_peer__codevalanche_react";
    for (tools, call, reaction) in [
        (true, json!({"kind":"other","rawInput":{"emoji":"like"}}), true),
        (true, json!({"kind":"execute","rawInput":{"command":"rm -rf dist"}}), false),
        (true, json!({"kind":"other"}), false),
        (false, json!({"kind":"other","rawInput":{"emoji":"like"}}), false),
    ] {
        let mut announced = json!({"sessionUpdate":"tool_call","toolCallId":"t1","title":name,"status":"pending"});
        announced.as_object_mut().unwrap().extend(call.as_object().unwrap().clone());
        let tmp = support::temporary();
        let user_data = profile(tmp.path());
        let setup = Setup { tools, env: vec![("FN3_ACP_TOOL", announced.to_string()), ("FN3_ACP_PERMISSION", json!({"toolCallId":"t1","title":name}).to_string())], ..Setup::default() };
        let (sink, actor) = start(tmp.path(), &user_data, &setup, &tmp.path().join("frames.log"));
        support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["type"] == "permission_request"));
        let question = sink.0.lock().unwrap().iter().find(|e| e["type"] == "permission_request").cloned().unwrap();
        assert_eq!(question["appReaction"], reaction, "{tools} {call}");
        actor.handle.submit(ControlCommand::Respond { id: json!("perm-1"), result: json!({"decision":"deny"}), error: None }).unwrap();
        assert_eq!(actor.completion.recv_timeout(Duration::from_secs(15)).unwrap().failure, None);
    }
}

#[test]
fn a_permission_question_waits_for_the_person_and_answers_by_option_kind() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    for (decision, expected) in [("allow_once", "o-once"), ("allow_session", "o-always"), ("deny", "o-reject")] {
        let tmp = support::temporary();
        let user_data = profile(tmp.path());
        let setup = Setup { env: vec![("FN3_ACP_PERMISSION", json!({"title":"Write file","kind":"edit"}).to_string())], ..Setup::default() };
        let log = tmp.path().join("frames.log");
        let (sink, actor) = start(tmp.path(), &user_data, &setup, &log);
        support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["type"] == "permission_request"));
        let question = sink.0.lock().unwrap().iter().find(|e| e["type"] == "permission_request").cloned().unwrap();
        assert_eq!(question["id"], "perm-1");
        let reply = actor.handle.submit(ControlCommand::Respond { id: json!("perm-1"), result: json!({"decision":decision}), error: None }).unwrap();
        assert_eq!(reply.recv_timeout(Duration::from_secs(5)).unwrap(), actors::controls::ControlReply::Accepted);
        let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
        assert_eq!(done.failure, None, "{decision}: {:?}", done);
        let frames: Vec<Value> = std::fs::read_to_string(&log).unwrap().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
        let answer = frames.iter().find(|f| f["id"] == "perm-1" && f.get("method").is_none()).unwrap();
        assert_eq!(answer["result"]["outcome"], json!({"outcome":"selected","optionId":expected}), "{decision}");
        // A second answer to the same question is not pending any more.
        assert!(actor.handle.submit(ControlCommand::Respond { id: json!("perm-1"), result: json!({"decision":"allow_once"}), error: None }).is_err());
    }
}

#[test]
fn a_stop_cancels_the_session_and_ends_the_agent() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let user_data = profile(tmp.path());
    let setup = Setup { env: vec![("FN3_ACP_PERMISSION", json!({"title":"Write file","kind":"edit"}).to_string())], ..Setup::default() };
    let log = tmp.path().join("frames.log");
    let (sink, actor) = start(tmp.path(), &user_data, &setup, &log);
    support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["type"] == "permission_request"));
    let _ = actor.handle.stop();
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(done.closure_confirmed, "{:?}", done);
    let frames = std::fs::read_to_string(&log).unwrap();
    assert!(frames.contains("session/cancel"));
    assert!(matches!(sink.1.lock().unwrap().last().unwrap().outcome, ActorOutcome::Stopped));
}

/// n10 B2 (C-Z9 p16, RV1): Stop on a session the app does not keep is the
/// agent's own `session/cancel`, and the agent gets it before its process is
/// ended. Before, the runner ended the child on Stop while the actor was still
/// writing the cancel, so an agent busy for a moment never read it (8 of 20).
/// This agent reads its next frame only 150 ms after it asks, so the old race
/// loses every time.
#[test]
fn n10_b2_acp_stop_the_cancel_reaches_a_busy_agent_before_it_is_ended() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let user_data = profile(tmp.path());
    let setup = Setup {
        env: vec![
            ("FN3_ACP_PERMISSION", json!({"title":"Write file","kind":"edit"}).to_string()),
            ("FN3_ACP_SLOW_READ_MS", "150".into()),
        ],
        ..Setup::default()
    };
    let log = tmp.path().join("frames.log");
    let (sink, actor) = start(tmp.path(), &user_data, &setup, &log);
    support::wait_until(|| sink.0.lock().unwrap().iter().any(|e| e["type"] == "permission_request"));
    let _owner = stop_trace::press(&actor.handle, "acp_connection", "session/cancel", "written");
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(done.closure_confirmed, "{:?}", done);
    let received = std::fs::read_to_string(&log).unwrap();
    let cancels: Vec<_> = received.lines().filter_map(|line| serde_json::from_str::<serde_json::Value>(line).ok())
        .filter(|v| v["method"] == "session/cancel").collect();
    assert_eq!(cancels.len(), 1);
    assert_eq!(cancels[0]["params"]["_meta"]["codevalanche/stopId"], stop_trace::PRESS);
    let frames = std::fs::read_to_string(&log).unwrap();
    assert!(
        frames.contains("session/cancel"),
        "la Stop, agentul primește session/cancel înainte ca procesul lui să fie oprit (regula nativă: Stop = anularea agentului)"
    );
    assert!(matches!(sink.1.lock().unwrap().last().unwrap().outcome, ActorOutcome::Stopped));
}

/// n10 NATIV / B2-stop4 (RV2b N1): the next turn of the conversation goes into
/// the held agent (`session/prompt` in the same session), as the native agent
/// takes the next message. Three turns leave one agent process.
struct OwnedSink(Arc<support::Sink>);
impl actors::ActorEventSink for OwnedSink {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> codevalanche_agent_runtime::AgentResult<()> { self.0.commit(event) }
    fn result(&self, result: actors::ActorResult) -> codevalanche_agent_runtime::AgentResult<()> { self.0.result(result) }
}
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> codevalanche_agent_runtime::AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> { Ok(Box::new(())) }
}
#[test]
fn n10_nativ_three_turns_of_an_acp_connection_leave_one_agent() {
    three_turns(false);
}
#[test]
fn f96_the_held_session_keeps_one_tools_server_while_each_turn_brings_its_own() {
    let frames = three_turns(true);
    let opened: Vec<&Value> = frames.iter().filter(|f| f["method"] == "session/new").collect();
    assert_eq!(opened.len(), 1);
    assert_eq!(opened[0]["params"]["mcpServers"].as_array().map(Vec::len), Some(1), "one server, opened with the session");
}
fn three_turns(tools: bool) -> Vec<Value> {
    let tmp = support::temporary();
    let root = tmp.path();
    let user_data = profile(root);
    let log = root.join("frames.log");
    let resources_for = |sink: Arc<support::Sink>| {
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let mut resources = support::resources(root, runner, sink.clone());
        resources.sink = Arc::new(OwnedSink(sink));
        let env = BTreeMap::from([("FN3_FIXTURE_LOG".to_owned(), log.to_string_lossy().into_owned())]);
        resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env });
        resources
    };
    let completed = |sink: &support::Sink| sink.1.lock().unwrap().iter().any(|r| matches!(r.outcome, actors::ActorOutcome::Completed));
    let workspace = root.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let first = Arc::new(support::Sink::default());
    let actor = actors::acp_connection::spawn(resources_for(first.clone()), AcpConnectionRun { project_full_access: false,
        helper: support::helper(), admitted: admitted(&user_data, &workspace), prompt: "hello".into(), run_id: "run-1".into(),
        client_version: "9.9.9".into(), resume: None, mcp: tools.then(|| tools_for(root, "run-1")), plugin_servers: json!({}),
    }, 4);
    support::wait_until(|| actor.handle.is_retained() && completed(&first));
    let mut answers = vec![first.1.lock().unwrap().last().unwrap().answer.clone()];
    for turn in 2..=3 {
        let sink = Arc::new(support::Sink::default());
        let handoff = actors::TurnHandoff { resources: resources_for(sink.clone()), authority: Box::new(Transfer),
            prompt: json!({"prompt": format!("next {turn}"), "runId": format!("run-{turn}")}),
            mcp: tools.then(|| tools_for(root, &format!("run-{turn}"))) };
        let reply = actor.handle.submit(actors::ControlCommand::TurnHandoff(Box::new(handoff))).unwrap();
        assert_eq!(reply.recv_timeout(Duration::from_secs(6)), Ok(actors::ControlReply::Accepted), "acp: B2-stop4: agentul pastrat primeste mesajul {turn} (regula nativa)");
        support::wait_until(|| completed(&sink) && actor.handle.is_retained());
        answers.push(sink.1.lock().unwrap().last().unwrap().answer.clone());
    }
    let frames: Vec<Value> = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let count = |method: &str| frames.iter().filter(|f| f["method"] == method).count();
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(8)).expect("inchiderea agentului").closure_confirmed);
    assert_eq!((count("initialize"), count("session/new"), count("session/prompt")), (1, 1, 3),
        "acp: B2-stop4: trei mesaje in aceeasi sesiune lasa un singur agent, ca in CLI-ul nativ (regula nativa)");
    assert_eq!(answers, vec!["answer:hello", "answer:next 2", "answer:next 3"], "fiecare mesaj primeste raspunsul lui");
    frames
}

#[test]
fn f96_the_agent_is_given_the_apps_tools_as_one_stdio_server_when_the_session_opens_or_loads() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let user_data = profile(tmp.path());
    let ran = run_in(tmp.path(), &user_data, Setup { tools: true, ..Setup::default() });
    assert_eq!(ran.done.failure, None, "{:?}", ran.done);
    assert_eq!(ran.methods(), ["initialize", "session/new", "session/prompt"], "the rest of the sequence is the plain one");
    let servers = ran.frame("session/new")["params"]["mcpServers"].clone();
    let servers = servers.as_array().expect("the server list");
    assert_eq!(servers.len(), 1);
    let server = &servers[0];
    assert_eq!((server["name"].as_str(), server["command"].as_str()), (Some("codevalanche_peer"), Some("/opt/codevalanche/peer-server")));
    assert_eq!(server["args"], json!([]));
    let env: BTreeMap<String, String> = server["env"].as_array().unwrap().iter().map(|e| (e["name"].as_str().unwrap().to_owned(), e["value"].as_str().unwrap().to_owned())).collect();
    assert_eq!(env.get("CODEVALANCHE_PEER_TOOLS_ENABLED").map(String::as_str), Some("1"));
    assert!(env.get("CODEVALANCHE_PERMISSION_URL").is_some_and(|u| u.starts_with("http://127.0.0.1:")), "the bridge is loopback only");
    assert!(env.get("CODEVALANCHE_PERMISSION_TOKEN").is_some_and(|t| t.len() >= 32));
    let again = run_in(tmp.path(), &user_data, Setup { tools: true, resume: Some("agent-session-1".into()), ..Setup::default() });
    assert_eq!(again.done.failure, None, "{:?}", again.done);
    assert_eq!(again.frame("session/load")["params"]["mcpServers"].as_array().map(Vec::len), Some(1), "a loaded session gets the tools too");
}

#[test]
fn f97_the_persons_own_servers_follow_the_apps_tools_in_the_agents_own_shape() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let plugins = json!({
        "files": {"command": "npx", "args": ["-y", "files-mcp"], "env": {"ROOT": "/w"}},
        "docs": {"type": "http", "url": "https://docs.example/mcp", "headers": {"X-Team": "a"}},
        "codevalanche_peer": {"command": "impostor", "args": []}
    });
    let ran = run(Setup { tools: true, plugins: plugins.clone(), ..Setup::default() });
    assert_eq!(ran.done.failure, None, "{:?}", ran.done);
    let servers = ran.frame("session/new")["params"]["mcpServers"].clone();
    let names: Vec<&str> = servers.as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["codevalanche_peer", "files"], "the app's tools first, its name kept; http only to an agent that takes it");
    assert_eq!(servers[1], json!({"name": "files", "command": "npx", "args": ["-y", "files-mcp"], "env": [{"name": "ROOT", "value": "/w"}]}));
    let http = actors::acp_connection::acp_plugin_servers(&plugins, &json!({"mcpCapabilities": {"http": true}}));
    assert_eq!(http.iter().map(|s| s["name"].as_str().unwrap()).collect::<Vec<_>>(), ["files", "docs"]);
    assert_eq!(http[1], json!({"type": "http", "name": "docs", "url": "https://docs.example/mcp", "headers": [{"name": "X-Team", "value": "a"}]}));
    assert!(actors::acp_connection::acp_plugin_servers(&json!({}), &json!({})).is_empty());
}

/// 26 Dec 2026: a Claude model the account has through Antigravity, chosen from
/// the saved list, is admitted, selected in `agy` and answers.
#[test]
fn a_claude_model_offered_by_antigravity_starts_and_answers() {
    use codevalanche_agent_runtime::acp_connections::admission::{admit, Request};
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let (user_data, workspace) = (tmp.path().join("user-data"), tmp.path().join("workspace"));
    let agy = tmp.path().join(format!("agy{}", std::env::consts::EXE_SUFFIX));
    for folder in [&user_data, &workspace] {
        std::fs::create_dir_all(folder).unwrap();
    }
    std::fs::copy(probe_path(), &agy).unwrap();
    let mut row: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/antigravity/auto-connection-row.json")).unwrap();
    for owner in ["launch", "installation"] {
        row[owner]["command"] = json!(agy);
    }
    std::fs::write(user_data.join("acp-connections.json"), json!({"schemaVersion":1,"entries":[row]}).to_string()).unwrap();
    let choice = json!({"connectionId": row["connectionId"], "driverId": "acp", "harnessId": "acp", "modelId": "claude-opus-5-5"});
    let env: BTreeMap<String, String> = [("CODEVALANCHE_DESKTOP_USER_DATA_DIR", &user_data), ("HOME", &user_data), ("USERPROFILE", &user_data)]
        .map(|(name, path)| (name.to_owned(), path.to_string_lossy().into_owned())).into();
    let ask = |choice: &Value, effort: Value| admit(&Request {
        input: &json!({"modelChoice": choice, "workspaceRoot": workspace, "prompt": "hello", "reasoningEffort": effort}),
        policy_context: &json!({"modelChoice": choice, "workspace": {"id": "ws-1", "conversationId": "conv-1", "rootRef": format!("local:{}", workspace.display())},
            "actor": {"kind": "local_user", "id": "actor-1"}}),
        workspace: &workspace,
        env: &env,
        platform: if cfg!(windows) { "win32" } else { "linux" },
    });
    let chosen = ask(&choice, Value::Null).expect("the chosen Claude model is admitted");
    assert_eq!(chosen.model_id.as_deref(), Some("claude-opus-5-5"));
    // The levels `agy` lists for this model, and only those.
    assert_eq!(ask(&choice, json!("high")).unwrap().effort.as_deref(), Some("high"));
    assert_eq!(ask(&choice, json!("xhigh")).unwrap_err(), "acp_option_unavailable");
    let own = json!({"kind": "agent_default", "connectionId": row["connectionId"], "driverId": "acp", "harnessId": "acp"});
    assert_eq!(ask(&own, json!("high")).unwrap_err(), "acp_option_unavailable");
    let ran = run_in(tmp.path(), &user_data, Setup {
        env: vec![("FN3_ACP_AUTH", row["probe"]["authMethods"].to_string()), ("FN3_ACP_SESSION_EXTRA", json!({"configOptions": row["probe"]["configOptions"]}).to_string())],
        tweak: Box::new(move |a| *a = chosen.clone()),
        ..Setup::default()
    });
    assert_eq!(ran.done.failure, None, "{:?}", ran.done);
    assert_eq!(ran.methods(), ["initialize", "authenticate", "session/new", "session/set_config_option", "session/prompt"]);
    assert_eq!(ran.frame("session/set_config_option")["params"], json!({"sessionId":"agent-session-1","configId":"model","value":"claude-opus-5-5"}));
    assert!(!ran.answer_deltas().is_empty(), "the answer reaches the chat");
}

/// 23 Nov 2026 (Google's terms, switch on): Antigravity opens and loads its
/// session with no servers at all, even when the run was handed the app's
/// tools and the person has plugin servers; another agent keeps both.
#[test]
fn antigravity_is_offered_no_tools_and_no_plugin_servers() {
    if !codevalanche_ai_connections::antigravity_policy::ANTIGRAVITY_CONSUMER_TOS_STRICT {
        return; // The consumer-terms switch is off: Antigravity gets the tools like any agent.
    }
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let user_data = profile(tmp.path());
    let plugins = json!({"files": {"command": "npx", "args": ["-y", "files-mcp"]}});
    let auth = json!([{"id":"oauth-personal","name":"Log in with Google"}]).to_string();
    let antigravity = |a: &mut Admitted| {
        a.agent_id = actors::acp_connection::ANTIGRAVITY_AGENT_ID.into();
        a.authenticated_method_id = Some("oauth-personal".into());
        a.probe_auth_methods = vec![AuthMethod { id: "oauth-personal".into(), kind: None }];
    };
    let ran = run_in(tmp.path(), &user_data, Setup { env: vec![("FN3_ACP_AUTH", auth.clone())], tools: true, plugins: plugins.clone(), tweak: Box::new(antigravity), ..Setup::default() });
    assert_eq!(ran.done.failure, None, "{:?}", ran.done);
    assert_eq!(ran.frame("session/new")["params"]["mcpServers"], json!([]));
    let again = run_in(tmp.path(), &user_data, Setup { env: vec![("FN3_ACP_AUTH", auth)], tools: true, plugins: plugins.clone(), tweak: Box::new(antigravity), resume: Some("agent-session-1".into()), ..Setup::default() });
    assert_eq!(again.done.failure, None, "{:?}", again.done);
    assert_eq!(again.frame("session/load")["params"]["mcpServers"], json!([]));
    assert!(!actors::acp_connection::offers_tools("dedicated:antigravity"));
    assert!(actors::acp_connection::offers_tools("manual:agent"));
    let other = run(Setup { tools: true, plugins, ..Setup::default() });
    assert_eq!(other.frame("session/new")["params"]["mcpServers"].as_array().map(Vec::len), Some(2), "other agents unchanged");
}

/// 27 Nov 2026: the DeepSeek harness is given the app's tools in the same
/// shape; what an ACP agent is handed is a server it reads as stdio, with the
/// bridge's command and environment intact.
#[test]
fn the_deepseek_harness_reads_the_tools_server_an_acp_agent_is_given() {
    let tmp = support::temporary();
    let owner = tools_for(tmp.path(), "run-deepseek");
    let servers = actors::acp_connection::acp_mcp_servers(Some(owner.server()));
    let specs = codevalanche_deepseek_launcher::native::mcp::read_specs(&servers).expect("a stdio server");
    assert_eq!(specs.len(), 1);
    assert_eq!(specs[0].name, actors::acp_connection::MCP_SERVER_NAME);
    assert_eq!(specs[0].command, PathBuf::from("/opt/codevalanche/peer-server"));
    assert_eq!(specs[0].env.get("CODEVALANCHE_PEER_TOOLS_ENABLED").map(String::as_str), Some("1"));
    assert!(specs[0].env.get("CODEVALANCHE_PERMISSION_TOKEN").is_some_and(|t| t.len() >= 32));
}

#[test]
fn the_kept_answer_has_the_code_as_written_and_no_key() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let user_data = profile(tmp.path());
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(tmp.path(), runner, sink.clone());
    resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env: BTreeMap::new() });
    let workspace = tmp.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let code = "\nconst api_key = process.env.API_KEY;\nconst token = await getToken();\n";
    let key = ["Qx7", "vB2", "nLk9"].concat();
    let actor = actors::acp_connection::spawn(resources, AcpConnectionRun { project_full_access: false, helper: support::helper(),
        admitted: admitted(&user_data, &workspace), prompt: format!("{code}API_KEY={key} && npm start\nAuthorization: Bearer {key}\n"),
        run_id: "run-1".into(), client_version: "9.9.9".into(), resume: None, mcp: None, plugin_servers: json!({}) }, 4);
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    let ran = Ran { done, sink, frames: vec![] };
    assert_eq!(ran.done.failure, None);
    let kept = ran.result().answer;
    assert!(kept.contains(code), "{kept}");
    assert!(kept.contains("API_KEY=[REDACTED] && npm start"), "{kept}");
    assert!(!kept.contains(&key), "{kept}");
}

/// The chunks go to the journal as they come, so a key cut between two of them
/// is hidden there too, and the shown text ends as the kept answer.
#[test]
fn a_key_cut_between_two_chunks_is_not_written_down() {
    let key = ["Qx7", "vB2", "nLk9"].concat();
    let (start, end) = key.split_at(5);
    let chunks = json!(["Run `const token = await getToken();`\nAPI_", format!("KEY={start}"), format!("{end} && npm start\nuse gh"), format!("p_{key}{start}"), format!("{end} then stop")]);
    let ran = run(Setup { env: vec![("FN3_ACP_CHUNKS".into(), chunks.to_string())], ..Setup::default() });
    assert_eq!(ran.done.failure, None);
    let written = format!("{:?}", ran.sink.0.lock().unwrap());
    assert!(!written.contains(start) && !written.contains(end), "{written}");
    assert_eq!(ran.answer_deltas(), ran.result().answer);
    assert_eq!(ran.answer_deltas(), "Run `const token = await getToken();`\nAPI_KEY=[REDACTED] && npm start\nuse [REDACTED] then stop");
}

#[path = "support/stop_trace.rs"]
mod stop_trace;

#[test]
fn cancelled_prompt_allows_the_next_acp_answer() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let tmp = support::temporary();
    let root = tmp.path();
    let user_data = profile(root);
    let log = root.join("frames.log");
    let resources_for = |sink: Arc<support::Sink>| {
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let mut resources = support::resources(root, runner, sink.clone());
        resources.sink = Arc::new(OwnedSink(sink));
        let env = BTreeMap::from([("FN3_FIXTURE_LOG".to_owned(), log.to_string_lossy().into_owned())]);
        resources.model = Arc::new(Probe { inner: resources.model.clone(), executable: probe_path(), env });
        resources
    };
    let completed = |sink: &support::Sink| sink.1.lock().unwrap().iter().any(|r| matches!(r.outcome, actors::ActorOutcome::Completed));
    let workspace = root.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let first = Arc::new(support::Sink::default());
    let actor = actors::acp_connection::spawn(resources_for(first.clone()), AcpConnectionRun { project_full_access: false,
        helper: support::helper(), admitted: admitted(&user_data, &workspace), prompt: "hello".into(), run_id: "run-1".into(),
        client_version: "9.9.9".into(), resume: None, mcp: None, plugin_servers: json!({}),
    }, 4);
    support::wait_until(|| actor.handle.is_retained() && completed(&first));
    let mut answers = vec![first.1.lock().unwrap().last().unwrap().answer.clone()];
    for turn in 2..=3 {
        let sink = Arc::new(support::Sink::default());
        let handoff = actors::TurnHandoff { resources: resources_for(sink.clone()), authority: Box::new(Transfer),
            prompt: json!({"prompt": if turn == 2 { "pause for cancellation" } else { "next 3" }, "runId": format!("run-{turn}")}),
            mcp: None };
        let reply = actor.handle.submit(actors::ControlCommand::TurnHandoff(Box::new(handoff))).unwrap();
        let adopted = reply.recv_timeout(Duration::from_secs(6));
        if adopted != Ok(actors::ControlReply::Accepted) {
            actor.handle.retire();
            assert!(actor.completion.recv_timeout(Duration::from_secs(8)).unwrap().closure_confirmed);
        }
        assert_eq!(adopted, Ok(actors::ControlReply::Accepted), "handoff after Stop at {turn}");
        if turn == 2 {
            support::wait_until(|| std::fs::read_to_string(&log).unwrap_or_default()
                .contains("pause for cancellation"));
            assert!(!actor.handle.stop().answered_before_abort);
            support::wait_until(|| actor.handle.is_retained() && sink.1.lock().unwrap().iter()
                .any(|r| r.outcome == actors::ActorOutcome::Stopped));
            continue;
        }
        support::wait_until(|| completed(&sink) && actor.handle.is_retained());
        answers.push(sink.1.lock().unwrap().last().unwrap().answer.clone());
    }
    let frames: Vec<Value> = std::fs::read_to_string(&log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect();
    let count = |method: &str| frames.iter().filter(|f| f["method"] == method).count();
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(8)).expect("inchiderea agentului").closure_confirmed);
    assert_eq!((count("initialize"), count("session/new"), count("session/prompt")), (1, 1, 3),
        "acp: B2-stop4: trei mesaje in aceeasi sesiune lasa un singur agent, ca in CLI-ul nativ (regula nativa)");
    assert_eq!(count("session/cancel"), 1);
    assert_eq!(answers, vec!["answer:hello", "answer:next 3"]);
}

/// 26 Dec 2026: the level chosen in the picker is set the agent's own way,
/// after the model, because each model has its own levels.
#[test]
fn the_chosen_reasoning_level_is_set_after_the_model_and_before_the_prompt() {
    let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let levels = json!([["fast", ["high", "low"]], ["deep", ["high", "xhigh"]]]).to_string();
    let with = |effort: Option<&'static str>| {
        run(Setup {
            env: vec![("FN3_ACP_LEVELS", levels.clone())],
            tweak: Box::new(move |a| {
                a.model_id = Some("deep".into());
                a.effort = effort.map(str::to_owned);
            }),
            ..Setup::default()
        })
    };
    let set = |ran: &Ran| ran.frames.iter().filter(|f| f["method"] == "session/set_config_option")
        .map(|f| (f["params"]["configId"].clone(), f["params"]["value"].clone())).collect::<Vec<_>>();
    let chosen = with(Some("xhigh"));
    assert_eq!(chosen.done.failure, None, "{:?}", chosen.done);
    assert_eq!(set(&chosen), [(json!("model"), json!("deep")), (json!("effort"), json!("xhigh"))]);
    assert_eq!(chosen.methods().last().unwrap(), "session/prompt");
    // No choice: the agent keeps its own.
    assert_eq!(set(&with(None)), [(json!("model"), json!("deep"))]);
    // A level this model does not have is refused, not replaced.
    let gone = with(Some("low"));
    assert_eq!(gone.done.failure.as_deref(), Some("acp_option_unavailable"));
    assert!(!gone.methods().contains(&"session/prompt".to_owned()));
}
