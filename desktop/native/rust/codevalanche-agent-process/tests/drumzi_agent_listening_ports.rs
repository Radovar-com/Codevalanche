//! DRUM-ZI 28 Nov 2026: a dev server the agent starts with its own command
//! is a member of the helper's Job; its owner learns the port it listens on,
//! by the folder the agent works in, and forgets it once the agent is closed.
#![cfg(windows)]
use codevalanche_agent_process::{listening_ports, AgentProcess, Launch};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    time::{Duration, Instant},
};

fn launch(executable: &str, args: &[&str], cwd: &std::path::Path) -> Launch {
    let mut env = BTreeMap::new();
    for name in ["PATH", "SystemRoot", "ComSpec", "PATHEXT", "TEMP", "TMP", "USERPROFILE"] {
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

#[test]
fn the_port_a_server_started_by_the_agent_listens_on_is_reported_for_its_folder() {
    let project = tempfile::tempdir().unwrap();
    let port_file = project.path().join("port.txt");
    // The CLI (cmd.exe, the helper's direct child) starts a server, as an agent's command does.
    let server = "$l=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,0);$l.Start();\
        [IO.File]::WriteAllText('port.txt',[string]$l.LocalEndpoint.Port);Start-Sleep -Seconds 120";
    let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "C:\\Windows\\System32\\cmd.exe".into());
    let mut process = AgentProcess::spawn_retaining_children(launch(&comspec, &["/d", "/c", "powershell", "-NoProfile", "-NonInteractive", "-Command", server], project.path())).unwrap();
    let deadline = Instant::now() + Duration::from_secs(30);
    let port = loop {
        if let Some(port) = std::fs::read_to_string(&port_file).ok().and_then(|t| t.trim().parse::<u16>().ok()) { break port }
        assert!(Instant::now() < deadline, "the agent's command did not start its server");
        let _ = process.recv_timeout(Duration::from_millis(50));
    };
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if listening_ports::under(project.path()).iter().any(|row| row.port == port && !row.ipv6) { break }
        assert!(Instant::now() < deadline, "the agent's server port {port} was not reported for its folder: {:?}", listening_ports::under(project.path()));
        let _ = process.recv_timeout(Duration::from_millis(50));
    }
    let elsewhere = tempfile::tempdir().unwrap();
    assert!(listening_ports::under(elsewhere.path()).is_empty(), "another folder's agent reports nothing here");
    process.stop().unwrap();
    assert!(listening_ports::under(project.path()).is_empty(), "a closed agent's server is not listed any more");
}
