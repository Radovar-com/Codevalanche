#![expect(
    clippy::unwrap_used,
    reason = "Test fixtures deliberately fail fast on setup errors."
)]
//! The desktop app links crates that turn on serde_json's
//! `arbitrary_precision`, and Cargo turns a feature on for every crate in one
//! binary. This crate's tests turn it on too (dev-dependency), so these frames
//! are read back exactly as the app reads them.
//!
//! Under that feature, serde used to read an internally tagged enum (`type`)
//! through a buffer that stores every number as a private map, so no number
//! inside a response could be read back: a list with one window failed with
//! "invalid type: map, expected f64" while an empty list passed.

use codevalanche_computer_use_protocol::*;

fn target(id: &str) -> Target {
    Target {
        id: id.to_owned(),
        app_id: "app-1".to_owned(),
        title: Some("Untitled - Notepad".to_owned()),
        bounds: Rect {
            x: -7.0,
            y: 12.5,
            width: 1280.0,
            height: 720.0,
        },
        scale_factor: 1.25,
        control_tier: ControlTier::Full,
    }
}

fn round_trip_response(response: ComputerUseResponse) {
    let envelope = ResponseEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id: "request-1".to_owned(),
        response,
    };
    let line = serde_json::to_vec(&envelope).unwrap();
    let parsed = serde_json::from_slice::<ResponseEnvelope>(&line);
    assert_eq!(
        parsed.as_ref().ok(),
        Some(&envelope),
        "{:?}\n{}",
        parsed.as_ref().err(),
        String::from_utf8_lossy(&line)
    );
    let value = serde_json::to_value(&envelope).unwrap();
    assert_eq!(
        serde_json::from_value::<ResponseEnvelope>(value).unwrap(),
        envelope
    );
}

fn round_trip_request(request: ComputerUseRequest) {
    let envelope = RequestEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id: "request-1".to_owned(),
        run_id: "run-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        request,
    };
    let line = serde_json::to_string(&envelope).unwrap();
    let parsed = serde_json::from_str::<RequestEnvelope>(&line);
    assert_eq!(
        parsed.as_ref().ok(),
        Some(&envelope),
        "{:?}\n{line}",
        parsed.as_ref().err()
    );
    let value = serde_json::to_value(&envelope).unwrap();
    assert_eq!(
        serde_json::from_value::<RequestEnvelope>(value).unwrap(),
        envelope
    );
}

#[test]
fn listed_windows_and_apps_read_back_with_the_app_json_features() {
    round_trip_response(ComputerUseResponse::Windows {
        windows: vec![target("window-1"), target("window-2")],
    });
    round_trip_response(ComputerUseResponse::Apps {
        apps: vec![Application {
            id: "app-1".to_owned(),
            identity: ApplicationIdentity {
                canonical_id: "windows-executable:notepad.exe".to_owned(),
                digest: "sha256:00".to_owned(),
            },
            display_name: "Notepad.exe".to_owned(),
            is_running: true,
            windows: vec![target("window-1")],
        }],
    });
}

#[test]
fn every_numbered_response_reads_back_with_the_app_json_features() {
    let session = ComputerUseSession {
        id: "session-1".to_owned(),
        run_id: "run-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        target: target("window-1"),
        started_at_ms: 1_789_000_000_123,
    };
    round_trip_response(ComputerUseResponse::SessionStarted { session });
    let observation = Observation {
        id: "observation-1".to_owned(),
        target_id: "window-1".to_owned(),
        captured_at_ms: u64::MAX,
        screenshot: Some(Screenshot {
            id: "shot-1".to_owned(),
            mime_type: "image/png".to_owned(),
            data_base64: "AA==".to_owned(),
            width: 1280,
            height: 720,
            origin_x: -1920.0,
            origin_y: 0.1,
            scale_factor: 1.5,
        }),
        accessibility: None,
    };
    round_trip_response(ComputerUseResponse::Observation {
        observation: observation.clone(),
    });
    round_trip_response(ComputerUseResponse::ActionCompleted { observation });
    let rule = ApplicationRule {
        grant_id: "grant-1".to_owned(),
        identity: ApplicationIdentity {
            canonical_id: "windows-executable:notepad.exe".to_owned(),
            digest: "sha256:00".to_owned(),
        },
        display_name: "Notepad".to_owned(),
        control_tier: ControlTier::Full,
        decision: GrantDecision::Allow,
        scope: GrantScope::Always,
        session_id: None,
        approved_at_ms: 1_789_000_000_000,
        revoked_at_ms: Some(1_789_000_000_001),
    };
    round_trip_response(ComputerUseResponse::Rules {
        rules: vec![rule.clone()],
    });
    round_trip_response(ComputerUseResponse::RuleUpdated {
        rule,
        invalidated_session_ids: vec!["session-1".to_owned()],
        active_session_ids: vec![],
    });
    round_trip_response(ComputerUseResponse::Hello {
        capabilities: CapabilitySnapshot {
            platform: ComputerUsePlatform::Windows,
            capture: true,
            accessibility: true,
            input: true,
            global_escape: true,
            screen_recording_permission: PermissionStatus::NotRequired,
            accessibility_permission: PermissionStatus::Granted,
        },
    });
}

#[test]
fn every_numbered_request_reads_back_with_the_app_json_features() {
    round_trip_request(ComputerUseRequest::RevokeRule {
        grant_id: "grant-1".to_owned(),
        revoked_at_ms: 1_789_000_000_000,
    });
    round_trip_request(ComputerUseRequest::ListWindows { app_id: None });
    round_trip_request(ComputerUseRequest::Act {
        session_id: "session-1".to_owned(),
        target_id: "window-1".to_owned(),
        observation_id: "observation-1".to_owned(),
        actions: vec![
            ComputerUseAction::Click {
                x: 20.5,
                y: 30.0,
                button: MouseButton::Right,
                count: 2,
            },
            ComputerUseAction::Scroll {
                x: 1.0,
                y: 2.0,
                delta_x: 0.0,
                delta_y: -120.0,
            },
            ComputerUseAction::Drag {
                from_x: 1.0,
                from_y: 2.0,
                to_x: 3.0,
                to_y: 4.0,
            },
            ComputerUseAction::Invoke { element_index: 7 },
            ComputerUseAction::SetValue {
                element_index: 8,
                value: "x".to_owned(),
            },
        ],
    });
}

#[test]
fn the_request_shape_the_agent_tools_build_is_read() {
    // `agents_tools_computer::envelope` builds this as a JSON value.
    let value = serde_json::json!({
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": "computer-use-tool-1",
        "runId": "run-1",
        "turnId": "turn-1",
        "request": {"type": "act", "sessionId": "s", "targetId": "t", "observationId": "o",
            "actions": [{"type": "click", "x": 10, "y": 20.5, "button": "left", "count": 1}]}
    });
    let envelope: RequestEnvelope = serde_json::from_value(value.clone()).unwrap();
    let ComputerUseRequest::Act { actions, .. } = &envelope.request else {
        panic!("act expected");
    };
    assert_eq!(
        actions.first(),
        Some(&ComputerUseAction::Click {
            x: 10.0,
            y: 20.5,
            button: MouseButton::Left,
            count: 1
        })
    );
    let from_text: RequestEnvelope = serde_json::from_str(&value.to_string()).unwrap();
    assert_eq!(from_text, envelope);
}

#[test]
fn malformed_frames_are_still_refused() {
    for line in [
        r#"{"protocolVersion":"p","requestId":"r","response":{"type":"windows"}}"#,
        r#"{"protocolVersion":"p","requestId":"r","response":{"type":"nope"}}"#,
        r#"{"protocolVersion":"p","requestId":"r","response":{"windows":[]}}"#,
        r#"{"protocolVersion":"p","requestId":"r","response":{"type":"windows","windows":[{"id":"w"}]}}"#,
        r#"{"protocolVersion":"p","requestId":"r","response":{"type":"session_stopped","sessionId":"s","reason":"bogus"}}"#,
        r#"{"protocolVersion":"p","requestId":"r","response":{"type":"windows","windows":[]}} trailing"#,
    ] {
        assert!(
            serde_json::from_str::<ResponseEnvelope>(line).is_err(),
            "{line}"
        );
    }
    let click_out_of_range = r#"{"protocolVersion":"p","requestId":"r","runId":"r","turnId":"t","request":{"type":"act","sessionId":"s","targetId":"t","observationId":"o","actions":[{"type":"click","x":1,"y":1,"button":"left","count":300}]}}"#;
    assert!(serde_json::from_str::<RequestEnvelope>(click_out_of_range).is_err());
}
