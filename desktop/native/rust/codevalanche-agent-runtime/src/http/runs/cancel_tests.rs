use super::*;
use codevalanche_projects::studio::history::parse_schema;

#[test]
fn cancel_declaration_matches_the_native_edge_and_message_projection() {
    let edge: Value = serde_json::from_str(include_str!("../input_schemas.json")).unwrap();
    let messages: Value = serde_json::from_str(include_str!("../message_contract.json")).unwrap();
    let mut op = Value::from(operation_contract());
    let policy = op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, messages["operations"]["runs.cancel"]);
    assert_eq!(op["request"], edge[BODY_SCHEMA]);
    assert_eq!(policy["schemas"]["request"], edge[BODY_SCHEMA]);
    assert_eq!(policy["deadlines"]["clientAttempt"], json!({"value":8000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["engine"], json!({"value":null,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["commandWait"], json!({"value":30000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["receiptTtl"], json!({"value":900000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["durableCancelWindow"], json!({"value":2000,"unit":"ms"}));
    assert_eq!(policy["deadlines"]["durableCancelTick"], json!({"value":10,"unit":"ms"}));
    assert_eq!(policy["limits"]["timeoutRetries"], json!({"value":1,"unit":"items"}));
    assert_eq!(policy["values"]["pendingStatus"], json!(["cancel_requested"]));
    assert_eq!(policy["values"]["confirmedStatus"], json!(["cancelled"]));
    assert_eq!(policy["values"]["terminalErrorPrefix"], json!(["run_terminal:"]));
    assert_eq!(policy["values"]["targetStartedAfterPress"], json!(["stop_target_started_after_press"]));
    assert_eq!(policy["values"]["defaultReason"], json!(["user"]));
    let errors = policy["errors"].as_array().unwrap();
    for code in [
        "run_id_invalid", "codevalanche_agent_run_workspace_not_authorized",
        "Invalid request body", "stop_press_time_invalid", "stop_view_cursor_invalid",
        "stop_target_started_after_press", "stop_target_no_longer_current", "run_terminal:",
    ] {
        assert!(errors.iter().any(|v| v == code), "{code}");
    }
}

#[test]
fn cancel_request_decode_preserves_accepted_fields_and_normalized_integers() {
    let raw = json!({
        "id":"p","timestamp":"old","pressedAt":"2026-01-01T00:00:00Z",
        "viewEpoch":"e","viewSeq":9_007_199_254_740_991_u64,
        "reason":"requested","autoCancelIfSafe":false,"extra":"ignored"
    });
    let decoded = CancelRequest::deserialize(&raw).unwrap();
    assert_eq!(decoded.id, Some("p"));
    assert_eq!(decoded._timestamp, Some("old"));
    assert_eq!(decoded.pressed_at, Some("2026-01-01T00:00:00Z"));
    assert_eq!(decoded.view_epoch, Some("e"));
    assert_eq!(decoded.view_seq, Some(9_007_199_254_740_991));
    assert_eq!(decoded.reason, Some("requested"));
    assert_eq!(decoded._auto_cancel_if_safe, Some(false));
    let float = json!({"viewSeq":1.0});
    let parsed = edge::schema(BODY_SCHEMA, &float, INVALID_BODY, None, &[]);
    assert_eq!(parsed["ok"], true);
    assert_eq!(CancelRequest::deserialize(&parsed["body"]).unwrap().view_seq, Some(1));
    assert!(CancelRequest::deserialize(&json!({"viewSeq":"1"})).is_err());
    assert!(CancelRequest::deserialize(&json!({"autoCancelIfSafe":1})).is_err());
}

// The retained edge reader chooses a union before visiting sibling fields.
// Check the common fields and the selected branch independently.
fn accepts(schema: &Value, value: &Value) -> bool {
    let mut shared = schema.clone();
    let branches = shared.as_object_mut().unwrap().remove("anyOf").unwrap();
    parse_schema(&shared, value).is_ok()
        && parse_schema(&json!({"anyOf":branches}), value).is_ok()
}

#[test]
fn cancel_queue_receipt_accepts_only_consistent_combinations() {
    let op = Value::from(operation_contract());
    let schema = &op["policy"]["schemas"]["response"]["properties"]["queuePause"];
    for attempted in [false, true] {
        for paused in [false, true] {
            for error in [None, Some("queue unavailable".to_owned())] {
                let queue = QueuePauseOutcome { attempted, paused, error };
                let wire = queue.to_value();
                let expected = matches!(
                    (attempted, paused, queue.error.is_some()),
                    (false, false, false) | (true, true, false) | (true, false, _)
                );
                assert_eq!(accepts(schema, &wire), expected, "{wire}");
                for key in ["attempted", "paused", "error"] {
                    let mut incomplete = wire.clone();
                    incomplete.as_object_mut().unwrap().remove(key).unwrap();
                    assert!(!accepts(schema, &incomplete), "{incomplete}");
                }
            }
        }
    }
    for bad in [
        json!({"attempted":true,"paused":1,"error":null}),
        json!({"attempted":1,"paused":false,"error":null}),
        json!({"attempted":true,"paused":false,"error":false}),
        Value::Null,
    ] {
        assert!(!accepts(schema, &bad), "{bad}");
    }
}

#[test]
fn cancel_read_schema_keeps_old_receipts_and_rejects_contradictory_outcomes() {
    let op = Value::from(operation_contract());
    let schema = &op["policy"]["schemas"]["response"];
    for valid in [
        json!({"ok":true,"state":{"status":"cancelled"}}),
        json!({"ok":true,"runId":null,"state":{"status":"future"}}),
        json!({"ok":true,"stoppedRunId":"r","answerKept":true,"state":{"status":"finished"}}),
        json!({"ok":false,"error":"run_terminal:r:run.finished"}),
        json!({"ok":false,"error":"other","queuePause":{"attempted":true,"paused":true,"error":null}}),
    ] {
        assert!(accepts(schema, &valid), "{valid}");
    }
    for invalid in [
        json!({}), json!({"ok":"true"}), json!({"ok":false}),
        json!({"ok":true,"error":"refused"}), json!({"ok":false,"error":null}),
        json!({"ok":true,"requestId":1}), json!({"ok":true,"runId":false}),
        json!({"ok":true,"state":{}}), json!({"ok":true,"state":{"status":false}}),
        json!({"ok":true,"state":{"status":"cancelled","runId":42}}),
        json!({"ok":true,"stoppedRunId":null}), json!({"ok":true,"answerKept":false}),
        json!({"ok":true,"queuePause":{"attempted":false,"paused":true,"error":null}}),
    ] {
        assert!(!accepts(schema, &invalid), "{invalid}");
    }
}

#[test]
fn cancel_issue_catalog_matches_the_real_edge() {
    use crate::workspace::BodyState;
    use std::collections::BTreeSet;

    let contract = Value::from(operation_contract());
    let policy = &contract["policy"];
    let mut observed = BTreeSet::new();
    for (input, path, expected) in [
        (BodyState::Malformed, json!([]), "invalid_json"),
        (BodyState::Json(json!({"id":1})), json!(["id"]), "invalid_type"),
        (BodyState::Json(json!({"viewSeq":1.5})), json!(["viewSeq"]), "invalid_type"),
        (BodyState::Json(json!({"viewEpoch":""})), json!(["viewEpoch"]), "too_small"),
        (BodyState::Json(json!({"viewSeq":0})), json!(["viewSeq"]), "too_small"),
        (BodyState::Json(json!({"viewEpoch":"x".repeat(129)})), json!(["viewEpoch"]), "too_big"),
        (BodyState::Json(json!({"viewSeq":9_007_199_254_740_992_u64})), json!(["viewSeq"]), "too_big"),
    ] {
        let parsed = edge::object(&input, true);
        let result = if parsed["ok"] == true {
            edge::schema(BODY_SCHEMA, &parsed["body"], INVALID_BODY, None, &[])
        } else {
            parsed
        };
        let body = &result["body"];
        assert_eq!(result["status"], 400);
        assert_eq!(body["ok"], false);
        assert_eq!(body["error"], INVALID_BODY);
        assert!(body.get("queuePause").is_none());
        let issues = body["issues"].as_array().expect("issues");
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["path"], path);
        assert_eq!(issues[0]["code"], expected);
        observed.insert(issues[0]["code"].as_str().unwrap().to_owned());
    }
    let declared = policy["values"]["issueCodes"].as_array().expect("issueCodes");
    assert_eq!(declared.len(), observed.len());
    for code in declared {
        assert!(observed.remove(code.as_str().unwrap()), "{code}");
    }
    assert!(observed.is_empty());
    assert!(edge::object(&BodyState::Json(json!(false)), true)["body"].get("issues").is_none());
    let valid = json!({"viewEpoch":"e","viewSeq":9_007_199_254_740_991_u64});
    assert_eq!(edge::schema(BODY_SCHEMA, &valid, INVALID_BODY, None, &[])["ok"], true);
}
