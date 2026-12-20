//! Exercise the real session, including the process-wide hook, in a disposable child.
//! No window, account, installed executable, network or real profile.
use super::*;
use std::process::Command;

const CHILD: &str = "P28_SYNTHETIC_CHILD";
const PRIVATE: &str = "synthetic-private-message-97f0";

fn inject(root: &Path, mode: &str) {
    let (_, live) = begin_session(root, "1.1.83+1").unwrap();
    crate::server_error_journal::install(root, Some(live.clone()));
    beat(&live, Some(93 * 1024 * 1024));
    if mode == "close" {
        end_session();
        // Force the ordering where the minute timer runs after shutdown.
        beat(&live, None);
        return;
    }
    fs::write(live.logs.join("main.log.1"), PRIVATE.repeat(65536)).unwrap();
    fs::write(live.logs.join("run-trace.log"), PRIVATE).unwrap();
    let _ = std::panic::catch_unwind(|| panic!("{PRIVATE}"));
    std::process::exit(73);
}

fn run(name: &str, mode: &str) -> tempfile::TempDir {
    let root = tempfile::tempdir().unwrap();
    let status = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("server_error_journal::crash_box::process_tests::{name}")])
        .env(CHILD, root.path())
        .env("APPDATA", root.path())
        .env("LOCALAPPDATA", root.path())
        .current_dir(root.path())
        .output()
        .unwrap().status;
    assert_eq!(status.code(), Some(if mode == "close" { 0 } else { 73 }));
    assert!(root.path().join("logs").join(MARKER).exists());
    root
}

#[test]
fn late_beat_cannot_reopen_a_clean_exit() {
    if let Some(root) = std::env::var_os(CHILD) {
        return inject(Path::new(&root), "close");
    }
    let root = run("late_beat_cannot_reopen_a_clean_exit", "close");
    assert_eq!(begin_session(root.path(), "1").unwrap().0, None);
    assert!(!root.path().join("logs").join(BOX_DIR).exists());
}

#[test]
fn panic_and_abrupt_exit_keep_causes_without_private_text() {
    if let Some(root) = std::env::var_os(CHILD) {
        return inject(Path::new(&root), "crash");
    }
    let root = run("panic_and_abrupt_exit_keep_causes_without_private_text", "crash");
    assert_eq!(begin_session(root.path(), "1").unwrap().0, Some("unclean_exit"));
    let mut reasons = Vec::new();
    for entry in fs::read_dir(root.path().join("logs").join(BOX_DIR)).unwrap() {
        let text = fs::read_to_string(entry.unwrap().path()).unwrap();
        let value: Value = serde_json::from_str(&text).unwrap();
        assert!(!text.contains(PRIVATE), "private content in {}", value["reason"]);
        assert!(text.len() < 2048);
        if value["reason"] == "unclean_exit" {
            assert_eq!(value["session"]["privateMb"], 93);
        }
        reasons.push(value["reason"].as_str().unwrap().to_owned());
    }
    reasons.sort();
    assert_eq!(reasons, ["panic", "unclean_exit"]);
}

#[test]
fn damaged_or_untrusted_markers_are_not_incident_payloads() {
    let dir = tempfile::tempdir().unwrap();
    let logs = dir.path().join("logs");
    fs::create_dir_all(&logs).unwrap();
    for bad in [json!({}), json!({"startedAtMs": "wrong"}), json!({"startedAtMs": 1, "schema":"other"})] {
        replace(&logs.join(MARKER), &bad);
        assert!(begin_session(dir.path(), "1").unwrap().0.is_none());
    }
    replace(&logs.join(MARKER), &json!({"startedAtMs": 11, "privateMb": PRIVATE, "version": PRIVATE, "extra":PRIVATE}));
    assert_eq!(begin_session(dir.path(), "1").unwrap().0, Some("unclean_exit"));
    let file = fs::read_dir(logs.join(BOX_DIR)).unwrap().next().unwrap().unwrap().path();
    assert!(!fs::read_to_string(file).unwrap().contains(PRIVATE));
}
