//! CC1 — proof that this is a REAL terminal, not a pipe wearing the name.
//!
//! A program that only echoes proves nothing: `cmd /c echo hi` behaves
//! identically through a pipe. The honest test drives a program that *asks the
//! OS whether it is attached to a console* and reports the answer, run twice —
//! once through this host's ConPTY, once through an ordinary redirected pipe —
//! and compares. It then resizes the live session and asks the SAME running
//! program again, which only a real pseudoconsole can answer differently.

#![cfg(windows)]

mod common;

use std::process::{Command, Stdio};
use std::time::Duration;

use common::{strip_ansi, HostClient};
use serde_json::json;

/// `Write-Output ('W=' + ... )` — the echo of this line cannot match the
/// result regex, because after `W=` the echo has a quote, not a digit.
const PROBE: &str = "Write-Output ('W=' + $Host.UI.RawUI.WindowSize.Width + ';H=' + $Host.UI.RawUI.WindowSize.Height + ';R=' + [Console]::IsOutputRedirected)";

fn parse_probe(text: &str) -> Vec<(u32, u32, String)> {
    // Deliberately hand-rolled rather than regex: no dependency, and the shape
    // is fixed. Finds every `W=<n>;H=<n>;R=<word>`.
    let mut found = Vec::new();
    let cleaned = strip_ansi(text);
    for start in cleaned.match_indices("W=").map(|(index, _)| index) {
        let rest = &cleaned[start + 2..];
        let Some(semicolon) = rest.find(';') else {
            continue;
        };
        let Ok(width) = rest[..semicolon].parse::<u32>() else {
            continue;
        };
        let Some(height_part) = rest[semicolon + 1..].strip_prefix("H=") else {
            continue;
        };
        let Some(second) = height_part.find(';') else {
            continue;
        };
        let Ok(height) = height_part[..second].parse::<u32>() else {
            continue;
        };
        let Some(redirected_part) = height_part[second + 1..].strip_prefix("R=") else {
            continue;
        };
        let redirected: String = redirected_part
            .chars()
            .take_while(|character| character.is_ascii_alphabetic())
            .collect();
        if redirected.is_empty() {
            continue;
        }
        found.push((width, height, redirected));
    }
    found
}

/// Accumulates PTY output until a probe RESULT (not its echo) parses out.
/// `want_width` lets a caller insist on the post-resize answer rather than
/// accepting a stale pre-resize one still sitting in the scrollback.
fn poll_probe(
    client: &HostClient,
    session_id: &str,
    timeout: Duration,
    want_width: Option<u32>,
) -> (u32, u32, String) {
    let deadline = std::time::Instant::now() + timeout;
    let mut text = String::new();
    while std::time::Instant::now() < deadline {
        text.push_str(&client.collect_output(session_id, Duration::from_millis(400)));
        let matches = parse_probe(&text);
        let hit = match want_width {
            Some(wanted) => matches.into_iter().find(|(width, _, _)| *width == wanted),
            None => matches.into_iter().next_back(),
        };
        if let Some(entry) = hit {
            return entry;
        }
    }
    panic!("no probe result within {timeout:?}; PTY output so far was {text:?}");
}

#[test]
fn the_same_program_reports_a_terminal_here_and_a_pipe_through_stdio() {
    // ---- A: the same probe through an ordinary redirected pipe ------------
    let piped = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NoLogo",
            "-NonInteractive",
            "-Command",
            PROBE,
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .expect("powershell.exe is present on Windows");
    let piped_text = String::from_utf8_lossy(&piped.stdout).to_string();
    let piped_probe = parse_probe(&piped_text);
    assert!(
        !piped_probe.is_empty(),
        "the pipe run produced no probe line; raw output was {piped_text:?}"
    );
    let (_, _, piped_redirected) = piped_probe[0].clone();

    // ---- B: the same probe through this host's ConPTY ---------------------
    let mut client = HostClient::start();
    client.handshake();
    let opened = client.open(1, "powershell.exe", &["-NoProfile", "-NoLogo"], 100, 30);
    let session_id = opened["sessionId"].as_str().expect("sessionId").to_string();

    // Wait for the REPL to be ready before typing at it.
    client
        .wait_for_output(&session_id, "PS ", Duration::from_secs(45))
        .expect("the PowerShell prompt must appear inside the pseudoconsole");

    client.write_text(2, &session_id, &format!("{PROBE}\r\n"));
    // Poll the PARSED form, never the raw text: the terminal echoes the typed
    // command, and the echo contains the literal `;R=` too. Waiting for the
    // substring would match the echo and read nothing.
    let (width, height, conpty_redirected) =
        poll_probe(&client, &session_id, Duration::from_secs(60), None);

    println!("PIPE   -> R={piped_redirected}");
    println!("CONPTY -> W={width} H={height} R={conpty_redirected}");

    assert_eq!(
        piped_redirected, "True",
        "through a pipe, PowerShell must report stdout as redirected"
    );
    assert_eq!(
        conpty_redirected, "False",
        "through a real ConPTY, the SAME program must report a terminal"
    );
    assert_ne!(
        piped_redirected, conpty_redirected,
        "if these agree, nothing about a pseudoconsole was demonstrated"
    );
    assert_eq!(
        (width, height),
        (100, 30),
        "the live program sees the viewport the session was opened with"
    );

    // ---- C: resize the LIVE session; the running program must notice ------
    client.send(json!({
        "type": "resize",
        "id": 3,
        "sessionId": session_id,
        "cols": 132,
        "rows": 44,
    }));
    let ack = client.expect_type("ack", Duration::from_secs(10));
    assert_eq!(ack["id"], 3);

    client.write_text(4, &session_id, &format!("{PROBE}\r\n"));
    let (new_width, new_height, _) =
        poll_probe(&client, &session_id, Duration::from_secs(60), Some(132));
    println!("CONPTY AFTER RESIZE -> W={new_width} H={new_height}");
    assert_eq!(
        (new_width, new_height),
        (132, 44),
        "a resize must reach the already-running program, not just the host"
    );

    client.send(json!({ "type": "close", "id": 5, "sessionId": session_id }));
    client.expect_type("closed", Duration::from_secs(15));
}
