//! Regression: "Agent in the box (Windows Job object / containment) kills
//! servers at end of turn".
//!
//! A dev server that the harness CLI (or its shell) starts during a turn lives
//! in the same containment as that CLI: a kill-on-close Job on Windows, the
//! helper's process group on POSIX. Before the fix, the containing helper was
//! released as soon as the root CLI exited or the turn's answer was delivered,
//! so the server died with the turn. These tests pin the fixed lifetime on
//! Linux: the server outlives the root CLI and the completed answer, and only
//! an explicit Stop (or owner close) reclaims it.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{actors::{self, *}, AgentResult};
use serde_json::{json, Value};
use std::{io::{Read, Write}, sync::Arc, time::{Duration, Instant}};

fn http(address: &str) -> bool {
    let Ok(address) = address.trim().parse::<std::net::SocketAddr>() else { return false };
    assert!(address.ip().is_loopback());
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)) else { return false };
    stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    if stream.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").is_err() { return false }
    let mut response = String::new();
    stream.read_to_string(&mut response).is_ok() && response.ends_with("alive")
}

/// Keep probing for `period`; every probe must reach the server.
fn stays_alive(address: &str, period: Duration, why: &str) {
    let began = Instant::now();
    while began.elapsed() < period {
        assert!(http(address), "{why}");
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The root CLI exits right after starting a background HTTP server. The
/// helper must keep its containment (and the server) until `stop_and_drain`.
#[test]
fn regression_root_cli_exit_keeps_contained_server_alive_until_stop() {
    let root = support::temporary();
    let address_file = root.path().join("dev-server-address");
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let mut environment = support::environment();
    environment.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address_file.display().to_string());
    let launch = codevalanche_agent_process::Launch {
        helper: support::helper(),
        executable: support::fixture(),
        args: vec!["owned-http-exit".into()],
        cwd: root.path().into(),
        env: environment,
    };
    let mut process = codevalanche_agent_process::AgentProcess::spawn_with_helper_runner_retaining_children(
        launch,
        runner,
        Box::new(|| Ok(Box::new(()))),
    )
    .unwrap();
    support::wait_until(|| address_file.exists() && process.child_exit_code() == Some(0));
    let address = std::fs::read_to_string(&address_file).unwrap();
    // The containment must not report closure merely because the root exited.
    let began = Instant::now();
    while began.elapsed() < Duration::from_secs(1) {
        match process.recv_timeout(Duration::from_millis(50)) {
            Err(error) if error.kind() == std::io::ErrorKind::TimedOut => {}
            Ok(codevalanche_agent_process::ProcessEvent::Stdout(_) | codevalanche_agent_process::ProcessEvent::Stderr(_)) => {}
            other => panic!("root CLI exit ended the retained containment: {other:?}"),
        }
        assert!(http(&address), "root CLI exit killed the server it started (containment closed at end of turn)");
    }
    process.stop_and_drain().unwrap();
    assert!(process.closure_confirmed());
    support::wait_until(|| !http(&address));
}

#[derive(Default)]
struct ConversationSink(support::Sink);
impl ActorEventSink for ConversationSink {
    // The desktop run sink owns harness processes for the conversation.
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
    fn result(&self, result: ActorResult) -> AgentResult<()> { self.0.result(result) }
}

fn turn(provider: &str) {
    let root = support::temporary();
    let address_file = root.path().join("dev-server-address");
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(ConversationSink::default());
    let mut environment = support::environment();
    environment.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address_file.display().to_string());
    environment.insert("FN3_FIXTURE_AUTO_ANSWER".into(), "1".into());
    let mut resources = support::resources_with_environment(root.path(), runner, Arc::new(support::Sink::default()), environment);
    resources.sink = sink.clone();
    let actor = if provider == "codex" {
        actors::codex::spawn(resources, actors::codex::CodexRun {
            startup: Default::default(), operation: actors::codex::CodexOperation::Turn,
            helper: support::helper(), args: vec!["codex".into()], initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: actors::codex::ThreadAction::Start(json!({"model":"fixture-model"})),
            turn: json!({"input":[{"type":"text","text":"start the dev server","text_elements":[]}]}),
            known_secrets: vec![], base_time_ms: 0,
            image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)), plugin: None,
        }, 4)
    } else if provider == "acp" {
        // ACP-family owners (and Gemini, OpenCode, Pi, Muse, ZCode) hold their
        // process through `owned_idle::hold` after the answer.
        actors::acp::spawn(resources, actors::acp::AcpRun {
            helper: support::helper(), args: vec!["acp".into()],
            initialize: json!({"protocolVersion":1}), session: json!({"cwd":root.path(),"mcpServers":[]}),
            prompt: json!({"prompt":[{"type":"text","text":"start the dev server"}]}),
        }, 4)
    } else {
        let actor = actors::claude::spawn(resources, actors::claude::ClaudeRun {
            helper: support::helper(), launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
            collector_options: json!({}), initial_input: json!({"type":"user","message":{"role":"user","content":"start the dev server"}}),
            accepts_effort: true, mcp: None, parked: None, plugin: None,
        }, 4);
        support::wait_until(|| sink.0.0.lock().unwrap().iter().any(|e| e["kind"] == "native_request"));
        actor.handle.submit(ControlCommand::Respond { id: json!("permission-fixture"), result: json!({"behavior":"allow","updatedInput":{"command":"fixture"}}), error: None })
            .unwrap().recv_timeout(Duration::from_secs(3)).unwrap();
        actor
    };
    support::wait_until(|| address_file.exists());
    let address = std::fs::read_to_string(&address_file).unwrap();
    // End of turn: the completed answer has been delivered.
    support::wait_until(|| sink.0.1.lock().unwrap().iter().any(|r| r.outcome == ActorOutcome::Completed));
    support::wait_until(|| actor.handle.is_retained() || !actor.handle.is_alive());
    assert!(actor.handle.is_retained(), "{provider}: the end of the turn disposed the conversation's harness containment");
    stays_alive(&address, Duration::from_secs(1), &format!("{provider}: end of turn killed the dev server started during the turn"));
    assert!(actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "{provider}: the harness owner closed at end of turn");
    // S4, n10 NATIV / B2-stop2: after the answer, every actor's Stop keeps
    // the CLI and what the agent started; closing the agent (`retire`) ends them.
    let turn_scoped = matches!(provider, "claude" | "codex");
    assert_eq!(actor.handle.stops_turn_only(), turn_scoped, "{provider}: Stop scope");
    assert!(actor.handle.stop().answered_before_abort);
    stays_alive(&address, Duration::from_secs(2), &format!("{provider}: Stop nu opreste serverul pornit de agent (regula nativa; S4.5)"));
    assert!(actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "{provider}: Stop nu inchide CLI-ul pastrat (regula nativa; S4.1)");
    assert!(actor.handle.is_retained(), "{provider}: dupa Stop CLI-ul ramane pastrat (regula nativa; S4.1)");
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
    assert!(done.closure_confirmed, "{provider}: {done:?}");
    support::wait_until(|| !http(&address));
}

#[test]
fn regression_turn_end_keeps_workspace_servers_alive_codex() { turn("codex"); }
#[test]
fn regression_turn_end_keeps_workspace_servers_alive_claude() { turn("claude"); }
#[test]
fn regression_turn_end_keeps_workspace_servers_alive_acp() { turn("acp"); }
