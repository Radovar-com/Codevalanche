//! 1.1.69.4 P0b (run_892, 16 Nov 2026): the API refused the turn (HTTP 400,
//! no credits); Claude Code reported it as an error result and waited for
//! the next input. The run kept its process parked as after an answer, and
//! a parked run is settled only for an answer or a Stop, so the Studio said
//! "Working" for ever. A turn that ends in an error is over: the actor ends
//! it as failed, with the CLI's own words, and keeps nothing parked.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{actors::{self, *}, AgentResult};
use serde_json::{json, Value};
use std::{sync::Arc, time::Duration};

#[derive(Default)]
struct ConversationSink(support::Sink);
impl ActorEventSink for ConversationSink {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
    fn result(&self, result: ActorResult) -> AgentResult<()> { self.0.result(result) }
}

#[test]
fn n11694_p0b_an_api_error_ends_the_turn_as_failed_and_parks_nothing() {
    let root = support::temporary();
    let (runner, _, release) = support::guarded_runner();
    release.send(true).unwrap();
    let sink = Arc::new(ConversationSink::default());
    let mut environment = support::environment();
    environment.insert("FN3_FIXTURE_API_ERROR".into(), "1".into());
    let mut resources = support::resources_with_environment(root.path(), runner, Arc::new(support::Sink::default()), environment);
    resources.sink = sink.clone();
    let actor = actors::claude::spawn(resources, actors::claude::ClaudeRun {
        helper: support::helper(), launch_options: json!({"model":"fixture-model","streamInput":true,"extraArgs":["claude"]}),
        collector_options: json!({}), initial_input: json!({"type":"user","message":{"role":"user","content":"hello"}}),
        accepts_effort: true, mcp: None, parked: None, plugin: None,
    }, 4);
    support::wait_until(|| !sink.0.1.lock().unwrap().is_empty());
    assert!(matches!(&sink.0.1.lock().unwrap()[0].outcome, ActorOutcome::Failed(_)), "the turn did not end as failed");
    assert!(
        actor.completion.recv_timeout(Duration::from_secs(10)).is_ok(),
        "the failed turn stayed parked: the run would say Working for ever"
    );
    assert!(!actor.handle.is_retained());
    assert!(!sink.0.0.lock().unwrap().iter().any(|e| e["kind"] == "actor_parked"), "a failed turn is not parked");
}
