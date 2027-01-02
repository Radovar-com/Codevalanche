//! 29 Dec 2026: on a PC with every core busy the helper needed more than 15 s to start, and
//! the agent never started. A helper that is alive is waited for; one that ended is not.
use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
use std::{collections::BTreeMap, path::{Path, PathBuf}, time::{Duration, Instant}};

/// A helper that does `first` before it is the real one, given to it with its arguments.
fn helper(folder: &Path, first: &str) -> PathBuf {
    let real = env!("CARGO_BIN_EXE_codevalanche-agent-process-host");
    let path = folder.join(if cfg!(windows) { "helper.cmd" } else { "helper.sh" });
    if cfg!(windows) {
        std::fs::write(&path, format!("@echo off\r\n{first}\r\n\"{real}\" %*\r\n")).unwrap();
    } else {
        std::fs::write(&path, format!("#!/bin/sh\n{first}\nexec \"{real}\" \"$@\"\n")).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    }
    path
}
fn launch(folder: &Path, first: &str) -> Launch {
    let env = ["PATH", "SystemRoot", "ComSpec", "PATHEXT"].into_iter()
        .filter_map(|name| Some((name.to_owned(), std::env::var(name).ok()?))).collect::<BTreeMap<_, _>>();
    let (executable, args) = if cfg!(windows) {
        (std::env::var("ComSpec").unwrap(), vec!["/d", "/c", "echo started"])
    } else {
        ("/bin/sh".to_owned(), vec!["-c", "echo started"])
    };
    Launch {
        helper: helper(folder, first),
        executable: executable.into(),
        args: args.into_iter().map(str::to_owned).collect(),
        cwd: folder.to_path_buf(),
        env,
    }
}

#[test]
fn a_helper_that_needs_longer_than_15_seconds_still_starts_the_agent() {
    let folder = tempfile::tempdir().unwrap();
    let slow = if cfg!(windows) { "ping -n 18 127.0.0.1 >nul" } else { "sleep 17" };
    let mut process = AgentProcess::spawn(launch(folder.path(), slow)).unwrap();
    let mut said = String::new();
    while !said.contains("started") {
        if let ProcessEvent::Stdout(bytes) = process.recv_timeout(Duration::from_secs(20)).unwrap() {
            said.push_str(&String::from_utf8_lossy(&bytes));
        }
    }
    process.stop().unwrap();
}

#[test]
fn a_helper_that_ends_before_it_starts_the_agent_is_refused_at_once() {
    let folder = tempfile::tempdir().unwrap();
    let began = Instant::now();
    let refused = AgentProcess::spawn(launch(folder.path(), "exit 3")).err().expect("the helper ended");
    assert_eq!(refused.to_string(), "contained helper exited during handshake");
    assert!(began.elapsed() < Duration::from_secs(10), "it does not wait for a helper that is gone");
}
