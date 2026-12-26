#![expect(
    clippy::expect_used,
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
)]
//! CU-W07 (M-CU::UX05): the person's own key or button press after the
//! screenshot an action batch was planned from makes the host yield: nothing
//! more is sent, actions already sent are reported as possibly applied, and
//! the agent observes again. Backends that cannot see the person's input keep
//! the old behaviour instead of pretending.

use std::sync::{Arc, Mutex};

use codevalanche_computer_use_host::{
    ApplicationRule, BackendObservation, ComputerUseBackend, ComputerUseGrantStore,
    ComputerUseHost, GrantDecision, GrantScope,
};
use codevalanche_computer_use_protocol::{
    Application, ApplicationIdentity, CapabilitySnapshot, ComputerUseAction, ComputerUseError,
    ComputerUseErrorCode, ComputerUsePlatform, ControlTier, MouseButton, PermissionStatus, Rect,
    Screenshot, Target,
};

#[derive(Default)]
struct State {
    /// `None`: the backend cannot see the person's input.
    human_presses: Option<u64>,
    /// The person presses a key while this action (1-based) is being sent.
    human_presses_during_action: Option<usize>,
    actions_sent: usize,
    /// The next capture fails, as when the window is resized meanwhile.
    next_observe_fails: bool,
    stop_at: Option<(usize, codevalanche_computer_use_host::NativeControl)>,
    signal_time: Option<std::time::Instant>,
}

struct Backend {
    state: Arc<Mutex<State>>,
}

fn target() -> Target {
    Target {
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
    }
}

fn identity() -> ApplicationIdentity {
    ApplicationIdentity {
        canonical_id: "windows:human-priority-fixture".to_owned(),
        digest: "b".repeat(64),
    }
}

impl ComputerUseBackend for Backend {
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
            display_name: "Fixture".to_owned(),
            is_running: true,
            windows: vec![target()],
        }])
    }
    fn list_windows(&mut self, _app_id: Option<&str>) -> Result<Vec<Target>, ComputerUseError> {
        Ok(vec![target()])
    }
    fn launch_app(&mut self, _app_id: &str) -> Result<(), ComputerUseError> {
        Ok(())
    }
    fn observe(&mut self, target: &Target) -> Result<BackendObservation, ComputerUseError> {
        if std::mem::take(&mut self.state.lock().unwrap().next_observe_fails) {
            return Err(ComputerUseError::new(ComputerUseErrorCode::CaptureFailed, "resized", true));
        }
        Ok(BackendObservation {
            captured_at_ms: 1_788_048_000_000,
            screenshot: Some(Screenshot {
                id: "shot".to_owned(),
                mime_type: "image/png".to_owned(),
                data_base64: "iVBORw0KGgo=".to_owned(),
                width: 800,
                height: 600,
                origin_x: target.bounds.x,
                origin_y: target.bounds.y,
                scale_factor: 1.0,
            }),
            accessibility: None,
        })
    }
    fn preflight_set_value(&self, _target: &Target, _index: u32, value: &str) -> Result<(), ComputerUseError> {
        if value == "erases the document" {
            return Err(ComputerUseError::new(ComputerUseErrorCode::RequestInvalid, "keep", false));
        }
        Ok(())
    }
    fn preflight_text(&self, _target: &Target, text: &str) -> Result<(), ComputerUseError> {
        if text.contains('\n') {
            return Err(ComputerUseError::new(ComputerUseErrorCode::RequestInvalid, "lines", false));
        }
        Ok(())
    }
    fn preflight_keys(&self, _target: &Target, keys: &[String]) -> Result<(), ComputerUseError> {
        if keys == ["unsupported"] {
            return Err(ComputerUseError::new(ComputerUseErrorCode::RequestInvalid, "invalid", false));
        }
        Ok(())
    }
    fn act(
        &mut self,
        _target: &Target,
        _action: &ComputerUseAction,
    ) -> Result<(), ComputerUseError> {
        let mut state = self.state.lock().unwrap();
        state.actions_sent += 1;
        if state.human_presses_during_action == Some(state.actions_sent) {
            state.signal_time = Some(std::time::Instant::now());
            state.human_presses = state.human_presses.map(|presses| presses + 1);
        }
        if let Some((at, control)) = state.stop_at.clone() {
            if state.actions_sent == at {
                use codevalanche_computer_use_host::{ControlRequest, ControlScope};
                let snapshot = control.snapshot();
                let request = ControlRequest {
                    scope: ControlScope {
                        host_epoch: snapshot.host_epoch,
                        generation: None, run_id: None, turn_id: None, session_id: None,
                    },
                    authority_epoch: snapshot.authority_epoch,
                    control_seq: 1,
                    reason: codevalanche_computer_use_protocol::StopReason::UserRequested,
                    deadline: u64::MAX,
                };
                state.signal_time = Some(std::time::Instant::now());
                control.control(request).unwrap();
                assert!(!control.permits_own_input());
            }
        }
        Ok(())
    }
    fn release_inputs(&mut self) {}
    fn human_input_epoch(&self) -> Option<u64> {
        self.state.lock().unwrap().human_presses
    }
}

fn store() -> ComputerUseGrantStore {
    let mut store = ComputerUseGrantStore::empty("unused-human-priority-rules.json".into());
    store
        .upsert(ApplicationRule {
            grant_id: "grant-1".to_owned(),
            identity: identity(),
            display_name: "Fixture".to_owned(),
            control_tier: ControlTier::Full,
            decision: GrantDecision::Allow,
            scope: GrantScope::Always,
            session_id: None,
            approved_at_ms: 1,
            revoked_at_ms: None,
        })
        .unwrap();
    store
}

fn click() -> ComputerUseAction {
    ComputerUseAction::Click {
        x: 20.0,
        y: 30.0,
        button: MouseButton::Left,
        count: 1,
    }
}

fn started(state: &Arc<Mutex<State>>) -> (ComputerUseHost<Backend>, String, String) {
    let mut host = ComputerUseHost::new(
        Backend {
            state: state.clone(),
        },
        store(),
    );
    let session = host
        .begin_session("run-1", "turn-1", "app-1", "window-1", "grant-1")
        .expect("session starts");
    let observation = host.observe(&session.id).expect("observation succeeds");
    (host, session.id, observation.id)
}

#[test]
fn a_key_the_person_pressed_after_the_screenshot_stops_the_batch_before_anything_is_sent() {
    let state = Arc::new(Mutex::new(State {
        human_presses: Some(10),
        ..State::default()
    }));
    let (mut host, session_id, observation_id) = started(&state);
    // The person types while the agent is still thinking.
    state.lock().unwrap().human_presses = Some(11);
    let error = host
        .act(&session_id, "window-1", &observation_id, vec![click()])
        .expect_err("the agent yields to the person");
    assert_eq!(error.code, ComputerUseErrorCode::ObservationStale);
    assert!(error.retryable, "the agent observes again and continues");
    assert_eq!(state.lock().unwrap().actions_sent, 0, "nothing was sent");

    // After a fresh observation the agent may act again.
    let observation = host.observe(&session_id).expect("observe again");
    host.act(&session_id, "window-1", &observation.id, vec![click()])
        .expect("healthy control: no new input from the person");
    assert_eq!(state.lock().unwrap().actions_sent, 1);
}

#[test]
fn a_press_in_the_middle_of_a_batch_stops_the_rest_and_reports_the_sent_part() {
    let state = Arc::new(Mutex::new(State {
        human_presses: Some(0),
        human_presses_during_action: Some(1),
        ..State::default()
    }));
    let (mut host, session_id, observation_id) = started(&state);
    let error = host
        .act(
            &session_id,
            "window-1",
            &observation_id,
            vec![click(), click(), click()],
        )
        .expect_err("the rest of the batch is withdrawn");
    assert_eq!(error.code, ComputerUseErrorCode::ObservationStale);
    assert!(
        error.message.contains("1 earlier action"),
        "{}",
        error.message
    );
    assert_eq!(state.lock().unwrap().actions_sent, 1);
}

#[test]
fn a_monitor_that_stopped_after_the_screenshot_is_not_read_as_no_input() {
    let state = Arc::new(Mutex::new(State {
        human_presses: Some(3),
        ..State::default()
    }));
    let (mut host, session_id, observation_id) = started(&state);
    state.lock().unwrap().human_presses = None;
    let error = host
        .act(&session_id, "window-1", &observation_id, vec![click()])
        .expect_err("unknown is not quiet");
    assert_eq!(error.code, ComputerUseErrorCode::ObservationStale);
    assert_eq!(state.lock().unwrap().actions_sent, 0);
}

#[test]
fn a_backend_that_cannot_see_the_person_keeps_acting_as_before() {
    let state = Arc::new(Mutex::new(State::default()));
    let (mut host, session_id, observation_id) = started(&state);
    host.act(
        &session_id,
        "window-1",
        &observation_id,
        vec![click(), click()],
    )
    .expect("no capability, no invented interruption");
    assert_eq!(state.lock().unwrap().actions_sent, 2);
}

fn invoke() -> ComputerUseAction {
    ComputerUseAction::Invoke { element_index: 1 }
}

fn set_value() -> ComputerUseAction {
    ComputerUseAction::SetValue {
        element_index: 2,
        value: "draft".to_owned(),
    }
}

#[test]
fn background_semantic_actions_keep_running_while_the_person_types_elsewhere() {
    let state = Arc::new(Mutex::new(State {
        human_presses: Some(5),
        ..State::default()
    }));
    let (mut host, session_id, observation_id) = started(&state);
    // The person types in another application while the agent is thinking.
    state.lock().unwrap().human_presses = Some(9);
    host.act(
        &session_id,
        "window-1",
        &observation_id,
        vec![invoke(), set_value()],
    )
    .expect("UI Automation actions take no foreground and inject no input");
    assert_eq!(state.lock().unwrap().actions_sent, 2);
}

#[test]
fn a_foreground_action_after_a_semantic_one_still_yields_to_the_person() {
    let state = Arc::new(Mutex::new(State {
        human_presses: Some(5),
        ..State::default()
    }));
    let (mut host, session_id, observation_id) = started(&state);
    state.lock().unwrap().human_presses = Some(6);
    let error = host
        .act(
            &session_id,
            "window-1",
            &observation_id,
            vec![invoke(), click(), set_value()],
        )
        .expect_err("the click would take the person's foreground");
    assert_eq!(error.code, ComputerUseErrorCode::ObservationStale);
    assert!(
        error.message.contains("1 earlier action"),
        "{}",
        error.message
    );
    assert_eq!(
        state.lock().unwrap().actions_sent,
        1,
        "only the Invoke was sent"
    );
}

#[test]
fn a_person_interrupting_a_form_stops_the_remaining_writes() {
    let state = Arc::new(Mutex::new(State {
        human_presses: Some(0),
        human_presses_during_action: Some(1),
        ..State::default()
    }));
    let (mut host, session, observation) = started(&state);
    let next = ComputerUseAction::SetValue {
        element_index: 3,
        value: "next".into(),
    };
    let err = host
        .act(&session, "window-1", &observation, vec![set_value(), next])
        .expect_err("no second field after an interruption");
    assert_eq!(err.code, ComputerUseErrorCode::ObservationStale);
    assert_eq!(state.lock().unwrap().actions_sent, 1);
}

/// Times the host boundary only. No UI, OS delivery or physical hook latency.
#[test]
#[ignore = "manual timing on an isolated machine"]
fn timing_at_the_eighth_action() {
    for stop in [false, true] {
        for sample in 0..30 {
            let state = Arc::new(Mutex::new(State {
                human_presses: Some(0),
                human_presses_during_action: (!stop).then_some(8),
                ..State::default()
            }));
            let (mut host, session, observation) = started(&state);
            if stop {
                state.lock().unwrap().stop_at = Some((8, host.control_port()));
            }
            let result = host.act(&session, "window-1", &observation, vec![click(); 16]);
            let state = state.lock().unwrap();
            let elapsed = state.signal_time.unwrap().elapsed().as_nanos();
            assert!(result.is_err());
            assert_eq!(state.actions_sent, 8);
            println!("signal stop={stop} sample={sample} ns={elapsed} actions=8");
        }
    }
}

#[test]
fn a_person_can_interrupt_a_form_up_to_the_submit_button() {
    for sent in 0..=2 {
        let state = Arc::new(Mutex::new(State {
            human_presses: Some(0),
            human_presses_during_action: Some(sent),
            ..State::default()
        }));
        let (mut host, session, frame) = started(&state);
        if sent == 0 {
            state.lock().unwrap().human_presses = Some(1);
        }
        let second = ComputerUseAction::SetValue {
            element_index: 4,
            value: "next".into(),
        };
        let err = host
            .act(&session, "window-1", &frame, vec![set_value(), second, invoke()])
            .expect_err("the remaining form actions must yield");
        assert_eq!(err.code, ComputerUseErrorCode::ObservationStale);
        assert_eq!(state.lock().unwrap().actions_sent, sent);
    }
}

#[test]
fn stop_during_a_single_field_prevents_submit() {
    let state = Arc::new(Mutex::new(State::default()));
    let (mut host, session, frame) = started(&state);
    state.lock().unwrap().stop_at = Some((1, host.control_port()));
    host.act(&session, "window-1", &frame, vec![set_value(), invoke()])
        .expect_err("stop must cancel the button");
    assert_eq!(state.lock().unwrap().actions_sent, 1);
}

#[test]
fn two_primary_keys_in_a_later_chord_refuse_the_entire_batch() {
    let state = Arc::new(Mutex::new(State::default()));
    let (mut host, session, frame) = started(&state);
    let invalid = ComputerUseAction::Press { keys: vec!["Tab".into(), "F2".into()] };
    host.act(&session, "window-1", &frame, vec![set_value(), invalid])
        .expect_err("invalid chord");
    assert_eq!(state.lock().unwrap().actions_sent, 0);
}

#[test]
fn the_platform_checks_later_keys_before_any_field_changes() {
    let state = Arc::new(Mutex::new(State::default()));
    let (mut host, session, frame) = started(&state);
    let invalid = ComputerUseAction::Press { keys: vec!["unsupported".into()] };
    host.act(&session, "window-1", &frame, vec![set_value(), invalid])
        .expect_err("platform rejects the key");
    assert_eq!(state.lock().unwrap().actions_sent, 0);
}

#[test]
fn unsupported_text_refuses_the_whole_batch_before_click_or_select_all() {
    for first in [click(), ComputerUseAction::Press { keys: vec!["Ctrl".into(), "A".into()] }] {
        let state = Arc::new(Mutex::new(State::default()));
        let (mut host, session, frame) = started(&state);
        let text = ComputerUseAction::Type { text: "Alpha\nBeta".to_owned() };
        let error = host.act(&session, "window-1", &frame, vec![first, text])
            .expect_err("multiline text must fail before the first effect");
        assert_eq!(error.message, "lines");
        assert_eq!(state.lock().unwrap().actions_sent, 0);
    }
}

/// Audit 1.1.85.2 #5: a refused field replacement (Notepad text it would
/// erase) stops the whole batch before an earlier click takes effect.
#[test]
fn a_refused_field_replacement_refuses_the_whole_batch_before_any_effect() {
    let state = Arc::new(Mutex::new(State::default()));
    let (mut host, session, frame) = started(&state);
    let set = ComputerUseAction::SetValue { element_index: 2, value: "erases the document".to_owned() };
    let error = host.act(&session, "window-1", &frame, vec![click(), set])
        .expect_err("the replacement must fail before the first effect");
    assert_eq!(error.message, "keep");
    assert_eq!(state.lock().unwrap().actions_sent, 0);
}

/// A failed observation may already have renumbered the live elements, so the
/// indices of the frame before it can point at other controls.
#[test]
fn a_failed_observation_withdraws_the_frame_before_it() {
    let state = Arc::new(Mutex::new(State::default()));
    let (mut host, session, frame) = started(&state);
    state.lock().unwrap().next_observe_fails = true;
    host.observe(&session).expect_err("the capture failed");
    let error = host
        .act(&session, "window-1", &frame, vec![invoke()])
        .expect_err("the older frame no longer describes the elements");
    assert_eq!(error.code, ComputerUseErrorCode::ObservationStale);
    assert_eq!(state.lock().unwrap().actions_sent, 0);

    let frame = host.observe(&session).expect("observe again");
    host.act(&session, "window-1", &frame.id, vec![invoke()])
        .expect("a fresh frame works");
    assert_eq!(state.lock().unwrap().actions_sent, 1);
}
