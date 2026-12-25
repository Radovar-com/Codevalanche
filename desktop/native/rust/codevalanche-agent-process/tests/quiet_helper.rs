//! The helper of a quiet CLI sleeps until something happens instead of looking
//! 20 times a second. What it is asked meanwhile, and the CLI's exit, still
//! arrive at once: neither may wait for the loop's five second safety net.
use codevalanche_agent_process::{turn_processes, AgentProcess, Launch};
use std::{collections::BTreeMap, path::{Path, PathBuf}, time::{Duration, Instant}};

/// Well under the safety net, well over what a busy PC needs.
const AT_ONCE: Duration = Duration::from_secs(4);

fn launch(windows: &str, unix: &str, cwd: &Path) -> Launch {
    let mut env = BTreeMap::new();
    for name in ["PATH", "SystemRoot", "ComSpec", "PATHEXT"] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.to_owned(), value);
        }
    }
    let (executable, args) = if cfg!(windows) {
        (std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into()), vec!["/d".to_owned(), "/c".into(), windows.into()])
    } else {
        ("/bin/sh".to_owned(), vec!["-c".to_owned(), unix.into()])
    };
    Launch {
        helper: PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
        executable: PathBuf::from(executable),
        args,
        cwd: cwd.to_path_buf(),
        env,
    }
}

#[test]
fn a_quiet_cli_does_not_hold_back_an_answer_about_its_turn() {
    let cwd = tempfile::tempdir().unwrap();
    let mut process = AgentProcess::spawn_retaining_children(launch("ping -n 60 127.0.0.1 >nul", "exec sleep 60", cwd.path())).unwrap();
    for _ in 0..3 {
        let answer = process
            .turn_answer(turn_processes::TurnBegan::at(turn_processes::clock()), Duration::from_millis(950))
            .unwrap();
        assert!(answer.is_some(), "no answer within 950 ms while the CLI was quiet");
    }
    process.stop().unwrap();
    assert!(process.closure_confirmed());
}

/// The CLI ends and what it started lives on: its exit is told at once, the
/// questions after it are answered at once, and the rest ends with Stop.
#[test]
fn an_exit_that_leaves_a_process_behind_is_told_at_once() {
    let cwd = tempfile::tempdir().unwrap();
    let started = Instant::now();
    let mut process = AgentProcess::spawn_retaining_children(launch(
        "start /b ping -n 60 127.0.0.1 >nul",
        "sleep 60 >/dev/null 2>&1 </dev/null & exit 0",
        cwd.path(),
    ))
    .unwrap();
    while process.child_exit_code().is_none() {
        assert!(started.elapsed() < AT_ONCE, "the exit of the CLI was not told");
        let _ = process.recv_timeout(Duration::from_millis(20));
    }
    assert!(!process.closure_confirmed(), "what the CLI started is still running");
    let answer = process
        .turn_answer(turn_processes::TurnBegan::at(0), Duration::from_millis(950))
        .unwrap();
    assert!(answer.is_some(), "no answer within 950 ms after the CLI exited");
    process.stop().unwrap();
    assert!(process.closure_confirmed());
}
