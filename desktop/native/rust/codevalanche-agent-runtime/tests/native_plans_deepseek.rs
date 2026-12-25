#[path = "support/actors.rs"]
mod support;
#[path = "support/deepseek_engine.rs"]
mod engine;
use codevalanche_agent_runtime::actors::{self, ActorOutcome};
use codevalanche_deepseek_launcher::{LaunchInput, LaunchPlan};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

struct OwnedSink(Arc<support::Sink>);
impl actors::ActorEventSink for OwnedSink {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> codevalanche_agent_runtime::AgentResult<()> {
        actors::ActorEventSink::commit(self.0.as_ref(), event)
    }
    fn result(&self, result: actors::ActorResult) -> codevalanche_agent_runtime::AgentResult<()> {
        actors::ActorEventSink::result(self.0.as_ref(), result)
    }
}
#[test]
fn conversation_owned_deepseek_keeps_native_agent_after_answer_and_stop_until_closed() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner(); release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(temp.path(), runner, sink.clone());
    resources.sink = Arc::new(OwnedSink(sink.clone()));
    let plan = LaunchPlan::build(LaunchInput {
        process_helper: support::helper(), workspace_root: temp.path().into(), sessions_root: temp.path().join("sessions"),
        selected_model_id: "creator-local:opaque-model".into(), engine_base_url: engine::serve(vec![engine::answer("fixture answer")]),
        engine_token: "fixture-token".into(), permission_mode: Some("edit".into()), parent_env: serde_json::to_value(support::environment()).unwrap(),
        credential_custody: json!({}), additional_directories: vec![],
    }).unwrap();
    let actor = actors::deepseek::spawn(resources, actors::deepseek::DeepseekRun {
        plan, run_id: "fixture-run".into(), requests: vec![
            ("initialize".into(), json!({"protocolVersion":1,"clientCapabilities":{}})),
            ("session/new".into(), json!({"cwd":temp.path(),"mcpServers":[]})),
            ("session/prompt".into(), json!({"prompt":[{"type":"text","text":"fixture"}]})),
        ],
        mcp: None,
    }, 8);
    support::wait_until(|| actor.handle.is_retained());
    assert!(actor.handle.is_alive());
    assert!(actor.completion.try_recv().is_err());
    // n10 NATIV / B2-stop2: after the answer, Stop ends nothing the agent
    // started (as in the CLI); only closing the agent does.
    actor.handle.stop();
    assert!(actor.completion.recv_timeout(Duration::from_secs(1)).is_err(), "dupa raspuns, Stop nu inchide agentul DeepSeek (regula nativa, regula fara oprire)");
    assert!(actor.handle.is_retained(), "dupa Stop agentul DeepSeek ramane pastrat (regula nativa)");
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(8)).unwrap();
    assert!(done.closure_confirmed);
    assert!(done.answered_at_stop);
}

fn http(address: &str) -> bool {
    use std::io::{Read, Write};
    let Ok(mut stream) = std::net::TcpStream::connect_timeout(&address.parse().unwrap(), Duration::from_millis(200)) else { return false };
    stream.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
    if stream.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n").is_err() { return false }
    let mut response = String::new();
    stream.read_to_string(&mut response).is_ok() && response.ends_with("alive")
}

/// n10 NATIV / B2-stop3 (native rule, no-kill rule): Stop during a DeepSeek
/// turn is the session's own `session/cancel`. The running command ends as
/// its shell does; the server it started and the agent stay until the agent
/// is closed; the turn ends as stopped.
#[cfg(unix)]
#[test]
fn n10_nativ_deepseek_stop_mid_turn_is_the_session_cancel_and_keeps_the_server() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner(); release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(temp.path(), runner, sink.clone());
    resources.sink = Arc::new(OwnedSink(sink.clone()));
    let address_file = temp.path().join("http-address");
    let quote = |p: &std::path::Path| format!("'{}'", p.display().to_string().replace('\'', "'\\''"));
    let command = format!("FN3_FIXTURE_HTTP_ADDRESS={} {} owned-http-child </dev/null >/dev/null 2>&1 & echo started; sleep 300",
        quote(&address_file), quote(&support::fixture()));
    let call = format!("data: {}\n\ndata: [DONE]\n\n", json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"bash","arguments":json!({"command":command}).to_string()}}]}}]}));
    let plan = LaunchPlan::build(LaunchInput {
        process_helper: support::helper(), workspace_root: temp.path().into(), sessions_root: temp.path().join("sessions"),
        selected_model_id: "creator-local:opaque-model".into(), engine_base_url: engine::serve(vec![call]),
        engine_token: "fixture-token".into(), permission_mode: Some("full".into()), parent_env: serde_json::to_value(support::environment()).unwrap(),
        credential_custody: json!({}), additional_directories: vec![],
    }).unwrap();
    let actor = actors::deepseek::spawn(resources, actors::deepseek::DeepseekRun {
        plan, run_id: "fixture-run".into(), requests: vec![
            ("initialize".into(), json!({"protocolVersion":1,"clientCapabilities":{}})),
            ("session/new".into(), json!({"cwd":temp.path(),"mcpServers":[]})),
            ("session/prompt".into(), json!({"prompt":[{"type":"text","text":"start the dev server"}]})),
        ],
        mcp: None,
    }, 8);
    support::wait_until(|| std::fs::read_to_string(&address_file).is_ok_and(|a| a.trim().parse::<std::net::SocketAddr>().is_ok()));
    let address = std::fs::read_to_string(&address_file).unwrap().trim().to_owned();
    support::wait_until(|| http(&address));
    let pressed = std::time::Instant::now();
    assert!(!actor.handle.stop().answered_before_abort);
    while pressed.elapsed() < Duration::from_secs(3) {
        assert!(http(&address), "dupa Stop, serverul pornit de agent trebuie sa ruleze in continuare (regula nativa: Stop = session/cancel, regula fara oprire)");
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(actor.completion.recv_timeout(Duration::from_millis(1)).is_err(), "dupa Stop, agentul DeepSeek ramane pana la inchiderea lui (regula nativa)");
    assert!(actor.handle.is_retained(), "dupa Stop, agentul DeepSeek este pastrat (regula nativa)");
    assert!(sink.1.lock().unwrap().iter().any(|r| r.outcome == ActorOutcome::Stopped), "dupa Stop, tura se incheie ca oprita (regula nativa)");
    assert!(sink.0.lock().unwrap().iter().filter(|e| e["kind"] == "actor_parked").all(|e| e["answerComplete"] == false), "o tura oprita nu este un raspuns complet");
    actor.handle.retire();
    let done = actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(done.closure_confirmed, "{done:?}");
    support::wait_until(|| !http(&address));
}

/// A model that ends its turn without a word gave no answer. The run fails
/// under its own name, is never filed as a completed answer and keeps no agent
/// waiting; words made only of blanks are no answer either.
#[test]
fn a_deepseek_turn_that_ends_without_words_is_refused_and_never_an_answer() {
    for (words, refused) in [("", true), (" \n ", true), ("done", false)] {
        let temp = support::temporary();
        let (runner, _, release) = support::runner(); release.send(true).unwrap();
        let sink = Arc::new(support::Sink::default());
        let mut resources = support::resources(temp.path(), runner, sink.clone());
        resources.sink = Arc::new(OwnedSink(sink.clone()));
        let plan = LaunchPlan::build(LaunchInput {
            process_helper: support::helper(), workspace_root: temp.path().into(), sessions_root: temp.path().join("sessions"),
            selected_model_id: "creator-local:opaque-model".into(), engine_base_url: engine::serve(vec![engine::answer(words)]),
            engine_token: "fixture-token".into(), permission_mode: Some("edit".into()), parent_env: serde_json::to_value(support::environment()).unwrap(),
            credential_custody: json!({}), additional_directories: vec![],
        }).unwrap();
        let actor = actors::deepseek::spawn(resources, actors::deepseek::DeepseekRun {
            plan, run_id: "fixture-run".into(), requests: vec![
                ("initialize".into(), json!({"protocolVersion":1,"clientCapabilities":{}})),
                ("session/new".into(), json!({"cwd":temp.path(),"mcpServers":[]})),
                ("session/prompt".into(), json!({"prompt":[{"type":"text","text":"fixture"}]})),
            ],
            mcp: None,
        }, 8);
        if !refused {
            // The same turn with one word is an answer: the refusal is about the words alone.
            support::wait_until(|| actor.handle.is_retained());
            assert!(sink.1.lock().unwrap().iter().any(|r| r.outcome == ActorOutcome::Completed && r.answer == words));
            actor.handle.retire();
            assert!(actor.completion.recv_timeout(Duration::from_secs(12)).unwrap().closure_confirmed);
            continue;
        }
        let done = actor.completion.recv_timeout(Duration::from_secs(12)).expect("a turn without words must end, not be kept as answered");
        assert_eq!(done.failure.as_deref(), Some("deepseek_harness_empty_result"), "{words:?}: {done:?}");
        assert!(done.closure_confirmed, "{done:?}");
        assert!(!done.answered_at_stop, "{done:?}");
        assert!(sink.1.lock().unwrap().iter().all(|r| r.outcome != ActorOutcome::Completed), "{words:?} was filed as an answer");
        assert!(sink.0.lock().unwrap().iter().all(|e| e["kind"] != "actor_parked"), "{words:?} was kept as answered");
    }
}

#[path = "support/stop_trace.rs"]
mod stop_trace;

#[test]
fn p27_deepseek_stop_during_a_pending_local_model_request() {
    let (started, ready) = std::sync::mpsc::channel();
    let (release_model, gate) = std::sync::mpsc::channel();
    let temp = support::temporary();
    let (runner, _, release) = support::runner(); release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut resources = support::resources(temp.path(), runner, sink.clone());
    resources.sink = Arc::new(OwnedSink(sink.clone()));
    let plan = LaunchPlan::build(LaunchInput {
        process_helper: support::helper(), workspace_root: temp.path().into(), sessions_root: temp.path().join("sessions"),
        selected_model_id: "creator-local:opaque-model".into(), engine_base_url: engine::serve_with_gate(vec![engine::answer("delayed")], Some((started, gate))),
        engine_token: "fixture-token".into(), permission_mode: Some("edit".into()), parent_env: serde_json::to_value(support::environment()).unwrap(),
        credential_custody: json!({}), additional_directories: vec![],
    }).unwrap();
    let actor = actors::deepseek::spawn(resources, actors::deepseek::DeepseekRun {
        plan, run_id: "fixture-run".into(), requests: vec![
            ("initialize".into(), json!({"protocolVersion":1,"clientCapabilities":{}})),
            ("session/new".into(), json!({"cwd":temp.path(),"mcpServers":[]})),
            ("session/prompt".into(), json!({"prompt":[{"type":"text","text":"fixture"}]})),
        ],
        mcp: None,
    }, 8);
    ready.recv_timeout(Duration::from_secs(12)).unwrap();
    let _owner = stop_trace::press(&actor.handle, "deepseek", "session/cancel", "written");
    let _ = release_model.send(());
    support::wait_until(|| actor.handle.is_retained());
    assert!(sink.1.lock().unwrap().iter().any(|r| r.outcome == ActorOutcome::Stopped));
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(12)).unwrap().closure_confirmed);
}
