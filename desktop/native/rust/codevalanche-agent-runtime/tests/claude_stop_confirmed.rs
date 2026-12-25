//! N10 (23 Dec 2026): a Stop is confirmed by the CLI, not by the interrupt written to it. Until
//! then the stopped agent may still write files, so no other agent is given its work.
#[path = "support/actors.rs"]
mod support;

use codevalanche_agent_runtime::{
    actors,
    ports::*,
    AgentResult,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::{Duration, Instant}};

struct Model {
    facts: ModelFacts,
    root: PathBuf,
    env: std::collections::BTreeMap<String, String>,
}
impl ModelReservation for Model {
    fn facts(&self) -> &ModelFacts { &self.facts }
    fn assert_current(&self) -> AgentResult<()> { Ok(()) }
    fn admit_turn(&self) -> AgentResult<()> { Ok(()) }
    fn launch_material(&self, args: &[String]) -> AgentResult<LaunchMaterial> {
        let probe = support::fixture().parent().unwrap().join(format!("fn3_claude_steer_probe{}", std::env::consts::EXE_SUFFIX));
        Ok(LaunchMaterial { executable: probe, args: args.to_vec(), cwd: self.root.clone(), environment: self.env.clone() })
    }
}
/// The app keeps an agent's CLI between turns.
struct Kept(support::Sink);
const NEXT: &str = "22222222-2222-4222-8222-222222222222";
impl ActorEventSink for Kept {
    fn retain_idle_process(&self) -> bool { true }
    fn send_message_uuid(&self) -> Option<&str> { Some(NEXT) }
    fn result(&self, result: actors::ActorResult) -> AgentResult<()> { self.0.result(result) }
    fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
}
use actors::ActorEventSink;

struct Transfer;
impl actors::parked::RetainedHandoffAuthority for Transfer {
    fn transfer(&self) -> AgentResult<Box<dyn codevalanche_agent_process::SetupGuard>> { Ok(Box::new(())) }
}

struct Run { temp: tempfile::TempDir, sink: Arc<Kept>, actor: actors::RunningActor, gate: PathBuf }

fn resources(root: &std::path::Path, mode: &str, sink: Arc<Kept>) -> actors::ActorResources {
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let mut env = support::environment();
    env.insert("FN3_STEER_MODE".into(), mode.into());
    env.insert("FN3_FIXTURE_LOG".into(), root.join("stdin.log").to_string_lossy().into_owned());
    env.insert("FN3_REPLAY_GATE".into(), root.join("may-end").to_string_lossy().into_owned());
    let mut resources = support::resources(root, runner, Arc::new(support::Sink::default()));
    resources.sink = sink;
    resources.model = Arc::new(Model { facts: resources.model.facts().clone(), root: root.into(), env });
    resources
}
fn start(mode: &str) -> Run {
    let run = spawn(mode);
    support::wait_until(|| events(&run).iter().any(|e| e["type"] == "evidence" && e.to_string().contains("before text")));
    run
}
fn spawn(mode: &str) -> Run {
    let temp = support::temporary();
    let sink = Arc::new(Kept(support::Sink::default()));
    let gate = temp.path().join("may-end");
    let resources = resources(temp.path(), mode, sink.clone());
    let actor = actors::claude::spawn(resources, actors::claude::ClaudeRun {
        helper: support::helper(),
        launch_options: json!({"model":"fixture-model","streamInput":true}),
        collector_options: json!({"replayUserMessages":true}),
        initial_input: json!({"type":"user","message":{"role":"user","content":"initial"}}),
        accepts_effort: false,
        mcp: None,
        parked: None,
        plugin: None,
    }, 4);
    Run { temp, sink, actor, gate }
}
fn events(run: &Run) -> Vec<Value> { run.sink.0 .0.lock().unwrap().clone() }
fn stop(run: &Run) {
    assert!(!run.actor.handle.stop_unconfirmed(), "nothing was stopped yet");
    run.actor.handle.stop();
    assert!(run.actor.handle.stop_unconfirmed(), "from the press on, before the actor's thread reads it");
    support::wait_until(|| events(run).iter().any(|e| e["kind"] == "actor_parked" && e["reason"] == "foreground_stopped"));
}

#[test]
fn a_cli_that_ignores_the_stop_stays_unconfirmed_until_it_is_closed() {
    let run = start("stop-ignored");
    stop(&run);
    assert!(run.actor.completion.recv_timeout(Duration::from_secs(4)).is_err(), "not closed before it had time to answer");
    assert!(run.actor.handle.stop_unconfirmed(), "the interrupt was written, and never answered");
    // Nobody asks for it again: the CLI is closed by itself.
    let done = run.actor.completion.recv_timeout(Duration::from_secs(45)).unwrap();
    assert!(done.closure_confirmed, "{done:?}");
    support::wait_until(|| !run.actor.handle.stop_unconfirmed());
}

#[test]
fn a_stop_is_confirmed_when_the_cli_ends_the_turn_and_its_process_is_kept() {
    let run = start("stop-taken");
    stop(&run);
    assert!(run.actor.handle.stop_unconfirmed(), "the CLI took the interrupt; its turn is still open");
    std::fs::write(&run.gate, b"ready").unwrap();
    support::wait_until(|| !run.actor.handle.stop_unconfirmed());
    assert!(run.actor.handle.is_retained(), "the CLI is kept for the next message");
    run.actor.handle.stop();
    assert!(!run.actor.handle.stop_unconfirmed(), "a Stop with no turn open has nothing to confirm");
    run.actor.handle.retire();
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
}

/// It answered the interrupt and never ended the turn: closed like one that ignores it, never confirmed by the clock.
#[test]
fn a_cli_that_takes_the_stop_and_never_reports_the_end_is_closed_after_a_while() {
    let run = start("stop-taken");
    stop(&run);
    let done = run.actor.completion.recv_timeout(Duration::from_secs(50)).unwrap();
    assert!(done.closure_confirmed, "{done:?}");
    support::wait_until(|| !run.actor.handle.stop_unconfirmed());
}

/// The CLI answered the interrupt, its turn is still open (the gate is shut) and its process lives.
/// Mandate 3.5: nobody may take the work over until the turn ended or the process closed.
#[test]
fn rec_a_turn_still_open_is_not_confirmed_by_the_clock() {
    let run = start("stop-taken");
    stop(&run);
    let ended = run.actor.completion.recv_timeout(Duration::from_secs(5));
    assert!(ended.is_err(), "the gate is shut and the run ended: {ended:?}");
    let (alive, unconfirmed) = (run.actor.handle.is_alive(), run.actor.handle.stop_unconfirmed());
    std::fs::write(&run.gate, b"ready").unwrap();
    run.actor.handle.retire();
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    assert!(!alive || unconfirmed, "alive, its turn never ended, and the stop counts as confirmed");
}

fn next_message(resources: actors::ActorResources) -> actors::controls::ControlCommand {
    actors::controls::ControlCommand::ClaudeHandoff(Box::new(actors::claude::ClaudeHandoff {
        resources,
        authority: Box::new(Transfer),
        initial_input: json!({"type":"user","uuid":NEXT,"message":{"role":"user","content":"next"}}),
        collector_options: json!({"replayUserMessages":true}),
        accepts_effort: false,
        mcp: None,
        parked: None,
    }))
}
/// N20: the next message to the CLI that `run` kept, and the answer its turn ends with.
fn next_answer(run: &Run, mode: &str) -> Value {
    let sink = Arc::new(Kept(support::Sink::default()));
    let reply = run.actor.handle.submit(next_message(resources(run.temp.path(), mode, sink.clone()))).unwrap();
    assert_eq!(reply.recv_timeout(Duration::from_secs(5)).unwrap(), actors::controls::ControlReply::Accepted);
    let parked = || sink.0 .0.lock().unwrap().iter().find(|e| e["kind"] == "actor_parked").cloned();
    support::wait_until(|| parked().is_some());
    assert!(!sink.0 .0.lock().unwrap().iter().any(|e| e.to_string().contains("stale")), "nothing of the old turn is in the new one");
    run.actor.handle.retire();
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    parked().unwrap()["answer"].clone()
}
fn leftovers_seen(run: &Run) {
    support::wait_until(|| events(run).iter().any(|e| e["kind"] == "retained_frame" && e["frame"]["result"] == "stale text"));
}

#[test]
fn what_a_stopped_turn_still_sends_is_not_the_answer_to_the_next_message() {
    let run = start("leftover-stop");
    stop(&run);
    leftovers_seen(&run);
    assert_eq!(next_answer(&run, "leftover-stop"), "after text");
}

#[test]
fn a_result_sent_again_after_a_turn_is_not_the_answer_to_the_next_message() {
    let run = start("leftover-answer");
    support::wait_until(|| run.actor.handle.is_retained());
    std::fs::write(&run.gate, b"ready").unwrap();
    leftovers_seen(&run);
    assert_eq!(next_answer(&run, "leftover-answer"), "after text");
}

/// A Claude Code that opened a turn without an init left the message waiting with no end and no
/// error. The message sent back, or a result that names it, says that the turn is this one's.
#[test]
fn a_turn_without_an_init_still_answers_and_shows_nothing_of_the_old_one() {
    for mode in ["leftover-answer-no-init", "leftover-answer-named"] {
        let run = start(mode);
        support::wait_until(|| run.actor.handle.is_retained());
        std::fs::write(&run.gate, b"ready").unwrap();
        leftovers_seen(&run);
        assert_eq!(next_answer(&run, mode), "after text", "{mode}");
    }
    for mode in ["leftover-stop-no-init", "leftover-stop-named"] {
        let run = start(mode);
        stop(&run);
        leftovers_seen(&run);
        assert_eq!(next_answer(&run, mode), "after text", "{mode}");
    }
}

/// Claude Code 2.0.76, 2.0.77 and 2.1.2 refuse the message after a background command with an
/// error and no init, then exit. The person reads that error, not only that the run stopped.
#[test]
fn an_error_that_opens_no_turn_is_told_in_the_clis_own_words() {
    struct Told(Kept, std::sync::Mutex<Vec<(Option<String>, bool)>>);
    impl ActorEventSink for Told {
        fn retain_idle_process(&self) -> bool { true }
        fn send_message_uuid(&self) -> Option<&str> { Some(NEXT) }
        fn result(&self, result: actors::ActorResult) -> AgentResult<()> { self.0.result(result) }
        fn commit(&self, event: Value) -> AgentResult<()> { self.0.commit(event) }
        fn claude_child_report(&self, report: codevalanche_agent_runtime::runtime::claude_failure::ChildReport) -> AgentResult<()> {
            self.1.lock().unwrap().push((report.collector_failure, report.failure_in_cli_words));
            Ok(())
        }
    }
    let run = start("refused-next");
    support::wait_until(|| run.actor.handle.is_retained());
    let sink = Arc::new(Told(Kept(support::Sink::default()), Default::default()));
    let mut next = resources(run.temp.path(), "refused-next", Arc::new(Kept(support::Sink::default())));
    next.sink = sink.clone();
    let reply = run.actor.handle.submit(next_message(next)).unwrap();
    assert_eq!(reply.recv_timeout(Duration::from_secs(5)).unwrap(), actors::controls::ControlReply::Accepted);
    run.actor.completion.recv_timeout(Duration::from_secs(15)).unwrap();
    let told = sink.1.lock().unwrap().clone();
    assert!(matches!(&told[..], [(Some(words), true)] if words.contains("only prompt commands are supported")), "{told:?}");
    assert!(!format!("{told:?} {:?}", sink.0 .0 .0.lock().unwrap()).contains("aB3xQ9mK2p"), "a key in that error is hidden: {told:?}");
}

/// N49: a Stop in a conversation's first second is read before the CLI's init. That init is the
/// stopped turn's own, not a turn Claude Code began by itself.
#[test]
fn a_stop_before_the_first_init_opens_no_run_of_its_own() {
    let run = spawn("stop-before-init");
    run.actor.handle.enable_harness_turns();
    support::wait_until(|| std::fs::read_to_string(run.temp.path().join("stdin.log")).is_ok_and(|sent| sent.contains("initial")));
    stop(&run);
    support::wait_until(|| !run.actor.handle.stop_unconfirmed());
    assert!(!events(&run).iter().any(|e| e["kind"] == "harness_turn"), "nobody asked for another run");
    assert_eq!(next_answer(&run, "stop-before-init"), "after text");
}
