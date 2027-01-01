#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, ActorOutcome, ControlCommand, ControlReply},
    ports::*,
    AgentResult,
};
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

fn probe() -> PathBuf {
    support::fixture().parent().unwrap().join(format!(
        "fn3_claude_named_probe{}",
        std::env::consts::EXE_SUFFIX
    ))
}
struct SteerModel {
    facts: ModelFacts,
    root: PathBuf,
    env: std::collections::BTreeMap<String, String>,
}
impl ModelReservation for SteerModel {
    fn facts(&self) -> &ModelFacts {
        &self.facts
    }
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
    fn admit_turn(&self) -> AgentResult<()> {
        Ok(())
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial {
            executable: probe(),
            args: args.to_vec(),
            cwd: self.root.clone(),
            environment: self.env.clone(),
        })
    }
}
struct Run {
    _temp: tempfile::TempDir,
    sink: Arc<support::Sink>,
    actor: actors::RunningActor,
}

const INITIAL_UUID: &str = "22222222-2222-4222-8222-222222222222";

struct ClaimedSend(Arc<support::Sink>);
impl actors::ActorEventSink for ClaimedSend {
    fn send_message_uuid(&self) -> Option<&str> {
        Some(INITIAL_UUID)
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        actors::ActorEventSink::commit(self.0.as_ref(), event)
    }
    fn result(&self, result: actors::ActorResult) -> AgentResult<()> {
        actors::ActorEventSink::result(self.0.as_ref(), result)
    }
}

fn start(mode: &str) -> Run {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let mut env = support::environment();
    env.insert("FN3_STEER_MODE".into(), mode.into());
    let mut resources = support::resources(temp.path(), runner, sink.clone());
    resources.model = Arc::new(SteerModel {
        facts: resources.model.facts().clone(),
        root: temp.path().into(),
        env,
    });
    resources.sink = Arc::new(ClaimedSend(sink.clone()));
    let actor = actors::claude::spawn(
        resources,
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true}),
            collector_options: json!({"replayUserMessages":true}),
            initial_input: json!({"uuid":INITIAL_UUID,"type":"user","message":{"role":"user","content":"initial"}}),
            accepts_effort: false,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    Run {
        _temp: temp,
        sink,
        actor,
    }
}
fn events(run: &Run) -> Vec<Value> {
    run.sink.0.lock().unwrap().clone()
}
fn steer(run: &Run, id: Option<&str>) -> ControlReply {
    steer_text(run, id, "hello")
}
fn steer_text(run: &Run, id: Option<&str>, text: &str) -> ControlReply {
    run.actor
        .handle
        .submit(ControlCommand::Steer {
            text: text.into(),
            expected_turn_id: String::new(),
            client_message_id: id.map(str::to_owned),
            attachments: vec![],
        })
        .unwrap()
        .recv_timeout(Duration::from_secs(5))
        .unwrap()
}
fn finish(run: &Run) -> ActorOutcome {
    let completion = run
        .actor
        .completion
        .recv_timeout(Duration::from_secs(15))
        .unwrap();
    assert!(completion.closure_confirmed, "{completion:?}");
    assert_eq!(completion.failure, None);
    run.sink.1.lock().unwrap().last().unwrap().outcome.clone()
}

fn wait_initial(run: &Run) {
    support::wait_until(|| {
        events(run)
            .iter()
            .any(|e| e["type"] == "evidence" && e.to_string().contains("before text"))
    });
}

fn check_named_follow_up(mode: &str, same_turn: bool) {
    let run = start(mode);
    wait_initial(&run);
    assert_eq!(steer(&run, Some("follow-up")), ControlReply::Accepted);
    let settled = support::within(Duration::from_secs(10), || {
        !run.sink.1.lock().unwrap().is_empty()
            || events(&run).iter().any(|e| e["content"]["subtype"] == "status")
    });
    let completed = !run.sink.1.lock().unwrap().is_empty();
    if !completed {
        let _ = run.actor.handle.stop();
    }
    let outcome = finish(&run);
    let all = events(&run);
    let pickups: Vec<_> = all.iter().filter(|e| e["kind"] == "steer_picked_up").collect();
    assert_eq!(pickups.len(), 1);
    assert_eq!(pickups[0]["pickup"]["messageId"], "follow-up");
    assert_eq!(pickups[0]["pickup"]["sameTurn"], same_turn);
    assert!(settled && completed, "the last result must finish the run without Stop");
    assert!(outcome == ActorOutcome::Completed);
    let results = run.sink.1.lock().unwrap();
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].answer, "before text\n\nafter text");
    let native: Vec<_> = all.iter().filter(|e| e["content"]["type"] == "result").collect();
    assert_eq!(native.len(), if same_turn { 1 } else { 2 });
    assert_eq!(native.last().unwrap()["content"]["result"], "after text");
}

#[test]
fn a_follow_up_answered_in_its_own_turn_completes_the_run() {
    check_named_follow_up("split-results", false);
}

#[test]
fn a_shared_result_completes_the_run_after_an_unrelated_result() {
    check_named_follow_up("shared-result", true);
}
