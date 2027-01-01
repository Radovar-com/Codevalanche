//! L5e: every prompt written to a native process goes out under its source's
//! hold (`managedGuard.send` / `.adopt`): the first prompt, a steer, and the
//! input a later run hands to a parked process. A source that no longer takes
//! new prompts refuses the write (the steer waits for a next turn, an adoption
//! is refused and the process stays parked); the hold is released after the
//! write. The Claude CLI is the fixture; the source is a counting stand-in
//! (the real source guard is replayed in `native_source_launch`).
#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_runtime::{
    actors::{self, ControlCommand, ControlReply},
    ports::*,
    AgentError, AgentResult,
};
use serde_json::json;
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

const DENIED: &str = "managed_connection_new_run_unavailable";

#[derive(Default)]
struct Source {
    deny: AtomicBool,
    taken: AtomicUsize,
    held: AtomicUsize,
}
struct Counted(Arc<Source>);
impl Drop for Counted {
    fn drop(&mut self) {
        self.0.held.fetch_sub(1, Ordering::SeqCst);
    }
}
/// A model reservation whose source is the counting stand-in.
struct Guarded {
    inner: Arc<dyn ModelReservation>,
    source: Arc<Source>,
}
impl ModelReservation for Guarded {
    fn facts(&self) -> &ModelFacts {
        self.inner.facts()
    }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        self.inner.launch_material(args)
    }
    fn assert_current(&self) -> AgentResult<()> {
        self.inner.assert_current()
    }
    fn hold_prompt(&self) -> AgentResult<PromptHold> {
        if self.source.deny.load(Ordering::SeqCst) {
            return Err(AgentError::new(409, DENIED, DENIED));
        }
        self.source.taken.fetch_add(1, Ordering::SeqCst);
        self.source.held.fetch_add(1, Ordering::SeqCst);
        Ok(PromptHold::of(Counted(self.source.clone())))
    }
}
fn guarded(mut resources: actors::ActorResources, source: &Arc<Source>) -> actors::ActorResources {
    resources.model = Arc::new(Guarded { inner: resources.model.clone(), source: source.clone() });
    resources
}

// ---- the first prompt and a steer (the live-steer probe CLI)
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
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        Ok(LaunchMaterial { executable: probe(), args: args.to_vec(), cwd: self.root.clone(), environment: self.env.clone() })
    }
}
fn probe() -> PathBuf {
    support::fixture().parent().unwrap().join(format!("fn3_claude_steer_probe{}", std::env::consts::EXE_SUFFIX))
}
struct Run {
    _temp: tempfile::TempDir,
    sink: Arc<support::Sink>,
    actor: actors::RunningActor,
    log: PathBuf,
}
fn start(source: &Arc<Source>) -> Run {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let sink = Arc::new(support::Sink::default());
    let log = temp.path().join("stdin.log");
    let mut env = support::environment();
    env.insert("FN3_STEER_MODE".into(), "fallback".into());
    env.insert("FN3_FIXTURE_LOG".into(), log.to_string_lossy().into_owned());
    let mut resources = support::resources(temp.path(), runner, sink.clone());
    resources.model = Arc::new(SteerModel { facts: resources.model.facts().clone(), root: temp.path().into(), env });
    let actor = actors::claude::spawn(
        guarded(resources, source),
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model":"fixture-model","streamInput":true}),
            collector_options: json!({"replayUserMessages":false}),
            initial_input: json!({"type":"user","message":{"role":"user","content":"initial"}}),
            accepts_effort: false,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    Run { _temp: temp, sink, actor, log }
}
fn live(run: &Run) {
    support::wait_until(|| run.sink.0.lock().unwrap().iter().any(|e| e["type"] == "evidence" && e.to_string().contains("before text")));
}
fn steer(run: &Run) -> ControlReply {
    run.actor
        .handle
        .submit(ControlCommand::Steer { text: "hello".into(), expected_turn_id: String::new(), client_message_id: Some("m1".into()), attachments: vec![] })
        .unwrap()
        .recv_timeout(Duration::from_secs(5))
        .unwrap()
}

#[test]
fn the_first_prompt_and_a_steer_are_each_sent_under_the_sources_hold() {
    let source = Arc::new(Source::default());
    let run = start(&source);
    live(&run);
    // The first prompt took its hold and gave it back.
    assert_eq!((source.taken.load(Ordering::SeqCst), source.held.load(Ordering::SeqCst)), (1, 0));
    assert_eq!(steer(&run), ControlReply::Accepted);
    assert_eq!((source.taken.load(Ordering::SeqCst), source.held.load(Ordering::SeqCst)), (2, 0));
    let done = run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert_eq!(done.failure, None, "{done:?}");
    assert!(std::fs::read_to_string(&run.log).unwrap().contains("hello"));
}

#[test]
fn a_source_that_stopped_taking_prompts_leaves_a_steer_for_the_next_turn() {
    let source = Arc::new(Source::default());
    let run = start(&source);
    live(&run);
    source.deny.store(true, Ordering::SeqCst);
    assert_eq!(steer(&run), ControlReply::NextTurn);
    assert!(!std::fs::read_to_string(&run.log).unwrap_or_default().contains("hello"), "nothing was written");
    assert!(!run.sink.0.lock().unwrap().iter().any(|e| e["kind"] == "steer_ack"));
    run.actor.handle.retire();
    assert!(run.actor.completion.recv_timeout(Duration::from_secs(10)).unwrap().closure_confirmed);
}

#[test]
fn a_source_that_stopped_taking_prompts_spawns_nothing() {
    let source = Arc::new(Source::default());
    source.deny.store(true, Ordering::SeqCst);
    let run = start(&source);
    let done = run.actor.completion.recv_timeout(Duration::from_secs(10)).unwrap();
    assert_eq!(done.failure.as_deref(), Some(DENIED));
    assert!(!run.log.exists(), "the CLI never started");
}

// ---- the input a later run hands to a parked process
struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> {
        Ok(Box::new(()))
    }
}
fn handoff(resources: actors::ActorResources, input: serde_json::Value) -> actors::claude::ClaudeHandoff {
    actors::claude::ClaudeHandoff { resources, authority: Box::new(Transfer), initial_input: input, collector_options: json!({}), accepts_effort: true, mcp: None, parked: None }
}
fn adopt(actor: &actors::RunningActor, handoff: actors::claude::ClaudeHandoff) -> ControlReply {
    actor.handle.submit(ControlCommand::ClaudeHandoff(Box::new(handoff))).unwrap().recv_timeout(Duration::from_secs(3)).unwrap()
}

#[test]
fn an_adopting_run_whose_source_refuses_leaves_the_process_parked() {
    let temp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let first = Arc::new(support::Sink::default());
    let actor = actors::claude::spawn(
        support::resources(temp.path(), runner.clone(), first.clone()),
        actors::claude::ClaudeRun {
            helper: support::helper(),
            launch_options: json!({"model": "fixture-model", "streamInput": true, "extraArgs": ["claude-bg"]}),
            collector_options: json!({}),
            initial_input: json!({"type": "user"}),
            accepts_effort: true,
            mcp: None,
            parked: None,
            plugin: None,
        },
        4,
    );
    support::wait_until(|| first.0.lock().unwrap().iter().any(|e| e["kind"] == "native_request"));
    actor
        .handle
        .submit(ControlCommand::Respond { id: json!("permission-fixture"), result: json!({"behavior": "allow", "updatedInput": {}}), error: None })
        .unwrap()
        .recv_timeout(Duration::from_secs(3))
        .unwrap();
    support::wait_until(|| actor.handle.is_retained());

    let source = Arc::new(Source::default());
    source.deny.store(true, Ordering::SeqCst);
    let refused = adopt(&actor, handoff(guarded(support::resources(temp.path(), runner.clone(), Arc::new(support::Sink::default())), &source), json!({"type": "user"})));
    assert_eq!(refused, ControlReply::Refused(DENIED.into()));
    assert!(actor.handle.is_retained(), "the process is still parked");
    // Adopting a turn the CLI began by itself writes no prompt: the source is not asked.
    assert_eq!(source.taken.load(Ordering::SeqCst), 0);
    // The same source, allowed again: the adoption goes through, once, and the hold is released.
    source.deny.store(false, Ordering::SeqCst);
    let accepted = adopt(&actor, handoff(guarded(support::resources(temp.path(), runner, Arc::new(support::Sink::default())), &source), json!({"type": "user"})));
    assert_eq!(accepted, ControlReply::Accepted);
    assert_eq!((source.taken.load(Ordering::SeqCst), source.held.load(Ordering::SeqCst)), (1, 0));
    actor.handle.retire();
    assert!(actor.completion.recv_timeout(Duration::from_secs(10)).unwrap().closure_confirmed);
}
