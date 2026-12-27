#![expect(
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
use codevalanche_computer_use_host::{
    run_ndjson, ActionOutcome, ApplicationRule, BackendObservation, ComputerUseBackend,
    ComputerUseGrantStore, ComputerUseHost, GrantDecision, GrantScope,
};
use codevalanche_computer_use_protocol::{
    AccessibilityState, Application, ApplicationIdentity, CapabilitySnapshot, ComputerUseAction,
    ComputerUseError, ComputerUseErrorCode, ComputerUsePlatform, ComputerUseRequest,
    ComputerUseResponse, ControlTier, MouseButton, Observation, PermissionStatus, Rect,
    RequestEnvelope, ResponseEnvelope, Screenshot, StopReason, Target, PROTOCOL_VERSION,
};
use std::io::Cursor;
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

/// Windows lends the desktop to one session at a time, whatever folder its lease is in. Tests that take
/// the real lease run one after another, or one finds the other's session and is refused.
static DESKTOP: Mutex<()> = Mutex::new(());

fn desktop() -> std::sync::MutexGuard<'static, ()> {
    DESKTOP
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[derive(Default)]
struct BackendState {
    action_count: usize,
    observation_count: u64,
    release_count: usize,
    emergency_stop: bool,
    stop_after_actions: Option<usize>,
    cleanup_blocked: bool,
    action_fails: bool,
}

struct TestBackend {
    state: Arc<Mutex<BackendState>>,
    target: Option<Target>,
    /// The name the app is listed under (the Windows backend lists the
    /// executable's file name).
    name: &'static str,
}

impl TestBackend {
    fn one_window() -> (Self, Arc<Mutex<BackendState>>) {
        let state = Arc::new(Mutex::new(BackendState::default()));
        (
            Self {
                state: state.clone(),
                target: Some(Target {
                    id: "window-1".to_owned(),
                    app_id: "app-1".to_owned(),
                    title: Some("Fixture".to_owned()),
                    bounds: Rect {
                        x: 0.0,
                        y: 0.0,
                        width: 800.0,
                        height: 600.0,
                    },
                    scale_factor: 1.0,
                    control_tier: ControlTier::Full,
                }),
                name: "Fixture",
            },
            state,
        )
    }

    /// One window of an app on the built-in list of apps that stay off limits.
    fn one_blocked_window(name: &'static str) -> Self {
        let (mut backend, _) = Self::one_window();
        backend.name = name;
        if let Some(target) = backend.target.as_mut() {
            target.control_tier = ControlTier::Denied;
        }
        backend
    }
}

impl ComputerUseBackend for TestBackend {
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
        Ok(self
            .target
            .clone()
            .map(|target| Application {
                id: target.app_id.clone(),
                identity: test_identity(),
                display_name: self.name.to_owned(),
                is_running: true,
                windows: vec![target],
            })
            .into_iter()
            .collect())
    }

    fn list_windows(&mut self, app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(self
            .target
            .clone()
            .filter(|target| app_id.is_none_or(|app_id| target.app_id == app_id))
            .into_iter()
            .collect())
    }

    fn launch_app(&mut self, _app_id: &str) -> Result<(), ComputerUseError> {
        Ok(())
    }

    fn observe(&mut self, target: &Target) -> Result<BackendObservation, ComputerUseError> {
        let mut state = self.state.lock().unwrap();
        state.observation_count += 1;
        Ok(BackendObservation {
            captured_at_ms: 1_788_048_000_000 + state.observation_count,
            screenshot: Some(Screenshot {
                id: format!("backend-shot-{}", state.observation_count),
                mime_type: "image/png".to_owned(),
                data_base64: "iVBORw0KGgo=".to_owned(),
                width: 800,
                height: 600,
                origin_x: target.bounds.x,
                origin_y: target.bounds.y,
                scale_factor: target.scale_factor,
            }),
            accessibility: Some(AccessibilityState {
                tree: "button Fixture [index=1]".to_owned(),
                focused_element: None,
                selected_text: None,
            }),
        })
    }

    fn act(
        &mut self,
        _target: &Target,
        _action: &ComputerUseAction,
    ) -> Result<(), ComputerUseError> {
        let mut state = self.state.lock().unwrap();
        state.action_count += 1;
        if state.stop_after_actions == Some(state.action_count) {
            state.emergency_stop = true;
        }
        if state.action_fails {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::InputFailed,
                "fixture partial effect",
                false,
            ));
        }
        Ok(())
    }

    fn release_inputs(&mut self) {
        self.state.lock().unwrap().release_count += 1;
    }

    fn try_release_inputs(&mut self) -> Result<(), ComputerUseError> {
        let mut state = self.state.lock().unwrap();
        state.release_count += 1;
        if state.cleanup_blocked {
            return Err(ComputerUseError::new(
                ComputerUseErrorCode::Unavailable,
                "computer_use_owned_input_cleanup_unconfirmed",
                false,
            ));
        }
        Ok(())
    }

    fn emergency_stop_requested(&self) -> bool {
        self.state.lock().unwrap().emergency_stop
    }
}

#[test]
fn global_escape_releases_input_and_invalidates_the_active_session() {
    let (backend, state) = TestBackend::one_window();
    let mut host = ComputerUseHost::new(backend, approved_store());
    let session = host
        .begin_session("run-escape", "turn-escape", "app-1", "window-1", "grant-1")
        .expect("session");
    state.lock().unwrap().emergency_stop = true;
    assert!(host.poll_emergency_stop());
    assert!(host.observe(&session.id).is_err());
    assert!(state.lock().unwrap().release_count >= 1);
}

fn click() -> ComputerUseAction {
    ComputerUseAction::Click {
        x: 20.0,
        y: 30.0,
        button: MouseButton::Left,
        count: 1,
    }
}

fn test_identity() -> ApplicationIdentity {
    ApplicationIdentity {
        canonical_id: "windows:test-fixture".to_owned(),
        digest: "a".repeat(64),
    }
}

fn approved_store() -> ComputerUseGrantStore {
    let mut store = ComputerUseGrantStore::empty("unused-rules.json".into());
    store
        .upsert(ApplicationRule {
            grant_id: "grant-1".to_owned(),
            identity: test_identity(),
            display_name: "Fixture".to_owned(),
            control_tier: ControlTier::Full,
            decision: GrantDecision::Allow,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: 1_788_048_000_000,
            revoked_at_ms: None,
        })
        .unwrap();
    store
}

fn host(backend: TestBackend) -> ComputerUseHost<TestBackend> {
    ComputerUseHost::new(backend, approved_store())
}

fn begin_and_observe(host: &mut ComputerUseHost<TestBackend>) -> (String, Observation) {
    let session = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .expect("session starts");
    let observation = host.observe(&session.id).expect("observation succeeds");
    (session.id, observation)
}

#[test]
fn owned_input_unconfirmed_cleanup_cannot_ack_stop_or_allow_another_session() {
    let (backend, state) = TestBackend::one_window();
    let mut host = host(backend);
    let (session_id, _) = begin_and_observe(&mut host);
    state.lock().unwrap().cleanup_blocked = true;
    assert_eq!(
        host.stop_session(&session_id, StopReason::UserRequested)
            .unwrap_err()
            .code,
        ComputerUseErrorCode::Unavailable
    );
    assert!(
        host.observe(&session_id).is_err(),
        "stopping session cannot observe or act"
    );
    assert!(host
        .begin_session("run-new", "turn-new", "app-1", "window-1", "grant-1")
        .is_err());
    state.lock().unwrap().cleanup_blocked = false;
    host.stop_session(&session_id, StopReason::UserRequested)
        .expect("exact-id cleanup can be reconciled");
    assert!(host.observe(&session_id).is_err());
}

#[test]
fn owned_input_partial_action_keeps_cleanup_unknown_instead_of_hiding_held_input() {
    let (backend, state) = TestBackend::one_window();
    let mut host = host(backend);
    let (session_id, observation) = begin_and_observe(&mut host);
    {
        let mut state = state.lock().unwrap();
        state.cleanup_blocked = true;
        state.action_fails = true;
    }
    let error = host
        .act(
            &session_id,
            &observation.target_id,
            &observation.id,
            vec![click()],
        )
        .unwrap_err();
    assert_eq!(error.code, ComputerUseErrorCode::Unavailable);
    assert_eq!(
        error.message,
        "computer_use_owned_input_cleanup_unconfirmed"
    );
    assert!(host.observe(&session_id).is_err());
}

#[test]
fn owned_input_escape_never_publishes_stopped_while_cleanup_is_quarantined() {
    let (backend, state) = TestBackend::one_window();
    let mut host = host(backend);
    let (session_id, _) = begin_and_observe(&mut host);
    {
        let mut state = state.lock().unwrap();
        state.cleanup_blocked = true;
        state.emergency_stop = true;
    }
    assert!(host.poll_emergency_stop());
    let events = host.take_host_events();
    assert!(!events
        .iter()
        .any(|event| matches!(event, ComputerUseResponse::SessionStopped { .. })));
    assert!(events.iter().any(|event| matches!(event, ComputerUseResponse::Error { error } if error.code == ComputerUseErrorCode::Unavailable)));
    assert!(host.observe(&session_id).is_err());
    state.lock().unwrap().cleanup_blocked = false;
    host.stop_session(&session_id, StopReason::UserRequested)
        .unwrap();
}

#[test]
fn owned_input_policy_revocation_persists_withdrawal_but_refuses_cleanup_confirmation() {
    let directory = tempfile::tempdir().unwrap();
    let rules_path = directory.path().join("rules.json");
    let mut store = ComputerUseGrantStore::empty(rules_path.clone());
    for rule in approved_store().rules() {
        store.upsert(rule).unwrap();
    }
    let (backend, state) = TestBackend::one_window();
    let mut host = ComputerUseHost::new(backend, store);
    let (session_id, _) = begin_and_observe(&mut host);
    state.lock().unwrap().cleanup_blocked = true;
    assert_eq!(
        host.revoke_rule("grant-1", 1_788_048_000_001)
            .unwrap_err()
            .code,
        ComputerUseErrorCode::Unavailable
    );
    assert!(!ComputerUseGrantStore::load(rules_path).unwrap().allows(
        "grant-1",
        &test_identity(),
        ControlTier::Full,
        "run-1"
    ));
    assert!(host.observe(&session_id).is_err());
    state.lock().unwrap().cleanup_blocked = false;
    host.stop_session(&session_id, StopReason::UserRequested)
        .unwrap();
}

#[test]
fn owned_input_unrelated_turn_interruption_never_cleans_the_live_owners_gesture() {
    let (backend, state) = TestBackend::one_window();
    let mut host = host(backend);
    let (session_id, observation) = begin_and_observe(&mut host);
    host.interrupt_turn(
        "other-run",
        "other-turn",
        StopReason::RunCancelled,
        1_788_048_000_001,
    );
    assert_eq!(
        state.lock().unwrap().release_count,
        0,
        "unrelated owner has no right to release this owner's input"
    );
    host.act(
        &session_id,
        &observation.target_id,
        &observation.id,
        vec![click()],
    )
    .unwrap();
}

#[test]
fn escape_between_batch_steps_prevents_all_remaining_effects() {
    for stop_after in [0usize, 1, 2] {
        let (backend, state) = TestBackend::one_window();
        let mut host = host(backend);
        let (session_id, observation) = begin_and_observe(&mut host);
        {
            let mut state = state.lock().unwrap();
            state.stop_after_actions = Some(stop_after);
            state.emergency_stop = stop_after == 0;
        }
        let result = host.act(
            &session_id,
            &observation.target_id,
            &observation.id,
            vec![click(), click()],
        );
        assert_eq!(
            state.lock().unwrap().action_count,
            stop_after,
            "no new action after the Escape barrier"
        );
        let error = result.expect_err("Escape must interrupt the batch even after its last action");
        assert_eq!(error.code, ComputerUseErrorCode::Interrupted);
        assert!(
            host.observe(&session_id).is_err(),
            "the interrupted session must be retired"
        );
    }
}

#[test]
fn an_action_requires_the_latest_observation() {
    let (backend, state) = TestBackend::one_window();
    let mut host = host(backend);
    let (session_id, first) = begin_and_observe(&mut host);
    host.observe(&session_id)
        .expect("second observation succeeds");

    let error = host
        .act(&session_id, &first.target_id, &first.id, vec![click()])
        .expect_err("stale action must fail");

    assert_eq!(error.code, ComputerUseErrorCode::ObservationStale);
    assert_eq!(state.lock().unwrap().action_count, 0);
}

#[test]
fn a_successful_action_returns_a_fresh_observation() {
    let (backend, state) = TestBackend::one_window();
    let mut host = host(backend);
    let (session_id, before) = begin_and_observe(&mut host);

    let ActionOutcome { observation } = host
        .act(&session_id, &before.target_id, &before.id, vec![click()])
        .expect("action succeeds");

    assert_ne!(observation.id, before.id);
    assert_eq!(observation.target_id, before.target_id);
    assert_eq!(state.lock().unwrap().action_count, 1);
}

#[test]
fn an_unknown_window_cannot_start_a_session() {
    let (backend, _) = TestBackend::one_window();
    let mut host = host(backend);

    let error = host
        .begin_session("run-1", "turn-1", "app-1", "window-missing", "grant-1")
        .expect_err("unknown target must fail");

    assert_eq!(error.code, ComputerUseErrorCode::TargetNotFound);
}

#[test]
fn an_action_cannot_switch_targets() {
    let (backend, state) = TestBackend::one_window();
    let mut host = host(backend);
    let (session_id, observation) = begin_and_observe(&mut host);

    let error = host
        .act(&session_id, "target-other", &observation.id, vec![click()])
        .expect_err("target substitution must fail");

    assert_eq!(error.code, ComputerUseErrorCode::TargetChanged);
    assert_eq!(state.lock().unwrap().action_count, 0);
}

#[test]
fn an_unknown_session_cannot_be_observed() {
    let (backend, _) = TestBackend::one_window();
    let mut host = host(backend);

    let error = host
        .observe("session-missing")
        .expect_err("unknown session must fail");

    assert_eq!(error.code, ComputerUseErrorCode::SessionNotFound);
}

#[test]
fn a_missing_application_grant_cannot_start_a_session() {
    let (backend, _) = TestBackend::one_window();
    let store = ComputerUseGrantStore::empty("unused-rules.json".into());
    let mut host = ComputerUseHost::new(backend, store);

    let error = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-missing")
        .expect_err("missing grant must fail");

    assert_eq!(error.code, ComputerUseErrorCode::AppApprovalRequired);
}

#[test]
fn a_denied_application_cannot_start_a_session() {
    let (backend, _) = TestBackend::one_window();
    let mut store = approved_store();
    store
        .upsert(ApplicationRule {
            grant_id: "deny-1".to_owned(),
            identity: test_identity(),
            display_name: "Fixture".to_owned(),
            control_tier: ControlTier::Denied,
            decision: GrantDecision::Deny,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: 1_788_048_000_001,
            revoked_at_ms: None,
        })
        .unwrap();
    let mut host = ComputerUseHost::new(backend, store);

    let error = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .expect_err("denied target must fail");

    assert_eq!(error.code, ComputerUseErrorCode::TargetDenied);
}

#[test]
fn escape_releases_input_and_blocks_later_actions_in_the_turn() {
    let (backend, state) = TestBackend::one_window();
    let mut host = host(backend);
    let (session_id, observation) = begin_and_observe(&mut host);

    host.interrupt_turn(
        "run-1",
        "turn-1",
        StopReason::EscapePressed,
        1_788_048_000_000,
    );
    let error = host
        .act(
            &session_id,
            &observation.target_id,
            &observation.id,
            vec![click()],
        )
        .expect_err("an interrupted turn must stay blocked");

    assert_eq!(error.code, ComputerUseErrorCode::Interrupted);
    assert_eq!(state.lock().unwrap().release_count, 1);
}

#[test]
fn machine_lock_is_released_when_the_owning_session_stops() {
    let _desktop = desktop();
    let directory = tempfile::tempdir().unwrap();
    let (first_backend, _) = TestBackend::one_window();
    let (second_backend, _) = TestBackend::one_window();
    let mut first = host(first_backend).with_lease_root(directory.path().to_path_buf());
    let mut second = host(second_backend).with_lease_root(directory.path().to_path_buf());
    let first_session = first
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .unwrap();

    let busy = second
        .begin_session("run-2", "turn-2", "app-1", "window-1", "grant-1")
        .expect_err("second owner must wait");
    assert_eq!(busy.code, ComputerUseErrorCode::SessionBusy);

    first
        .stop_session(&first_session.id, StopReason::UserRequested)
        .unwrap();
    second
        .begin_session("run-2", "turn-2", "app-1", "window-1", "grant-1")
        .expect("released owner permits the next session");
}

#[test]
fn ndjson_server_reports_malformed_input_and_continues_to_hello() {
    let hello = RequestEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id: "request-hello".to_owned(),
        run_id: "run-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        request: ComputerUseRequest::Hello,
    };
    let input = format!("not-json\n{}\n", serde_json::to_string(&hello).unwrap());
    let (backend, _) = TestBackend::one_window();
    let mut host = host(backend);
    let mut output = Vec::new();

    run_ndjson(Cursor::new(input), &mut output, &mut host).expect("server loop succeeds");

    let responses = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<ResponseEnvelope>(line).unwrap())
        .collect::<Vec<_>>();
    assert_eq!(responses.len(), 2);
    assert!(matches!(
        &responses[0].response,
        ComputerUseResponse::Error { error }
            if error.code == ComputerUseErrorCode::RequestInvalid
    ));
    assert!(matches!(
        &responses[1].response,
        ComputerUseResponse::Hello { capabilities }
            if capabilities.capture && capabilities.input
    ));
}

#[test]
fn native_binary_serves_the_versioned_protocol_over_stdio() {
    let state_root = tempfile::tempdir().unwrap();
    let hello = RequestEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id: "request-hello".to_owned(),
        run_id: "run-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        request: ComputerUseRequest::Hello,
    };
    let mut child = Command::new(env!("CARGO_BIN_EXE_codevalanche-computer-use-host"))
        .env("CODEVALANCHE_COMPUTER_USE_STATE_DIR", state_root.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("host starts");
    child
        .stdin
        .as_mut()
        .unwrap()
        .write_all(format!("{}\n", serde_json::to_string(&hello).unwrap()).as_bytes())
        .unwrap();
    drop(child.stdin.take());

    let output = child.wait_with_output().expect("host exits at EOF");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let response: ResponseEnvelope =
        serde_json::from_slice(&output.stdout).expect("one response line");
    assert_eq!(response.request_id, "request-hello");
    let ComputerUseResponse::Hello { capabilities } = response.response else {
        panic!("Hello must return capabilities");
    };
    #[cfg(windows)]
    {
        assert_eq!(capabilities.platform, ComputerUsePlatform::Windows);
        assert!(capabilities.accessibility && capabilities.input);
    }
    #[cfg(target_os = "macos")]
    {
        assert_eq!(capabilities.platform, ComputerUsePlatform::Macos);
        // macOS capabilities follow the person's system permission grants.
        assert!(capabilities.global_escape);
        assert!(!capabilities.input || capabilities.accessibility);
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        assert_eq!(capabilities.platform, ComputerUsePlatform::Unsupported);
        assert!(!capabilities.capture && !capabilities.accessibility && !capabilities.input);
        assert!(!capabilities.global_escape);
    }
}

#[test]
fn policy_revocation_invalidates_existing_sessions_before_acknowledgement() {
    let _desktop = desktop();
    for change in ["revoke", "deny", "scope", "tier", "save_failure"] {
        let directory = tempfile::tempdir().unwrap();
        let (backend, state) = TestBackend::one_window();
        let store_path = directory.path().join("rules.json");
        let mut store = ComputerUseGrantStore::empty(store_path.clone());
        let original = approved_store().rules()[0].clone();
        store.upsert(original.clone()).unwrap();
        let mut host =
            ComputerUseHost::new(backend, store).with_lease_root(directory.path().join("lease"));
        let (session_id, observation) = begin_and_observe(&mut host);
        let result = match change {
            "revoke" => host.revoke_rule("grant-1", 1_788_048_000_010),
            "save_failure" => {
                std::fs::create_dir(&store_path).unwrap();
                host.revoke_rule("grant-1", 1_788_048_000_010)
            }
            _ => {
                let mut rule = original;
                if change == "deny" {
                    rule.grant_id = "deny-other-id".into();
                    rule.decision = GrantDecision::Deny;
                    rule.control_tier = ControlTier::Denied;
                } else if change == "scope" {
                    rule.scope = GrantScope::Session;
                    rule.session_id = Some("another-run".into());
                } else {
                    rule.control_tier = ControlTier::ViewOnly;
                }
                host.upsert_rule(rule).map(|_| ())
            }
        };
        assert_eq!(result.is_ok(), change != "save_failure", "{change}");
        assert!(
            host.act(
                &session_id,
                &observation.target_id,
                &observation.id,
                vec![click()]
            )
            .is_err(),
            "{change} must revoke old action capability"
        );
        assert!(
            host.observe(&session_id).is_err(),
            "{change} must revoke old observation capability"
        );
        let state = state.lock().unwrap();
        assert_eq!(state.action_count, 0, "{change}");
        assert_eq!(state.observation_count, 1, "{change}");
        assert!(state.release_count > 0, "{change} must release held inputs");
        drop(state);
        let (next_backend, _) = TestBackend::one_window();
        let mut next = ComputerUseHost::new(next_backend, approved_store())
            .with_lease_root(directory.path().join("lease"));
        next.begin_session("next-run", "next-turn", "app-1", "window-1", "grant-1")
            .expect("revocation releases machine lease");
    }
}

#[test]
fn unrelated_policy_preserves_session_and_failed_policy_requires_repair() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("rules.json");
    let original = approved_store().rules()[0].clone();
    let mut store = ComputerUseGrantStore::empty(path.clone());
    store.upsert(original.clone()).unwrap();
    let (backend, _) = TestBackend::one_window();
    let mut host = ComputerUseHost::new(backend, store);
    let (session, _) = begin_and_observe(&mut host);
    let mut unrelated = original.clone();
    unrelated.grant_id = "other-app-deny".into();
    unrelated.identity.canonical_id = "windows:other-app".into();
    unrelated.identity.digest = "b".repeat(64);
    unrelated.decision = GrantDecision::Deny;
    unrelated.control_tier = ControlTier::Denied;
    host.upsert_rule(unrelated).unwrap();
    assert!(host.observe(&session).is_ok());
    std::fs::remove_file(&path).unwrap();
    std::fs::create_dir(&path).unwrap();
    assert!(host.revoke_rule("grant-1", 20).is_err());
    assert!(host
        .begin_session("run-1", "turn-new", "app-1", "window-1", "grant-1")
        .is_err());
    std::fs::remove_dir(&path).unwrap();
    host.revoke_rule("grant-1", 30)
        .expect("retry persists previous in-memory revocation");
    assert_eq!(
        host.list_rules()
            .iter()
            .find(|r| r.grant_id == "grant-1")
            .unwrap()
            .revoked_at_ms,
        Some(20)
    );
    assert!(host
        .begin_session("run-1", "turn-new", "app-1", "window-1", "grant-1")
        .is_err());
    host.upsert_rule(original).expect("explicit grant repair");
    host.begin_session("run-1", "turn-new", "app-1", "window-1", "grant-1")
        .expect("new grant admits new session");
    assert!(
        host.observe(&session).is_err(),
        "repair must not revive a retired session id"
    );
}

#[test]
fn buffered_action_after_revoke_ack_never_reaches_backend() {
    let directory = tempfile::tempdir().unwrap();
    let mut store = ComputerUseGrantStore::empty(directory.path().join("rules.json"));
    store.upsert(approved_store().rules()[0].clone()).unwrap();
    let (backend, state) = TestBackend::one_window();
    let mut host = ComputerUseHost::new(backend, store);
    let (session_id, observation) = begin_and_observe(&mut host);
    let requests = [
        ComputerUseRequest::RevokeRule {
            grant_id: "grant-1".into(),
            revoked_at_ms: 20,
        },
        ComputerUseRequest::Act {
            session_id: session_id.clone(),
            target_id: observation.target_id,
            observation_id: observation.id,
            actions: vec![click()],
        },
    ];
    let input = requests
        .into_iter()
        .enumerate()
        .map(|(index, request)| {
            serde_json::to_string(&RequestEnvelope {
                protocol_version: PROTOCOL_VERSION.into(),
                request_id: format!("request-{index}"),
                run_id: "run-1".into(),
                turn_id: "turn-1".into(),
                request,
            })
            .unwrap()
                + "\n"
        })
        .collect::<String>();
    let mut output = Vec::new();
    run_ndjson(Cursor::new(input), &mut output, &mut host).unwrap();
    let responses = String::from_utf8(output)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str::<ResponseEnvelope>(line).unwrap())
        .collect::<Vec<_>>();
    assert!(matches!(
        &responses[0].response,
        ComputerUseResponse::RuleRevoked { invalidated_session_ids, .. } if invalidated_session_ids == &vec![session_id]
    ));
    assert!(matches!(
        responses[1].response,
        ComputerUseResponse::Error { .. }
    ));
    assert_eq!(state.lock().unwrap().action_count, 0);
    assert_eq!(state.lock().unwrap().observation_count, 1);
}

fn dispatch_fixture_request(
    host: &mut ComputerUseHost<TestBackend>,
    run_id: &str,
    turn_id: &str,
    request: ComputerUseRequest,
) -> ComputerUseResponse {
    let envelope = RequestEnvelope {
        protocol_version: PROTOCOL_VERSION.into(),
        request_id: "ownership-fixture".into(),
        run_id: run_id.into(),
        turn_id: turn_id.into(),
        request,
    };
    let mut output = Vec::new();
    run_ndjson(
        Cursor::new(serde_json::to_string(&envelope).unwrap() + "\n"),
        &mut output,
        host,
    )
    .unwrap();
    serde_json::from_slice::<ResponseEnvelope>(&output)
        .unwrap()
        .response
}

#[test]
fn observe_dispatch_returns_only_the_requested_modalities() {
    let (backend, _) = TestBackend::one_window();
    let mut host = host(backend);
    let session = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .unwrap();
    let mut mismatches = Vec::new();
    for (include_screenshot, include_accessibility) in
        [(false, false), (false, true), (true, false), (true, true)]
    {
        let response = dispatch_fixture_request(
            &mut host,
            "run-1",
            "turn-1",
            ComputerUseRequest::Observe {
                session_id: session.id.clone(),
                include_screenshot,
                include_accessibility,
            },
        );
        let ComputerUseResponse::Observation { observation } = response else {
            panic!("expected an observation, received {response:?}");
        };
        assert_eq!(observation.target_id, "window-1");
        let returned = (observation.screenshot.is_some(), observation.accessibility.is_some());
        if returned != (include_screenshot, include_accessibility) {
            mismatches.push(((include_screenshot, include_accessibility), returned));
        }
    }
    assert!(mismatches.is_empty(), "unrequested modalities returned: {mismatches:?}");
}

#[test]
fn session_dispatch_rejects_other_run_or_turn_before_backend_access() {
    for (run, turn) in [
        ("other-run", "turn-1"),
        ("run-1", "other-turn"),
        ("codevalanche-settings", "turn-1"),
        ("run-1", "codevalanche-settings"),
    ] {
        for operation in ["observe", "act", "stop"] {
            let (backend, state) = TestBackend::one_window();
            let mut host = ComputerUseHost::new(backend, approved_store());
            let (session_id, observation) = begin_and_observe(&mut host);
            let request = match operation {
                "observe" => ComputerUseRequest::Observe {
                    session_id: session_id.clone(),
                    include_screenshot: true,
                    include_accessibility: true,
                },
                "act" => ComputerUseRequest::Act {
                    session_id: session_id.clone(),
                    target_id: observation.target_id,
                    observation_id: observation.id,
                    actions: vec![click()],
                },
                _ => ComputerUseRequest::StopSession {
                    session_id: session_id.clone(),
                    reason: StopReason::UserRequested,
                },
            };
            let before = {
                let s = state.lock().unwrap();
                (s.action_count, s.observation_count, s.release_count)
            };
            let response = dispatch_fixture_request(&mut host, run, turn, request);
            assert!(
                matches!(response, ComputerUseResponse::Error { error } if error.code == ComputerUseErrorCode::SessionNotFound),
                "{run}/{turn}/{operation}"
            );
            let after = {
                let s = state.lock().unwrap();
                (s.action_count, s.observation_count, s.release_count)
            };
            assert_eq!(before, after, "refusal cannot invoke backend");
            assert!(
                host.observe(&session_id).is_ok(),
                "refusal must preserve the owner session"
            );
        }
    }
}

#[test]
fn session_dispatch_same_owner_and_settings_stop_remain_valid() {
    for operation in [
        "observe",
        "act",
        "stop",
        "settings-stop",
        "settings-observe",
        "settings-act",
    ] {
        let (backend, state) = TestBackend::one_window();
        let mut host = ComputerUseHost::new(backend, approved_store());
        let (session_id, observation) = begin_and_observe(&mut host);
        let request = match operation {
            "observe" | "settings-observe" => ComputerUseRequest::Observe {
                session_id: session_id.clone(),
                include_screenshot: true,
                include_accessibility: true,
            },
            "act" | "settings-act" => ComputerUseRequest::Act {
                session_id: session_id.clone(),
                target_id: observation.target_id,
                observation_id: observation.id,
                actions: vec![click()],
            },
            _ => ComputerUseRequest::StopSession {
                session_id: session_id.clone(),
                reason: StopReason::UserRequested,
            },
        };
        let (run, turn) = if operation.starts_with("settings-") {
            ("codevalanche-settings", "codevalanche-settings")
        } else {
            ("run-1", "turn-1")
        };
        let response = dispatch_fixture_request(&mut host, run, turn, request);
        if operation == "settings-observe" || operation == "settings-act" {
            assert!(
                matches!(response, ComputerUseResponse::Error { error } if error.code == ComputerUseErrorCode::SessionNotFound)
            );
            assert_eq!(state.lock().unwrap().action_count, 0);
        } else {
            assert!(
                !matches!(response, ComputerUseResponse::Error { .. }),
                "{operation}"
            );
        }
    }
}

#[test]
fn session_dispatch_restarted_host_refuses_previous_run_with_reused_id() {
    let (backend, _) = TestBackend::one_window();
    let mut old_host = ComputerUseHost::new(backend, approved_store());
    let old = old_host
        .begin_session("old-run", "old-turn", "app-1", "window-1", "grant-1")
        .unwrap();
    drop(old_host);
    let (backend, state) = TestBackend::one_window();
    let mut host = ComputerUseHost::new(backend, approved_store());
    let new = host
        .begin_session("new-run", "new-turn", "app-1", "window-1", "grant-1")
        .unwrap();
    assert_ne!(old.id, new.id, "fresh host must not reuse a capability id");
    for operation in ["observe", "stop"] {
        let request = if operation == "observe" {
            ComputerUseRequest::Observe {
                session_id: old.id.clone(),
                include_screenshot: true,
                include_accessibility: true,
            }
        } else {
            ComputerUseRequest::StopSession {
                session_id: old.id.clone(),
                reason: StopReason::OwnerExited,
            }
        };
        let response = dispatch_fixture_request(&mut host, "old-run", "old-turn", request);
        assert!(
            matches!(response, ComputerUseResponse::Error { error } if error.code == ComputerUseErrorCode::SessionNotFound)
        );
    }
    assert_eq!(state.lock().unwrap().observation_count, 0);
    assert_eq!(state.lock().unwrap().release_count, 0);
    assert!(host.observe(&new.id).is_ok());
}

#[test]
fn session_dispatch_restart_same_owner_cannot_replay_session_or_observation() {
    let (backend, _) = TestBackend::one_window();
    let mut previous = ComputerUseHost::new(backend, approved_store());
    let (old_id, old_observation) = begin_and_observe(&mut previous);
    drop(previous);
    let (backend, state) = TestBackend::one_window();
    let mut host = ComputerUseHost::new(backend, approved_store());
    let (new_id, new_observation) = begin_and_observe(&mut host);
    assert_ne!(old_id, new_id);
    assert_ne!(old_observation.id, new_observation.id);
    for request in [
        ComputerUseRequest::Observe {
            session_id: old_id.clone(),
            include_screenshot: true,
            include_accessibility: true,
        },
        ComputerUseRequest::StopSession {
            session_id: old_id,
            reason: StopReason::OwnerExited,
        },
        ComputerUseRequest::Act {
            session_id: new_id.clone(),
            target_id: new_observation.target_id,
            observation_id: old_observation.id,
            actions: vec![click()],
        },
    ] {
        assert!(matches!(
            dispatch_fixture_request(&mut host, "run-1", "turn-1", request),
            ComputerUseResponse::Error { .. }
        ));
    }
    assert_eq!(state.lock().unwrap().action_count, 0);
    assert_eq!(state.lock().unwrap().observation_count, 1);
    assert_eq!(state.lock().unwrap().release_count, 0);
    assert!(host.observe(&new_id).is_ok());
}

/// CU2-24n (Maintainer, 24 Nov 2026): a run in Full access may drive Codevalanche's
/// own window; a run that asks for approvals may not, and Full access never
/// opens a password manager or Windows Settings.
#[test]
fn full_access_lifts_only_codevalanches_own_block() {
    for (name, full_access, allowed) in [
        ("Codevalanche.exe", false, false),
        ("Codevalanche.exe", true, true),
        ("1Password.exe", true, false),
        ("SystemSettings.exe", true, false),
        ("SecHealthUI.exe", true, false),
    ] {
        let mut host = host(TestBackend::one_blocked_window(name));
        let result = host.begin_session_with_access("run-1", "turn-1", "app-1", "window-1", "grant-1", full_access);
        if allowed {
            let session = result.unwrap_or_else(|error| panic!("{name} full_access={full_access}: {error:?}"));
            assert_eq!(session.target.control_tier, ControlTier::Full, "{name}");
        } else {
            let error = result.expect_err(name);
            assert_eq!(error.code, ComputerUseErrorCode::TargetDenied, "{name} full_access={full_access}");
            // The agent learns how Codevalanche's own window opens up, and
            // that the other blocked apps never do.
            assert_eq!(
                error.message.contains("only in Full access"),
                name == "Codevalanche.exe",
                "{name}: {}",
                error.message
            );
        }
    }
}
