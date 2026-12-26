//! Ctrl+C, and the escalation behind it, against real ConPTY children.
//!
//! WHAT WENT WRONG, so the next reader does not have to re-derive it.
//!
//! `interrupt` was `write_bytes(&[0x03])` and was ACKNOWLEDGED on every call
//! while the foreground command carried on. The byte was never the problem: the
//! pseudoconsole turned it into a `CTRL_C_EVENT` exactly as documented. What
//! was missing is that Windows has a per-process attribute meaning "ignore
//! Ctrl+C", set by `SetConsoleCtrlHandler(NULL, TRUE)`, and that attribute is
//! INHERITED BY CHILD PROCESSES. Whatever launched the host had it set, so
//! every shell the host spawned inherited it, and every process on the
//! pseudoconsole ignored a Ctrl+C that was being delivered correctly.
//!
//! Measured 2026-09-03 against this host, one `ping -n 30 127.0.0.1` per run:
//!
//! | mechanism                                              | child stopped |
//! |--------------------------------------------------------|---------------|
//! | `write_bytes(&[0x03])`, attribute inherited              | NO (8 more replies) |
//! | `GenerateConsoleCtrlEvent(CTRL_C, 0)` from an attached helper | NO      |
//! | `GenerateConsoleCtrlEvent(CTRL_BREAK, 0)` from an attached helper | NO  |
//! | `write_bytes(&[0x03])` after `SetConsoleCtrlHandler(NULL, FALSE)` | YES, first reply, `^C` printed |
//!
//! The helper-process route is therefore NOT the fix and is not shipped: it
//! fails for the same reason the byte did, and it would add a second executable
//! and a console attach/detach race to a host whose whole point is containment.
//!
//! These cases are the regression fence. `ctrl_c_...` fails if
//! `enable_ctrl_c_for_children` is deleted; `the_escalation_...` fails if the
//! job-membership kill is.

#![cfg(windows)]

mod common;

use std::time::Duration;

use common::{strip_ansi, unique_token, wait_until_no_survivors, HostClient};
use serde_json::json;

/// A cmd shell with a prompt nothing else prints, so "the prompt came back"
/// is a countable fact rather than a guess about a screen.
const PROMPT: &str = "CVPTYPROMPT>";

struct Session {
    client: HostClient,
    session_id: String,
    /// Everything the session has ever printed, ANSI-stripped. The harness's
    /// own readers consume frames, so occurrences must be accumulated here or
    /// a before/after comparison silently loses its "before".
    transcript: String,
}

impl Session {
    fn open() -> Self {
        let mut client = HostClient::start();
        client.handshake();
        let opened = client.open(1, "cmd.exe", &["/k", "prompt CVPTYPROMPT$G"], 80, 25);
        let session_id = opened["sessionId"].as_str().expect("sessionId").to_string();
        let mut session = Self {
            client,
            session_id,
            transcript: String::new(),
        };
        session
            .absorb_until(PROMPT, Duration::from_secs(45))
            .expect("the shell must reach its prompt");
        session
    }

    /// Reads until `needle` appears in output produced SINCE the last absorb,
    /// appending everything seen to the transcript either way.
    fn absorb_until(&mut self, needle: &str, timeout: Duration) -> Result<(), String> {
        match self
            .client
            .wait_for_output(&self.session_id, needle, timeout)
        {
            Ok(text) => {
                self.transcript.push_str(&text);
                Ok(())
            }
            Err(text) => {
                self.transcript.push_str(&text);
                Err(self.transcript.clone())
            }
        }
    }

    fn absorb_for(&mut self, window: Duration) {
        let text = self.client.collect_output(&self.session_id, window);
        self.transcript.push_str(&text);
    }

    fn occurrences(&self, needle: &str) -> usize {
        strip_ansi(&self.transcript).matches(needle).count()
    }

    fn run(&mut self, id: u64, command: &str) {
        let session_id = self.session_id.clone();
        self.client
            .write_text(id, &session_id, &format!("{command}\r\n"));
        self.client
            .wait_for(Duration::from_secs(10), |frame| {
                frame["type"] == "ack" && frame["id"] == id
            })
            .unwrap_or_else(|seen| panic!("the write was never acknowledged; saw {seen:#?}"));
    }
}

/// The defect this file exists for: a real foreground command, a real Ctrl+C,
/// and a shell that is still there afterwards.
#[test]
fn ctrl_c_stops_the_running_foreground_command_and_leaves_the_shell_usable() {
    let mut session = Session::open();
    let prompts_before = session.occurrences(PROMPT);

    // `ping` is the child because it is unambiguous in both directions: while
    // it runs it prints a reply a second, and when it is interrupted it stops
    // printing them. "Still running" cannot be mistaken for "finished".
    session.run(2, "ping -n 30 127.0.0.1");
    session
        .absorb_until("Reply from", Duration::from_secs(30))
        .expect("the foreground child must actually start");
    let replies_before = session.occurrences("Reply from");

    let session_id = session.session_id.clone();
    session.client.send(json!({
        "type": "interrupt", "id": 3, "sessionId": session_id,
    }));
    session
        .client
        .wait_for(Duration::from_secs(10), |frame| {
            frame["type"] == "ack" && frame["id"] == 3
        })
        .unwrap_or_else(|seen| panic!("interrupt was not acknowledged; saw {seen:#?}"));

    // The prompt returning is the child having died AND the shell having
    // survived, which is the whole contract of an interrupt.
    session
        .absorb_until(PROMPT, Duration::from_secs(10))
        .unwrap_or_else(|transcript| {
            panic!(
                "Ctrl+C did not stop the foreground command. \
                 The host acknowledged `interrupt` and `ping` kept going — see \
                 `enable_ctrl_c_for_children` in conpty.rs.\nTranscript:\n{transcript}"
            )
        });
    assert!(
        session.occurrences(PROMPT) > prompts_before,
        "a fresh prompt is what proves the shell outlived the command"
    );

    // And the ping really stopped rather than merely being outrun: eight
    // seconds is eight more replies if it is alive.
    let replies_at_interrupt = session.occurrences("Reply from");
    session.absorb_for(Duration::from_secs(8));
    assert_eq!(
        session.occurrences("Reply from"),
        replies_at_interrupt,
        "the interrupted child must emit nothing further (it had emitted {replies_before} \
         replies when the interrupt was sent)"
    );

    // The shell is not merely alive, it is USABLE.
    session.run(4, "echo CVPTYAFTERINTERRUPT");
    session
        .absorb_until("CVPTYAFTERINTERRUPT", Duration::from_secs(20))
        .expect("the shell must still run commands after an interrupt");
}

/// Writes a script whose process makes ITSELF immune to Ctrl+C, the same way
/// the host used to be immune by accident: `SetConsoleCtrlHandler(NULL, TRUE)`.
///
/// A real file rather than a `-Command` string because the P/Invoke has to
/// survive two levels of quoting (cmd, then the PTY) intact, and because the
/// token in the FILE NAME is what puts it on the child's command line, where
/// the survivor sweep can see it. `TreatControlCAsInput` was tried first and is
/// not enough: PowerShell's engine cancels `Start-Sleep` anyway, so the child
/// died to the interrupt and the escalation had nothing left to prove.
fn write_ctrl_c_immune_script(token: &str) -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("cvpty-{token}.ps1"));
    let script = format!(
        "Add-Type -Namespace CvPty -Name Ctrl -MemberDefinition '\
[DllImport(\"kernel32.dll\")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);'\n\
[void][CvPty.Ctrl]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)\n\
Write-Output 'CVIGNORING{token}'\n\
Start-Sleep -Seconds 90\n"
    );
    std::fs::write(&path, script).expect("the temp directory is writable");
    path
}

/// A child that has taken Ctrl+C away from itself is exactly the case an
/// interrupt cannot answer, and exactly why the escalation exists.
#[test]
fn the_escalation_kills_a_child_that_ignores_ctrl_c_and_still_keeps_the_shell() {
    let token = unique_token("ESC");
    let script = write_ctrl_c_immune_script(&token);
    let mut session = Session::open();

    session.run(
        2,
        &format!(
            "powershell -NoProfile -ExecutionPolicy Bypass -File \"{}\"",
            script.display()
        ),
    );
    session
        .absorb_until(&format!("CVIGNORING{token}"), Duration::from_secs(60))
        .expect("the ignoring child must announce itself before it blocks");

    // Step one is still an interrupt, and it is expected to fail here. That is
    // the point of a bounded grace: the escalation is what happens after an
    // honest attempt, not instead of one.
    let session_id = session.session_id.clone();
    session.client.send(json!({
        "type": "interrupt", "id": 3, "sessionId": session_id,
    }));
    session
        .client
        .wait_for(Duration::from_secs(10), |frame| {
            frame["type"] == "ack" && frame["id"] == 3
        })
        .unwrap_or_else(|seen| panic!("interrupt was not acknowledged; saw {seen:#?}"));
    // The bounded grace. The child is still there afterwards — that is the
    // whole premise, and asserting it is what stops this case from passing for
    // the wrong reason if the child ever becomes interruptible.
    session.absorb_for(Duration::from_secs(3));
    let prompts_after_interrupt = session.occurrences(PROMPT);
    let (still_running, detail) = common::survivors(&token);
    assert_eq!(
        still_running, 1,
        "the premise of this case is a child the interrupt could not stop:\n{detail}"
    );

    // Step two: the escalation.
    session.client.send(json!({
        "type": "terminate", "id": 4, "sessionId": session_id,
    }));
    let terminated = session
        .client
        .wait_for(Duration::from_secs(15), |frame| {
            frame["type"] == "terminated" && frame["id"] == 4
        })
        .unwrap_or_else(|seen| panic!("terminate was not answered; saw {seen:#?}"));
    assert!(
        terminated["terminated"].as_u64().unwrap_or(0) >= 1,
        "the escalation must report the foreground processes it killed: {terminated}"
    );

    let (survivors, detail) = wait_until_no_survivors(&token, Duration::from_secs(15));
    assert_eq!(
        survivors, 0,
        "the escalation must leave no part of the foreground tree alive:\n{detail}"
    );

    session
        .absorb_until(PROMPT, Duration::from_secs(20))
        .unwrap_or_else(|transcript| {
            panic!("the shell must come back after the escalation:\n{transcript}")
        });
    assert!(
        session.occurrences(PROMPT) > prompts_after_interrupt,
        "the escalation must return the user to a prompt, not to a dead pane"
    );
    session.run(5, "echo CVPTYAFTERTERMINATE");
    session
        .absorb_until("CVPTYAFTERTERMINATE", Duration::from_secs(20))
        .expect("the shell must still run commands after an escalation");
    // Only reached on success, deliberately: a failed run leaves the script on
    // disk with the token in its name, which is what a reader needs.
    let _ = std::fs::remove_file(&script);
}

/// Sends one control frame and returns its answer. What is printed before the
/// answer still counts as printed.
fn control(session: &mut Session, id: u64, kind: &str) -> serde_json::Value {
    let session_id = session.session_id.clone();
    session
        .client
        .send(json!({ "type": kind, "id": id, "sessionId": session_id }));
    let printed = std::cell::RefCell::new(Vec::new());
    let answer = session
        .client
        .wait_for(Duration::from_secs(15), |frame| {
            if let Some(data) = frame["dataBase64"].as_str() {
                let bytes = codevalanche_pty_protocol::base64::decode(data).expect("base64");
                printed.borrow_mut().extend(bytes);
            }
            frame["id"] == id
        })
        .unwrap_or_else(|seen| panic!("{kind} was not answered; saw {seen:#?}"));
    session
        .transcript
        .push_str(&String::from_utf8_lossy(&printed.into_inner()));
    answer
}

/// Astra, audit 5 (23 Dec 2026): the forced stop was tied to the tab. Ctrl+C on
/// one command, then a first Ctrl+C on the next one, killed the next one. Here
/// the next command ignores Ctrl+C, so being killed is the only way it can end.
#[test]
fn a_command_started_after_the_ctrl_c_is_not_the_one_the_forced_stop_kills() {
    let token = unique_token("NEXT");
    let script = write_ctrl_c_immune_script(&token);
    let mut session = Session::open();

    session.run(2, "ping -n 60 127.0.0.1");
    session
        .absorb_until("Reply from", Duration::from_secs(30))
        .expect("the first command must start");
    let prompts = session.occurrences(PROMPT);
    assert_eq!(control(&mut session, 3, "interrupt")["type"], "ack");
    for _ in 0..50 {
        if session.occurrences(PROMPT) > prompts {
            break;
        }
        session.absorb_for(Duration::from_millis(200));
    }
    assert!(
        session.occurrences(PROMPT) > prompts,
        "the first command must end at its Ctrl+C"
    );

    session.run(
        4,
        &format!(
            "powershell -NoProfile -ExecutionPolicy Bypass -File \"{}\"",
            script.display()
        ),
    );
    session
        .absorb_until(&format!("CVIGNORING{token}"), Duration::from_secs(60))
        .expect("the next command must announce itself");
    let answer = control(&mut session, 5, "terminate");
    assert_eq!(answer["terminated"], 0, "nothing may be killed: {answer}");
    session.absorb_for(Duration::from_secs(2));
    let (still_running, detail) = common::survivors(&token);
    assert_eq!(still_running, 1, "the next command was killed:\n{detail}");

    // It has had its own Ctrl+C by now and ignored it: this time it is forced.
    let answer = control(&mut session, 6, "terminate");
    assert!(answer["terminated"].as_u64().unwrap_or(0) >= 1, "{answer}");
    let (survivors, detail) = wait_until_no_survivors(&token, Duration::from_secs(15));
    assert_eq!(survivors, 0, "{detail}");
    let _ = std::fs::remove_file(&script);
}

/// The escalation must be safe to press when nothing is running: a Stop control
/// that closes the terminal because there was nothing to stop is worse than one
/// that does nothing.
#[test]
fn escalating_with_nothing_running_reports_zero_and_never_touches_the_shell() {
    let mut session = Session::open();
    let session_id = session.session_id.clone();

    session.client.send(json!({
        "type": "terminate", "id": 2, "sessionId": session_id,
    }));
    let terminated = session
        .client
        .wait_for(Duration::from_secs(15), |frame| {
            frame["type"] == "terminated" && frame["id"] == 2
        })
        .unwrap_or_else(|seen| panic!("terminate was not answered; saw {seen:#?}"));
    assert_eq!(
        terminated["terminated"], 0,
        "an idle session has no foreground tree to kill: {terminated}"
    );

    session.run(3, "echo CVPTYIDLEESCALATION");
    session
        .absorb_until("CVPTYIDLEESCALATION", Duration::from_secs(20))
        .expect("escalating an idle session must not take the shell with it");
}

/// The refusals, at the real binary rather than only at the registry: an
/// escalation aimed at nothing must be a typed error, not a kill of something
/// else.
#[test]
fn escalating_an_unknown_session_is_a_typed_refusal() {
    let mut client = HostClient::start();
    client.handshake();
    client.send(json!({ "type": "terminate", "id": 1, "sessionId": "pty-nonexistent" }));
    let refusal = client.expect_type("error", Duration::from_secs(10));
    assert_eq!(refusal["code"], "unknown_session");
    assert_eq!(refusal["id"], 1);
}
