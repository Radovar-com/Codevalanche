//! Synthetic per-harness transports; no account, profile or network service outside loopback.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, ActorEventSink, ActorOutcome, ActorResult},
    ports::{LaunchMaterial, ModelFacts, ModelReservation},
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
struct OwnedSink(Arc<support::Sink>);
impl ActorEventSink for OwnedSink {
    fn retain_idle_process(&self) -> bool {
        true
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        self.0.commit(event)
    }
    fn result(&self, result: ActorResult) -> AgentResult<()> {
        self.0.result(result)
    }
}
struct Program {
    inner: Arc<dyn ModelReservation>,
    executable: PathBuf,
    env: BTreeMap<String, String>,
}
impl ModelReservation for Program {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.inner.assert_current()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let mut value = self.inner.launch_material(args)?;
        value.executable = self.executable.clone();
        value.environment.extend(self.env.clone());
        Ok(value)
    }
}
fn scope(root: &Path) -> codevalanche_agent_runtime::acp_connections::admission::SessionScope {
    codevalanche_agent_runtime::acp_connections::admission::SessionScope {
        workspace_id: "fixture-workspace".into(),
        conversation_id: "fixture-conversation".into(),
        workspace_root: root.into(),
        connection_id: "fixture-connection".into(),
        actor_kind: "local_user".into(),
        actor_id: "fixture-user".into(),
        account_id: None,
    }
}
fn retained_then_stop_then_close(actor: actors::RunningActor, sink: &support::Sink, provider: &str) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !actor.handle.is_retained() {
        if let Ok(done) = actor.completion.try_recv() {
            panic!("{provider}: closed before retaining: {:?}", done);
        }
        assert!(
            Instant::now() < deadline,
            "{provider}: did not retain after its native result"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(actor.handle.is_alive());
    assert!(actor.completion.try_recv().is_err());
    assert!(sink
        .1
        .lock()
        .unwrap()
        .iter()
        .any(|r| matches!(r.outcome, ActorOutcome::Completed)));
    // n10 NATIV / B2-stop2: after the answer, Stop ends nothing the agent
    // started (as in the CLI); only closing the agent does.
    actor.handle.stop();
    assert!(
        actor.completion.recv_timeout(Duration::from_secs(1)).is_err(),
        "{provider}: dupa raspuns, Stop nu inchide procesul agentului (regula nativa, regula fara oprire)"
    );
    assert!(actor.handle.is_retained(), "{provider}: dupa Stop procesul ramane pastrat (regula nativa)");
    actor.handle.retire();
    let done = actor
        .completion
        .recv_timeout(Duration::from_secs(8))
        .expect("inchiderea agentului inchide tot ce a pornit");
    assert!(done.closure_confirmed, "{provider}: no closure proof");
    assert!(
        done.answered_at_stop,
        "{provider}: native answer must survive Stop and closing"
    );
}
#[test]
fn pi_muse_opencode_keep_their_process_after_answer_and_stop_until_closed() {
    for provider in ["pi", "muse", "opencode"] {
        let (_temp, actor, sink) = start(provider, false);
        retained_then_stop_then_close(actor, &sink, provider);
    }
}

fn http(address: &str) -> bool {
    use std::io::{Read, Write};
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address.parse().unwrap(), Duration::from_millis(200)) else { return false };
    stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    if stream.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n").is_err() { return false }
    let mut response = String::new();
    stream.read_to_string(&mut response).is_ok() && response.ends_with("alive")
}

/// n10 NATIV / B2-stop3 (native rule, no-kill rule): Stop during a Pi or
/// Muse turn is the CLI's own abort / cancel. The turn ends as stopped; the
/// CLI and the server the turn started stay until the agent is closed.
#[test]
fn n10_nativ_pi_and_muse_stop_mid_turn_is_their_abort_and_keeps_the_server() {
    for provider in ["pi", "muse"] {
        let (temp, actor, sink) = start(provider, true);
        let file = temp.path().join("http-address");
        support::wait_until(|| std::fs::read_to_string(&file).is_ok_and(|a| a.parse::<std::net::SocketAddr>().is_ok()));
        let address = std::fs::read_to_string(&file).unwrap();
        support::wait_until(|| http(&address));
        let pressed = Instant::now();
        assert!(!actor.handle.stop().answered_before_abort);
        while pressed.elapsed() < Duration::from_secs(3) {
            assert!(http(&address), "{provider}: dupa Stop, serverul pornit de agent trebuie sa ruleze in continuare (regula nativa, regula fara oprire)");
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "{provider}: dupa Stop, CLI-ul ramane pana la inchiderea agentului (regula nativa)");
        assert!(actor.handle.is_retained(), "{provider}: dupa Stop, CLI-ul este pastrat (regula nativa)");
        assert!(sink.1.lock().unwrap().iter().any(|r| r.outcome == ActorOutcome::Stopped), "{provider}: dupa Stop, tura se incheie ca oprita (regula nativa)");
        assert!(sink.0.lock().unwrap().iter().filter(|e| e["kind"] == "actor_parked").all(|e| e["answerComplete"] == false), "{provider}: o tura oprita nu este un raspuns complet");
        let frames = std::fs::read_to_string(temp.path().join("frames.log")).unwrap();
        assert!(frames.contains(if provider == "pi" { "\"abort\"" } else { "turn/cancel" }), "{provider}: Stop este abort-ul CLI-ului: {frames}");
        actor.handle.retire();
        let done = actor.completion.recv_timeout(Duration::from_secs(10)).expect("inchiderea agentului inchide tot");
        assert!(done.closure_confirmed, "{provider}: {done:?}");
        support::wait_until(|| !http(&address));
    }
}

fn start(provider: &str, mid_turn: bool) -> (tempfile::TempDir, actors::RunningActor, Arc<support::Sink>) {
    start_with(provider, mid_turn, false)
}
/// `serving`: the turn starts a server before it answers.
fn start_with(provider: &str, mid_turn: bool, serving: bool) -> (tempfile::TempDir, actors::RunningActor, Arc<support::Sink>) {
    start_with_abort_reply(provider, mid_turn, serving, true)
}
fn start_with_abort_reply(provider: &str, mid_turn: bool, serving: bool, abort_ok: bool) -> (tempfile::TempDir, actors::RunningActor, Arc<support::Sink>) {
    start_scripted(provider, mid_turn, serving, abort_ok, |_| {})
}

fn start_scripted(
    provider: &str, mid_turn: bool, serving: bool, abort_ok: bool, configure: impl FnOnce(&mut Value),
) -> (tempfile::TempDir, actors::RunningActor, Arc<support::Sink>) {
    {
        let temp = support::temporary();
        let root = temp.path();
        let home = root.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let user_data = root.join("user-data");
        let session_home = root.join("session");
        let sink = Arc::new(support::Sink::default());
        let script_path = root.join("script.json");
        let script = match provider {
            "pi" => {
                json!({"runId":"fixture-run","connectionId":"fixture-connection","state":{"sessionId":"sess-pi-1","isStreaming":false,"isCompacting":false,"pendingMessageCount":0,"model":{"provider":"openai","id":"m1"},"sessionFile":home.join("pi/sessions/s1.jsonl")},"models":[{"provider":"openai","id":"m1"}],"steps":[{"emit":{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"fixture answer"}}},{"emit":{"type":"message_end","message":{"role":"assistant","stopReason":"stop","content":[{"type":"text","text":"fixture answer"}]}}},{"emit":{"type":"agent_settled","aborted":false}}]})
            }
            "muse" => {
                json!({"handshake":{"schema":{"version":1,"fingerprint":codevalanche_agent_runtime::muse::client::FINGERPRINT},"experimentalApi":false,"grantedCapabilities":[],"serverInfo":{"version":"1.4.11"},"sessionDurability":"durable","sandboxAvailability":"available","museHome":home.join("muse")},"session":{"sessionId":"sess-muse-1","status":"idle","activeTurnId":null,"providerId":"meta","modelId":"m1"},"models":[{"providerId":"meta","modelId":"m1"}],"steps":[{"emit":{"jsonrpc":"2.0","method":"item/started","params":{"sessionId":"sess-muse-1","item":{"itemId":"m1","turnId":"turn-1","kind":"agentMessage","revision":1,"status":"inProgress","text":""}}}},{"emit":{"jsonrpc":"2.0","method":"item/completed","params":{"sessionId":"sess-muse-1","item":{"itemId":"m1","turnId":"turn-1","kind":"agentMessage","revision":2,"status":"completed","text":"fixture answer"}}}},{"emit":{"jsonrpc":"2.0","method":"turn/completed","params":{"sessionId":"sess-muse-1","turnId":"turn-1","terminal":"completed"}}}]})
            }
            _ => {
                json!({"version":"1.19.3","provider":"openai","connected":["openai"],"directory":root,"steps":[{"emit":{"type":"message.updated","properties":{"sessionID":"ses_fake1","info":{"id":"msg_a1","sessionID":"ses_fake1","role":"assistant","parentID":"$MSG","providerID":"openai","modelID":"m1","time":{}}}}},{"emit":{"type":"message.part.updated","properties":{"sessionID":"ses_fake1","part":{"id":"prt_1","sessionID":"ses_fake1","messageID":"msg_a1","type":"text","text":"fixture answer"}}}},{"emit":{"type":"message.updated","properties":{"sessionID":"ses_fake1","info":{"id":"msg_a1","sessionID":"ses_fake1","role":"assistant","parentID":"$MSG","providerID":"openai","modelID":"m1","time":{"completed":5},"finish":"stop"}}}}]})
            }
        };
        let mut script = script;
        if mid_turn {
            if provider == "opencode" { script["abortOk"] = json!(abort_ok); }
            // The turn says part of its answer, starts a server and keeps working.
            script["steps"] = match provider {
                "opencode" => json!([script["steps"][0], {"stop":true}, {"await":1}]),
                "pi" => json!([{"emit":{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"partial"}}},{"server":true},{"delay":120000}]),
                _ => json!([{"emit":{"jsonrpc":"2.0","method":"item/started","params":{"sessionId":"sess-muse-1","item":{"itemId":"m1","turnId":"turn-1","kind":"agentMessage","revision":1,"status":"inProgress","text":""}}}},{"server":true},{"delay":120000}]),
            };
            match provider {
                "pi" => script["onAbort"] = json!([{"emit":{"type":"message_end","message":{"role":"assistant","stopReason":"aborted","content":[{"type":"text","text":"partial"}]}}},{"emit":{"type":"agent_settled","aborted":true}}]),
                _ => script["onCancel"] = json!([{"emit":{"jsonrpc":"2.0","method":"turn/completed","params":{"sessionId":"sess-muse-1","turnId":"turn-1","terminal":"cancelled"}}}]),
            }
        }
        if serving {
            script["steps"].as_array_mut().unwrap().insert(0, json!({"server":true}));
        }
        configure(&mut script);
        std::fs::write(&script_path, script.to_string()).unwrap();
        let resources = resources_for(root, provider, sink.clone());
        let executable = probe(provider);
        let actor = match provider {
            "pi" => actors::pi::spawn(
                resources,
                actors::pi::PiRun {
                    helper: support::helper(),
                    run_id: "fixture-run".into(),
                    prompt: "fixture".into(),
                    request_timeout: Duration::from_secs(5), reactions: None,
                    admitted: codevalanche_agent_runtime::pi::admission::Admitted {
                        run_id: "fixture-run".into(),
                        connection_id: "fixture-connection".into(),
                        revision: 1,
                        user_data,
                        home: home.clone(),
                        command: executable,
                        args: vec![],
                        held: vec![],
                        environment: BTreeMap::new(),
                        cwd: root.into(),
                        native_provider_id: "openai".into(),
                        model_id: None,
                        secrets: vec![],
                        session: scope(root),
                        stored_session: None,
                        session_binding: "fixture-binding".into(),
                        session_home,
                    },
                },
                8,
            ),
            "muse" => actors::muse::spawn(
                resources,
                actors::muse::MuseRun { project_full_access: false,
                    helper: support::helper(),
                    run_id: "fixture-run".into(),
                    prompt: "fixture".into(),
                    request_timeout: Duration::from_secs(5),
                    admitted: codevalanche_agent_runtime::muse::admission::Admitted {
                        run_id: "fixture-run".into(),
                        connection_id: "fixture-connection".into(),
                        revision: 1,
                        user_data,
                        home: home.clone(),
                        command: executable,
                        args: vec![],
                        environment: BTreeMap::new(),
                        cwd: root.into(),
                        model: None,
                        secrets: vec![],
                        session: scope(root),
                        stored_session: None,
                        session_binding: "fixture-binding".into(),
                        session_home,
                    },
                },
                8,
            ),
            _ => actors::opencode::spawn(
                resources,
                actors::opencode::OpenCodeRun { reactions: None,
                    helper: support::helper(),
                    run_id: "fixture-run".into(),
                    prompt: "fixture".into(),
                    can_ask: true,
                    admitted: codevalanche_agent_runtime::opencode::admission::Admitted {
                        run_id: "fixture-run".into(),
                        connection_id: "fixture-connection".into(),
                        revision: 1,
                        user_data,
                        home: home.clone(),
                        command: executable,
                        args: vec![],
                        environment: BTreeMap::new(),
                        cwd: root.into(),
                        native_provider_id: "openai".into(),
                        installation_version: "1.19.3".into(),
                        server_password: "0".repeat(64),
                        model_id: None,
                        effort: None,
                        secrets: vec![],
                        session: scope(root),
                        stored_session: None,
                        session_binding: "fixture-binding".into(),
                        session_home,
                    },
                },
                8,
            ),
        };
        (temp, actor, sink)
    }
}

#[test]
fn startup_refusals_and_truncated_turns_preserve_the_native_failure_without_an_answer() {
    for (provider, path, value, code) in [
        ("pi", "/state/model/provider", json!("other"), "pi_model_binding_changed"),
        ("muse", "/handshake/schema/version", json!(2), "msp_schema_mismatch"),
        ("opencode", "/version", json!("1.19.2"), "opencode_version_changed"),
        ("pi", "/steps/1/emit/message/stopReason", json!("length"), "pi_turn_incomplete"),
        ("muse", "/steps/1/emit/params/item", json!({
            "itemId":"m1", "turnId":"turn-1", "kind":"agentMessage", "revision":2,
            "status":"completed", "text":"partial", "cutOff":true
        }), "muse_turn_incomplete"),
        ("opencode", "/steps/2/emit/properties/info/finish", json!("length"), "opencode_turn_incomplete"),
    ] {
        let (_temp, actor, sink) = start_scripted(provider, false, false, true, |script| {
            *script.pointer_mut(path).expect("recorded frame") = value;
        });
        let done = actor.completion.recv_timeout(Duration::from_secs(15)).expect(code);
        assert!(done.closure_confirmed, "{code}: {done:?}");
        assert_eq!(done.failure.as_deref(), Some(code));
        let results = sink.1.lock().unwrap();
        assert_eq!(results.len(), 1, "{code}");
        assert!(results[0].outcome == ActorOutcome::Failed(code.into()), "{code}");
        assert!(results[0].answer.is_empty(), "{code}");
    }
}

fn probe(provider: &str) -> PathBuf {
    support::fixture().with_file_name(format!("fn3_{provider}_probe{}", std::env::consts::EXE_SUFFIX))
}
/// One run's resources over the provider's probe and the script in `root`;
/// every CLI start is one line of `root/launches.txt`.
fn resources_for(root: &Path, provider: &str, sink: Arc<support::Sink>) -> actors::ActorResources {
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let mut resources = support::resources(root, runner, sink.clone());
    resources.sink = Arc::new(OwnedSink(sink));
    let mut env = BTreeMap::from([
        (format!("FN3_{}_SCRIPT", provider.to_uppercase()), root.join("script.json").to_string_lossy().into_owned()),
        ("FN3_FIXTURE_LOG".into(), root.join("frames.log").to_string_lossy().into_owned()),
        ("FN3_FIXTURE_HTTP_ADDRESS".into(), root.join("http-address").to_string_lossy().into_owned()),
        ("FN3_FIXTURE_NATIVE_LAUNCHES".into(), root.join("launches.txt").to_string_lossy().into_owned()),
    ]);
    if provider == "opencode" { env.insert("OPENCODE_SERVER_PASSWORD".into(), "0".repeat(64)); }
    resources.model = Arc::new(Program { inner: resources.model.clone(), executable: probe(provider), env });
    resources
}

// ---------------------------------------------------------------------------
// n10 NATIV / B2-stop4 (RV2b N1): the next turn of the conversation goes into
// the held CLI, as the native CLI takes the next message.
// ---------------------------------------------------------------------------

struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
}
fn completed(sink: &support::Sink) -> bool {
    sink.1.lock().unwrap().iter().any(|r| matches!(r.outcome, ActorOutcome::Completed))
}
fn three_turns_in_one_cli(provider: &str) {
    let (temp, actor, first) = start(provider, false);
    support::wait_until(|| actor.handle.is_retained() && completed(&first));
    for turn in 2..=3 {
        let sink = Arc::new(support::Sink::default());
        let handoff = actors::TurnHandoff {
            resources: resources_for(temp.path(), provider, sink.clone()),
            authority: Box::new(Transfer),
            prompt: json!({"prompt": format!("fixture {turn}"), "runId": format!("fixture-run-{turn}")}), mcp: None,
        };
        let reply = actor.handle.submit(actors::ControlCommand::TurnHandoff(Box::new(handoff))).unwrap();
        assert_eq!(reply.recv_timeout(Duration::from_secs(6)), Ok(actors::ControlReply::Accepted),
            "{provider}: B2-stop4: CLI-ul pastrat primeste mesajul {turn} (regula nativa)");
        support::wait_until(|| completed(&sink) && actor.handle.is_retained());
    }
    let launches = std::fs::read_to_string(temp.path().join("launches.txt")).unwrap_or_default().lines().count();
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(8)).expect("inchiderea agentului inchide CLI-ul");
    assert!(done.closure_confirmed, "{provider}: no closure proof");
    assert_eq!(launches, 1, "{provider}: B2-stop4: trei mesaje lasa un singur CLI, ca in CLI-ul nativ (regula nativa); au pornit {launches}");
}
#[test]
fn n10_nativ_three_turns_of_pi_leave_one_cli() { three_turns_in_one_cli("pi"); }
#[test]
fn n10_nativ_three_turns_of_muse_leave_one_cli() { three_turns_in_one_cli("muse"); }
#[test]
fn n10_nativ_three_turns_of_opencode_leave_one_cli() { three_turns_in_one_cli("opencode"); }

/// RV1 F1 (no-kill rule): a hand-off the held CLI refuses (its authority
/// cannot be transferred) leaves the CLI held for its run, with the server
/// the agent started; only closing ends them.
struct RefusesTransfer;
impl actors::parked::RetainedHandoffAuthority for RefusesTransfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Err(codevalanche_agent_runtime::AgentError::new(409, "fixture_transfer_refused", "fixture"))
    }
}
fn a_refused_handoff_keeps_the_cli(provider: &str) {
    // The OpenCode probe has no server step: its held CLI is the witness.
    let serving = provider != "opencode";
    let (temp, actor, first) = start_with(provider, false, serving);
    support::wait_until(|| actor.handle.is_retained() && completed(&first));
    let address_file = temp.path().join("http-address");
    if serving { support::wait_until(|| std::fs::read_to_string(&address_file).is_ok_and(|a| http(&a))); }
    let address = std::fs::read_to_string(&address_file).unwrap_or_default();
    let handoff = actors::TurnHandoff {
        resources: resources_for(temp.path(), provider, Arc::new(support::Sink::default())),
        authority: Box::new(RefusesTransfer),
        prompt: json!({"prompt": "next", "runId": "fixture-run-2"}), mcp: None,
    };
    let reply = actor.handle.submit(actors::ControlCommand::TurnHandoff(Box::new(handoff))).unwrap().recv_timeout(Duration::from_secs(6));
    assert!(matches!(reply, Ok(actors::ControlReply::Refused(_))), "{provider}: {reply:?}");
    let began = Instant::now();
    while began.elapsed() < Duration::from_secs(2) {
        assert!(!serving || http(&address), "{provider}: B2-stop4: o predare refuzata nu opreste ce a pornit agentul (regula fara oprire)");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "{provider}: B2-stop4: predarea refuzata nu inchide CLI-ul (regula fara oprire)");
    assert!(actor.handle.is_retained(), "{provider}: B2-stop4: dupa o predare refuzata CLI-ul ramane pastrat pentru rularea lui");
    actor.handle.retire();
    actor.completion.recv_timeout(Duration::from_secs(8)).expect("inchiderea agentului");
    if serving { support::wait_until(|| !http(&address)); }
}
#[test]
fn n10_nativ_a_refused_handoff_keeps_the_pi_muse_and_opencode_cli_and_its_server() {
    for provider in ["pi", "muse", "opencode"] { a_refused_handoff_keeps_the_cli(provider); }
}

#[path = "support/stop_trace.rs"]
mod stop_trace;

fn traced_stop(provider: &str, operation: &str, expected: &str) {
    // run_trace installs one sink per test binary.
    static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
    let (temp, actor, _) = start_with_abort_reply(provider, true, false, expected == "accepted");
    let marker = if provider == "opencode" { "frames.stop" } else { "http-address" };
    support::wait_until(|| temp.path().join(marker).exists());
    let owner = stop_trace::press(&actor.handle, provider, operation, "written");
    let log = temp.path().join("frames.log");
    let received = || std::fs::read_to_string(&log).unwrap_or_default().lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter(|v| match provider {
            "pi" => v["type"] == "abort",
            "muse" => v["method"] == "turn/cancel",
            _ => v["method"] == "POST" && v["path"] == "/session/ses_fake1/abort",
        }).collect::<Vec<_>>();
    support::wait_until(|| !received().is_empty());
    owner.reply(provider, operation, expected);
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(12)).unwrap().closure_confirmed);
    let frames = received();
    assert_eq!(frames.len(), 1);
    assert!(!frames[0].to_string().contains(stop_trace::PRESS));
    assert!(frames[0].get("_meta").is_none() && frames[0]["params"].get("_meta").is_none());
}
#[test]
fn p27_pi() { traced_stop("pi", "abort", "accepted"); }
#[test]
fn p27_muse() { traced_stop("muse", "turn/cancel", "accepted"); }
#[test]
fn p27_opencode() { traced_stop("opencode", "POST /session/{id}/abort", "accepted"); }
#[test]
fn p27_opencode_false_is_not_an_acknowledgement() { traced_stop("opencode", "POST /session/{id}/abort", "refused"); }

fn handoff_after_stop(provider: &str, abort_ok: bool) {
    let (temp, actor, first) = start_scripted(provider, false, false, true, |script| {
        script["secondSteps"] = json!([script["steps"][0], {"stop":true}]);
        script["abortOk"] = json!(abort_ok);
        script["onAbort"] = json!([{"emit":{"type":"agent_settled","aborted":true}}]);
        script["onCancel"] = json!([{"emit":{"jsonrpc":"2.0","method":"turn/completed",
            "params":{"sessionId":"sess-muse-1","turnId":"turn-2","terminal":"cancelled"}}}]);
    });
    support::wait_until(|| actor.handle.is_retained() && completed(&first));
    let adopt = |turn: usize, sink| {
        let handoff = actors::TurnHandoff {
            resources: resources_for(temp.path(), provider, sink),
            authority: Box::new(Transfer),
            prompt: json!({"prompt":format!("fixture {turn}"), "runId":format!("fixture-run-{turn}")}),
            mcp: None,
        };
        actor.handle.submit(actors::ControlCommand::TurnHandoff(Box::new(handoff)))
            .unwrap().recv_timeout(Duration::from_secs(6))
    };
    let middle = Arc::new(support::Sink::default());
    assert_eq!(adopt(2, middle.clone()), Ok(actors::ControlReply::Accepted));
    support::wait_until(|| temp.path().join("frames.stop").exists());
    assert!(!actor.handle.stop().answered_before_abort);
    support::wait_until(|| actor.handle.is_retained() && middle.1.lock().unwrap().iter()
        .any(|r| r.outcome == ActorOutcome::Stopped));

    let next = Arc::new(support::Sink::default());
    let reply = adopt(3, next.clone());
    if matches!(&reply, Ok(actors::ControlReply::Accepted)) {
        support::wait_until(|| !next.1.lock().unwrap().is_empty());
    }
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(10)).unwrap().closure_confirmed);
    if !abort_ok {
        assert_eq!(reply, Ok(actors::ControlReply::Refused("opencode_cancel_unconfirmed".into())));
        assert!(next.1.lock().unwrap().is_empty());
        let frames = std::fs::read_to_string(temp.path().join("frames.log")).unwrap();
        assert_eq!(frames.matches("/prompt_async").count(), 2);
        return;
    }
    assert_eq!(reply, Ok(actors::ControlReply::Accepted), "{provider}");
    let results = next.1.lock().unwrap();
    assert!(!results.is_empty());
    assert!(results.iter().all(|r| r.outcome == ActorOutcome::Completed), "{provider}");
    assert!(results.iter().all(|r| r.answer == "fixture answer"), "{provider}");
    assert_eq!(std::fs::read_to_string(temp.path().join("launches.txt")).unwrap().lines().count(), 1);
}

#[test]
fn opencode_completes_after_confirmed_stop() { handoff_after_stop("opencode", true); }

#[test]
fn pi_completes_after_confirmed_stop() { handoff_after_stop("pi", true); }

#[test]
fn muse_completes_after_confirmed_stop() { handoff_after_stop("muse", true); }

#[test]
fn opencode_does_not_send_after_unconfirmed_stop() { handoff_after_stop("opencode", false); }
