//! CC2 — the lifecycle claim: a closed or abandoned session leaves NO surviving
//! process, proven by process inspection rather than by reasoning.
//!
//! The child used here is chosen to be hard, not convenient. Inside the PTY it
//! launches a grandchild in its OWN console (`start ""` without `/b`), so the
//! grandchild is fully detached from the pseudoconsole: breaking the ConPTY
//! pipes cannot signal it, and a `taskkill /T` sweep over live parent-child
//! links would miss it once it re-parents. Only kernel-level job containment
//! collects it.
//!
//! The kill is `taskkill /F /PID <host>` — deliberately WITHOUT `/T`. A tree
//! kill would collect the children by itself and prove nothing about the host.

#![cfg(windows)]

mod common;

use std::time::Duration;

use common::{
    powershell, survivors, unique_token, wait_for_survivors, wait_until_no_survivors, HostClient,
};
use serde_json::json;

/// Starts a session whose shell AND detached grandchild both carry `token`.
/// Returns (client, session_id) once both are confirmed running.
fn session_with_a_detached_grandchild(token: &str) -> (HostClient, String) {
    let mut client = HostClient::start();
    client.handshake();
    // `/k rem <token>` keeps cmd interactive AND puts the token in its command
    // line, so the sweep below covers the shell as well as the grandchild.
    let marker = format!("rem {token}");
    let opened = client.open(1, "cmd.exe", &["/k", &marker], 80, 25);
    let session_id = opened["sessionId"].as_str().expect("sessionId").to_string();

    client
        .wait_for_output(&session_id, ">", Duration::from_secs(45))
        .expect("the cmd prompt must appear inside the pseudoconsole");

    let launch = format!(
        "start \"\" /min powershell -NoProfile -Command \"Start-Sleep -Seconds 900; Write-Output '{token}'\"\r\n"
    );
    client.write_text(2, &session_id, &launch);

    let (count, detail) = wait_for_survivors(token, 2, Duration::from_secs(60));
    assert!(
        count >= 2,
        "the test never got a shell AND a detached grandchild running, so a \
         later 'no survivors' would prove nothing. Sweep said:\n{detail}"
    );
    println!("BEFORE KILL: {detail}");
    (client, session_id)
}

/// conhost.exe processes fathered by the host, identified by (pid, creation
/// time) so that PID recycling cannot make a dead one look alive or vice versa.
fn conhost_children(host_pid: u32) -> Vec<(u32, String)> {
    let script = format!(
        "Get-CimInstance Win32_Process -Filter 'ParentProcessId={host_pid}' | \
         Where-Object {{ $_.Name -eq 'conhost.exe' }} | \
         ForEach-Object {{ Write-Output ('P ' + $_.ProcessId + ' ' + $_.CreationDate.ToString('o')) }}"
    );
    powershell(&script)
        .lines()
        .filter_map(|line| {
            let mut parts = line.trim().split(' ');
            if parts.next()? != "P" {
                return None;
            }
            let pid = parts.next()?.parse::<u32>().ok()?;
            Some((pid, parts.next()?.to_string()))
        })
        .collect()
}

fn same_process_still_alive(pid: u32, creation: &str) -> bool {
    let script = format!(
        "$p = Get-CimInstance Win32_Process -Filter 'ProcessId={pid}'; \
         if ($p) {{ Write-Output $p.CreationDate.ToString('o') }} else {{ Write-Output 'GONE' }}"
    );
    powershell(&script).trim() == creation
}

#[test]
fn a_violently_killed_host_leaves_no_surviving_process() {
    let token = unique_token("kill");
    let (mut client, _session_id) = session_with_a_detached_grandchild(&token);

    let host_pid = client.pid();
    let conhosts = conhost_children(host_pid);
    println!("HOST pid={host_pid} conhost children={conhosts:?}");

    // No cleanup code of ours will run after this line.
    client.kill_violently();

    let (count, detail) = wait_until_no_survivors(&token, Duration::from_secs(45));
    println!("AFTER VIOLENT KILL: {detail}");
    assert_eq!(
        count, 0,
        "a violently killed host left {count} process(es) behind:\n{detail}"
    );

    for (pid, creation) in conhosts {
        assert!(
            !same_process_still_alive(pid, &creation),
            "conhost.exe pid={pid} (created {creation}) outlived the host it backed"
        );
    }
}

#[test]
fn a_crashed_client_cannot_leave_a_live_shell() {
    // "Crashed client" in protocol terms: the host's stdin reaches EOF with
    // sessions still open. The host must exit, and everything must go with it.
    let token = unique_token("eof");
    let (mut client, _session_id) = session_with_a_detached_grandchild(&token);

    client.drop_stdin();

    let (count, detail) = wait_until_no_survivors(&token, Duration::from_secs(45));
    println!("AFTER CLIENT EOF: {detail}");
    assert_eq!(
        count, 0,
        "stdin EOF left {count} process(es) behind:\n{detail}"
    );
}

#[test]
fn closing_a_session_collects_the_whole_tree_including_detached_grandchildren() {
    let token = unique_token("close");
    let (mut client, session_id) = session_with_a_detached_grandchild(&token);

    client.send(json!({ "type": "close", "id": 9, "sessionId": session_id }));
    let closed = client.expect_type("closed", Duration::from_secs(30));
    assert_eq!(closed["sessionId"], session_id.as_str());

    let (count, detail) = wait_until_no_survivors(&token, Duration::from_secs(45));
    println!("AFTER CLOSE: {detail}");
    assert_eq!(count, 0, "close left {count} process(es) behind:\n{detail}");

    // The host itself must still be healthy: closing a session is not a crash.
    client.send(json!({ "type": "ping", "id": 10 }));
    let pong = client.expect_type("pong", Duration::from_secs(10));
    assert_eq!(pong["id"], 10);
}

#[test]
fn the_survivor_sweep_can_actually_see_a_survivor() {
    // A meta-test. Every "no survivors" claim above is worthless if the sweep
    // is blind, so prove the sweep detects a process it was NOT meant to miss,
    // and stops detecting it once that process is gone.
    let token = unique_token("meta");
    let mut probe = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-Command",
            &format!("Start-Sleep -Seconds 120; Write-Output '{token}'"),
        ])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("powershell.exe is present on Windows");

    let (count, detail) = wait_for_survivors(&token, 1, Duration::from_secs(30));
    assert!(
        count >= 1,
        "the sweep failed to see a live process:\n{detail}"
    );

    let _ = probe.kill();
    let _ = probe.wait();
    let (after, detail) = wait_until_no_survivors(&token, Duration::from_secs(30));
    assert_eq!(
        after, 0,
        "the sweep still reports a dead process:\n{detail}"
    );

    // And it must not match itself: the searcher's own command line carries the
    // token only in split form.
    let (self_count, _) = survivors(&token);
    assert_eq!(self_count, 0, "the sweep matched its own process");
}
