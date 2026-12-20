#![expect(clippy::expect_used, clippy::unwrap_used, reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values.")]
//! Lot G — G3 (SEC-05, audit pass 2): `launch_app` obeys the same app table
//! as `open_app` and the control tiers, and a person's "Never allow" rule.
//!
//! Before, `launch_app` started the executable of any running app it was
//! given, while `open_app` refused the same apps by name (terminals, Registry
//! Editor, Settings, password managers). The launch list and the
//! tier list also disagreed: Registry Editor could not be opened, but a window
//! of it got the Full tier.

use std::sync::{Arc, Mutex};

use std::io::Cursor;

use codevalanche_computer_use_host::{
    run_ndjson, ApplicationRule, BackendObservation, ComputerUseBackend, ComputerUseGrantStore,
    ComputerUseHost, ControlRequest, ControlScope, GrantDecision, GrantScope,
};
use codevalanche_computer_use_protocol::{
    Application, ApplicationIdentity, CapabilitySnapshot, ComputerUseAction, ComputerUseError,
    ComputerUseErrorCode, ComputerUsePlatform, ComputerUseRequest, ComputerUseResponse, ControlTier,
    PermissionStatus, Rect, RequestEnvelope, ResponseEnvelope, StopReason, Target, PROTOCOL_VERSION,
};

/// Running apps as the Windows backend names them: the display name is the
/// executable's file name. The tier is what a window of it is given.
const APPS: &[(&str, &str, ControlTier)] = &[
    ("app-regedit", "regedit.exe", ControlTier::Full),
    ("app-powershell", "powershell.exe", ControlTier::Full),
    ("app-password", "1Password.exe", ControlTier::Denied),
    ("app-settings", "SystemSettings.exe", ControlTier::Denied),
    ("app-notepad", "Notepad.exe", ControlTier::Full),
    ("app-edge", "msedge.exe", ControlTier::Full),
];

struct FakeBackend {
    launched: Arc<Mutex<Vec<String>>>,
}

fn identity(executable: &str) -> ApplicationIdentity {
    ApplicationIdentity {
        canonical_id: format!("windows-exe:{}", executable.to_ascii_lowercase()),
        digest: "b".repeat(64),
    }
}

impl ComputerUseBackend for FakeBackend {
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
        Ok(APPS
            .iter()
            .map(|(id, executable, tier)| Application {
                id: (*id).to_owned(),
                identity: identity(executable),
                display_name: (*executable).to_owned(),
                is_running: true,
                windows: vec![Target {
                    id: format!("window-{id}"),
                    app_id: (*id).to_owned(),
                    title: Some((*executable).to_owned()),
                    bounds: Rect { x: 0.0, y: 0.0, width: 800.0, height: 600.0 },
                    scale_factor: 1.0,
                    control_tier: *tier,
                }],
            })
            .collect())
    }

    fn list_windows(&mut self, app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(self
            .list_apps()?
            .into_iter()
            .filter(|app| app_id.is_none_or(|id| id == app.id))
            .flat_map(|app| app.windows)
            .collect())
    }

    fn launch_app(&mut self, app_id: &str) -> Result<(), ComputerUseError> {
        self.launched.lock().unwrap().push(app_id.to_owned());
        Ok(())
    }

    fn observe(&mut self, _target: &Target) -> Result<BackendObservation, ComputerUseError> {
        unreachable!("launching never observes")
    }

    fn act(&mut self, _target: &Target, _action: &ComputerUseAction) -> Result<(), ComputerUseError> {
        unreachable!("launching never acts")
    }

    fn release_inputs(&mut self) {}
}

fn host(grants: ComputerUseGrantStore) -> (ComputerUseHost<FakeBackend>, Arc<Mutex<Vec<String>>>) {
    let launched = Arc::new(Mutex::new(Vec::new()));
    (
        ComputerUseHost::new(FakeBackend { launched: launched.clone() }, grants),
        launched,
    )
}

#[test]
fn an_app_the_agent_may_not_open_by_name_is_not_launched_by_id_either() {
    let (mut host, launched) = host(ComputerUseGrantStore::empty("unused-rules.json".into()));
    for app_id in ["app-regedit", "app-password", "app-settings"] {
        let error = host.launch_app(app_id).expect_err(app_id);
        assert_eq!(error.code, ComputerUseErrorCode::TargetDenied, "{app_id}: {}", error.message);
        assert!(error.message.contains("Codevalanche does not open"), "{app_id}: {}", error.message);
    }
    assert!(launched.lock().unwrap().is_empty(), "nothing was started");

    // CU3-26n: terminals and browsers are ordinary apps an agent may open.
    for app_id in ["app-notepad", "app-edge", "app-powershell"] {
        host.launch_app(app_id).expect(app_id);
    }
    assert_eq!(
        *launched.lock().unwrap(),
        vec!["app-notepad".to_owned(), "app-edge".to_owned(), "app-powershell".to_owned()]
    );
}

#[test]
fn a_never_allow_rule_stops_the_launch_too() {
    let mut grants = ComputerUseGrantStore::empty("unused-rules.json".into());
    grants
        .upsert(ApplicationRule {
            grant_id: "deny-notepad".to_owned(),
            identity: identity("Notepad.exe"),
            display_name: "Notepad.exe".to_owned(),
            control_tier: ControlTier::Full,
            decision: GrantDecision::Deny,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: 1_788_048_000_000,
            revoked_at_ms: None,
        })
        .unwrap();
    let (mut host, launched) = host(grants);
    let error = host.launch_app("app-notepad").expect_err("a denied app is not launched");
    assert_eq!(error.code, ComputerUseErrorCode::TargetDenied, "{}", error.message);
    assert!(launched.lock().unwrap().is_empty());
}

fn allow_notepad() -> ComputerUseGrantStore {
    let mut grants = ComputerUseGrantStore::empty("unused-rules.json".into());
    grants
        .upsert(ApplicationRule {
            grant_id: "allow-notepad".to_owned(),
            identity: identity("Notepad.exe"),
            display_name: "Notepad.exe".to_owned(),
            control_tier: ControlTier::Full,
            decision: GrantDecision::Allow,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: 1_788_048_000_000,
            revoked_at_ms: None,
        })
        .unwrap();
    grants
}

fn launch_in(host: &mut ComputerUseHost<FakeBackend>, run_id: &str) -> ComputerUseResponse {
    let envelope = RequestEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id: format!("launch-{run_id}"),
        run_id: run_id.to_owned(),
        turn_id: "turn".to_owned(),
        request: ComputerUseRequest::LaunchApp { app_id: "app-notepad".to_owned() },
    };
    let mut output = Vec::new();
    run_ndjson(Cursor::new(serde_json::to_string(&envelope).unwrap() + "\n"), &mut output, host).unwrap();
    let line = String::from_utf8(output).unwrap();
    let last = line.lines().last().unwrap().to_owned();
    serde_json::from_str::<ResponseEnvelope>(&last).unwrap().response
}

/// CU3-26n, from Maintainer's conversation of 26 Nov 2026: the agent drove
/// Calculator in one message, and in the next message opening File Explorer
/// failed with "authority was withdrawn". The end of a message stops that
/// run's session; the next run must still open apps without asking again.
/// Only Stop or Esc from the person keeps Computer Use closed, and then the
/// agent is told how to reopen it instead of sending the person to look for
/// a button that does not exist.
#[test]
fn the_next_message_opens_apps_after_a_turn_end_but_not_after_a_person_stop() {
    for (reason, opens) in [(StopReason::OwnerExited, true), (StopReason::RunCancelled, true), (StopReason::UserRequested, false)] {
        let (mut host, launched) = host(allow_notepad());
        let session = host
            .begin_session("run-1", "turn", "app-notepad", "window-app-notepad", "allow-notepad")
            .expect("the first message's session starts");
        let port = host.control_port();
        let snapshot = port.snapshot();
        let owner = snapshot.owner.clone().expect("the session owns control");
        port.control(ControlRequest {
            control_seq: 1,
            scope: ControlScope {
                host_epoch: snapshot.host_epoch,
                generation: Some(owner.generation),
                run_id: Some(owner.run_id),
                turn_id: Some(owner.turn_id),
                session_id: Some(session.id),
            },
            authority_epoch: snapshot.authority_epoch,
            reason,
            deadline: 0,
        })
        .unwrap();
        port.service_cleanup();
        host.poll_emergency_stop();

        let response = launch_in(&mut host, "run-2");
        if opens {
            assert!(matches!(response, ComputerUseResponse::AppLaunched { .. }), "{reason:?}: {response:?}");
            assert_eq!(*launched.lock().unwrap(), vec!["app-notepad".to_owned()]);
        } else {
            let ComputerUseResponse::Error { error } = response else { panic!("{reason:?}: {response:?}") };
            assert!(error.message.contains("computer_begin_session"), "{}", error.message);
            assert!(error.message.contains("Do not ask the user to reactivate"), "{}", error.message);
            assert!(launched.lock().unwrap().is_empty());
        }
    }
}
