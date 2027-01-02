//! A Codex CLI that never answers `initialize`, or dies before answering it, is
//! started again once, before anything reached the model; a Stop in that silence
//! starts nothing more, and a CLI that dies during the turn is never repeated.
#[path = "support/actors.rs"]
mod support;
include!("support/initialize.rs");
/// A release build waits the real limit for each silent start, and here there are two at most.
const TWO_SILENT_STARTS: Duration = Duration::from_secs(
    if cfg!(debug_assertions) { 0 } else { 2 * codevalanche_agent_process::STILL_STARTING.as_secs() } + HOSTED_MACHINE_WAIT.as_secs());
fn start(dir: &Path, silent: usize) -> (RunningActor, Arc<Sink>) { start_failing(dir, silent, Fails::Silent) }
fn start_failing(dir: &Path, silent: usize, fails: Fails) -> (RunningActor, Arc<Sink>) {
    std::env::set_var("CODEVALANCHE_TEST_CODEX_STARTUP_MS", "800");
    launch_codex(dir, silent, fails, 0)
}

#[test]
fn a_silent_initialize_starts_the_cli_again_once_and_the_turn_runs() {
    let temp = support::temporary();
    let (actor, sink) = start(temp.path(), 1);
    let done = actor.completion.recv_timeout(TWO_SILENT_STARTS).expect("actor ends");
    assert_eq!(done.failure, None, "the second CLI answers, so the run succeeds");
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 2, "one restart, no more");
    let methods = lines(&temp.path().join("methods.log"));
    assert_eq!(methods.iter().filter(|m| *m == "initialize").count(), 2);
    assert_eq!(methods.iter().filter(|m| *m == "turn/start").count(), 1, "the prompt reaches the model once");
    assert_eq!(methods.iter().filter(|m| *m == "initialized").count(), 1);
    assert!(sink.steps.lock().unwrap().iter().any(|s| s == "cli_respawned_after_initialize_timeout"));
    assert!(sink.results.lock().unwrap().iter().any(|r| matches!(r.outcome, ActorOutcome::Completed)));
}

#[test]
fn a_cli_silent_twice_fails_as_a_startup_timeout_after_one_restart() {
    let temp = support::temporary();
    let (actor, _sink) = start(temp.path(), 2);
    let done = actor.completion.recv_timeout(TWO_SILENT_STARTS).expect("actor ends");
    assert_eq!(done.failure.as_deref(), Some("codex_startup_timeout"));
    assert!(done.closure_confirmed, "both silent CLIs are closed");
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 2);
    assert!(!lines(&temp.path().join("methods.log")).iter().any(|m| m == "turn/start"));
}

#[test]
fn a_stop_during_the_silence_starts_nothing_again() {
    let temp = support::temporary();
    let (actor, sink) = start(temp.path(), 1);
    support::wait_until(|| lines(&temp.path().join("methods.log")).iter().any(|m| m == "initialize"));
    let _ = actor.handle.stop();
    let _ = actor.completion.recv_timeout(HOSTED_MACHINE_WAIT).expect("actor ends");
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 1, "a Stop is never followed by a restart");
    assert!(!sink.steps.lock().unwrap().iter().any(|s| s == "cli_respawned_after_initialize_timeout"));
    assert!(!lines(&temp.path().join("methods.log")).iter().any(|m| m == "turn/start"));
}

#[test]
fn a_cli_that_dies_at_initialize_is_started_again_once_and_the_turn_runs() {
    let temp = support::temporary();
    let (actor, sink) = start_failing(temp.path(), 1, Fails::DiesAtInitialize);
    let done = actor.completion.recv_timeout(Duration::from_secs(20)).expect("actor ends");
    assert_eq!(done.failure, None, "the second CLI answers, so the run succeeds");
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 2, "one restart, no more");
    let methods = lines(&temp.path().join("methods.log"));
    assert_eq!(methods.iter().filter(|m| *m == "turn/start").count(), 1, "the prompt reaches the model once");
    assert!(sink.steps.lock().unwrap().iter().any(|s| s == "cli_respawned_after_startup_exit"));
    assert!(sink.results.lock().unwrap().iter().any(|r| matches!(r.outcome, ActorOutcome::Completed)));
}

#[test]
fn a_cli_that_dies_twice_at_initialize_fails_after_one_restart() {
    let temp = support::temporary();
    let (actor, _sink) = start_failing(temp.path(), 2, Fails::DiesAtInitialize);
    let done = actor.completion.recv_timeout(Duration::from_secs(20)).expect("actor ends");
    assert!(done.failure.is_some());
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 2);
    assert!(!lines(&temp.path().join("methods.log")).iter().any(|m| m == "turn/start"));
}

#[test]
fn a_cli_that_dies_once_the_prompt_was_sent_is_not_started_again() {
    let temp = support::temporary();
    let (actor, _sink) = start_failing(temp.path(), 1, Fails::DiesAtTurn);
    let _ = actor.completion.recv_timeout(Duration::from_secs(20)).expect("actor ends");
    assert_eq!(lines(&temp.path().join("spawns.log")).len(), 1, "the prompt is never sent twice");
    let methods = lines(&temp.path().join("methods.log"));
    assert_eq!(methods.iter().filter(|m| *m == "turn/start").count(), 1);
}
