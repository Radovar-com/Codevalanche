//! RV2 Q1 (S40-02 follow-up): a launcher that exits before the agent it
//! started (a shim, `start /b`, a `&` in a script) never makes the job's
//! root exit while that agent still holds the run's output. The helper is
//! the root of every owned job, and it waits for the end of the CLI's
//! stdout and stderr, not only for its direct child, so the root-exit
//! watcher of S40-02 never sees an exit while the agent is still working.
use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
use std::{collections::BTreeMap, path::PathBuf, time::{Duration, Instant}};

fn launch(executable: &str, args: &[&str], cwd: &std::path::Path) -> Launch {
    let mut env = BTreeMap::new();
    for name in ["PATH", "SystemRoot", "ComSpec", "PATHEXT"] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.to_owned(), value);
        }
    }
    Launch {
        helper: PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
        executable: PathBuf::from(executable),
        args: args.iter().map(|a| (*a).to_owned()).collect(),
        cwd: cwd.to_path_buf(),
        env,
    }
}

/// Everything until the exit, with when the agent's last line arrived.
fn until_exit(process: &mut AgentProcess) -> (String, Option<Instant>, Instant) {
    let mut out = String::new();
    let mut last_line = None;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        assert!(Instant::now() < deadline, "no exit within 20 s: {out}");
        match process.recv_timeout(Duration::from_secs(20)).unwrap() {
            ProcessEvent::Stdout(bytes) => {
                out.push_str(&String::from_utf8_lossy(&bytes));
                if out.contains("agent-done") && last_line.is_none() {
                    last_line = Some(Instant::now());
                }
            }
            ProcessEvent::Stderr(_) => {}
            ProcessEvent::Exit(_) => return (out, last_line, Instant::now()),
        }
    }
}

#[cfg(unix)]
#[test]
fn n10_q1_a_launcher_that_exits_first_never_ends_the_root_while_its_agent_works() {
    let cwd = tempfile::tempdir().unwrap();
    let started = Instant::now();
    let mut process = AgentProcess::spawn(launch("/bin/sh", &["-c", "(sleep 1; echo agent-done) & exit 0"], cwd.path())).unwrap();
    let (out, last_line, exited) = until_exit(&mut process);
    assert!(out.contains("agent-done"), "the agent was cut off when its launcher exited (RV2 Q1): {out:?}");
    assert!(last_line.unwrap() <= exited, "the root ended before the agent's last output");
    assert!(exited - started >= Duration::from_millis(900), "the root ended with the launcher, not with the agent");
}

#[cfg(windows)]
#[test]
fn n10_q1_a_launcher_that_exits_first_never_ends_the_root_while_its_agent_works() {
    let cwd = tempfile::tempdir().unwrap();
    let started = Instant::now();
    let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into());
    let mut process = AgentProcess::spawn(launch(&comspec, &["/d", "/c", "start", "/b", "cmd", "/d", "/c", "ping -n 2 127.0.0.1 >nul & echo agent-done"], cwd.path())).unwrap();
    let (out, last_line, exited) = until_exit(&mut process);
    assert!(out.contains("agent-done"), "the agent was cut off when its launcher exited (RV2 Q1): {out:?}");
    assert!(last_line.unwrap() <= exited, "the root ended before the agent's last output");
    assert!(exited - started >= Duration::from_millis(900), "the root ended with the launcher, not with the agent");
}
