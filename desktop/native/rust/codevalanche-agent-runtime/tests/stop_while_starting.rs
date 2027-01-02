//! 29 Dec 2026: on a PC too busy to run it, the helper of an agent can take long to start.
//! A Stop pressed meanwhile ends the start at once: there is no CLI yet to be asked.
#[path = "support/actors.rs"]
mod support;

use codevalanche_agent_runtime::actors::{self, claude::ClaudeRun};
use serde_json::json;
use std::{path::{Path, PathBuf}, sync::Arc, time::{Duration, Instant}};

/// Keeps its CLI after the turn, as the app does: its Stop is otherwise the CLI's own.
struct Kept(support::Sink);
impl actors::ActorEventSink for Kept {
    fn retain_idle_process(&self) -> bool { true }
    fn result(&self, result: actors::ActorResult) -> codevalanche_agent_runtime::AgentResult<()> { self.0.result(result) }
    fn commit(&self, event: serde_json::Value) -> codevalanche_agent_runtime::AgentResult<()> { self.0.commit(event) }
}
/// Alive, and never gets as far as the agent.
fn helper_still_starting(folder: &Path) -> PathBuf {
    let path = folder.join(if cfg!(windows) { "helper.cmd" } else { "helper.sh" });
    std::fs::write(&path, if cfg!(windows) { "@%SystemRoot%\\System32\\ping.exe -n 60 127.0.0.1 >nul\r\n" } else { "#!/bin/sh\nexec sleep 60\n" }).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    path
}

#[test]
fn a_stop_while_the_agent_is_still_starting_ends_the_start_at_once() {
    let temp = support::temporary();
    let (runner, captured, release) = support::runner();
    release.send(true).unwrap();
    let mut resources = support::resources(temp.path(), runner, Arc::new(support::Sink::default()));
    resources.sink = Arc::new(Kept(support::Sink::default()));
    let actor = actors::claude::spawn(resources, ClaudeRun {
        helper: helper_still_starting(temp.path()),
        launch_options: json!({"model":"fixture-model","streamInput":true}),
        collector_options: json!({"replayUserMessages":true}),
        initial_input: json!({"type":"user","message":{"role":"user","content":"initial"}}),
        accepts_effort: false,
        mcp: None,
        parked: None,
        plugin: None,
    }, 4);
    captured.recv_timeout(Duration::from_secs(10)).unwrap();
    let pressed = Instant::now();
    actor.handle.stop();
    let done = actor.completion.recv_timeout(Duration::from_secs(10)).expect("the Stop waited for the start");
    assert!(done.closure_confirmed, "nothing is left running: {done:?}");
    assert!(pressed.elapsed() < Duration::from_secs(10));
}
