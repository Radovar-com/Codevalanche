//! Cross-language Stop request witnesses replaying the shared client fixture through `cancel_press`.
use super::*;
use crate::workspace::BodyState;
use std::{
    collections::BTreeMap,
    sync::{atomic::AtomicBool, Arc},
};

fn shared_fixture() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/contracts/stop-request-projection.json"
    )))
    .unwrap()
}

fn expand(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        Value::Object(map) => {
            if let (Some(unit), Some(count)) = (
                map.get("$repeat").and_then(Value::as_str),
                map.get("$count").and_then(Value::as_u64),
            ) {
                return Value::String(unit.repeat(count as usize));
            }
            Value::Object(map.iter().map(|(k, v)| (k.clone(), expand(v))).collect())
        }
        _ => value.clone(),
    }
}

fn fixture_context(request_id: &str) -> AgentContext {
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
        request_id: request_id.into(),
        now: String::new(),
    }
}

fn make_request(run_id: &str, body: BodyState) -> AgentRequest {
    AgentRequest {
        method: CANCEL.method.into(),
        path: CANCEL.path.replace("{runId}", run_id),
        query: BTreeMap::new(),
        query_pairs: Vec::new(),
        headers: BTreeMap::new(),
        body,
        cancelled: Arc::new(AtomicBool::new(false)),
    }
}

fn verify_native_outcome(
    ctx: &AgentContext,
    run_id: &str,
    body: Value,
    expected: &Value,
    label: &str,
) {
    let result = cancel_press(ctx, run_id, &make_request(run_id, BodyState::Json(body)));
    if expected["ok"] == true {
        let press = match result {
            Ok(press) => press,
            Err(response) => panic!(
                "{label}: cancel_press unexpectedly failed ({}): {}",
                response.status,
                String::from_utf8_lossy(&response.body)
            ),
        };
        assert_eq!(press.context.request_id, expected["requestId"].as_str().unwrap(), "{label}");
        assert_eq!(press.reason, expected["reason"].as_str().unwrap(), "{label}");
        assert_eq!(press.pressed_at_ms, expected["pressedAtMs"].as_i64(), "{label}");
        let expected_cursor = expected["viewCursor"].as_array().map(|pair| {
            (pair[0].as_str().unwrap().to_owned(), pair[1].as_u64().unwrap())
        });
        assert_eq!(press.view_cursor, expected_cursor, "{label}");
    } else {
        let response = match result {
            Err(response) => response,
            Ok(_) => panic!("{label}: cancel_press unexpectedly accepted payload"),
        };
        let status = expected["status"].as_u64().unwrap() as u16;
        assert_eq!(response.status, status, "{label}");
        let reply: Value = serde_json::from_slice(&response.body).unwrap();
        assert_eq!(reply["ok"], false, "{label}: {reply}");
        assert_eq!(reply["error"], expected["error"], "{label}: {reply}");
        if status == 400 {
            assert_eq!(reply["issues"][0]["path"], json!([expected["issueField"]]), "{label}: {reply}");
            assert_eq!(reply["issues"][0]["code"], expected["issueCode"], "{label}: {reply}");
        } else {
            assert_eq!(reply["requestId"], expected["requestId"], "{label}: {reply}");
            assert_eq!(reply["runId"], run_id, "{label}: {reply}");
            assert!(reply.get("queuePause").is_none(), "{label}: {reply}");
        }
    }
}

#[test]
fn client_and_companion_produced_payloads_decode_identically_in_cancel_press() {
    let fixture = shared_fixture();
    let run_id = fixture["runId"].as_str().unwrap();
    let ctx = fixture_context(fixture["contextRequestId"].as_str().unwrap());

    let mut client_checked = 0;
    for entry in fixture["clientCases"].as_array().unwrap() {
        if entry["wire"].is_null() {
            continue;
        }
        let label = entry["id"].as_str().unwrap();
        let wire = expand(&entry["wire"]);
        let expected = expand(&entry["native"]);
        verify_native_outcome(&ctx, run_id, wire, &expected, label);
        client_checked += 1;
    }
    assert_eq!(client_checked, 7);

    let companion_cases = fixture["companionCases"].as_array().unwrap();
    assert_eq!(companion_cases.len(), 2);
    for entry in companion_cases {
        let label = entry["id"].as_str().unwrap();
        let wire = expand(&entry["wire"]);
        let expected = expand(&entry["native"]);
        verify_native_outcome(&ctx, run_id, wire, &expected, label);
    }
}

#[test]
fn shared_wire_matrix_matches_native_acceptance_and_refusals() {
    let fixture = shared_fixture();
    let run_id = fixture["runId"].as_str().unwrap();
    let ctx = fixture_context(fixture["contextRequestId"].as_str().unwrap());

    let wire_cases = fixture["wireCases"].as_array().unwrap();
    assert_eq!(wire_cases.len(), 18);
    for entry in wire_cases {
        let label = entry["id"].as_str().unwrap();
        let wire = expand(&entry["wire"]);
        let expected = expand(&entry["native"]);
        verify_native_outcome(&ctx, run_id, wire, &expected, label);
    }

    // Absent HTTP body produces the same defaults as the legacy empty object case.
    let absent = match cancel_press(&ctx, run_id, &make_request(run_id, BodyState::Absent)) {
        Ok(press) => press,
        Err(response) => panic!("BodyState::Absent rejected ({})", response.status),
    };
    assert_eq!(absent.context.request_id, ctx.request_id);
    assert_eq!(absent.reason, DEFAULT_REASON);
    assert_eq!(absent.pressed_at_ms, None);
    assert_eq!(absent.view_cursor, None);
}

#[test]
fn raw_integral_float_json_normalizes_to_same_view_seq_as_js() {
    let fixture = shared_fixture();
    let run_id = fixture["runId"].as_str().unwrap();
    let ctx = fixture_context(fixture["contextRequestId"].as_str().unwrap());

    let raw_cases = fixture["rawNumberCases"].as_array().unwrap();
    assert_eq!(raw_cases.len(), 3);
    for entry in raw_cases {
        let label = entry["id"].as_str().unwrap();
        let raw_json = entry["rawJson"].as_str().unwrap();
        let expected_seq = entry["expectedSeq"].as_u64().unwrap();
        let raw: Value = serde_json::from_str(raw_json).unwrap();
        assert!(raw["viewSeq"].is_f64(), "{label}: expected float before edge normalization");
        let press = match cancel_press(&ctx, run_id, &make_request(run_id, BodyState::Json(raw))) {
            Ok(press) => press,
            Err(response) => panic!(
                "{label}: cancel_press rejected normalized float ({}): {}",
                response.status,
                String::from_utf8_lossy(&response.body)
            ),
        };
        assert_eq!(press.view_cursor, Some(("e".into(), expected_seq)), "{label}");
        assert_eq!(press.pressed_at_ms, Some(1_767_225_600_000), "{label}");
    }
}
