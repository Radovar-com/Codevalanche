#[path = "support/actors.rs"]
mod support;
use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
fn launch(root: &std::path::Path, mode: &str) -> Launch {
    Launch {
        helper: support::helper(),
        executable: PathBuf::from(
            std::env::var_os("FN3_GEMINI_FIXTURE").expect("FN3_GEMINI_FIXTURE required"),
        ),
        args: vec!["--fixture-mode".into(), mode.into()],
        cwd: root.into(),
        env: support::environment(),
    }
}
#[test]
fn direct_exit_is_opt_in_and_visible_before_inherited_pipe_eof() {
    let tmp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let mut process = AgentProcess::spawn_with_helper_runner_observing_child_exit(
        launch(tmp.path(), "retained-pipe"),
        runner,
        Box::new(|| Ok(Box::new(()))),
    )
    .unwrap();
    process.write(b"work").unwrap();
    process.close_stdin().unwrap();
    let deadline = Instant::now() + Duration::from_secs(4);
    while process.child_exit_code().is_none() && Instant::now() < deadline {
        let _ = process.recv_timeout(Duration::from_millis(10));
    }
    let exit = process.child_exit_code();
    let tail = process.stop_and_drain().unwrap();
    assert_eq!(exit, Some(0));
    assert!(process.closure_confirmed());
    assert!(tail
        .iter()
        .all(|e| !matches!(e,ProcessEvent::Exit(code) if *code!=0)));
}
#[test]
fn ordinary_constructor_retains_original_event_contract() {
    let tmp = support::temporary();
    let (runner, _, release) = support::runner();
    release.send(true).unwrap();
    let mut process = AgentProcess::spawn_with_helper_runner(
        launch(tmp.path(), "success"),
        runner,
        Box::new(|| Ok(Box::new(()))),
    )
    .unwrap();
    process.write(b"work").unwrap();
    process.close_stdin().unwrap();
    let mut code = None;
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        if let Ok(ProcessEvent::Exit(exit)) = process.recv_timeout(Duration::from_millis(10)) {
            code = Some(exit);
            break;
        }
    }
    assert_eq!(process.child_exit_code(), None);
    process.stop_and_drain().unwrap();
    assert_eq!(code, Some(0));
}
