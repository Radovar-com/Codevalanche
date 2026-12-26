//! Ordinary shell services belong to their conversation, including after an answer.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{actors::{self, *}, AgentResult};
use serde_json::{json, Value};
use std::{io::{Read, Write}, sync::Arc, time::{Duration, Instant}};

#[derive(Default)]
struct OwnedSink(support::Sink);
impl ActorEventSink for OwnedSink {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
    fn result(&self, result: ActorResult) -> AgentResult<()> { self.0.result(result) }
}
struct Service {
    actor: RunningActor,
    address: String,
    sink: Arc<OwnedSink>,
    _root: tempfile::TempDir,
}
impl Drop for Service {
    fn drop(&mut self) {
        self.actor.handle.retire();
        if self.actor.handle.is_alive() {
            let _ = self.actor.completion.recv_timeout(Duration::from_secs(10));
        }
    }
}
fn http(address: &str) -> bool {
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address.parse().unwrap(), Duration::from_millis(200)) else { return false };
    stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    if stream.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n").is_err() { return false }
    let mut response = String::new();
    stream.read_to_string(&mut response).is_ok() && response.ends_with("alive")
}
fn spawn_actor(provider: &str, root: &std::path::Path, resources: ActorResources) -> RunningActor {
    if provider == "codex" {
        actors::codex::spawn(resources, actors::codex::CodexRun {
            startup: Default::default(), operation: actors::codex::CodexOperation::Turn,
            helper: support::helper(), args: vec!["codex".into()], initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: actors::codex::ThreadAction::Start(json!({"model":"fixture-model","permissions":"custom-mode","approvalPolicy":"never"})), turn: json!({"input":[{"type":"text","text":"fixture","text_elements":[]}]}),
            known_secrets: vec![], base_time_ms: 0,
            image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)), plugin: None,
        }, 4)
    } else if provider == "acp" {
        actors::acp::spawn(resources, actors::acp::AcpRun {
            helper: support::helper(), args: vec!["acp".into()],
            initialize: json!({"protocolVersion":1}), session: json!({"cwd":root,"mcpServers":[]}), prompt: json!({"prompt":[{"type":"text","text":"fixture"}]}),
        }, 4)
    } else {
        actors::claude::spawn(resources, actors::claude::ClaudeRun {
            helper: support::helper(), launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
            collector_options: json!({}), initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
            accepts_effort: true, mcp: None, parked: None, plugin: None,
        }, 4)
    }
}
fn service(provider: &str) -> Service {
    let root = support::temporary();
    let address_file = root.path().join("http-address");
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(OwnedSink::default());
    let mut environment = support::environment();
    environment.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address_file.display().to_string());
    environment.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
    let mut resources = support::resources_with_environment(root.path(), runner, Arc::new(support::Sink::default()), environment);
    resources.sink = sink.clone();
    let actor = spawn_actor(provider, root.path(), resources);
    if provider == "claude" {
        support::wait_until(|| sink.0.0.lock().unwrap().iter().any(|e| e["kind"] == "native_request"));
        actor.handle.submit(ControlCommand::Respond { id: json!("permission-fixture"), result: json!({"behavior":"allow","updatedInput":{"command":"fixture"}}), error: None }).unwrap().recv_timeout(Duration::from_secs(3)).unwrap();
    }
    support::wait_until(|| address_file.exists());
    let address = std::fs::read_to_string(address_file).unwrap();
    support::wait_until(|| !sink.0.1.lock().unwrap().is_empty());
    support::wait_until(|| actor.handle.is_retained() || !actor.handle.is_alive());
    Service { actor, address, sink, _root: root }
}
fn survives_and_stops(provider: &str, idle: Duration) {
    let service = service(provider);
    assert!(service.actor.handle.is_retained(), "{provider} disposed its child at answer completion");
    assert!(http(&service.address), "{provider} service died with its completed turn");
    assert!(service.sink.0.1.lock().unwrap()[0].answer.ends_with("fixture answer"));
    let others: Vec<_> = (0..4).map(|_| service_for_pressure(provider)).collect();
    let began = Instant::now();
    while began.elapsed() < idle {
        assert!(http(&service.address), "{provider} service evicted while idle");
        std::thread::sleep(Duration::from_secs(1).min(idle.saturating_sub(began.elapsed())));
    }
    // S4: a turn-scoped actor (Claude, Codex: their CLI is kept between
    // turns) keeps its CLI and what started before the turn (this server
    // starts with the CLI) on Stop; only closing the agent (`retire`) ends its
    // whole Job. ACP-family actors (one process per turn) end it on Stop.
    let turn_scoped = matches!(provider, "claude" | "codex");
    assert_eq!(service.actor.handle.stops_turn_only(), turn_scoped, "{provider}: Stop scope");
    assert!(service.actor.handle.stop().answered_before_abort);
    // n10 NATIV / B2-stop2: every actor's Stop keeps what the agent started
    // (ACP too: Stop after the answer ends nothing); only closing the agent does.
    {
        let began = Instant::now();
        while began.elapsed() < Duration::from_secs(2) {
            assert!(http(&service.address), "{provider}: Stop nu opreste ce a pornit agentul (regula nativa; S4.5)");
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(service.actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "{provider}: Stop nu inchide CLI-ul pastrat (regula nativa; S4.1)");
        assert!(service.actor.handle.is_retained(), "{provider}: dupa Stop CLI-ul ramane pastrat (regula nativa; S4.1)");
        let _ = turn_scoped;
        assert!(others.iter().all(|other| http(&other.address)), "Stop crossed conversation ownership");
        service.actor.handle.retire();
    }
    let done = service.actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(done.closure_confirmed, "{done:?}");
    support::wait_until(|| !http(&service.address));
    assert!(others.iter().all(|other| http(&other.address)), "Stop crossed conversation ownership");
}
fn service_for_pressure(provider: &str) -> Service { service(provider) }
#[test] fn codex_answer_keeps_unannounced_http_child_until_stop() { survives_and_stops("codex", Duration::from_millis(250)); }
#[test] fn claude_answer_keeps_unannounced_http_child_until_stop() { survives_and_stops("claude", Duration::from_millis(250)); }
#[test] fn acp_answer_keeps_unannounced_http_child_until_stop() { survives_and_stops("acp", Duration::from_millis(250)); }
#[test] fn codex_reports_observed_permission_response_instead_of_requested_policy() {
    let service = service("codex");
    let events = service.sink.0.0.lock().unwrap();
    let report = events.iter().filter_map(|event| event["text"].as_str())
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .find(|value| value["format"] == "codevalanche.harness_permission_mode.v1")
        .expect("observed thread permissions must reach the renderer");
    assert_eq!(report["harnessId"], "codex");
    assert_eq!(report["modeId"], "custom-mode");
    assert_eq!(report["approvalPolicy"], "on-request");
    assert_eq!(report["approvalsReviewer"], "auto_review");
}
#[test] fn owned_http_abrupt_owner_shutdown_closes_every_descendant() {
    const CHILD_READY: &str = "FN3_OWNED_OWNER_DEATH_READY";
    if let Some(ready) = std::env::var_os(CHILD_READY) {
        let codex = service("codex");
        let claude = service("claude");
        codevalanche_fs_journal::atomic::replace_file(ready.as_ref(), json!([codex.address, claude.address]).to_string().as_bytes()).unwrap();
        loop { std::thread::park_timeout(Duration::from_secs(1)); }
    }
    let root = support::temporary();
    let ready = root.path().join("owner-ready.json");
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["owned_http_abrupt_owner_shutdown_closes_every_descendant", "--exact", "--nocapture"])
        .env(CHILD_READY, &ready)
        .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
        .spawn().unwrap();
    struct KillOnDrop<'a>(&'a mut std::process::Child);
    impl Drop for KillOnDrop<'_> { fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); } }
    let owned = KillOnDrop(&mut child);
    support::wait_until(|| ready.exists());
    let addresses: Vec<String> = serde_json::from_slice(&std::fs::read(ready).unwrap()).unwrap();
    assert!(addresses.iter().all(|address| http(address)));
    owned.0.kill().unwrap();
    owned.0.wait().unwrap();
    support::wait_until(|| addresses.iter().all(|address| !http(address)));
}
#[test] fn owned_http_graceful_shutdown_waits_for_both_process_trees() {
    let services = [service("codex"), service("claude")];
    for service in &services { service.actor.handle.retire(); }
    for service in &services {
        let done = service.actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(done.closure_confirmed, "{done:?}");
        assert!(!http(&service.address));
    }
}
#[test] fn helper_keeps_http_descendants_after_the_direct_cli_exits() {
    let root=support::temporary();
    let address_file=root.path().join("http-after-cli-exit");
    let (runner,_,release)=support::runner();release.send(true).unwrap();
    let mut environment=support::environment();
    environment.insert("FN3_FIXTURE_HTTP_ADDRESS".into(),address_file.display().to_string());
    let launch=codevalanche_agent_process::Launch {helper:support::helper(),executable:support::fixture(),args:vec!["owned-http-exit".into()],cwd:root.path().into(),env:environment};
    let mut process=codevalanche_agent_process::AgentProcess::spawn_with_helper_runner_retaining_children(launch,runner,Box::new(||Ok(Box::new(())))).unwrap();
    support::wait_until(||address_file.exists() && process.child_exit_code()==Some(0));
    let address=std::fs::read_to_string(address_file).unwrap();
    assert!(http(&address),"CLI exit closed the server's containing Job");
    std::thread::sleep(Duration::from_millis(200));
    assert!(http(&address),"CLI exit evicted an owned descendant");
    process.stop_and_drain().unwrap();
    assert!(process.closure_confirmed());
    assert!(!http(&address));
}
#[test] fn retained_helper_reports_direct_exit_without_closing_containment() {
    let root=support::temporary();
    let (runner,_,release)=support::runner();release.send(true).unwrap();
    let launch=codevalanche_agent_process::Launch {helper:support::helper(),executable:support::fixture(),args:vec!["owned-empty-exit".into()],cwd:root.path().into(),env:support::environment()};
    let mut process=codevalanche_agent_process::AgentProcess::spawn_with_helper_runner_retaining_children(launch,runner,Box::new(||Ok(Box::new(())))).unwrap();
    support::wait_until(||process.child_exit_code()==Some(0));
    assert!(matches!(process.recv_timeout(Duration::from_millis(200)),Err(error) if error.kind()==std::io::ErrorKind::TimedOut),"direct CLI exit must not end retained containment");
    process.stop_and_drain().unwrap();
    assert!(process.closure_confirmed());
}
#[test] fn owned_foreground_cli_crash_finishes_instead_of_waiting_for_idle_custody() {
    for provider in ["codex", "claude", "acp"] {
        let root=support::temporary();
        let (runner,_,release)=support::runner();release.send(true).unwrap();
        let mut environment=support::environment();
        environment.insert("FN3_FIXTURE_EXIT_DURING_PROMPT".into(),"1".into());
        let mut resources=support::resources_with_environment(root.path(),runner,Arc::new(support::Sink::default()),environment);
        let sink=Arc::new(OwnedSink::default());
        resources.sink=sink.clone();
        let actor=spawn_actor(provider,root.path(),resources);
        let done=actor.completion.recv_timeout(Duration::from_secs(8)).expect("a crashed CLI must settle its foreground");
        assert!(done.closure_confirmed,"{provider}: {done:?}");
        assert!(done.failure.is_some() || matches!(sink.0.1.lock().unwrap().last().map(|result|&result.outcome),Some(ActorOutcome::Failed(_))),"{provider} crash must report either a transport failure or a failed native result");
        assert!(!sink.0.1.lock().unwrap().iter().any(|result|result.outcome==ActorOutcome::Completed),"{provider} crash became a completed answer");
    }
}
// Explicit long-running target; never mocked, accelerated, or disabled.
#[test] fn services_survive_real_eleven_minutes_idle_and_other_conversations() {
    std::thread::scope(|scope| {
        scope.spawn(|| survives_and_stops("codex", Duration::from_secs(11 * 60)));
        scope.spawn(|| survives_and_stops("claude", Duration::from_secs(11 * 60)));
    });
}

// ---------------------------------------------------------------------------
// n10 NATIV / B2-stop2 (native rule, no-kill rule; RV2b N1): an ACP session's
// Stop is its own `session/cancel`. The open prompt ends as cancelled, and the
// CLI and the server the agent started stay until the agent is closed.
// ---------------------------------------------------------------------------
fn acp_open_turn(root: &std::path::Path) -> (RunningActor, Arc<OwnedSink>, std::path::PathBuf) {
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(OwnedSink::default());
    let mut environment = support::environment();
    let prefix = root.join("turn-http-");
    environment.insert("FN3_FIXTURE_ACP_OPEN_PROMPT".into(), "1".into());
    environment.insert("FN3_FIXTURE_TURN_HTTP_PREFIX".into(), prefix.display().to_string());
    environment.insert("FN3_FIXTURE_LOG".into(), root.join("frames.log").display().to_string());
    let mut resources = support::resources_with_environment(root, runner, Arc::new(support::Sink::default()), environment);
    resources.sink = sink.clone();
    let actor = spawn_actor("acp", root, resources);
    (actor, sink, root.join("turn-http-1"))
}
#[test]
fn n10_nativ_acp_stop_is_the_session_cancel_and_keeps_the_cli_and_the_server() {
    let root = support::temporary();
    let (actor, sink, file) = acp_open_turn(root.path());
    support::wait_until(|| std::fs::read_to_string(&file).is_ok_and(|a| a.parse::<std::net::SocketAddr>().is_ok()));
    let address = std::fs::read_to_string(&file).unwrap();
    support::wait_until(|| http(&address));
    let pressed = Instant::now();
    actor.handle.stop();
    while pressed.elapsed() < Duration::from_secs(3) {
        assert!(http(&address), "dupa Stop, serverul pornit de agent trebuie sa ruleze in continuare (regula nativa: Stop = session/cancel)");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "dupa Stop, CLI-ul ACP trebuie sa ramana pornit (regula nativa)");
    assert!(actor.handle.is_retained(), "dupa Stop, CLI-ul ACP si serverele lui sunt tinute pana la inchiderea agentului");
    let frames = std::fs::read_to_string(root.path().join("frames.log")).unwrap();
    assert!(frames.contains("session/cancel"), "Stop trimite session/cancel-ul CLI-ului");
    assert!(sink.0.1.lock().unwrap().iter().any(|r| r.outcome == ActorOutcome::Stopped), "dupa Stop, tura se incheie ca oprita (regula nativa)");
    assert!(sink.0.0.lock().unwrap().iter().filter(|e| e["kind"] == "actor_parked").all(|e| e["answerComplete"] == false), "o tura oprita nu este un raspuns complet (regula nativa)");
    // Closing the agent ends the whole Job, as before.
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(done.closure_confirmed, "{done:?}");
    support::wait_until(|| !http(&address));
}

/// n10 NATIV / B2-stop4 (RV1 F1, no-kill rule): a hand-off the held CLI
/// refuses (here its authority cannot be transferred) leaves the CLI held for
/// its run, and what the agent started keeps running; only closing ends it.
struct RefusesTransfer;
impl actors::parked::RetainedHandoffAuthority for RefusesTransfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Err(codevalanche_agent_runtime::AgentError::new(409, "fixture_transfer_refused", "fixture"))
    }
}
fn a_refused_handoff_keeps_the_cli(provider: &str) {
    let service = service(provider);
    assert!(service.actor.handle.is_retained() && http(&service.address));
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let mut resources = support::resources(service._root.path(), runner, Arc::new(support::Sink::default()));
    resources.sink = Arc::new(OwnedSink::default());
    let handoff = TurnHandoff { resources, authority: Box::new(RefusesTransfer), prompt: json!({"prompt":[{"type":"text","text":"next"}]}), mcp: None };
    let reply = service.actor.handle.submit(ControlCommand::TurnHandoff(Box::new(handoff))).unwrap().recv_timeout(Duration::from_secs(6));
    assert!(matches!(reply, Ok(ControlReply::Refused(_))), "{provider}: {reply:?}");
    let began = Instant::now();
    while began.elapsed() < Duration::from_secs(2) {
        assert!(http(&service.address), "{provider}: B2-stop4: un predare refuzata nu opreste ce a pornit agentul (regula fara oprire)");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(service.actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "{provider}: B2-stop4: predarea refuzata nu inchide CLI-ul (regula fara oprire)");
    assert!(service.actor.handle.is_retained(), "{provider}: B2-stop4: dupa o predare refuzata CLI-ul ramane pastrat pentru rularea lui");
    service.actor.handle.retire();
    support::wait_until(|| !http(&service.address));
}
#[test]
fn n10_nativ_a_refused_handoff_keeps_the_acp_cli_and_its_server() { a_refused_handoff_keeps_the_cli("acp"); }
