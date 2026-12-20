#![cfg_attr(
    windows,
    expect(
        clippy::cast_possible_truncation,
        clippy::expect_used,
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
//! Shared by the tests that drive the real Windows backend.
//!
//! A `WindowsBackend` registers the native withdrawal authority its input
//! hooks serve for the life of the process, and the product builds exactly
//! one backend per host process (`main.rs`). Each test that builds one
//! therefore runs in a fresh process of its own test binary.
//!
//! A backend captures and injects only for an owner the host admitted. These
//! tests admit a session through `ComputerUseHost::begin_session`, over the
//! backend's own control port exactly as `main.rs` wires it, with the
//! application approved for this task, instead of calling a backend nobody
//! admitted.
#![allow(dead_code)]

use codevalanche_computer_use_host::{
    ApplicationRule, ComputerUseBackend, ComputerUseGrantStore, ComputerUseHost, GrantDecision,
    GrantScope, WindowsBackend,
};
use codevalanche_computer_use_protocol::{
    ComputerUseAction, ComputerUseError, ComputerUseErrorCode, ComputerUseSession, Observation,
    Target,
};

const OWN_PROCESS_ENV: &str = "CODEVALANCHE_COMPUTER_USE_TEST_OWN_PROCESS";
const RUN_ID: &str = "real-windows-test-run";
const TURN_ID: &str = "real-windows-test-turn";
const GRANT_ID: &str = "real-windows-test-grant";

/// In the test harness's process: runs the test named `test_name` alone in a
/// fresh process of this test binary, relays its output, requires that it ran
/// and passed, and returns true. Inside that fresh process: returns false, and
/// the caller runs the test body.
pub fn ran_in_own_process(test_name: &str) -> bool {
    if std::env::var(OWN_PROCESS_ENV).is_ok_and(|name| name == test_name) {
        return false;
    }
    let output = std::process::Command::new(std::env::current_exe().expect("the test binary"))
        .args([test_name, "--exact", "--nocapture", "--test-threads=1"])
        .env(OWN_PROCESS_ENV, test_name)
        .output()
        .expect("the test's own process starts");
    let stdout = String::from_utf8_lossy(&output.stdout);
    print!("{stdout}");
    eprint!("{}", String::from_utf8_lossy(&output.stderr));
    assert!(
        output.status.success(),
        "{test_name} failed in its own process ({})",
        output.status
    );
    assert!(
        stdout.contains("test result: ok. 1 passed;"),
        "{test_name} did not run in its own process"
    );
    true
}

/// A host over `backend` with a session admitted on `target`: the person
/// approved the target's application for this task. The approval is kept in
/// memory; `rules` only names where the store would be saved.
pub fn admit(
    mut backend: WindowsBackend,
    target: &Target,
    rules: &std::path::Path,
) -> Result<(ComputerUseHost<WindowsBackend>, ComputerUseSession), ComputerUseError> {
    let application = backend
        .list_apps()?
        .into_iter()
        .find(|application| application.id == target.app_id)
        .ok_or_else(|| {
            ComputerUseError::new(
                ComputerUseErrorCode::TargetNotFound,
                "the target's application is no longer listed",
                false,
            )
        })?;
    let mut grants = ComputerUseGrantStore::empty(rules.join("app-rules.json"));
    grants.upsert(ApplicationRule {
        grant_id: GRANT_ID.to_owned(),
        identity: application.identity,
        display_name: application.display_name,
        control_tier: target.control_tier,
        decision: GrantDecision::Allow,
        scope: GrantScope::Once,
        session_id: Some(RUN_ID.to_owned()),
        approved_at_ms: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
        revoked_at_ms: None,
    })?;
    let port = backend.control_port();
    let mut host = ComputerUseHost::new(backend, grants).with_control_port(port);
    let session = begin(&mut host, target)?;
    Ok((host, session))
}

/// Another session on `target` for the task `admit` approved.
pub fn begin(
    host: &mut ComputerUseHost<WindowsBackend>,
    target: &Target,
) -> Result<ComputerUseSession, ComputerUseError> {
    host.begin_session(RUN_ID, TURN_ID, &target.app_id, &target.id, GRANT_ID)
}

/// Observes the session's window, then sends `action` derived from that
/// observation, the way an agent's turn does.
pub fn act(
    host: &mut ComputerUseHost<WindowsBackend>,
    session: &ComputerUseSession,
    action: ComputerUseAction,
) -> Result<Observation, ComputerUseError> {
    let observation = host.observe(&session.id)?;
    host.act(
        &session.id,
        &session.target.id,
        &observation.id,
        vec![action],
    )
    .map(|outcome| outcome.observation)
}
