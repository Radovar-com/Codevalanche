//! Real app-server protocol fixture under a deliberately blocked durable sink.
//! No provider or model is invoked.
#[path = "support/actors.rs"]
mod support;

use codevalanche_agent_runtime::{
    actors::{self, ActorEventSink, ActorResult, ControlCommand, ControlReply},
    AgentResult,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::time::Duration;

struct GatedSink {
    inner: Arc<support::Sink>,
    held: AtomicBool,
    entered: mpsc::SyncSender<()>,
    release: Mutex<mpsc::Receiver<()>>,
}
impl ActorEventSink for GatedSink {
    fn commit(&self, event: Value) -> AgentResult<()> {
        if event.to_string().contains("pending-0") && !self.held.swap(true, Ordering::SeqCst) {
            self.entered.send(()).unwrap();
            self.release.lock().unwrap().recv().unwrap();
        }
        self.inner.commit(event)
    }
    fn result(&self, result: ActorResult) -> AgentResult<()> {
        self.inner.result(result)
    }
}

#[test]
fn a_native_steer_ack_does_not_block_the_next_live_input_behind_old_journal_output() {
    let temp = support::temporary();
    let (runner, _, release_process) = support::runner();
    release_process.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let (entered, writing) = mpsc::sync_channel(1);
    let (release, blocked) = mpsc::sync_channel(1);
    let mut environment = support::environment();
    environment.insert("FN3_FIXTURE_PENDING_CHUNKS".into(), "2".into());
    let log = temp.path().join("stdin.log");
    environment.insert("FN3_FIXTURE_LOG".into(), log.display().to_string());
    let mut resources = support::resources_with_environment(temp.path(), runner, sink.clone(), environment);
    resources.sink = Arc::new(GatedSink {
        inner: sink.clone(),
        held: AtomicBool::new(false),
        entered,
        release: Mutex::new(blocked),
    });
    let actor = actors::codex::spawn(
        resources,
        actors::codex::CodexRun {
            startup: Default::default(),
            operation: actors::codex::CodexOperation::Turn,
            helper: support::helper(),
            args: vec!["codex".into()],
            initialize: json!({"clientInfo":{"name":"fixture","version":"1"}}),
            thread: actors::codex::ThreadAction::Start(json!({"model":"fixture-model"})),
            turn: json!({"input":[]}),
            known_secrets: vec![],
            base_time_ms: 0,
            image_store: Box::new(|| Box::new(|_| codevalanche_codex_adapter::ImageStoreResult::Unavailable)),
            plugin: None,
        },
        4,
    );
    writing.recv_timeout(Duration::from_secs(5)).unwrap();
    let submit = |id: &str| {
        actor
            .handle
            .submit(ControlCommand::Steer {
                text: format!("follow-up {id}"),
                expected_turn_id: "fixture-turn".into(),
                client_message_id: Some(id.into()),
                attachments: vec![],
            })
            .unwrap()
    };
    let first = submit("first").recv_timeout(Duration::from_secs(1));
    let second = submit("second").recv_timeout(Duration::from_secs(1));
    release.send(()).unwrap();
    actor.handle.retire();
    assert!(
        actor
            .completion
            .recv_timeout(Duration::from_secs(5))
            .unwrap()
            .closure_confirmed
    );
    assert_eq!(first, Ok(ControlReply::Accepted));
    assert_eq!(
        second,
        Ok(ControlReply::Accepted),
        "native input must keep moving while an earlier ACK waits for durable ordering"
    );
    let written = std::fs::read_to_string(log).unwrap();
    assert_eq!(written.lines().filter(|line| line.contains("turn/steer")).count(), 2);
    assert!(!written.contains("turn/interrupt"));
}
