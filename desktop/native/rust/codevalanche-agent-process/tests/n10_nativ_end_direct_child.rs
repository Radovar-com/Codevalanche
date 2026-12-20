//! n10 NATIV / B2-stop3 (native rule, no-kill rule): a person's Stop during a
//! one-shot CLI's turn ends only the CLI, as Ctrl+C does in a terminal. What
//! the agent started (a dev server) stays in the same Job until the agent is
//! closed.
use codevalanche_agent_process::{AgentProcess, Launch};
use std::{collections::BTreeMap, path::PathBuf};
#[cfg(any(unix, windows))]
#[allow(unused_imports)]
use std::time::{Duration, Instant};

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

#[cfg(unix)]
fn alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the pid exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

#[cfg(unix)]
#[test]
fn n10_nativ_stop_ends_only_the_cli_and_keeps_what_it_started() {
    let cwd = tempfile::tempdir().unwrap();
    let pid_file = cwd.path().join("server.pid");
    let script = format!("sleep 300 </dev/null >/dev/null 2>&1 & echo $! > '{}'; exec sleep 300", pid_file.display());
    let mut process = AgentProcess::spawn_retaining_children(launch("/bin/sh", &["-c", &script], cwd.path())).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    let server = loop {
        if let Some(pid) = std::fs::read_to_string(&pid_file).ok().and_then(|t| t.trim().parse::<i32>().ok()) { break pid }
        assert!(Instant::now() < deadline, "the CLI did not start its server");
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(process.child_exit_code().is_none());
    assert!(process.end_direct_child().unwrap(), "o containere pastrata poate opri doar CLI-ul (regula nativa)");
    let deadline = Instant::now() + Duration::from_secs(10);
    while process.child_exit_code().is_none() {
        let _ = process.recv_timeout(Duration::from_millis(20));
        assert!(Instant::now() < deadline, "Stop trebuie sa opreasca CLI-ul (regula nativa: Stop = Ctrl+C)");
    }
    let held = Instant::now();
    while held.elapsed() < Duration::from_secs(2) {
        assert!(alive(server), "Stop nu opreste ce a pornit agentul (regula fara oprire)");
        let _ = process.recv_timeout(Duration::from_millis(50));
    }
    assert!(!process.closure_confirmed());
    // Closing the agent ends everything it started.
    process.stop().unwrap();
    assert!(process.closure_confirmed());
    let deadline = Instant::now() + Duration::from_secs(10);
    while alive(server) {
        // A reaped zombie is gone; an unreaped one is no longer running.
        let state = std::fs::read_to_string(format!("/proc/{server}/stat")).unwrap_or_default();
        if state.split_whitespace().nth(2) == Some("Z") { break }
        assert!(Instant::now() < deadline, "inchiderea agentului opreste tot ce a pornit");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn n10_nativ_an_unretained_process_never_ends_only_its_cli() {
    let cwd = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    let mut process = AgentProcess::spawn(launch("/bin/sh", &["-c", "sleep 30"], cwd.path())).unwrap();
    #[cfg(windows)]
    let mut process = AgentProcess::spawn(launch("cmd.exe", &["/c", "ping -n 30 127.0.0.1 >NUL"], cwd.path())).unwrap();
    assert!(!process.end_direct_child().unwrap(), "fara containere pastrata, comanda nu se trimite");
    process.stop().unwrap();
}

#[cfg(windows)]
fn alive(pid: u32) -> bool {
    use windows_sys::Win32::{Foundation::CloseHandle, System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION}};
    // SAFETY: the handle is closed before returning.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() { return false }
        let mut code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut code) != 0;
        CloseHandle(handle);
        ok && code == 259
    }
}

/// Windows: an npm CLI runs as the child of its `.cmd` shim (cmd.exe). Stop
/// ends the shim and the CLI under it; the server the CLI started stays.
#[cfg(windows)]
#[test]
fn n10_nativ_stop_ends_the_cli_under_its_cmd_shim_and_keeps_what_it_started() {
    let cwd = tempfile::tempdir().unwrap();
    let cli_pid = cwd.path().join("cli.pid");
    let server_pid = cwd.path().join("server.pid");
    let shim = cwd.path().join("cli.cmd");
    let script = format!(
        "$s = Start-Process -FilePath ping.exe -ArgumentList '-n','300','127.0.0.1' -WindowStyle Hidden -PassThru; Set-Content -LiteralPath '{}' $s.Id; Set-Content -LiteralPath '{}' $PID; Start-Sleep 300",
        server_pid.display(), cli_pid.display()
    );
    std::fs::write(&shim, format!("@echo off\r\npowershell.exe -NoProfile -NonInteractive -Command \"{script}\"\r\n")).unwrap();
    let mut process = AgentProcess::spawn_retaining_children(launch(&shim.display().to_string(), &[], cwd.path())).unwrap();
    let read = |path: &std::path::Path| std::fs::read_to_string(path).ok().and_then(|t| t.trim().parse::<u32>().ok());
    let deadline = Instant::now() + Duration::from_secs(30);
    let (cli, server) = loop {
        if let (Some(cli), Some(server)) = (read(&cli_pid), read(&server_pid)) { break (cli, server) }
        assert!(Instant::now() < deadline, "the CLI did not start its server");
        std::thread::sleep(Duration::from_millis(50));
    };
    assert!(process.end_direct_child().unwrap());
    let deadline = Instant::now() + Duration::from_secs(10);
    while process.child_exit_code().is_none() || alive(cli) {
        let _ = process.recv_timeout(Duration::from_millis(20));
        assert!(Instant::now() < deadline, "Stop trebuie sa opreasca CLI-ul de sub shim (regula nativa: Stop = Ctrl+C)");
    }
    let held = Instant::now();
    while held.elapsed() < Duration::from_secs(2) {
        assert!(alive(server), "Stop nu opreste ce a pornit agentul (regula fara oprire)");
        let _ = process.recv_timeout(Duration::from_millis(50));
    }
    process.stop().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while alive(server) {
        assert!(Instant::now() < deadline, "inchiderea agentului opreste tot ce a pornit");
        std::thread::sleep(Duration::from_millis(20));
    }
}
