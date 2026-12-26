//! Windows/headless transport stress. Uses the scripted child in the existing
//! process supervisor. No installed application, real provider or user profile.
#[path = "support/actors.rs"]
mod support;

use codevalanche_agent_runtime::actors::{self, ControlCommand, ControlReply};
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};

fn launch(root: &std::path::Path, count: usize) -> (actors::RunningActor, Arc<support::Sink>) {
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    env.insert("FN3_FIXTURE_PENDING_CHUNKS".into(), count.to_string());
    let resources = support::resources_with_environment(root, runner, sink.clone(), env);
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
            collector_options: json!({}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"fixture"}}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    (actor, sink)
}

fn seen(sink: &support::Sink, needle: &str) -> bool {
    sink.0
        .lock()
        .unwrap()
        .iter()
        .rev()
        .take(100)
        .any(|event| event.to_string().contains(needle))
}

#[test]
fn p15_a_flooded_cli_does_not_hold_the_neighbor_or_stop() {
    let heavy = support::temporary();
    let normal = support::temporary();
    // The neighbor waits at its question before the flood begins: on a slow machine
    // its own start took longer than the whole flood.
    let (other, neighbor) = launch(normal.path(), 100);
    support::wait_until(|| seen(&neighbor, "pending-99 "));
    let (busy, flood) = launch(heavy.path(), 100_000);
    support::wait_until(|| seen(&flood, "pending-"));
    assert!(busy.handle.is_alive());
    let initial = flood.0.lock().unwrap().len();
    let start = Instant::now();
    let decision = other
        .handle
        .submit(ControlCommand::Respond {
            id: json!("permission-fixture"),
            result: json!({"behavior":"allow","updatedInput":{"command":"fixture"}}),
            error: None,
        })
        .unwrap();
    assert_eq!(
        decision.recv_timeout(Duration::from_secs(3)).unwrap(),
        ControlReply::Accepted
    );
    let reply = start.elapsed();
    let result = other
        .completion
        .recv_timeout(Duration::from_secs(8))
        .unwrap();
    assert!(
        result.closure_confirmed && result.failure.is_none(),
        "{result:?}"
    );
    let elapsed = start.elapsed();
    // The flood was already pouring before the answer, and goes on after the neighbor has finished.
    let at_finish = flood.0.lock().unwrap().len();
    support::wait_until(|| flood.0.lock().unwrap().len() > at_finish);
    let final_count = flood.0.lock().unwrap().len();
    let stop = Instant::now();
    busy.handle.stop();
    let acknowledged = stop.elapsed();
    let stopped = busy
        .completion
        .recv_timeout(Duration::from_secs(8))
        .unwrap();
    eprintln!("flood events {initial}..{final_count}, neighbor ack={reply:?} completion={elapsed:?}, Stop ack={acknowledged:?} closure={:?}", stop.elapsed());
    assert!(
        stopped.closure_confirmed && !busy.handle.is_alive(),
        "{stopped:?}"
    );
    assert!(acknowledged < Duration::from_secs(1));
    let results = neighbor.1.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert!(matches!(
        results[0].outcome,
        actors::ActorOutcome::Completed
    ));
    assert!(!results[0].answer.is_empty());
    assert!(
        initial <= at_finish && at_finish < final_count,
        "the other actor must run during output, not after it"
    );
}
