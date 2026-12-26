//! "Automatic" on a Claude Code session that already ran: the CLI is told the
//! model a new session would start on before the message is written, whether it
//! was started again on that session or kept since the last message.
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, *},
    ports::ModelReservation,
    AgentResult,
};
use serde_json::{json, Value};
use std::{path::Path, sync::Arc, time::Duration};

const SESSION: &str = "11111111-1111-4111-8111-111111111111";

#[derive(Default)]
struct KeptSink(support::Sink);
impl ActorEventSink for KeptSink {
    fn retain_idle_process(&self) -> bool { true }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
    fn result(&self, result: ActorResult) -> AgentResult<()> { self.0.result(result) }
}
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> { Ok(Box::new(())) }
}

struct World {
    root: tempfile::TempDir,
    runner: Arc<dyn codevalanche_agent_process::HelperRunner>,
    environment: std::collections::BTreeMap<String, String>,
}
impl World {
    /// `settings`: a file with the CLI's settings, or what the fixture does instead of answering.
    fn new(settings: &str) -> Self {
        let root = support::temporary();
        let (runner, _, release) = support::runner();
        release.send(true).unwrap();
        let mut environment = support::environment();
        environment.insert("FN3_FIXTURE_LOG".into(), root.path().join("input.jsonl").display().to_string());
        let settings = if settings.starts_with('{') {
            std::fs::write(root.path().join("settings.json"), settings).unwrap();
            root.path().join("settings.json").display().to_string()
        } else {
            settings.into()
        };
        environment.insert("FN3_FIXTURE_CLAUDE_SETTINGS".into(), settings);
        Self { root, runner, environment }
    }
    fn resources(&self, model: &str, sink: Arc<KeptSink>) -> ActorResources {
        let unused = Arc::new(support::Sink::default());
        let mut resources = support::resources_with_environment(self.root.path(), self.runner.clone(), unused, self.environment.clone());
        let mut facts = resources.model.facts().clone();
        facts.choice.model_id = model.into();
        let model: Arc<dyn ModelReservation> =
            Arc::new(support::Model { facts, root: self.root.path().into(), env: self.environment.clone() });
        resources.model = model;
        resources.sink = sink;
        resources
    }
    fn spawn(&self, model: &str, resume: bool, mode: &str, sink: Arc<KeptSink>) -> RunningActor {
        actors::claude::spawn(self.resources(model, sink), actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":model,"sessionId":SESSION,"resume":resume,"streamInput":true,
                "skipReasoningValidation":true,"permissionMode":mode,"extraArgs":["claude-handoff"]}),
            collector_options: json!({}),
            initial_input: message("first"),
            accepts_effort: false,
            mcp: None,
            parked: None,
            plugin: None,
        }, 4)
    }
}
fn message(text: &str) -> Value {
    json!({"type":"user","message":{"role":"user","content":text}})
}
/// What the CLI received, in order: a control request by its subtype and the model it names.
fn received(root: &Path) -> Vec<String> {
    std::fs::read_to_string(root.join("input.jsonl")).unwrap_or_default().lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .map(|frame| match frame["type"].as_str() {
            Some("user") => frame["message"]["content"].as_str().unwrap().to_owned(),
            _ => [frame["request"]["subtype"].as_str(), frame["request"]["model"].as_str()].into_iter().flatten().collect::<Vec<_>>().join(" "),
        })
        .collect()
}
fn answered(sink: &KeptSink) {
    support::wait_until(|| sink.0.0.lock().unwrap().iter().any(|event| event["kind"] == "actor_parked"));
    let events = sink.0.0.lock().unwrap();
    assert!(events.iter().any(|event| event["kind"] == "actor_parked" && event["answer"] == "fixture answer"), "{events:?}");
    assert!(!events.iter().any(|event| event.to_string().contains("Set model to")), "the CLI's own line is no part of the turn: {events:?}");
}
fn close(actor: RunningActor) {
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(10)).unwrap().closure_confirmed);
}

#[test]
fn a_resumed_session_is_told_the_default_before_its_message() {
    for (settings, mode, expected) in [
        (r#"{"model":"from-settings"}"#, "default", vec!["get_settings", "set_model from-settings", "first"]),
        (r#"{"model":"from-settings"}"#, "bypassPermissions", vec!["initialize", "get_settings", "set_model from-settings", "first"]),
        ("{}", "default", vec!["get_settings", "set_model default", "first"]),
        // A CLI that cannot say keeps the session's model, and gets the message.
        ("refuse", "default", vec!["get_settings", "first"]),
    ] {
        let world = World::new(settings);
        let sink = Arc::new(KeptSink::default());
        let actor = world.spawn("", true, mode, sink.clone());
        answered(&sink);
        assert_eq!(received(world.root.path()), expected);
        close(actor);
    }
}

#[test]
fn a_new_session_and_a_chosen_model_are_left_alone() {
    for (model, resume) in [("", false), ("chosen-model", true)] {
        let world = World::new(r#"{"model":"from-settings"}"#);
        let sink = Arc::new(KeptSink::default());
        let actor = world.spawn(model, resume, "default", sink.clone());
        answered(&sink);
        assert_eq!(received(world.root.path()), ["first"], "{model:?} {resume}");
        close(actor);
    }
}

#[test]
fn a_kept_cli_follows_the_settings_of_each_message() {
    let world = World::new(r#"{"model":"before"}"#);
    let first = Arc::new(KeptSink::default());
    let actor = world.spawn("", false, "default", first.clone());
    answered(&first);
    support::wait_until(|| actor.handle.is_retained());
    std::fs::write(world.root.path().join("settings.json"), r#"{"model":"after"}"#).unwrap();
    let second = Arc::new(KeptSink::default());
    let reply = actor.handle.submit(ControlCommand::ClaudeHandoff(Box::new(actors::claude::ClaudeHandoff {
        resources: world.resources("", second.clone()),
        authority: Box::new(Transfer),
        initial_input: message("second"),
        collector_options: json!({}),
        accepts_effort: false,
        mcp: None,
        parked: None,
    }))).unwrap();
    assert_eq!(reply.recv_timeout(Duration::from_secs(5)).unwrap(), ControlReply::Accepted);
    answered(&second);
    assert_eq!(received(world.root.path()), ["first", "get_settings", "set_model after", "second"]);
    close(actor);
}

#[test]
fn a_stop_ends_the_wait_for_a_silent_cli_and_sends_nothing() {
    let world = World::new("silent");
    let sink = Arc::new(KeptSink::default());
    let actor = world.spawn("", true, "default", sink.clone());
    support::wait_until(|| received(world.root.path()) == ["get_settings"]);
    actor.handle.stop();
    let done = actor.completion.recv_timeout(Duration::from_secs(10)).expect("the Stop does not wait for the CLI");
    assert!(done.closure_confirmed, "{done:?}");
    assert_eq!(received(world.root.path()), ["get_settings"], "no message after the Stop");
}
