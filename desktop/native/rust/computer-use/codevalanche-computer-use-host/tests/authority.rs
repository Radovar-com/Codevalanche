#![expect(
    clippy::cast_possible_truncation,
    clippy::expect_used,
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
use codevalanche_computer_use_host::{
    ApplicationRule, ComputerUseGrantStore, GrantDecision, GrantScope, InterruptionRegistry,
    MachineLease, MachineOwner,
};
use codevalanche_computer_use_protocol::{
    ApplicationIdentity, ComputerUseErrorCode, ControlTier, StopReason,
};
use std::sync::{Mutex, MutexGuard};
use tempfile::tempdir;

/// On Windows the lease belongs to the whole desktop, whatever folder a test
/// uses, so tests that take it must not run at the same time.
static DESKTOP_LEASE: Mutex<()> = Mutex::new(());

fn only_test_on_the_desktop() -> MutexGuard<'static, ()> {
    DESKTOP_LEASE
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn identity(digest: char) -> ApplicationIdentity {
    ApplicationIdentity {
        canonical_id: "windows:calculator".to_owned(),
        digest: digest.to_string().repeat(64),
    }
}

fn allow_rule(grant_id: &str, identity: ApplicationIdentity) -> ApplicationRule {
    ApplicationRule {
        grant_id: grant_id.to_owned(),
        identity,
        display_name: "Calculator".to_owned(),
        control_tier: ControlTier::Full,
        decision: GrantDecision::Allow,
        scope: GrantScope::Always,
        session_id: None,
        approved_at_ms: 1_788_048_000_000,
        revoked_at_ms: None,
    }
}

#[test]
fn a_title_match_never_reuses_an_application_grant() {
    let directory = tempdir().unwrap();
    let mut store = ComputerUseGrantStore::empty(directory.path().join("rules.json"));
    store.upsert(allow_rule("grant-a", identity('a'))).unwrap();

    assert!(store.allows("grant-a", &identity('a'), ControlTier::Full, "session-1"));
    assert!(!store.allows("grant-a", &identity('b'), ControlTier::Full, "session-1"));
}

#[test]
fn a_denial_overrides_an_allow_for_the_same_canonical_application() {
    let directory = tempdir().unwrap();
    let mut store = ComputerUseGrantStore::empty(directory.path().join("rules.json"));
    let app = identity('a');
    store.upsert(allow_rule("grant-a", app.clone())).unwrap();
    store
        .upsert(ApplicationRule {
            grant_id: "deny-a".to_owned(),
            identity: app.clone(),
            display_name: "Calculator".to_owned(),
            control_tier: ControlTier::Denied,
            decision: GrantDecision::Deny,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: 1_788_048_000_001,
            revoked_at_ms: None,
        })
        .unwrap();

    assert!(!store.allows("grant-a", &app, ControlTier::Full, "session-1"));
}

#[test]
fn persisted_rules_round_trip_without_native_paths_or_window_titles() {
    let directory = tempdir().unwrap();
    let path = directory.path().join("rules.json");
    let mut store = ComputerUseGrantStore::empty(path.clone());
    store.upsert(allow_rule("grant-a", identity('a'))).unwrap();
    store.save().unwrap();

    let serialized = std::fs::read_to_string(&path).unwrap();
    assert!(!serialized.to_ascii_lowercase().contains("program files"));
    assert!(!serialized.to_ascii_lowercase().contains("window title"));
    let loaded = ComputerUseGrantStore::load(path).unwrap();
    assert!(loaded.allows("grant-a", &identity('a'), ControlTier::Full, "session-1"));
}

fn owner(pid: u32, run_id: &str, nonce: &str) -> MachineOwner {
    MachineOwner {
        pid,
        process_started_at_ms: 1_788_048_000_000,
        run_id: run_id.to_owned(),
        session_id: format!("session-{run_id}"),
        nonce: nonce.to_owned(),
    }
}

#[test]
fn a_second_live_owner_cannot_take_the_machine_lock() {
    let _desktop = only_test_on_the_desktop();
    let directory = tempdir().unwrap();
    let first = MachineLease::acquire(directory.path(), owner(100, "run-a", "nonce-a")).unwrap();

    let error = MachineLease::acquire(directory.path(), owner(200, "run-b", "nonce-b"))
        .expect_err("second owner must fail");

    assert_eq!(error.code, ComputerUseErrorCode::SessionBusy);
    drop(first);
}

#[cfg(windows)]
#[test]
fn separate_profile_directories_cannot_create_two_desktop_owners() {
    let _desktop = only_test_on_the_desktop();
    let first_directory = tempdir().unwrap();
    let second_directory = tempdir().unwrap();
    let _first =
        MachineLease::acquire(first_directory.path(), owner(100, "profile-a", "nonce-a")).unwrap();
    let second = MachineLease::acquire(second_directory.path(), owner(200, "profile-b", "nonce-b"));
    assert_eq!(second.unwrap_err().code, ComputerUseErrorCode::SessionBusy);
}

#[cfg(windows)]
#[test]
fn simultaneous_contenders_get_exactly_one_desktop_lease() {
    let _desktop = only_test_on_the_desktop();
    let directory = tempdir().unwrap();
    let barrier = std::sync::Barrier::new(3);
    let results = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|scope| {
        for nonce in ["contender-a", "contender-b"] {
            let barrier = &barrier;
            let results = &results;
            let root = directory.path();
            scope.spawn(move || {
                barrier.wait();
                let lease = MachineLease::acquire(root, owner(std::process::id(), nonce, nonce));
                results.lock().unwrap().push(lease.is_ok());
                barrier.wait();
                drop(lease);
            });
        }
        barrier.wait();
        barrier.wait();
    });
    assert_eq!(
        results
            .lock()
            .unwrap()
            .iter()
            .filter(|success| **success)
            .count(),
        1
    );
}

#[test]
fn corrupt_metadata_does_not_strand_a_dead_owner() {
    let _desktop = only_test_on_the_desktop();
    let directory = tempdir().unwrap();
    std::fs::write(
        directory.path().join("computer-use.lock"),
        b"{partial-owner",
    )
    .unwrap();
    let recovered = MachineLease::acquire(
        directory.path(),
        owner(std::process::id(), "recovered", "new-boot"),
    );
    assert!(
        recovered.is_ok(),
        "corrupt diagnostic metadata cannot be the machine ownership authority: {recovered:?}"
    );
}

#[test]
fn lease_fixture_process() {
    let Some(root) = std::env::var_os("CU_LEASE_FIXTURE_ROOT") else {
        return;
    };
    let directory = std::path::PathBuf::from(root);
    let _lease = if std::env::var_os("CU_LEASE_UNRELATED_PROCESS").is_some() {
        None
    } else {
        Some(
            MachineLease::acquire(
                &directory,
                owner(std::process::id(), "fixture-child", "fixture-boot"),
            )
            .unwrap(),
        )
    };
    std::fs::write(directory.join("ready"), b"ready").unwrap();
    let mut byte = [0u8; 1];
    let _ = std::io::Read::read(&mut std::io::stdin(), &mut byte);
}

#[test]
fn forced_exit_releases_the_os_lease_without_manual_file_deletion() {
    let _desktop = only_test_on_the_desktop();
    let directory = tempdir().unwrap();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "lease_fixture_process", "--nocapture"])
        .env("CU_LEASE_FIXTURE_ROOT", directory.path())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !directory.path().join("ready").exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let ready = directory.path().join("ready").exists();
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(ready, "fixture child must acquire before being killed");
    let recovered = MachineLease::acquire(
        directory.path(),
        owner(std::process::id(), "new-run", "new-boot"),
    );
    assert!(
        recovered.is_ok(),
        "the dead process cannot strand the desktop: {recovered:?}"
    );
}

#[cfg(windows)]
#[test]
fn a_failed_metadata_write_does_not_strand_the_os_lease() {
    let _desktop = only_test_on_the_desktop();
    let directory = tempdir().unwrap();
    let path = directory.path().join("computer-use.lock");
    std::fs::write(&path, b"{partial-owner").unwrap();
    let mut permissions = std::fs::metadata(&path).unwrap().permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&path, permissions.clone()).unwrap();
    let failed = MachineLease::acquire(
        directory.path(),
        owner(std::process::id(), "failed", "failed-boot"),
    );
    permissions.set_readonly(false);
    std::fs::set_permissions(&path, permissions).unwrap();
    assert!(failed.is_err());
    assert!(MachineLease::acquire(
        directory.path(),
        owner(std::process::id(), "recovered", "recovered-boot")
    )
    .is_ok());
}

#[cfg(windows)]
#[test]
fn versioned_metadata_with_a_reused_live_pid_is_not_an_owner() {
    let _desktop = only_test_on_the_desktop();
    let directory = tempdir().unwrap();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "lease_fixture_process", "--nocapture"])
        .env("CU_LEASE_FIXTURE_ROOT", directory.path())
        .env("CU_LEASE_UNRELATED_PROCESS", "1")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !directory.path().join("ready").exists() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let ready = directory.path().join("ready").exists();
    let stale = serde_json::json!({"leaseVersion":2,"pid":child.id(),"processStartedAtMs":1,"runId":"dead-run","sessionId":"dead-session","nonce":"dead-boot"});
    std::fs::write(
        directory.path().join("computer-use.lock"),
        serde_json::to_vec(&stale).unwrap(),
    )
    .unwrap();
    let recovered = MachineLease::acquire(
        directory.path(),
        owner(std::process::id(), "new-run", "new-boot"),
    );
    child.kill().unwrap();
    child.wait().unwrap();
    assert!(ready);
    assert!(
        recovered.is_ok(),
        "an unrelated live PID in stale metadata is not a lease: {recovered:?}"
    );
}

#[test]
fn releasing_the_owner_allows_the_next_session() {
    let _desktop = only_test_on_the_desktop();
    let directory = tempdir().unwrap();
    let first = MachineLease::acquire(directory.path(), owner(100, "run-a", "nonce-a")).unwrap();
    drop(first);

    MachineLease::acquire(directory.path(), owner(200, "run-b", "nonce-b"))
        .expect("released lock can be acquired");
}

#[test]
fn escape_marks_the_turn_and_blocks_later_actions() {
    let mut registry = InterruptionRegistry::default();
    registry.interrupt(
        "run-a",
        "turn-a",
        StopReason::EscapePressed,
        1_788_048_000_000,
    );

    let marker = registry
        .assert_active("run-a", "turn-a")
        .expect_err("interrupted turn must stay blocked");

    assert_eq!(marker.code, ComputerUseErrorCode::Interrupted);
    assert!(registry.assert_active("run-a", "turn-b").is_ok());
}
