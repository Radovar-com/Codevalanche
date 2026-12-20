use super::*;

#[test]
fn action_round_trips_without_exposing_native_handles() {
    let request = RequestEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id: "request-1".to_owned(),
        run_id: "run-1".to_owned(),
        turn_id: "turn-1".to_owned(),
        request: ComputerUseRequest::Act {
            session_id: "session-1".to_owned(),
            target_id: "target-1".to_owned(),
            observation_id: "observation-1".to_owned(),
            actions: vec![ComputerUseAction::Click {
                x: 20.0,
                y: 30.0,
                button: MouseButton::Left,
                count: 1,
            }],
        },
    };

    let json = serde_json::to_string(&request).expect("request serializes");
    assert!(!json.to_ascii_lowercase().contains("hwnd"));
    assert_eq!(
        serde_json::from_str::<RequestEnvelope>(&json).expect("request parses"),
        request,
    );
}

#[test]
fn unknown_protocol_version_is_refused() {
    let error = validate_protocol_version("codevalanche.computer-use@2")
        .expect_err("future protocol must fail closed");

    assert_eq!(error.code, ComputerUseErrorCode::ProtocolMismatch);
    assert!(!error.retryable);
}

#[test]
fn complete_request_vocabulary_round_trips() {
    let requests = vec![
        ComputerUseRequest::Hello,
        ComputerUseRequest::ListApps,
        ComputerUseRequest::ListWindows {
            app_id: Some("app-1".to_owned()),
        },
        ComputerUseRequest::LaunchApp {
            app_id: "app-1".to_owned(),
        },
        ComputerUseRequest::BeginSession {
            app_id: "app-1".to_owned(),
            window_id: "window-1".to_owned(),
            grant_id: "grant-1".to_owned(),
            full_access: false,
        },
        ComputerUseRequest::BeginSession {
            app_id: "app-1".to_owned(),
            window_id: "window-1".to_owned(),
            grant_id: "grant-1".to_owned(),
            full_access: true,
        },
        ComputerUseRequest::Observe {
            session_id: "session-1".to_owned(),
            include_screenshot: true,
            include_accessibility: true,
        },
        ComputerUseRequest::Act {
            session_id: "session-1".to_owned(),
            target_id: "target-1".to_owned(),
            observation_id: "observation-1".to_owned(),
            actions: vec![
                ComputerUseAction::Type {
                    text: "hello".to_owned(),
                },
                ComputerUseAction::Press {
                    keys: vec!["Control_L".to_owned(), "a".to_owned()],
                },
                ComputerUseAction::Scroll {
                    x: 10.0,
                    y: 20.0,
                    delta_x: 0.0,
                    delta_y: 600.0,
                },
                ComputerUseAction::Drag {
                    from_x: 10.0,
                    from_y: 20.0,
                    to_x: 30.0,
                    to_y: 40.0,
                },
                ComputerUseAction::Invoke { element_index: 7 },
                ComputerUseAction::SetValue {
                    element_index: 8,
                    value: "updated".to_owned(),
                },
            ],
        },
        ComputerUseRequest::StopSession {
            session_id: "session-1".to_owned(),
            reason: StopReason::UserRequested,
        },
        ComputerUseRequest::Shutdown,
    ];

    for (index, request) in requests.into_iter().enumerate() {
        let envelope = RequestEnvelope {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            request_id: format!("request-{index}"),
            run_id: "run-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            request,
        };
        let json = serde_json::to_string(&envelope).expect("request serializes");
        assert_eq!(
            serde_json::from_str::<RequestEnvelope>(&json).expect("request parses"),
            envelope,
        );
    }
}

#[test]
fn action_validation_rejects_empty_oversized_and_non_finite_batches() {
    let empty = ComputerUseRequest::Act {
        session_id: "session-1".to_owned(),
        target_id: "target-1".to_owned(),
        observation_id: "observation-1".to_owned(),
        actions: vec![],
    };
    assert_eq!(
        empty.validate().unwrap_err().code,
        ComputerUseErrorCode::RequestInvalid
    );

    let oversized = ComputerUseRequest::Act {
        session_id: "session-1".to_owned(),
        target_id: "target-1".to_owned(),
        observation_id: "observation-1".to_owned(),
        actions: (0..17)
            .map(|_| ComputerUseAction::Click {
                x: 1.0,
                y: 1.0,
                button: MouseButton::Left,
                count: 1,
            })
            .collect(),
    };
    assert_eq!(
        oversized.validate().unwrap_err().code,
        ComputerUseErrorCode::RequestInvalid
    );

    let non_finite = ComputerUseRequest::Act {
        session_id: "session-1".to_owned(),
        target_id: "target-1".to_owned(),
        observation_id: "observation-1".to_owned(),
        actions: vec![ComputerUseAction::Click {
            x: f64::NAN,
            y: 1.0,
            button: MouseButton::Left,
            count: 1,
        }],
    };
    assert_eq!(
        non_finite.validate().unwrap_err().code,
        ComputerUseErrorCode::RequestInvalid
    );
}

#[test]
fn observation_response_preserves_model_visible_image_metadata() {
    let response = ResponseEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id: "request-1".to_owned(),
        response: ComputerUseResponse::Observation {
            observation: Observation {
                id: "observation-1".to_owned(),
                target_id: "target-1".to_owned(),
                captured_at_ms: 1_788_048_000_000,
                screenshot: Some(Screenshot {
                    id: "screenshot-1".to_owned(),
                    mime_type: "image/png".to_owned(),
                    data_base64: "iVBORw0KGgo=".to_owned(),
                    width: 1440,
                    height: 900,
                    origin_x: 0.0,
                    origin_y: 0.0,
                    scale_factor: 1.5,
                }),
                accessibility: Some(AccessibilityState {
                    tree: "button \"Calculate\" [index=1]".to_owned(),
                    focused_element: Some("textbox [index=2]".to_owned()),
                    selected_text: None,
                }),
            },
        },
    };

    let json = serde_json::to_string(&response).expect("response serializes");
    assert!(json.contains("iVBORw0KGgo="));
    assert_eq!(
        serde_json::from_str::<ResponseEnvelope>(&json).expect("response parses"),
        response,
    );
}

#[test]
fn discovery_capability_and_session_responses_round_trip() {
    let target = Target {
        id: "target-1".to_owned(),
        app_id: "app-1".to_owned(),
        title: Some("Calculator".to_owned()),
        bounds: Rect {
            x: 10.0,
            y: 20.0,
            width: 800.0,
            height: 600.0,
        },
        scale_factor: 1.25,
        control_tier: ControlTier::Full,
    };
    let responses = vec![
        ComputerUseResponse::Hello {
            capabilities: CapabilitySnapshot {
                platform: ComputerUsePlatform::Windows,
                capture: true,
                accessibility: true,
                input: true,
                global_escape: true,
                screen_recording_permission: PermissionStatus::NotRequired,
                accessibility_permission: PermissionStatus::Granted,
            },
        },
        ComputerUseResponse::Apps {
            apps: vec![Application {
                id: "app-1".to_owned(),
                identity: ApplicationIdentity {
                    canonical_id: "windows:calculator".to_owned(),
                    digest: "f".repeat(64),
                },
                display_name: "Calculator".to_owned(),
                is_running: true,
                windows: vec![target.clone()],
            }],
        },
        ComputerUseResponse::Windows {
            windows: vec![target.clone()],
        },
        ComputerUseResponse::AppLaunched {
            app_id: "app-1".to_owned(),
        },
        ComputerUseResponse::SessionStarted {
            session: ComputerUseSession {
                id: "session-1".to_owned(),
                run_id: "run-1".to_owned(),
                turn_id: "turn-1".to_owned(),
                target,
                started_at_ms: 1_788_048_000_000,
            },
        },
        ComputerUseResponse::SessionStopped {
            session_id: "session-1".to_owned(),
            reason: StopReason::UserRequested,
        },
        ComputerUseResponse::Shutdown,
    ];

    for (index, response) in responses.into_iter().enumerate() {
        let envelope = ResponseEnvelope {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            request_id: format!("request-{index}"),
            response,
        };
        let json = serde_json::to_string(&envelope).expect("response serializes");
        assert_eq!(
            serde_json::from_str::<ResponseEnvelope>(&json).unwrap(),
            envelope
        );
    }
}

#[test]
fn opening_an_app_by_name_and_agent_stops_round_trip_and_validate() {
    for request in [
        ComputerUseRequest::OpenApp {
            name: "Notepad".to_owned(),
        },
        ComputerUseRequest::StopSession {
            session_id: "session-1".to_owned(),
            reason: StopReason::AgentRequested,
        },
    ] {
        let envelope = RequestEnvelope {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            request_id: "request-open".to_owned(),
            run_id: "run-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            request,
        };
        let json = serde_json::to_string(&envelope).unwrap();
        assert_eq!(
            serde_json::from_str::<RequestEnvelope>(&json).unwrap(),
            envelope
        );
        envelope.request.validate().expect("valid request");
    }
    let json = serde_json::to_string(&ComputerUseRequest::OpenApp {
        name: "Notepad".to_owned(),
    })
    .unwrap();
    assert_eq!(json, r#"{"type":"open_app","name":"Notepad"}"#);
    assert!(serde_json::to_string(&StopReason::AgentRequested)
        .unwrap()
        .contains("agent_requested"));
    assert!(ComputerUseRequest::OpenApp {
        name: "bad\u{0007}name".to_owned()
    }
    .validate()
    .is_err());
    assert!(StopReason::UserRequested.withdraws_approval());
    assert!(StopReason::EscapePressed.withdraws_approval());
    assert!(!StopReason::AgentRequested.withdraws_approval());
    assert!(!StopReason::RunCancelled.withdraws_approval());
    let response = ResponseEnvelope {
        protocol_version: PROTOCOL_VERSION.to_owned(),
        request_id: HOST_EVENT_REQUEST_ID.to_owned(),
        response: ComputerUseResponse::AppOpened {
            name: "Notepad".to_owned(),
        },
    };
    let json = serde_json::to_string(&response).unwrap();
    assert_eq!(
        serde_json::from_str::<ResponseEnvelope>(&json).unwrap(),
        response
    );
}

#[test]
fn application_rule_management_round_trips_on_the_native_wire() {
    let rule = ApplicationRule {
        grant_id: "grant-1".to_owned(),
        identity: ApplicationIdentity {
            canonical_id: "windows:calculator".to_owned(),
            digest: "a".repeat(64),
        },
        display_name: "Calculator".to_owned(),
        control_tier: ControlTier::Full,
        decision: GrantDecision::Allow,
        scope: GrantScope::Always,
        session_id: None,
        approved_at_ms: 1_788_048_000_000,
        revoked_at_ms: None,
    };
    let requests = vec![
        ComputerUseRequest::ListRules,
        ComputerUseRequest::UpsertRule { rule: rule.clone() },
        ComputerUseRequest::RevokeRule {
            grant_id: rule.grant_id.clone(),
            revoked_at_ms: 1_788_048_000_001,
        },
    ];
    for (index, request) in requests.into_iter().enumerate() {
        let envelope = RequestEnvelope {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            request_id: format!("rule-request-{index}"),
            run_id: "run-1".to_owned(),
            turn_id: "turn-1".to_owned(),
            request,
        };
        let json = serde_json::to_string(&envelope).unwrap();
        assert_eq!(
            serde_json::from_str::<RequestEnvelope>(&json).unwrap(),
            envelope
        );
    }

    let responses = vec![
        ComputerUseResponse::Rules {
            rules: vec![rule.clone()],
        },
        ComputerUseResponse::RuleUpdated {
            rule: rule.clone(),
            invalidated_session_ids: vec![],
            active_session_ids: vec![],
        },
        ComputerUseResponse::RuleRevoked {
            grant_id: rule.grant_id,
            invalidated_session_ids: vec![],
            active_session_ids: vec![],
        },
    ];
    for (index, response) in responses.into_iter().enumerate() {
        let envelope = ResponseEnvelope {
            protocol_version: PROTOCOL_VERSION.to_owned(),
            request_id: format!("rule-response-{index}"),
            response,
        };
        let json = serde_json::to_string(&envelope).unwrap();
        assert_eq!(
            serde_json::from_str::<ResponseEnvelope>(&json).unwrap(),
            envelope
        );
    }
}
