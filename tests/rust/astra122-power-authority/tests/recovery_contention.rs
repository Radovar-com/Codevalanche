//! Explicit real-host lane. The wrapper gates startup at an observed barrier;
//! it does not replace the authority, transport, ledger or host protocol.
#![cfg(unix)]

use astra122_power_authority::{
    platform::power::{JournalAction, JournalRecorder},
    power,
};
use serde_json::{json, Value};
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

fn wait_until(description: &str, mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready() {
        assert!(Instant::now() < deadline, "{description}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn quoted(path: &Path) -> String {
    format!("'{}'", path.to_str().unwrap().replace('\'', "'\\''"))
}

struct ReleaseStartup(std::path::PathBuf);
impl Drop for ReleaseStartup {
    fn drop(&mut self) {
        let _ = std::fs::write(&self.0, b"release");
    }
}

#[test]
#[ignore = "requires a freshly built power host in ASTRA122_POWER_HOST_EXE"]
fn startup_recovery_survives_host_contention_before_queued_sleep_notes() {
    let binary = std::path::PathBuf::from(
        std::env::var_os("ASTRA122_POWER_HOST_EXE").expect("fresh native power host"),
    );
    assert!(binary.is_absolute());
    let root = tempfile::tempdir().unwrap();
    let state = root.path().join("power-state.json");
    let mut seed = Command::new(&binary)
        .args(["--state", state.to_str().unwrap()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    seed.stdin
        .take()
        .unwrap()
        .write_all(
            b"{\"type\":\"note-suspend-with-activity\",\"atMs\":1000,\"activeTaskCount\":4}\n",
        )
        .unwrap();
    assert!(seed.wait_with_output().unwrap().status.success());

    let settings = root.path().join("settings.json");
    std::fs::write(
        &settings,
        r#"{"power":{"keepAwakeDuringActiveTasks":false}}"#,
    )
    .unwrap();
    let entered = root.path().join("startup-entered");
    let release = root.path().join("startup-release");
    let release_on_failure = ReleaseStartup(release.clone());
    let wrapper = root.path().join(power::executable_name());
    std::fs::write(
        &wrapper,
        format!(
            "#!/bin/sh\n: > {}\nwhile [ ! -f {} ]; do /bin/sleep 0.01; done\nexec {} \"$@\"\n",
            quoted(&entered),
            quoted(&release),
            quoted(&binary)
        ),
    )
    .unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();

    let frames = Arc::new(Mutex::new(Vec::<Value>::new()));
    let captured = Arc::clone(&frames);
    let mut config = power::PowerConfig::unavailable(settings);
    config.exe_path = Some(wrapper);
    config.state_path = Some(state.clone());
    config.timeout = Duration::from_secs(3);
    config.event_sink = Arc::new(move |frame| captured.lock().unwrap().push(frame));
    let authority = Arc::new(power::PowerAuthorityImpl::new(config));
    let status_authority = Arc::clone(&authority);
    let status = std::thread::spawn(move || status_authority.invoke("power.getStatus", &json!({})));
    // Starting the wrapper is reached only while the real authority owns its
    // host mutex. Release is controlled by this test, not an assumed delay.
    wait_until("real host did not enter the startup barrier", || {
        entered.exists()
    });

    let journal_authority = Arc::clone(&authority);
    let journal = JournalRecorder::new(Arc::new(move |action| {
        journal_authority.note_native_power_event(action)
    }));
    for action in [
        JournalAction::Recover,
        JournalAction::Suspend {
            at_ms: 3000,
            active_tasks: 1,
        },
        JournalAction::Resume { at_ms: 4000 },
    ] {
        let started = Instant::now();
        assert!(
            !journal.record(action, Duration::from_millis(20)),
            "blocked journal must remain unconfirmed"
        );
        assert!(
            started.elapsed() < Duration::from_secs(1),
            "journal caller exceeded its budget"
        );
    }
    assert!(!frames
        .lock()
        .unwrap()
        .iter()
        .any(|frame| frame["type"] == "sleepInterruption"));
    drop(release_on_failure);
    assert_eq!(status.join().unwrap()["ok"], true);
    wait_until(
        "previous suspend was never recovered after startup contention",
        || {
            frames
                .lock()
                .unwrap()
                .iter()
                .any(|frame| frame["type"] == "sleepInterruption")
        },
    );
    wait_until("queued sleep notes were lost or reordered", || {
        let ledger: Value = serde_json::from_slice(&std::fs::read(&state).unwrap()).unwrap();
        ledger["suspendedAtMs"] == 3000
            && ledger["resumedAtMs"] == 4000
            && ledger["unreconciledSuspend"] == false
    });
    let interruptions: Vec<_> = frames
        .lock()
        .unwrap()
        .iter()
        .filter(|frame| frame["type"] == "sleepInterruption")
        .cloned()
        .collect();
    assert_eq!(interruptions.len(), 1);
    assert_eq!(interruptions[0]["suspendedAtMs"], 1000);
    assert_eq!(interruptions[0]["activeTaskCountAtSuspend"], 4);
    authority.shutdown();
}
