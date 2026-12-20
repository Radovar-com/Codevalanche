use crate::support;
use codevalanche_agent_runtime::actors::{self, ControlCommand, ControlReply};
use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::TcpStream,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
struct Owned(actors::RunningActor);
impl Drop for Owned {
    fn drop(&mut self) {
        self.0.handle.retire();
        let _ = self.0.completion.recv_timeout(Duration::from_secs(5));
    }
}
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(
        &self,
    ) -> codevalanche_agent_runtime::AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>>
    {
        Ok(Box::new(()))
    }
}
fn config(provider: &str, mcp: Option<actors::mcp::McpOwner>) -> actors::claude::ClaudeRun {
    actors::claude::ClaudeRun {
        helper: support::helper(),
        launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":[provider]}),
        collector_options: json!({}),
        initial_input: json!({"type":"user"}),
        accepts_effort: true,
        mcp,
        parked: None,
        plugin: None,
    }
}
fn allow(actor: &actors::RunningActor) {
    assert_eq!(
        actor
            .handle
            .submit(ControlCommand::Respond {
                id: json!("permission-fixture"),
                result: json!({"behavior":"allow","updatedInput":{}}),
                error: None
            })
            .unwrap()
            .recv_timeout(Duration::from_secs(3))
            .unwrap(),
        ControlReply::Accepted
    );
}
fn request_seen(sink: &support::Sink) {
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "native_request")
    });
}
fn mcp(root: &std::path::Path, id: &str, count: Arc<AtomicUsize>) -> actors::mcp::McpOwner {
    let id = id.to_owned();
    actors::mcp::McpOwner::prepare(
        codevalanche_claude_permission_bridge::host::RunOptions::new(
            root,
            std::env::current_exe().unwrap(),
            &id,
        )
        .enable("CODEVALANCHE_COMPUTER_USE_ENABLED"),
        Arc::new(move |_, _| {
            count.fetch_add(1, Ordering::AcqRel);
            Ok(json!({"owner":id}))
        }),
    )
    .unwrap()
}
fn endpoint(owner: &actors::mcp::McpOwner) -> (String, String) {
    let config: Value =
        serde_json::from_slice(&std::fs::read(owner.config_path()).unwrap()).unwrap();
    let env = &config["mcpServers"]["codevalanche_permission"]["env"];
    (
        env["CODEVALANCHE_PERMISSION_URL"].as_str().unwrap().into(),
        env["CODEVALANCHE_PERMISSION_TOKEN"]
            .as_str()
            .unwrap()
            .into(),
    )
}
fn call((url, token): &(String, String)) -> String {
    let addr = url
        .strip_prefix("http://")
        .unwrap()
        .split('/')
        .next()
        .unwrap();
    let mut stream = TcpStream::connect(addr).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let body =
        json!({"kind":"computer_use","tool":"computer_list_apps","arguments":{}}).to_string();
    write!(stream,"POST / HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}
fn handoff(
    actor: &actors::RunningActor,
    resources: actors::ActorResources,
    mcp: Option<actors::mcp::McpOwner>,
) {
    let next = actors::claude::ClaudeHandoff {
        resources,
        authority: Box::new(Transfer),
        initial_input: json!({"type":"user"}),
        collector_options: json!({}),
        accepts_effort: true,
        mcp,
        parked: None,
    };
    assert_eq!(
        actor
            .handle
            .submit(ControlCommand::ClaudeHandoff(Box::new(next)))
            .unwrap()
            .recv_timeout(Duration::from_secs(3))
            .unwrap(),
        ControlReply::Accepted
    );
}
#[test]
fn original_mcp_token_is_parked_then_reaches_c_after_two_actor_handoffs() {
    let root = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let a = Arc::new(AtomicUsize::new(0));
    let b = Arc::new(AtomicUsize::new(0));
    let c = Arc::new(AtomicUsize::new(0));
    let first = mcp(root.path(), "A", a.clone());
    let original = endpoint(&first);
    let sink = Arc::new(support::Sink::default());
    let actor = Owned(actors::claude::spawn(
        support::resources(root.path(), runner.clone(), sink.clone()),
        config("claude-bg", Some(first)),
        8,
    ));
    request_seen(&sink);
    allow(&actor.0);
    support::wait_until(|| actor.0.handle.is_retained());
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["kind"] == "actor_parked")
    });
    let notice = sink
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|event| event["kind"] == "actor_parked")
        .unwrap()
        .clone();
    let expected = (0..100)
        .map(|i| format!("pending-{i} "))
        .collect::<String>()
        + "\n\nfixture answer";
    assert_eq!(notice["answer"], expected);
    assert_eq!(notice["answerComplete"], true);
    assert_eq!(notice["result"]["answer"], expected);
    assert_eq!(notice["result"]["success"], true);
    assert!(actor.0.completion.try_recv().is_err());
    assert!(call(&original).contains("500 Internal"));
    let sink_b = Arc::new(support::Sink::default());
    handoff(
        &actor.0,
        support::resources(root.path(), runner.clone(), sink_b.clone()),
        Some(mcp(root.path(), "B", b.clone())),
    );
    request_seen(&sink_b);
    assert!(call(&original).contains("\"owner\":\"B\""));
    allow(&actor.0);
    support::wait_until(|| actor.0.handle.is_retained());
    let parked = call(&original);
    assert!(
        parked.contains("500 Internal"),
        "original token invoked stale B while parked: {parked}"
    );
    let sink_c = Arc::new(support::Sink::default());
    handoff(
        &actor.0,
        support::resources(root.path(), runner, sink_c.clone()),
        Some(mcp(root.path(), "C", c.clone())),
    );
    request_seen(&sink_c);
    assert!(call(&original).contains("\"owner\":\"C\""));
    assert_eq!(a.load(Ordering::Acquire), 0);
    assert_eq!(b.load(Ordering::Acquire), 1);
    assert_eq!(c.load(Ordering::Acquire), 1);
}
#[test]
fn stopped_raw_and_parked_updated_tasks_survive_handoff_without_reannouncement() {
    let root = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_NO_BG_REANNOUNCE".into(), "1".into());
    env.insert("FN3_FIXTURE_NO_RESULT_ON_DENY".into(), "1".into());
    let resources =
        support::resources_with_environment(root.path(), runner.clone(), sink.clone(), env.clone());
    let choice = resources.model.facts().choice.clone();
    let old_model = Arc::downgrade(&resources.model);
    let actor = Owned(actors::claude::spawn(
        resources,
        config("claude-bg", None),
        8,
    ));
    request_seen(&sink);
    assert!(!actor.0.handle.stop().answered_before_abort);
    support::wait_until(|| actor.0.handle.is_retained());
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|event| event["kind"] == "actor_parked")
    });
    assert!(sink
        .0
        .lock()
        .unwrap()
        .iter()
        .any(|event| event["kind"] == "actor_parked" && event["answerComplete"] == false));
    for effort in ["fixture-background-update", "after-update-barrier"] {
        assert_eq!(
            actor
                .0
                .handle
                .submit(ControlCommand::Effort {
                    picked_choice: choice.clone(),
                    effort: Some(effort.into())
                })
                .unwrap()
                .recv_timeout(Duration::from_secs(3))
                .unwrap(),
            ControlReply::Accepted
        );
    }
    let next = Arc::new(support::Sink::default());
    handoff(
        &actor.0,
        support::resources_with_environment(root.path(), runner, next.clone(), env),
        None,
    );
    request_seen(&next);
    allow(&actor.0);
    support::wait_until(|| actor.0.handle.is_retained() || actor.0.completion.try_recv().is_ok());
    assert!(
        actor.0.handle.is_retained(),
        "new foreground result killed background work inherited from raw task_id records"
    );
    assert!(actor
        .0
        .completion
        .recv_timeout(Duration::from_millis(150))
        .is_err());
    let notice = next
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|event| event["kind"] == "actor_parked")
        .unwrap()
        .clone();
    assert_eq!(notice["result"]["liveTasks"][0]["id"], "background-updated");
    assert_eq!(notice["result"]["liveTasks"][0]["taskType"], "local_agent");
    assert!(old_model.upgrade().is_some());
    actor.0.handle.retire();
    assert!(
        actor
            .0
            .completion
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .closure_confirmed
    );
    support::wait_until(|| old_model.upgrade().is_none());
}
#[test]
fn two_timed_out_steers_reconcile_out_of_order_by_caller_intent() {
    let root = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_STEER_PAIR".into(), "1".into());
    let actor = Owned(actors::codex::spawn(
        support::resources_with_environment(root.path(), runner, sink.clone(), env),
        actors::codex::CodexRun {
            startup:Default::default(),operation:actors::codex::CodexOperation::Turn,
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({}),
            thread: actors::codex::ThreadAction::Start(json!({})),
            turn: json!({"input":[]}),
            known_secrets: vec![],
            base_time_ms: 0,
            image_store: Box::new(|| {
                Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)
            }),
            plugin: None,
        },
        8,
    ));
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "server_request")
    });
    let replies: Vec<_> = ["intent-A", "intent-B"]
        .iter()
        .map(|id| {
            actor
                .0
                .handle
                .submit(ControlCommand::Steer {
                    text: format!("followup {id}"),
                    expected_turn_id: "fixture-turn".into(),
                    client_message_id: Some((*id).into()),
                })
                .unwrap()
        })
        .collect();
    for reply in replies {
        assert_eq!(
            reply.recv_timeout(Duration::from_secs(6)).unwrap(),
            ControlReply::Indeterminate
        );
    }
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "steer_ack")
            .count()
            == 2
    });
    let events = sink.0.lock().unwrap().clone();
    let acks: Vec<_> = events.iter().filter(|e| e["kind"] == "steer_ack").collect();
    // The fixture sends B before A; pipe batching may reorder publication by
    // native request ID. Receipt reconciliation must rely only on caller keys.
    let by_intent: std::collections::BTreeMap<_, _> = acks
        .iter()
        .map(|ack| {
            (
                ack["clientMessageId"].as_str().unwrap(),
                (
                    ack["status"].as_str().unwrap(),
                    ack["accepted"].as_bool().unwrap(),
                ),
            )
        })
        .collect();
    assert_eq!(
        by_intent,
        std::collections::BTreeMap::from([
            ("intent-A", ("accepted", true)),
            ("intent-B", ("refused", false))
        ])
    );
}
struct DelayCancel(Arc<dyn codevalanche_agent_process::HelperRunner>);
impl codevalanche_agent_process::HelperRunner for DelayCancel {
    fn run(
        &self,
        command: &mut std::process::Command,
        timeout: Duration,
        max: usize,
        cancel: &std::sync::atomic::AtomicBool,
        started: std::sync::mpsc::SyncSender<Result<(), codevalanche_agent_process::ProbeError>>,
    ) -> Result<codevalanche_agent_process::ProbeOutput, codevalanche_agent_process::ProbeError>
    {
        let delayed = std::sync::atomic::AtomicBool::new(false);
        let finished = std::sync::atomic::AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                while !finished.load(Ordering::Acquire) {
                    if cancel.load(Ordering::Acquire) {
                        std::thread::sleep(Duration::from_millis(600));
                        delayed.store(true, Ordering::Release);
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }
            });
            let result = self.0.run(command, timeout, max, &delayed, started);
            finished.store(true, Ordering::Release);
            result
        })
    }
}
#[test]
fn stdout_prefix_and_split_unicode_are_conserved_through_retirement_drain() {
    let root = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let actor = Owned(actors::claude::spawn(
        support::resources(root.path(), Arc::new(DelayCancel(runner)), sink.clone()),
        config("claude-drain-tail", None),
        8,
    ));
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e.to_string().contains("prefix-ready"))
    });
    actor.0.handle.retire();
    let done = actor
        .0
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(done.closure_confirmed);
    assert!(done.failure.is_none(), "{done:?}");
    let events = sink.0.lock().unwrap();
    assert!(
        events.iter().any(|e| e["kind"] == "stream_json"
            && e["content"]["type"] == "assistant"
            && e["content"]["message"]["content"][0]["text"] == "prefix € suffix"),
        "assistant prefix lost: {events:?}"
    );
    assert!(
        events
            .iter()
            .any(|e| e["kind"] == "stream_json" && e["content"]["type"] == "result"),
        "final no-newline result lost"
    );
}
#[test]
fn split_stderr_utf8_and_final_stdout_frame_without_newline_are_not_lost() {
    let root = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let actor = Owned(actors::claude::spawn(
        support::resources(root.path(), runner, sink.clone()),
        config("claude-split-stderr", None),
        8,
    ));
    let done = actor
        .0
        .completion
        .recv_timeout(Duration::from_secs(5))
        .unwrap();
    assert!(done.closure_confirmed);
    assert!(done.failure.is_none(), "{done:?}");
    let text = sink
        .0
        .lock()
        .unwrap()
        .iter()
        .map(Value::to_string)
        .collect::<String>();
    assert!(text.contains("stderr-€-tail"), "stderr lost: {text}");
    assert!(
        text.contains("prefix € suffix"),
        "no-newline result lost: {text}"
    );
}

#[test]
fn null_handoff_adopts_self_started_frames_without_writing_prompt() {
    let root = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let log = root.path().join("input.jsonl");
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_LOG".into(), log.to_string_lossy().into_owned());
    let sink = Arc::new(support::Sink::default());
    let resources =
        support::resources_with_environment(root.path(), runner.clone(), sink.clone(), env.clone());
    let choice = resources.model.facts().choice.clone();
    let actor = Owned(actors::claude::spawn(
        resources,
        config("claude-bg", None),
        8,
    ));
    request_seen(&sink);
    allow(&actor.0);
    support::wait_until(|| actor.0.handle.is_retained());
    let effort = |name: &str| {
        assert_eq!(
            actor
                .0
                .handle
                .submit(ControlCommand::Effort {
                    picked_choice: choice.clone(),
                    effort: Some(name.into())
                })
                .unwrap()
                .recv_timeout(Duration::from_secs(3))
                .unwrap(),
            ControlReply::Accepted
        );
    };
    effort("fixture-self-start");
    support::wait_until(|| {
        sink.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "retained_frame" && e["frame"]["type"] == "assistant")
    });
    let next = Arc::new(support::Sink::default());
    let handoff = actors::claude::ClaudeHandoff {
        resources: support::resources_with_environment(root.path(), runner, next.clone(), env),
        authority: Box::new(Transfer),
        initial_input: Value::Null,
        collector_options: json!({}),
        accepts_effort: true,
        mcp: None,
        parked: None,
    };
    assert_eq!(
        actor
            .0
            .handle
            .submit(ControlCommand::ClaudeHandoff(Box::new(handoff)))
            .unwrap()
            .recv_timeout(Duration::from_secs(3))
            .unwrap(),
        ControlReply::Accepted
    );
    effort("fixture-self-finish");
    support::wait_until(|| {
        next.0
            .lock()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "actor_parked")
    });
    let events = next.0.lock().unwrap();
    let parked = events.iter().find(|e| e["kind"] == "actor_parked").unwrap();
    assert!(
        parked["answer"]
            .as_str()
            .unwrap()
            .contains("self-started answer"),
        "{parked}"
    );
    assert_eq!(parked["answerComplete"], true);
    let inputs = std::fs::read_to_string(log).unwrap();
    assert_eq!(
        inputs
            .lines()
            .filter(|line| serde_json::from_str::<Value>(line).unwrap()["type"] == "user")
            .count(),
        1
    );
}

/// RV1 G1 (S4): a Stop that comes after the turn's result leaves nothing to
/// skip, so the next turn finishes with its answer even when the CLI sends it
/// without an init (a version that does not open every turn with one).
#[test]
fn n10_s4_g1_after_a_stop_past_the_result_a_turn_without_init_still_answers() {
    let root = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_NO_INIT_AFTER_FIRST".into(), "1".into());
    let resources = support::resources_with_environment(root.path(), runner.clone(), sink.clone(), env.clone());
    let actor = Owned(actors::claude::spawn(resources, config("claude-bg", None), 8));
    request_seen(&sink);
    allow(&actor.0);
    let parked = |sink: &support::Sink| {
        sink.0.lock().unwrap().iter().find(|e| e["kind"] == "actor_parked").cloned()
    };
    support::wait_until(|| parked(&sink).is_some());
    assert_eq!(parked(&sink).unwrap()["answerComplete"], true, "the first turn has its result");
    let _ = actor.0.handle.stop();
    let next = Arc::new(support::Sink::default());
    handoff(&actor.0, support::resources_with_environment(root.path(), runner, next.clone(), env), None);
    request_seen(&next);
    allow(&actor.0);
    support::wait_until(|| parked(&next).is_some() || actor.0.completion.try_recv().is_ok());
    let notice = parked(&next).expect("the next turn ended and parked");
    assert_eq!(notice["answerComplete"], true, "its frames were not skipped as the stopped turn's tail: {notice}");
}
