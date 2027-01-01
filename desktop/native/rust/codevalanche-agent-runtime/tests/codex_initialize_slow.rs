//! A busy machine may not schedule the CLI for 25 s. There is no test deadline override in this test process.
#[path = "support/actors.rs"]
mod support;
include!("support/initialize.rs");

#[test]
fn the_first_codex_process_can_take_25_seconds_to_answer_initialize() {
    let temp = support::temporary();
    let dir = temp.path();
    let (actor, sink) = launch_codex(dir, 0, Fails::Silent, 25_000);
    let done = actor.completion.recv_timeout(HOSTED_MACHINE_WAIT).expect("actor ends");
    assert_eq!(done.failure, None);
    assert_eq!(lines(&dir.join("spawns.log")).len(), 1);
    assert_eq!(lines(&dir.join("methods.log")).iter().filter(|m| *m == "turn/start").count(), 1);
    assert!(!sink.steps.lock().unwrap().iter().any(|s| s.starts_with("cli_respawned")));
}
