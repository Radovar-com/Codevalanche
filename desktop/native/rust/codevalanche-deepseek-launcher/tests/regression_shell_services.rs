//! Regression: "Agent in the box kills servers at end of turn".
//!
//! A dev server that an agent's shell tool starts in the background must
//! outlive the shell command (and therefore the tool call and the turn). It
//! stays owned by the native agent's containment until that owner is stopped.
//! Before the fix the tool host spawned the shell with `AgentProcess::spawn`
//! and called `stop_and_drain` as soon as the shell exited, which tore down
//! the whole contained tree (Windows kill-on-close Job / POSIX process group)
//! including the server. This is the POSIX counterpart of the Windows-only
//! unit test in `src/native/tools.rs`.
#![cfg(unix)]
use codevalanche_deepseek_launcher::native::tools::{Policy, ToolChildren, ToolHost};
use serde_json::json;
use std::{
    collections::BTreeMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Arc},
    time::{Duration, Instant},
};

fn required(name: &str) -> PathBuf {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|path| path.exists())
        .unwrap_or_else(|| panic!("build and set {name}"))
}

fn alive(address_file: &Path) -> bool {
    let Ok(value) = std::fs::read_to_string(address_file) else { return false };
    let Ok(address) = value.trim().parse::<std::net::SocketAddr>() else { return false };
    assert!(address.ip().is_loopback());
    let Ok(mut socket) = std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)) else { return false };
    let _ = socket.set_read_timeout(Some(Duration::from_millis(500)));
    if socket.write_all(b"GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").is_err() {
        return false;
    }
    let mut response = String::new();
    socket.read_to_string(&mut response).is_ok() && response.ends_with("alive")
}

fn wait(what: &str, deadline: Duration, condition: impl Fn() -> bool) {
    let end = Instant::now() + deadline;
    while !condition() {
        assert!(Instant::now() < end, "{what}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn regression_turn_end_keeps_workspace_servers_alive() {
    let root = tempfile::tempdir_in(required("FN3_TEST_ROOT")).unwrap();
    let helper = required("FN3_AGENT_HELPER");
    let fixture = required("FN3_ACTOR_FIXTURE");
    let address = root.path().join("dev-server-address.txt");
    let mut env = BTreeMap::new();
    env.insert("PATH".into(), "/usr/bin:/bin".into());
    env.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address.to_string_lossy().into_owned());
    let children: Arc<ToolChildren> = Arc::default();
    let host = ToolHost {
        workspace: root.path().into(),
        policy: Policy::FullAccess,
        helper,
        env,
        children: children.clone(),
    };
    // An ordinary "start the dev server in the background" shell command.
    let command = format!(
        "'{}' owned-http-child </dev/null >/dev/null 2>&1 & echo shell-finished",
        fixture.display().to_string().replace('\'', "'\\''")
    );
    let began = Instant::now();
    let (ok, output) = host.run("bash", &json!({ "command": command }), &AtomicBool::new(false));
    assert!(ok && output.contains("shell-finished"), "shell tool did not finish: {output}");
    assert!(began.elapsed() < Duration::from_secs(30), "shell tool waited for its background server");
    wait("background dev server never answered (killed together with its shell command?)", Duration::from_secs(5), || alive(&address));

    // The tool call and the turn are over; the tool host itself is dropped.
    drop(host);
    let idle = Instant::now();
    while idle.elapsed() < Duration::from_millis(750) {
        assert!(alive(&address), "end of the shell command / turn killed the agent's dev server");
        std::thread::sleep(Duration::from_millis(50));
    }

    // Stopping the owner (conversation Stop / agent close) still reclaims it.
    children.stop().unwrap();
    wait("stopping the tool owner left its dev server running", Duration::from_secs(5), || !alive(&address));
}

/// n10 NATIV / B2-stop3 (native rule, no-kill rule): Stop during a running
/// command cancels the turn and ends the command's shell, as Ctrl+C does, but
/// the server that command started keeps running until the agent is closed.
#[test]
fn n10_nativ_stop_during_a_command_keeps_the_server_it_started() {
    let root = tempfile::tempdir_in(required("FN3_TEST_ROOT")).unwrap();
    let helper = required("FN3_AGENT_HELPER");
    let fixture = required("FN3_ACTOR_FIXTURE");
    let address = root.path().join("dev-server-address.txt");
    let mut env = BTreeMap::new();
    env.insert("PATH".into(), "/usr/bin:/bin".into());
    env.insert("FN3_FIXTURE_HTTP_ADDRESS".into(), address.to_string_lossy().into_owned());
    let children: Arc<ToolChildren> = Arc::default();
    let host = ToolHost { workspace: root.path().into(), policy: Policy::FullAccess, helper, env, children: children.clone() };
    // The command starts the server and keeps working.
    let command = format!(
        "'{}' owned-http-child </dev/null >/dev/null 2>&1 & echo started; sleep 300",
        fixture.display().to_string().replace('\'', "'\\''")
    );
    let cancel = Arc::new(AtomicBool::new(false));
    let pressed = {
        let cancel = cancel.clone();
        let address = address.clone();
        std::thread::spawn(move || {
            wait("the command did not start its server", Duration::from_secs(10), || alive(&address));
            cancel.store(true, std::sync::atomic::Ordering::Release);
            Instant::now()
        })
    };
    let (ok, output) = host.run("bash", &json!({ "command": command }), &cancel);
    let pressed = pressed.join().unwrap();
    assert!(!ok && output.contains("cancelled"), "Stop opreste comanda in curs (regula nativa: Stop = Ctrl+C): {output}");
    assert!(pressed.elapsed() < Duration::from_secs(10), "Stop opreste comanda fara sa astepte terminarea ei");
    let held = Instant::now();
    while held.elapsed() < Duration::from_secs(2) {
        assert!(alive(&address), "Stop nu opreste serverul pornit de agent (regula fara oprire)");
        std::thread::sleep(Duration::from_millis(50));
    }
    // Closing the agent ends everything it started.
    children.stop().unwrap();
    wait("inchiderea agentului opreste tot ce a pornit", Duration::from_secs(5), || !alive(&address));
}
