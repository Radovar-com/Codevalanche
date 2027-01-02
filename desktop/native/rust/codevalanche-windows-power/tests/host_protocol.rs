use serde_json::Value;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

#[cfg(unix)]
#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn a_non_unicode_state_path_does_not_panic() {
    use std::os::unix::ffi::OsStringExt;

    let root = fixture();
    let state = root.join(std::ffi::OsString::from_vec(b"ledger-\xff.json".to_vec()));
    let output = Command::new(env!("CARGO_BIN_EXE_codevalanche-windows-power-host"))
        .arg("--state")
        .arg(&state)
        .stdin(Stdio::null())
        .output()
        .expect("run host with an OS-native path");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    assert!(String::from_utf8_lossy(&output.stdout).contains("\"type\":\"ready\""));
    fs::remove_dir_all(root).expect("cleanup");
}

#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn fixture() -> PathBuf {
    /// Two tests that start in the same tick of the clock must not share, and remove, one folder.
    static FIXTURES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    let root = std::env::temp_dir().join(format!(
        "codevalanche-windows-power-host-{}-{nonce}-{}",
        std::process::id(),
        FIXTURES.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    fs::create_dir(&root).expect("fixture");
    root
}

/// Drives the real host over its real stdio protocol and returns every line it
/// wrote. The host is a long-lived process on purpose, so the test ends it the
/// same way the product does: by closing stdin.
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn converse(state: &Path, requests: &[&str]) -> Vec<Value> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-windows-power-host"))
        .arg("--state")
        .arg(state)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn host");
    {
        let mut stdin = child.stdin.take().expect("stdin");
        for request in requests {
            writeln!(stdin, "{request}").expect("write request");
        }
    }
    let stdout = child.stdout.take().expect("stdout");
    let lines: Vec<Value> = BufReader::new(stdout)
        .lines()
        .map_while(Result::ok)
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(&line).expect("json line"))
        .collect();
    child.wait().expect("host exit");
    lines
}

#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn the_host_announces_itself_before_anything_is_asked_of_it() {
    let root = fixture();
    let lines = converse(&root.join("ledger.json"), &[]);
    assert_eq!(lines.first().expect("expected protocol response")["type"], "ready");
    assert_eq!(lines.first().expect("expected protocol response")["protocolVersion"], 1);
    assert!(lines.first().expect("expected protocol response")["pid"].as_u64().is_some_and(|pid| pid > 0));
    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn native_suspend_records_actual_work_without_enabling_a_power_hold() {
    let root = fixture();
    let state = root.join("ledger.json");
    let frames = converse(&state, &[r#"{"type":"note-suspend-with-activity","atMs":1000,"activeTaskCount":4}"#]);
    assert_eq!(frames[1]["type"], "status");
    assert_eq!(frames[1]["held"], false);
    let resumed = converse(&state, &[r#"{"type":"note-resume-durable","atMs":2000}"#, r#"{"type":"reconcile-durable"}"#]);
    assert_eq!(resumed[2]["type"], "sleepInterruption");
    assert_eq!(resumed[2]["activeTaskCountAtSuspend"], 4);
    assert_eq!(resumed[2]["suspendedAtMs"], 1000);
    assert_eq!(resumed[2]["resumedAtMs"], 2000);
    assert_eq!(resumed[2]["executedWhileSuspended"], false);
    let again = converse(&state, &[r#"{"type":"reconcile-durable"}"#]);
    assert_eq!(again[1]["type"], "status");
    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
fn a_native_suspend_is_not_confirmed_when_its_recovery_record_cannot_be_written() {
    let root = fixture();
    // A regular file where the ledger's parent directory belongs fails on
    // every host and does not rely on the test user's permission privileges.
    let blocked_parent = root.join("blocked-parent");
    fs::write(&blocked_parent, b"not a directory").expect("blocked fixture parent");
    let state = blocked_parent.join("ledger.json");
    let frames = converse(&state, &[r#"{"type":"note-suspend-with-activity","atMs":1000,"activeTaskCount":4}"#]);
    fs::remove_dir_all(root).expect("cleanup");
    assert_eq!(frames[1]["type"], "refusal", "an unpersisted suspend cannot be acknowledged as confirmed");
}

#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn an_unreadable_request_is_refused_without_ending_the_session() {
    let root = fixture();
    let lines = converse(&root.join("ledger.json"), &["{\"type\":\"nonsense\"}", "{\"type\":\"status\"}"]);
    assert_eq!(lines.get(1).expect("expected protocol response")["type"], "refusal");
    assert_eq!(lines.get(1).expect("expected protocol response")["code"], "request_invalid");
    assert_eq!(lines.get(2).expect("expected protocol response")["type"], "status");
    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn status_reports_the_lid_policy_from_a_closed_vocabulary() {
    let root = fixture();
    let lines = converse(&root.join("ledger.json"), &["{\"type\":\"status\"}"]);
    let status = &lines.get(1).expect("expected protocol response");
    let action = status["lidCloseAction"].as_str().expect("lid action");
    assert!(
        ["do_nothing", "sleep", "hibernate", "shut_down", "unreadable"].contains(&action),
        "unexpected lid action: {action}",
    );
    assert_eq!(status["overridesLidClose"], false);
    assert_eq!(status["executesWhileSuspended"], false);
    fs::remove_dir_all(root).expect("cleanup");
}

/// Windows-only, and deliberately not faked elsewhere: holding requires a real
/// power request, and a suspend "during work" is only a suspend during work if
/// the hold actually succeeded. On a platform with no such authority there is
/// nothing to interrupt.
#[cfg(windows)]
#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn a_suspend_recorded_during_work_is_reported_to_the_next_process() {
    let root = fixture();
    let state = root.join("ledger.json");
    converse(
        &state,
        &[
            "{\"type\":\"hold\",\"activeTaskCount\":1}",
            "{\"type\":\"note-suspend\",\"atMs\":1000}",
        ],
    );

    let lines = converse(&state, &["{\"type\":\"reconcile\"}"]);
    let interruption = &lines.get(1).expect("expected protocol response");
    assert_eq!(interruption["type"], "sleepInterruption");
    assert_eq!(interruption["suspendedAtMs"], 1000);
    assert_eq!(interruption["executedWhileSuspended"], false);

    // Reported once: the second process must not re-announce a run it already
    // reconciled.
    let again = converse(&state, &["{\"type\":\"reconcile\"}"]);
    assert_eq!(again.get(1).expect("expected protocol response")["type"], "status");
    fs::remove_dir_all(root).expect("cleanup");
}

#[test]
#[expect(clippy::expect_used, reason = "Test fixtures and protocol assertions deliberately fail on an unexpected result")]
fn a_restarted_host_never_claims_it_is_still_holding() {
    let root = fixture();
    let state = root.join("ledger.json");
    converse(&state, &["{\"type\":\"hold\",\"activeTaskCount\":1}"]);
    let lines = converse(&state, &["{\"type\":\"status\"}"]);
    assert_eq!(lines.get(1).expect("expected protocol response")["held"], false);
    assert_eq!(lines.get(1).expect("expected protocol response")["activeTaskCount"], 0);
    fs::remove_dir_all(root).expect("cleanup");
}
