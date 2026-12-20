#![cfg_attr(
    windows,
    expect(
        clippy::expect_used,
        clippy::indexing_slicing,
        clippy::unwrap_used,
        reason = "Test fixtures deliberately fail fast on setup errors; indexing asserts fixed fixture shapes and numeric casts use bounded fixture values."
    )
)]
#![cfg(windows)]

use base64::Engine;
use codevalanche_computer_use_host::{
    validate_windows_key_chord, verify_foreground_target, ComputerUseBackend, ForegroundIdentity,
    WindowCoordinateSpace, WindowsBackend,
};
use codevalanche_computer_use_protocol::{ComputerUseErrorCode, ControlTier, StopReason};

mod support;

#[test]
fn system_shortcuts_are_rejected_before_input_injection() {
    for chord in ["Win+R", "Meta+L", "Control_L+Alt_L+Delete"] {
        let error = validate_windows_key_chord(chord).expect_err("system chord must fail");
        assert_eq!(error.code, ComputerUseErrorCode::TargetDenied, "{chord}");
    }
    assert!(validate_windows_key_chord("Control_L+a").is_ok());
}

#[test]
fn foreground_identity_must_match_the_approved_target() {
    let expected = ForegroundIdentity {
        window_token: "window-a".to_owned(),
        process_id: 100,
    };
    let actual = ForegroundIdentity {
        window_token: "window-b".to_owned(),
        process_id: 200,
    };

    let error = verify_foreground_target(&expected, &actual).expect_err("mismatch must fail");

    assert_eq!(error.code, ComputerUseErrorCode::ForegroundMismatch);
}

#[test]
fn model_coordinates_map_once_into_window_relative_screen_space() {
    let coordinates = WindowCoordinateSpace {
        origin_x: 100.0,
        origin_y: 50.0,
        width: 800.0,
        height: 600.0,
        screenshot_width: 400,
        screenshot_height: 300,
    };

    assert_eq!(
        coordinates.model_to_screen(200.0, 150.0).unwrap(),
        (500, 350)
    );
    assert_eq!(
        coordinates.model_to_screen(401.0, 150.0).unwrap_err().code,
        ComputerUseErrorCode::RequestInvalid,
    );
}

#[test]
fn enumerated_applications_do_not_serialize_native_handles_or_paths() {
    if support::ran_in_own_process(
        "enumerated_applications_do_not_serialize_native_handles_or_paths",
    ) {
        return;
    }
    let mut backend = WindowsBackend::new().expect("Windows backend initializes");
    let apps = backend.list_apps().expect("window enumeration succeeds");
    let json = serde_json::to_string(&apps).unwrap();

    assert!(!json.to_ascii_lowercase().contains("hwnd"));
    assert!(
        !json.contains(":\\"),
        "wire output leaked an absolute Windows path"
    );
}

#[test]
fn observation_contains_a_window_bounded_png() {
    if support::ran_in_own_process("observation_contains_a_window_bounded_png") {
        return;
    }
    let mut backend = WindowsBackend::new().expect("Windows backend initializes");
    let target = backend
        .list_apps()
        .unwrap()
        .into_iter()
        .flat_map(|app| app.windows)
        .find(|target| target.control_tier != ControlTier::Denied)
        .expect("at least one capturable non-denied window is open");

    let rules = tempfile::tempdir().unwrap();
    let (mut host, session) =
        support::admit(backend, &target, rules.path()).expect("the host admits the window");
    let observation = host
        .observe(&session.id)
        .expect("window observation succeeds");
    let screenshot = observation
        .screenshot
        .expect("observation includes screenshot");
    let png = base64::engine::general_purpose::STANDARD
        .decode(screenshot.data_base64)
        .unwrap();

    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");
    assert!(screenshot.width > 1 && screenshot.height > 1);
    assert_eq!(screenshot.origin_x, target.bounds.x);
    assert_eq!(screenshot.origin_y, target.bounds.y);
}

/// The withdrawal authority is registered once per process, yet it is not
/// spent by one session: after a clean stop, the same host process admits the
/// next session and its backend captures again.
#[test]
fn a_new_session_after_a_clean_stop_is_admitted_by_the_same_host_process() {
    if support::ran_in_own_process(
        "a_new_session_after_a_clean_stop_is_admitted_by_the_same_host_process",
    ) {
        return;
    }
    let mut backend = WindowsBackend::new().expect("Windows backend initializes");
    let target = backend
        .list_apps()
        .unwrap()
        .into_iter()
        .flat_map(|app| app.windows)
        .find(|target| target.control_tier != ControlTier::Denied)
        .expect("at least one capturable non-denied window is open");
    let rules = tempfile::tempdir().unwrap();
    let (mut host, first) =
        support::admit(backend, &target, rules.path()).expect("the host admits the window");
    host.observe(&first.id).expect("the first session observes");
    host.stop_session(&first.id, StopReason::AgentRequested)
        .expect("a clean stop confirms its cleanup");
    let after_stop = host.control_port().snapshot();
    assert!(after_stop.owner.is_none(), "the stopped owner is retired");
    assert!(
        !after_stop.admission_closed,
        "a clean stop leaves admission open for the next session"
    );
    assert_eq!(
        host.observe(&first.id).unwrap_err().code,
        ComputerUseErrorCode::SessionNotFound,
        "the stopped session cannot capture again"
    );

    let second = support::begin(&mut host, &target).expect("the next session is admitted");
    assert_ne!(second.id, first.id);
    let observation = host
        .observe(&second.id)
        .expect("the next session's backend captures");
    assert!(observation.screenshot.is_some());
}
