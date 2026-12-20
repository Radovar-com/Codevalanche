#![expect(
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
//! How an approval behaves, 1:1 with Claude Code's computer use.
//!
//! - "Always allow" belongs to the application, not to a string the model made
//!   up (CU-5): a later task that names another grant id is still allowed.
//! - A built-in blocked app is refused at once, never offered an approval that
//!   could not succeed (CU-7).
//! - Stop and Esc withdraw what the task was allowed; the agent stopping its own
//!   session does not (CU-4).
//! - Esc tells the desktop, instead of leaving it to find out on the agent's
//!   next call (CU-8).

use codevalanche_computer_use_host::{
    write_host_events, ApplicationRule, BackendObservation, ComputerUseBackend,
    ComputerUseGrantStore, ComputerUseHost, GrantDecision, GrantScope,
};
use codevalanche_computer_use_protocol::{
    Application, ApplicationIdentity, CapabilitySnapshot, ComputerUseAction, ComputerUseError,
    ComputerUseErrorCode, ComputerUsePlatform, ComputerUseResponse, ControlTier, PermissionStatus,
    Rect, ResponseEnvelope, StopReason, Target, HOST_EVENT_REQUEST_ID,
};
use std::sync::{Arc, Mutex};

struct FixtureBackend {
    tier: ControlTier,
    escape: Arc<Mutex<bool>>,
}

impl FixtureBackend {
    fn new(tier: ControlTier) -> (Self, Arc<Mutex<bool>>) {
        let escape = Arc::new(Mutex::new(false));
        (
            Self {
                tier,
                escape: escape.clone(),
            },
            escape,
        )
    }

    fn target(&self) -> Target {
        Target {
            id: "window-1".to_owned(),
            app_id: "app-1".to_owned(),
            title: Some("Fixture".to_owned()),
            bounds: Rect {
                x: 0.0,
                y: 0.0,
                width: 640.0,
                height: 480.0,
            },
            scale_factor: 1.0,
            control_tier: self.tier,
        }
    }
}

impl ComputerUseBackend for FixtureBackend {
    fn capabilities(&self) -> Result<CapabilitySnapshot, ComputerUseError> {
        Ok(CapabilitySnapshot {
            platform: ComputerUsePlatform::Windows,
            capture: true,
            accessibility: true,
            input: true,
            global_escape: true,
            screen_recording_permission: PermissionStatus::NotRequired,
            accessibility_permission: PermissionStatus::Granted,
        })
    }

    fn list_apps(&mut self) -> Result<Vec<Application>, ComputerUseError> {
        Ok(vec![Application {
            id: "app-1".to_owned(),
            identity: identity(),
            display_name: "Fixture.exe".to_owned(),
            is_running: true,
            windows: vec![self.target()],
        }])
    }

    fn list_windows(&mut self, _app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(vec![self.target()])
    }

    fn launch_app(&mut self, _app_id: &str) -> Result<(), ComputerUseError> {
        Ok(())
    }

    fn observe(&mut self, _target: &Target) -> Result<BackendObservation, ComputerUseError> {
        Ok(BackendObservation {
            captured_at_ms: 1,
            screenshot: None,
            accessibility: None,
        })
    }

    fn act(
        &mut self,
        _target: &Target,
        _action: &ComputerUseAction,
    ) -> Result<(), ComputerUseError> {
        Ok(())
    }

    fn release_inputs(&mut self) {}

    fn emergency_stop_requested(&self) -> bool {
        *self.escape.lock().unwrap()
    }
}

fn identity() -> ApplicationIdentity {
    ApplicationIdentity {
        canonical_id: "windows-exe:fixture.exe".to_owned(),
        digest: "c".repeat(64),
    }
}

fn allow(grant_id: &str, scope: GrantScope, run_id: Option<&str>) -> ApplicationRule {
    ApplicationRule {
        grant_id: grant_id.to_owned(),
        identity: identity(),
        display_name: "Fixture.exe".to_owned(),
        control_tier: ControlTier::Full,
        decision: GrantDecision::Allow,
        scope,
        session_id: run_id.map(str::to_owned),
        approved_at_ms: 1_788_048_000_000,
        revoked_at_ms: None,
    }
}

fn store_in(directory: &tempfile::TempDir) -> ComputerUseGrantStore {
    ComputerUseGrantStore::empty(directory.path().join("app-rules.json"))
}

#[test]
fn always_allow_belongs_to_the_application_not_to_the_grant_id_the_model_typed() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("the-id-task-one-invented", GrantScope::Always, None))
        .unwrap();
    let (backend, _) = FixtureBackend::new(ControlTier::Full);
    let mut host = ComputerUseHost::new(backend, store);

    // A later task, with a different grant id, is not asked again.
    host.begin_session(
        "run-2",
        "turn-1",
        "app-1",
        "window-1",
        "another-id-entirely",
    )
    .expect("an app that is always allowed is allowed for the next task too");
}

#[test]
fn a_task_scoped_approval_covers_only_its_own_task() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("grant-run-1", GrantScope::Once, Some("run-1")))
        .unwrap();
    let (backend, _) = FixtureBackend::new(ControlTier::Full);
    let mut host = ComputerUseHost::new(backend, store);

    let session = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "any-id")
        .expect("the task that was approved may start");
    host.stop_session(&session.id, StopReason::AgentRequested)
        .unwrap();
    let error = host
        .begin_session("run-2", "turn-1", "app-1", "window-1", "grant-run-1")
        .expect_err("another task is asked again");
    assert_eq!(error.code, ComputerUseErrorCode::AppApprovalRequired);
}

#[test]
fn a_blocked_app_is_refused_outright_and_never_asks_for_approval() {
    let directory = tempfile::tempdir().unwrap();
    let (backend, _) = FixtureBackend::new(ControlTier::Denied);
    let mut host = ComputerUseHost::new(backend, store_in(&directory));

    let error = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .expect_err("a blocked app cannot start a session");
    assert_eq!(error.code, ComputerUseErrorCode::TargetDenied);
    assert!(
        error
            .message
            .contains("never lets an agent control Fixture.exe"),
        "{}",
        error.message
    );

    // Even an allow rule written for it (what the old "Allow" button did)
    // changes nothing.
    host.upsert_rule(allow("grant-1", GrantScope::Always, None))
        .unwrap();
    assert_eq!(
        host.begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
            .unwrap_err()
            .code,
        ComputerUseErrorCode::TargetDenied
    );
}

#[test]
fn stop_withdraws_the_task_approval_but_the_agent_stopping_itself_does_not() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("grant-run-1", GrantScope::Once, Some("run-1")))
        .unwrap();
    let (backend, _) = FixtureBackend::new(ControlTier::Full);
    let mut host = ComputerUseHost::new(backend, store);

    // The agent ending its own session keeps the approval.
    let first = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-a")
        .unwrap();
    host.stop_session(&first.id, StopReason::AgentRequested)
        .unwrap();
    let second = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-b")
        .expect("switching sessions inside an approved task needs no new approval");

    // The user pressing Stop withdraws it.
    host.stop_session(&second.id, StopReason::UserRequested)
        .unwrap();
    let error = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-c")
        .expect_err("after Stop the agent must ask again");
    assert_eq!(error.code, ComputerUseErrorCode::AppApprovalRequired);

    // The withdrawal is durable, not only in memory.
    let reloaded = ComputerUseGrantStore::load(directory.path().join("app-rules.json")).unwrap();
    assert!(!reloaded.allows("grant-run-1", &identity(), ControlTier::Full, "run-1"));
}

#[test]
fn stop_leaves_an_always_allowed_app_allowed() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("always", GrantScope::Always, None))
        .unwrap();
    let (backend, _) = FixtureBackend::new(ControlTier::Full);
    let mut host = ComputerUseHost::new(backend, store);
    let session = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-a")
        .unwrap();
    host.stop_session(&session.id, StopReason::UserRequested)
        .unwrap();
    assert!(host
        .list_rules()
        .iter()
        .all(|rule| rule.revoked_at_ms.is_none()));
}

#[test]
fn escape_ends_the_session_withdraws_the_task_approval_and_tells_the_desktop() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("grant-run-1", GrantScope::Once, Some("run-1")))
        .unwrap();
    let (backend, escape) = FixtureBackend::new(ControlTier::Full);
    let mut host = ComputerUseHost::new(backend, store);
    let session = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-a")
        .unwrap();

    *escape.lock().unwrap() = true;
    assert!(host.poll_emergency_stop());

    let mut output = Vec::new();
    write_host_events(&mut output, &mut host).unwrap();
    let lines = String::from_utf8(output).unwrap();
    let events = lines
        .lines()
        .map(|line| serde_json::from_str::<ResponseEnvelope>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(events.len(), 1, "{lines}");
    assert_eq!(events[0].request_id, HOST_EVENT_REQUEST_ID);
    assert_eq!(
        events[0].response,
        ComputerUseResponse::SessionStopped {
            session_id: session.id.clone(),
            reason: StopReason::EscapePressed,
        }
    );

    // Nothing is written twice.
    let mut again = Vec::new();
    write_host_events(&mut again, &mut host).unwrap();
    assert!(again.is_empty());

    *escape.lock().unwrap() = false;
    assert_eq!(
        host.begin_session("run-1", "turn-1", "app-1", "window-1", "grant-b")
            .unwrap_err()
            .code,
        ComputerUseErrorCode::AppApprovalRequired,
        "Esc withdrew what the task was allowed"
    );
}

#[test]
fn one_always_allow_per_application_so_one_remove_really_removes_it() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("always-1", GrantScope::Always, None))
        .unwrap();
    store
        .upsert(allow("always-2", GrantScope::Always, None))
        .unwrap();
    let live_always = store
        .rules()
        .into_iter()
        .filter(|rule| rule.scope == GrantScope::Always && rule.revoked_at_ms.is_none())
        .map(|rule| rule.grant_id)
        .collect::<Vec<_>>();
    assert_eq!(live_always, vec!["always-2".to_owned()]);
    assert!(store.revoke("always-2", 5));
    assert!(!store.allows("any", &identity(), ControlTier::Full, "run-9"));
}

#[test]
fn task_scoped_rules_do_not_grow_the_rule_file_forever() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("always", GrantScope::Always, None))
        .unwrap();
    for index in 0..200u64 {
        let mut rule = allow(
            &format!("task-{index}"),
            GrantScope::Once,
            Some(&format!("run-{index}")),
        );
        rule.approved_at_ms = 1_788_048_000_000 + index;
        store.upsert(rule).unwrap();
    }
    let rules = store.rules();
    assert!(rules.len() <= 65, "kept {} rules", rules.len());
    assert!(
        rules.iter().any(|rule| rule.grant_id == "always"),
        "a live Always allow is never pruned"
    );
    assert!(
        rules.iter().any(|rule| rule.grant_id == "task-199"),
        "the newest task approval is kept"
    );
    assert!(!rules.iter().any(|rule| rule.grant_id == "task-0"));
}

#[test]
fn a_backend_that_cannot_open_apps_by_name_says_so() {
    let directory = tempfile::tempdir().unwrap();
    let (backend, _) = FixtureBackend::new(ControlTier::Full);
    let mut host = ComputerUseHost::new(backend, store_in(&directory));
    let error = host.open_app("Notepad").unwrap_err();
    assert_eq!(error.code, ComputerUseErrorCode::Unavailable);
    assert!(error.message.contains("Ask the user to open it"));
}

#[test]
fn a_restarted_host_cannot_replay_persisted_task_approvals() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("once", GrantScope::Once, Some("old-run")))
        .unwrap();
    store
        .upsert(allow(
            "session",
            GrantScope::Session,
            Some("old-session-run"),
        ))
        .unwrap();
    store.save().unwrap();
    let loaded = ComputerUseGrantStore::load(directory.path().join("app-rules.json")).unwrap();
    let (backend, _) = FixtureBackend::new(ControlTier::Full);
    let mut host = ComputerUseHost::new(backend, loaded);
    for run in ["old-run", "old-session-run"] {
        assert_eq!(
            host.begin_session(run, "turn", "app-1", "window-1", "once")
                .unwrap_err()
                .code,
            ComputerUseErrorCode::AppApprovalRequired
        );
    }
}

#[test]
fn restart_preserves_explicit_always_allow_and_never_allow() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = store_in(&directory);
    store
        .upsert(allow("always", GrantScope::Always, None))
        .unwrap();
    store.save().unwrap();
    let loaded = ComputerUseGrantStore::load(directory.path().join("app-rules.json")).unwrap();
    assert!(loaded.allows("any", &identity(), ControlTier::Full, "new-run"));
    let mut deny = allow("deny", GrantScope::Always, None);
    deny.decision = GrantDecision::Deny;
    store.upsert(deny).unwrap();
    store.save().unwrap();
    let loaded = ComputerUseGrantStore::load(directory.path().join("app-rules.json")).unwrap();
    assert!(!loaded.allows("any", &identity(), ControlTier::Full, "new-run"));
}
