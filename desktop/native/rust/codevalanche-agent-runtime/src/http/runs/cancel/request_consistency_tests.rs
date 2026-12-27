//! Consistency witnesses linking the exported Stop request projection, `cancel_press`,
//! the native edge schema, and admitted legacy payloads.
use super::*;
use crate::workspace::BodyState;
use codevalanche_projects::studio::history::parse_schema;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{atomic::AtomicBool, Arc},
};

const VALID_PRESSED_AT: &str = "2026-01-01T00:00:00Z";
const VALID_PRESSED_AT_MS: i64 = 1_767_225_600_000;

fn fixture_context() -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: Default::default(),
            profile_dir: Default::default(),
            home_dir: Default::default(),
            tenant_id: "fixture".into(),
            owner_id: "fixture".into(),
            now: String::new(),
            authorization: None,
        },
        request_id: "req_ctx".into(),
        now: String::new(),
    }
}

fn make_request(body: BodyState) -> AgentRequest {
    AgentRequest {
        method: CANCEL.method.into(),
        path: CANCEL.path.replace("{runId}", "run_1"),
        query: BTreeMap::new(),
        query_pairs: Vec::new(),
        headers: BTreeMap::new(),
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}

fn press_state(ctx: &AgentContext, body: BodyState) -> Result<CancelPress, (u16, Value)> {
    cancel_press(ctx, "run_1", &make_request(body)).map_err(|response| {
        assert_eq!(response.headers.get("content-type").map(String::as_str), Some("application/json"));
        (response.status, serde_json::from_slice(&response.body).unwrap())
    })
}

fn press_json(ctx: &AgentContext, body: Value) -> Result<CancelPress, (u16, Value)> {
    press_state(ctx, BodyState::Json(body))
}

fn expect_press_ok(ctx: &AgentContext, schema: &Value, body: &Value) -> CancelPress {
    assert!(parse_schema(schema, body).is_ok(), "exported schema rejected valid input: {body}");
    assert_eq!(edge::schema(BODY_SCHEMA, body, INVALID_BODY, None, &[])["ok"], true, "{body}");
    match press_json(ctx, body.clone()) {
        Ok(press) => press,
        Err((status, reply)) => panic!("cancel_press rejected valid input ({status}): {reply} for {body}"),
    }
}

fn assert_wire_field_rejected(
    ctx: &AgentContext,
    schema: &Value,
    body: &Value,
    field: &str,
    code: &str,
) {
    assert!(parse_schema(schema, body).is_err(), "exported schema accepted {field}: {body}");
    let edge_result = edge::schema(BODY_SCHEMA, body, INVALID_BODY, None, &[]);
    assert_eq!(edge_result["ok"], false, "edge::schema accepted {field}: {body}");
    assert_eq!(edge_result["status"], 400);
    let (status, reply) = press_json(ctx, body.clone())
        .err()
        .unwrap_or_else(|| panic!("cancel_press accepted {field}: {body}"));
    assert_eq!(status, 400, "{field}: {reply}");
    assert_eq!(reply, edge_result["body"], "{field}");
    assert_eq!(reply["ok"], false, "{field}: {reply}");
    assert_eq!(reply["error"], INVALID_BODY, "{field}: {reply}");
    assert!(reply.get("queuePause").is_none() && reply.get("requestId").is_none() && reply.get("runId").is_none());
    let issues = reply["issues"].as_array().expect("issues");
    assert_eq!(issues.len(), 1, "{field}: {reply}");
    assert_eq!(issues[0]["path"], json!([field]), "{field}: {reply}");
    assert_eq!(issues[0]["code"], code, "{field}: {reply}");
}

fn assert_semantic_refusal(
    ctx: &AgentContext,
    schema: &Value,
    body: &Value,
    request_id: &str,
    code: &str,
) {
    assert!(parse_schema(schema, body).is_ok(), "exported schema rejected semantic input: {body}");
    assert_eq!(edge::schema(BODY_SCHEMA, body, INVALID_BODY, None, &[])["ok"], true, "{body}");
    let (status, reply) = press_json(ctx, body.clone())
        .err()
        .unwrap_or_else(|| panic!("cancel_press accepted semantic refusal input: {body}"));
    assert_eq!(status, 200, "{reply}");
    assert_eq!(reply, json!({"requestId": request_id, "ok": false, "runId": "run_1", "error": code}));
}

fn inspect_property(prop: &Value) -> (String, bool, Value) {
    if let Some(branches) = prop.get("anyOf").and_then(Value::as_array) {
        assert_eq!(branches.len(), 2, "expected 2-branch nullable anyOf: {prop}");
        assert_eq!(branches.iter().filter(|b| b["type"] == "null").count(), 1, "{prop}");
        let inner = branches.iter().find(|b| b["type"] != "null").unwrap();
        return (inner["type"].as_str().expect("inner type").to_owned(), true, inner.clone());
    }
    if let Some(types) = prop.get("type").and_then(Value::as_array) {
        let nullable = types.iter().any(|t| t == "null");
        let non_null: Vec<_> = types.iter().filter_map(Value::as_str).filter(|t| *t != "null").collect();
        assert_eq!(non_null.len(), 1, "expected one non-null type: {prop}");
        return (non_null[0].to_owned(), nullable, prop.clone());
    }
    (prop["type"].as_str().expect("property type").to_owned(), false, prop.clone())
}

fn combining_scalars(count: usize) -> String {
    let mut text = "e\u{0301}".repeat(count / 2);
    if count % 2 == 1 {
        text.push('a');
    }
    assert_eq!(text.chars().count(), count);
    text
}

fn key_set(value: &Value) -> BTreeSet<String> {
    value.as_object().expect("object").keys().cloned().collect()
}

fn satisfies_studio_required(studio_required: &[String], body: &Value) -> bool {
    body.as_object().is_some_and(|map| studio_required.iter().all(|key| map.contains_key(key)))
}

#[test]
fn exported_request_projection_matches_schema_limits_studio_and_browser_converters() {
    let op = Value::from(operation_contract());
    let (wire, policy_req, limits) = (&op["request"], &op["policy"]["schemas"]["request"], &op["policy"]["limits"]);
    let (browser, browser_fields) = (&op["browser"], &op["browser"]["payload"]);

    assert_eq!(wire, policy_req);
    assert_eq!(wire, &*REQUEST_SCHEMA);
    assert_eq!(wire["type"], "object");
    assert_eq!(wire["additionalProperties"], json!({}));
    assert!(wire.get("required").is_none());
    assert_eq!(browser["kind"], "http");
    assert_eq!(browser["params"], json!({"runId": "id"}));
    assert_eq!(browser["query"], json!([]));
    assert_eq!(browser["requiredPayload"], json!([]));

    let expected_fields: BTreeSet<String> = ["id", "timestamp", "pressedAt", "viewEpoch", "viewSeq", "reason", "autoCancelIfSafe"]
        .into_iter()
        .map(str::to_owned)
        .collect();
    assert_eq!(key_set(&wire["properties"]), expected_fields);
    assert_eq!(key_set(&policy_req["properties"]), expected_fields);
    assert_eq!(key_set(browser_fields), expected_fields);

    let studio_required: Vec<&str> = op["studio"]["required"]
        .as_array()
        .expect("studio.required")
        .iter()
        .map(|v| v.as_str().expect("required name"))
        .collect();
    assert_eq!(studio_required, vec!["id", "reason", "autoCancelIfSafe"]);
    assert!(studio_required.iter().all(|name| expected_fields.contains(*name)));

    let props = &policy_req["properties"];
    for (field, expected_browser, expected_max) in [
        ("id", "id", REQUEST_ID_MAX),
        ("timestamp", "string", TIME_MAX),
        ("pressedAt", "string", TIME_MAX),
        ("reason", "string", REASON_MAX),
    ] {
        let (kind, nullable, inner) = inspect_property(&props[field]);
        assert_eq!(kind, "string", "{field}");
        assert!(nullable, "{field} must stay nullable");
        assert!(inner.get("minLength").is_none(), "{field}");
        let schema_max = inner["maxLength"].as_u64().expect(field);
        assert_eq!(schema_max, expected_max as u64, "{field}");
        assert_eq!(limits[field], json!({"value": schema_max, "unit": "unicodeScalars"}), "{field}");
        assert_eq!(browser_fields[field], expected_browser, "{field}");
    }

    let (epoch_kind, epoch_nullable, epoch_inner) = inspect_property(&props["viewEpoch"]);
    assert_eq!((epoch_kind.as_str(), epoch_nullable), ("string", false));
    let epoch_min = epoch_inner["minLength"].as_u64().expect("viewEpoch minLength");
    let epoch_max = epoch_inner["maxLength"].as_u64().expect("viewEpoch maxLength");
    assert_eq!((epoch_min, epoch_max), (EPOCH_MIN as u64, EPOCH_MAX as u64));
    assert_eq!(limits["viewEpochMin"], json!({"value": epoch_min, "unit": "unicodeScalars"}));
    assert_eq!(limits["viewEpoch"], json!({"value": epoch_max, "unit": "unicodeScalars"}));
    assert_eq!(browser_fields["viewEpoch"], format!("boundedText:{epoch_max}"));

    let (seq_kind, seq_nullable, seq_inner) = inspect_property(&props["viewSeq"]);
    assert_eq!((seq_kind.as_str(), seq_nullable), ("integer", false));
    let seq_min = seq_inner["minimum"].as_u64().expect("viewSeq minimum");
    let seq_max = seq_inner["maximum"].as_u64().expect("viewSeq maximum");
    assert_eq!((seq_min, seq_max), (SEQ_MIN, SEQ_MAX));
    assert_eq!(limits["viewSeqMin"], json!({"value": seq_min, "unit": "items"}));
    assert_eq!(limits["viewSeq"], json!({"value": seq_max, "unit": "items"}));
    assert_eq!(browser_fields["viewSeq"], "integer");

    let (auto_kind, auto_nullable, _) = inspect_property(&props["autoCancelIfSafe"]);
    assert_eq!((auto_kind.as_str(), auto_nullable), ("boolean", true));
    assert!(limits.get("autoCancelIfSafe").is_none());
    assert_eq!(browser_fields["autoCancelIfSafe"], "boolean");
}

#[test]
fn cancel_press_accepts_rejects_and_reads_every_field_type_consistently_with_exported_schema() {
    let ctx = fixture_context();
    let op = Value::from(operation_contract());
    let schema = &op["policy"]["schemas"]["request"];
    let default_reason = op["policy"]["values"]["defaultReason"][0].as_str().expect("defaultReason");

    for auto_cancel in [true, false] {
        let body = json!({
            "id": "press_42",
            "timestamp": "legacy-opaque-stamp",
            "pressedAt": "2026-01-01T00:00:00.250Z",
            "viewEpoch": "epoch_1",
            "viewSeq": 42,
            "reason": "manual stop",
            "autoCancelIfSafe": auto_cancel
        });
        let press = expect_press_ok(&ctx, schema, &body);
        assert_eq!(press.context.request_id, "press_42");
        assert_eq!(press.reason, "manual stop");
        assert_eq!(press.pressed_at_ms, Some(1_767_225_600_250));
        assert_eq!(press.view_cursor, Some(("epoch_1".into(), 42)));
    }

    let empty = expect_press_ok(&ctx, schema, &json!({"id": "", "timestamp": "", "reason": ""}));
    assert_eq!((empty.context.request_id.as_str(), empty.reason.as_str()), (ctx.request_id.as_str(), default_reason));
    assert_eq!((empty.pressed_at_ms, empty.view_cursor), (None, None));

    let spaces = expect_press_ok(
        &ctx,
        schema,
        &json!({"id": " ", "reason": " ", "pressedAt": VALID_PRESSED_AT, "viewEpoch": " ", "viewSeq": 1}),
    );
    assert_eq!((spaces.context.request_id.as_str(), spaces.reason.as_str()), (" ", " "));
    assert_eq!(spaces.view_cursor, Some((" ".into(), 1)));

    for field in ["id", "timestamp", "pressedAt", "viewEpoch", "reason"] {
        for bad in [json!(0), json!(1), json!(1.5), json!(true), json!(false), json!([]), json!({})] {
            let body = json!({(field): bad});
            assert!(CancelRequest::deserialize(&body).is_err(), "{field}: {body}");
            assert_wire_field_rejected(&ctx, schema, &body, field, "invalid_type");
        }
    }
    for bad in [json!("1"), json!(true), json!(false), json!(1.5), json!(-1.5), json!([]), json!({})] {
        let body = json!({"viewSeq": bad});
        assert!(CancelRequest::deserialize(&body).is_err(), "viewSeq: {body}");
        assert_wire_field_rejected(&ctx, schema, &body, "viewSeq", "invalid_type");
    }
    for bad in [json!(0), json!(1), json!("true"), json!("false"), json!([]), json!({})] {
        let body = json!({"autoCancelIfSafe": bad});
        assert!(CancelRequest::deserialize(&body).is_err(), "autoCancelIfSafe: {body}");
        assert_wire_field_rejected(&ctx, schema, &body, "autoCancelIfSafe", "invalid_type");
    }

    for non_object in [Value::Null, json!([]), json!(false), json!(true), json!(0), json!("text")] {
        assert!(parse_schema(schema, &non_object).is_err(), "{non_object}");
        let (status, reply) = press_json(&ctx, non_object.clone())
            .err()
            .unwrap_or_else(|| panic!("cancel_press accepted non-object: {non_object}"));
        assert_eq!((status, reply), (400, json!({"ok": false, "error": INVALID_BODY})), "{non_object}");
    }
    let (status, malformed) = press_state(&ctx, BodyState::Malformed).err().expect("malformed body");
    assert_eq!(status, 400);
    assert_eq!(malformed["error"], INVALID_BODY);
    assert_eq!(malformed["issues"][0]["code"], edge::INVALID_JSON);
    assert_eq!(malformed["issues"][0]["path"], json!([]));
}

#[test]
fn absent_and_null_rules_agree_between_schema_serde_and_cancel_press() {
    let ctx = fixture_context();
    let op = Value::from(operation_contract());
    let schema = &op["policy"]["schemas"]["request"];
    let default_reason = op["policy"]["values"]["defaultReason"][0].as_str().expect("defaultReason");

    for state in [BodyState::Absent, BodyState::Json(json!({}))] {
        let press = match press_state(&ctx, state) {
            Ok(press) => press,
            Err((status, body)) => panic!("empty Stop body rejected ({status}): {body}"),
        };
        assert_eq!((press.context.request_id.as_str(), press.reason.as_str()), (ctx.request_id.as_str(), default_reason));
        assert_eq!((press.pressed_at_ms, press.view_cursor), (None, None));
    }

    for field in ["id", "timestamp", "pressedAt", "reason", "autoCancelIfSafe"] {
        let press = expect_press_ok(&ctx, schema, &json!({(field): Value::Null}));
        assert_eq!((press.context.request_id.as_str(), press.reason.as_str()), (ctx.request_id.as_str(), default_reason));
        assert_eq!((press.pressed_at_ms, press.view_cursor), (None, None));
    }
    let all_null = json!({"id": null, "timestamp": null, "pressedAt": null, "reason": null, "autoCancelIfSafe": null});
    let press = expect_press_ok(&ctx, schema, &all_null);
    assert_eq!((press.context.request_id.as_str(), press.reason.as_str()), (ctx.request_id.as_str(), default_reason));
    assert_eq!((press.pressed_at_ms, press.view_cursor), (None, None));

    // Non-nullable cursor fields reject null at the edge even though raw Option<T> accepts it.
    for (field, body) in [
        ("viewEpoch", json!({"viewEpoch": null})),
        ("viewSeq", json!({"viewSeq": null})),
        ("viewEpoch", json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": null, "viewSeq": 1})),
        ("viewSeq", json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": "e", "viewSeq": null})),
    ] {
        assert!(CancelRequest::deserialize(&body).is_ok(), "{body}");
        assert_wire_field_rejected(&ctx, schema, &body, field, "invalid_type");
    }
}

#[test]
fn string_limits_measure_unicode_scalars_at_minus_one_exact_and_plus_one() {
    let ctx = fixture_context();
    let op = Value::from(operation_contract());
    let (schema, limits) = (&op["policy"]["schemas"]["request"], &op["policy"]["limits"]);

    for field in ["id", "timestamp", "pressedAt", "viewEpoch", "reason"] {
        assert_eq!(limits[field]["unit"], "unicodeScalars", "{field}");
        let max = limits[field]["value"].as_u64().expect(field) as usize;
        let utf16_over_scalar_under = "😀".repeat(max / 2 + 1);
        assert!(utf16_over_scalar_under.chars().count() <= max && utf16_over_scalar_under.encode_utf16().count() > max);

        for sample in [
            "a".repeat(max - 1),
            "a".repeat(max),
            utf16_over_scalar_under,
            "😀".repeat(max - 1),
            "😀".repeat(max),
            combining_scalars(max - 1),
            combining_scalars(max),
        ] {
            if field == "pressedAt" {
                assert_semantic_refusal(&ctx, schema, &json!({"pressedAt": &sample}), &ctx.request_id, INVALID_TIME);
            } else if field == "viewEpoch" {
                let press = expect_press_ok(&ctx, schema, &json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": &sample, "viewSeq": 1}));
                assert_eq!(press.view_cursor, Some((sample, 1)));
            } else {
                let press = expect_press_ok(&ctx, schema, &json!({(field): &sample}));
                if field == "id" {
                    assert_eq!(press.context.request_id, sample);
                } else if field == "reason" {
                    assert_eq!(press.reason, sample);
                } else {
                    assert_eq!(press.pressed_at_ms, None);
                }
            }
        }

        for sample in ["a".repeat(max + 1), "😀".repeat(max + 1), combining_scalars(max + 1)] {
            assert_eq!(sample.chars().count(), max + 1, "{field}");
            let body = if field == "viewEpoch" {
                json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": &sample, "viewSeq": 1})
            } else {
                json!({(field): &sample})
            };
            assert_wire_field_rejected(&ctx, schema, &body, field, "too_big");
        }
    }

    assert_eq!(limits["viewEpochMin"], json!({"value": 1, "unit": "unicodeScalars"}));
    assert_wire_field_rejected(
        &ctx,
        schema,
        &json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": "", "viewSeq": 1}),
        "viewEpoch",
        "too_small",
    );
    for sample in ["a".to_owned(), "😀".to_owned(), "ab".to_owned(), "e\u{0301}".to_owned()] {
        let press = expect_press_ok(&ctx, schema, &json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": &sample, "viewSeq": 1}));
        assert_eq!(press.view_cursor, Some((sample, 1)));
    }
}

#[test]
fn view_seq_bounds_and_normalized_integers_agree_across_schema_serde_and_cancel_press() {
    let ctx = fixture_context();
    let op = Value::from(operation_contract());
    let (schema, limits) = (&op["policy"]["schemas"]["request"], &op["policy"]["limits"]);
    assert_eq!((&limits["viewSeqMin"]["unit"], &limits["viewSeq"]["unit"]), (&json!("items"), &json!("items")));
    let seq_min = limits["viewSeqMin"]["value"].as_u64().expect("viewSeqMin");
    let seq_max = limits["viewSeq"]["value"].as_u64().expect("viewSeq");
    assert_eq!((seq_min, seq_max), (SEQ_MIN, SEQ_MAX));

    assert!(CancelRequest::deserialize(&json!({"viewSeq": -1_i64})).is_err());
    for too_small in [json!(seq_min - 1), json!(-1_i64)] {
        let body = json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": "e", "viewSeq": too_small});
        assert_wire_field_rejected(&ctx, schema, &body, "viewSeq", "too_small");
    }
    for accepted in [seq_min, seq_min + 1, seq_max - 1, seq_max] {
        let body = json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": "e", "viewSeq": accepted});
        let press = expect_press_ok(&ctx, schema, &body);
        assert_eq!((press.pressed_at_ms, press.view_cursor), (Some(VALID_PRESSED_AT_MS), Some(("e".into(), accepted))));
    }
    for too_big in [json!(seq_max + 1), json!(u64::MAX)] {
        let body = json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": "e", "viewSeq": too_big});
        assert_wire_field_rejected(&ctx, schema, &body, "viewSeq", "too_big");
    }

    for (raw_json, expected) in [
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":1.0}"#, 1_u64),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":2.0}"#, 2_u64),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":1e3}"#, 1_000_u64),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":9007199254740991.0}"#, SEQ_MAX),
    ] {
        let raw: Value = serde_json::from_str(raw_json).unwrap();
        assert!(raw["viewSeq"].is_f64(), "{raw_json}");
        assert!(CancelRequest::deserialize(&raw).is_err(), "{raw_json}");
        assert_eq!(parse_schema(schema, &raw).unwrap()["viewSeq"].as_u64(), Some(expected), "{raw_json}");
        let press = expect_press_ok(&ctx, schema, &raw);
        assert_eq!(press.view_cursor, Some(("e".into(), expected)), "{raw_json}");
    }

    for (raw_json, code) in [
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":0.0}"#, "too_small"),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":-0.0}"#, "too_small"),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":-1.0}"#, "too_small"),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":9007199254740992.0}"#, "too_big"),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":1.5}"#, "invalid_type"),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":-1.5}"#, "invalid_type"),
        (r#"{"pressedAt":"2026-01-01T00:00:00Z","viewEpoch":"e","viewSeq":1e-1}"#, "invalid_type"),
    ] {
        let raw: Value = serde_json::from_str(raw_json).unwrap();
        assert_wire_field_rejected(&ctx, schema, &raw, "viewSeq", code);
    }
}

#[test]
fn pressed_at_and_view_cursor_pairing_rules_and_precedence() {
    let ctx = fixture_context();
    let op = Value::from(operation_contract());
    let schema = &op["policy"]["schemas"]["request"];
    let errors = op["policy"]["errors"].as_array().expect("errors");
    assert!(errors.iter().any(|e| e == INVALID_TIME) && errors.iter().any(|e| e == INVALID_CURSOR));

    for (stamp, expected_ms) in [
        ("2026-01-01T00:00:00Z", 1_767_225_600_000_i64),
        ("2026-01-01T00:00:00.250Z", 1_767_225_600_250_i64),
        ("2026-01-01T02:00:00.250+02:00", 1_767_225_600_250_i64),
        ("2025-12-31T19:00:00-05:00", 1_767_225_600_000_i64),
    ] {
        assert_eq!(crate::journal_compaction::parse_iso(stamp), Some(expected_ms), "{stamp}");
        let press = expect_press_ok(&ctx, schema, &json!({"pressedAt": stamp}));
        assert_eq!((press.pressed_at_ms, press.view_cursor), (Some(expected_ms), None), "{stamp}");
    }

    for bad_stamp in [
        "",
        "invalid",
        "2026-01-01",
        "2026-01-01T00:00:00",
        "2026-13-01T00:00:00Z",
        " 2026-01-01T00:00:00Z",
        "2026-01-01T00:00:00Z ",
    ] {
        assert_semantic_refusal(&ctx, schema, &json!({"pressedAt": bad_stamp}), &ctx.request_id, INVALID_TIME);
    }

    // Legacy timestamp never populates pressed_at_ms and never satisfies a view cursor.
    assert_eq!(expect_press_ok(&ctx, schema, &json!({"timestamp": VALID_PRESSED_AT})).pressed_at_ms, None);
    assert_eq!(
        expect_press_ok(&ctx, schema, &json!({"timestamp": "2025-01-01T00:00:00Z", "pressedAt": VALID_PRESSED_AT})).pressed_at_ms,
        Some(VALID_PRESSED_AT_MS)
    );
    assert_semantic_refusal(
        &ctx,
        schema,
        &json!({"timestamp": VALID_PRESSED_AT, "viewEpoch": "e", "viewSeq": 1}),
        &ctx.request_id,
        INVALID_CURSOR,
    );

    for pressed_state in [None, Some(Value::Null)] {
        let build = |epoch: Option<&str>, seq: Option<u64>| {
            let mut obj = serde_json::Map::new();
            if let Some(v) = pressed_state.clone() { obj.insert("pressedAt".into(), v); }
            if let Some(e) = epoch { obj.insert("viewEpoch".into(), json!(e)); }
            if let Some(s) = seq { obj.insert("viewSeq".into(), json!(s)); }
            Value::Object(obj)
        };
        let neither = expect_press_ok(&ctx, schema, &build(None, None));
        assert_eq!((neither.pressed_at_ms, neither.view_cursor), (None, None));
        for partial in [build(Some("e"), None), build(None, Some(1)), build(Some("e"), Some(1))] {
            assert_semantic_refusal(&ctx, schema, &partial, &ctx.request_id, INVALID_CURSOR);
        }
    }

    for partial in [
        json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": "e"}),
        json!({"pressedAt": VALID_PRESSED_AT, "viewSeq": 1}),
    ] {
        assert_semantic_refusal(&ctx, schema, &partial, &ctx.request_id, INVALID_CURSOR);
    }
    let full = expect_press_ok(&ctx, schema, &json!({"pressedAt": VALID_PRESSED_AT, "viewEpoch": "e", "viewSeq": 1}));
    assert_eq!((full.pressed_at_ms, full.view_cursor), (Some(VALID_PRESSED_AT_MS), Some(("e".into(), 1))));

    // Precedence: edge schema > InvalidTime > InvalidCursor; requestId carries into 200 refusals.
    for body in [
        json!({"id": "override_1", "pressedAt": "", "viewEpoch": "e"}),
        json!({"id": "override_1", "pressedAt": "bad", "viewEpoch": "e", "viewSeq": 1}),
    ] {
        assert_semantic_refusal(&ctx, schema, &body, "override_1", INVALID_TIME);
    }
    assert_semantic_refusal(&ctx, schema, &json!({"id": "override_2", "viewEpoch": "e", "viewSeq": 1}), "override_2", INVALID_CURSOR);
    for fallback_id in [json!(""), Value::Null] {
        assert_semantic_refusal(&ctx, schema, &json!({"id": &fallback_id, "pressedAt": "bad"}), &ctx.request_id, INVALID_TIME);
        assert_semantic_refusal(&ctx, schema, &json!({"id": &fallback_id, "viewEpoch": "e"}), &ctx.request_id, INVALID_CURSOR);
    }
    assert_wire_field_rejected(&ctx, schema, &json!({"pressedAt": "bad", "viewEpoch": ""}), "viewEpoch", "too_small");
    assert_wire_field_rejected(&ctx, schema, &json!({"pressedAt": "bad", "viewSeq": 0}), "viewSeq", "too_small");
}

#[test]
fn legacy_admitted_requests_remain_accepted_without_sharing_new_client_strictness() {
    let ctx = fixture_context();
    let op = Value::from(operation_contract());
    let schema = &op["policy"]["schemas"]["request"];
    let default_reason = op["policy"]["values"]["defaultReason"][0].as_str().expect("defaultReason");
    let studio_required: Vec<String> = op["studio"]["required"]
        .as_array()
        .expect("studio.required")
        .iter()
        .map(|v| v.as_str().expect("required key").to_owned())
        .collect();
    let browser_keys = key_set(&op["browser"]["payload"]);

    let http_fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/fn3-agent-runtime/http-node.json"
    )))
    .unwrap();
    let edge_fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/fn3-agent-runtime/runs-edge-node.json"
    )))
    .unwrap();
    let message_fixture: Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/contracts/agent-message.json"
    )))
    .unwrap();

    let legacy_props = http_fixture["schemas"][BODY_SCHEMA]["properties"].as_object().expect("legacy props");
    let current_props = schema["properties"].as_object().expect("current props");
    assert_eq!(legacy_props.len(), 4);
    for (name, legacy_rule) in legacy_props {
        assert_eq!(current_props.get(name), Some(legacy_rule), "legacy property drifted: {name}");
    }
    assert!(schema.get("required").is_none());

    let http_cases: Vec<&Value> = http_fixture["cases"].as_array().unwrap().iter().filter(|c| c["schema"] == BODY_SCHEMA).collect();
    assert_eq!(http_cases.len(), 11);
    for case in http_cases {
        let input = &case["input"];
        if case["ok"] == true {
            assert_eq!(parse_schema(schema, input).unwrap(), case["result"], "{input}");
            let press = expect_press_ok(&ctx, schema, input);
            assert_eq!((press.context.request_id.as_str(), press.reason.as_str()), (ctx.request_id.as_str(), default_reason));
            assert_eq!((press.pressed_at_ms, press.view_cursor), (None, None));
            assert!(!satisfies_studio_required(&studio_required, input), "{input}");
        } else {
            assert!(parse_schema(schema, input).is_err(), "{input}");
            let (status, reply) = press_json(&ctx, input.clone()).err().unwrap_or_else(|| panic!("accepted {input}"));
            assert_eq!((status, &reply["ok"], &reply["error"]), (400, &json!(false), &json!(INVALID_BODY)), "{input}");
            if input.is_object() {
                assert_eq!(reply["issues"][0]["code"], "invalid_type", "{input}");
            } else {
                assert!(reply.get("issues").is_none(), "{input}");
            }
        }
    }

    let edge_cases: Vec<&Value> = edge_fixture["validation"].as_array().unwrap().iter().filter(|c| c["schemaName"] == BODY_SCHEMA).collect();
    assert_eq!(edge_cases.len(), 10);
    for case in edge_cases {
        let (input, expected) = (&case["value"], &case["expected"]);
        if expected["ok"] == true {
            let press = expect_press_ok(&ctx, schema, input);
            assert_eq!((press.context.request_id.as_str(), press.reason.as_str()), (ctx.request_id.as_str(), default_reason));
            assert_eq!((press.pressed_at_ms, press.view_cursor), (None, None));
            assert!(!satisfies_studio_required(&studio_required, input), "{input}");
        } else {
            assert!(parse_schema(schema, input).is_err(), "{input}");
            let expected_issue = &expected["body"]["issues"][0];
            let edge_result = edge::schema(BODY_SCHEMA, input, INVALID_BODY, None, &[]);
            assert_eq!(edge_result["ok"], false, "{input}");
            assert_eq!(edge_result["body"]["issues"][0]["code"], expected_issue["code"], "{input}");
            assert_eq!(edge_result["body"]["issues"][0]["path"], expected_issue["path"], "{input}");
            let (status, reply) = press_json(&ctx, input.clone()).err().unwrap_or_else(|| panic!("accepted {input}"));
            assert_eq!((status, &reply["error"]), (400, &json!(INVALID_BODY)), "{input}");
            if input.is_object() {
                assert_eq!(reply["issues"][0]["code"], expected_issue["code"], "{input}");
                assert_eq!(reply["issues"][0]["path"], expected_issue["path"], "{input}");
            } else {
                assert!(reply.get("issues").is_none(), "{input}");
            }
        }
    }

    let cancel_call = message_fixture["calls"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["operation"] == "runs.cancel")
        .expect("runs.cancel fixture");
    assert!(!satisfies_studio_required(&studio_required, &cancel_call["fields"]));
    let msg_press = expect_press_ok(&ctx, schema, &cancel_call["fields"]);
    assert_eq!((msg_press.context.request_id.as_str(), msg_press.reason.as_str()), (ctx.request_id.as_str(), default_reason));
    assert_eq!((msg_press.pressed_at_ms, msg_press.view_cursor), (None, None));

    for (companion_body, expected_reason) in [
        (json!({"autoCancelIfSafe": true}), default_reason),
        (json!({"autoCancelIfSafe": true, "reason": "stop"}), "stop"),
    ] {
        assert!(!satisfies_studio_required(&studio_required, &companion_body));
        let press = expect_press_ok(&ctx, schema, &companion_body);
        assert_eq!((press.context.request_id.as_str(), press.reason.as_str()), (ctx.request_id.as_str(), expected_reason));
        assert_eq!((press.pressed_at_ms, press.view_cursor), (None, None));
    }

    let legacy_extra = json!({"id": "legacy_2", "reason": "legacy", "autoCancelIfSafe": false, "extraLegacy": true});
    assert!(satisfies_studio_required(&studio_required, &legacy_extra));
    assert!(!key_set(&legacy_extra).is_subset(&browser_keys));
    let extra_press = expect_press_ok(&ctx, schema, &legacy_extra);
    assert_eq!((extra_press.context.request_id.as_str(), extra_press.reason.as_str()), ("legacy_2", "legacy"));
    assert_eq!((extra_press.pressed_at_ms, extra_press.view_cursor), (None, None));

    let modern_studio = json!({
        "id": "stop_1",
        "reason": "user",
        "autoCancelIfSafe": true,
        "pressedAt": "2026-01-01T00:00:00.000Z",
        "viewEpoch": "epoch_1",
        "viewSeq": 4
    });
    assert!(satisfies_studio_required(&studio_required, &modern_studio));
    assert!(key_set(&modern_studio).is_subset(&browser_keys));
    let modern_press = expect_press_ok(&ctx, schema, &modern_studio);
    assert_eq!((modern_press.context.request_id.as_str(), modern_press.reason.as_str()), ("stop_1", "user"));
    assert_eq!((modern_press.pressed_at_ms, modern_press.view_cursor), (Some(VALID_PRESSED_AT_MS), Some(("epoch_1".into(), 4))));
}
