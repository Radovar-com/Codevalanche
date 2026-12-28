use super::*;
use crate::{
    http::runs::{action_reply::mutations::verify_message, probe_plain, query::read_id, service},
    projection_legacy_strings::StringTable,
};
use codevalanche_projects::studio::history::parse_schema;
use std::{cell::Cell, sync::Arc};

thread_local! {
    pub(super) static OMIT_NEXT_STATE: Cell<bool> = const { Cell::new(false) };
}

fn projection(value: Value) -> WireProjection {
    let mut state = WireProjection::empty();
    state.state = Arc::new(value);
    state
}

fn samples() -> Vec<AgentResponse> {
    let state = projection(json!({"runId":"r","status":"completed"}));
    let truth = json!({"truthMode":"durable"});
    let bundle = json!({"projection":{"runId":"r"},"receipts":[]});
    vec![
        success("q", "r", &truth, &bundle, &state).unwrap(),
        success("", "r", &truth, &Value::Null, &state).unwrap(),
        failed("q", "r", "read failed"),
        failed("q", "r", NOT_FOUND),
        invalid_id(),
        forbidden(),
        internal("store unavailable"),
    ]
}

fn same_response(actual: &AgentResponse, expected: &AgentResponse) {
    assert_eq!(actual.status, expected.status);
    assert_eq!(actual.headers, expected.headers);
    assert_eq!(actual.body, expected.body);
}

#[test]
fn state_writer_preserves_http_bytes_and_rejects_mutations() {
    verify_state();
    let (actual, shapes, keys) = probe_plain(samples, None);
    let expected = [
        (200, json!({"requestId":"q","ok":true,"runId":"r","runtimeTruth":{"truthMode":"durable"},
            "codevalancheRun":{"projection":{"runId":"r"},"receipts":[]},"state":{"runId":"r","status":"completed"}})),
        (200, json!({"requestId":"","ok":true,"runId":"r","runtimeTruth":{"truthMode":"durable"},
            "state":{"runId":"r","status":"completed"}})),
        (200, json!({"requestId":"q","ok":false,"runId":"r","error":"read failed"})),
        (200, json!({"requestId":"q","ok":false,"runId":"r","error":"run_not_found"})),
        (400, json!({"ok":false,"error":"run_id_invalid"})),
        (403, json!({"ok":false,"error":"codevalanche_agent_run_workspace_not_authorized"})),
        (500, json!({"ok":false,"error":"store unavailable"})),
    ];
    let op = (operation_contract().export)();
    assert_eq!(actual.len(), expected.len());
    for (i, (status, body)) in expected.iter().enumerate() {
        let response = &actual[i];
        assert_eq!(response.headers.len(), 2);
        assert_eq!(response.headers["content-type"], "application/json");
        assert_eq!(response.headers["cache-control"], "no-store, max-age=0");
        same_response(response, &service::reply(*status, body.clone(), true));
        assert_eq!(parse_schema(&shapes[i], body).unwrap(), *body);
        assert!(parse_schema(&op["response"], body).is_ok());
        let writes = keys.iter().filter(|(row, _)| *row == i).count();
        assert_eq!(writes + usize::from(body.get("state").is_some()), body.as_object().unwrap().len());
    }
    // 5 + 4 envelope members, 4 + 4 correlated errors, 3 x 2 short errors.
    assert_eq!(verify_message("runs.read", samples, 23), 76);
}

#[test]
fn state_fragment_is_mandatory_even_for_a_legacy_reader() {
    let (original, shapes, _) = probe_plain(samples, None);
    // Drop the fragment at the actual codec boundary, before serialization.
    // Always restore the thread-local switch, including on an assertion panic.
    struct Reset;
    impl Drop for Reset {
        fn drop(&mut self) { OMIT_NEXT_STATE.set(false); }
    }
    let (changed, probe, _) = {
        let _reset = Reset;
        OMIT_NEXT_STATE.set(true);
        probe_plain(samples, None)
    };
    assert_eq!(probe, shapes);
    for (before, after) in original.iter().zip(&changed).skip(1) {
        same_response(after, before);
    }
    let missing = &changed[0];
    assert_eq!(original[0].status, missing.status);
    assert_eq!(original[0].headers, missing.headers);
    let body: Value = serde_json::from_slice(&missing.body).unwrap();
    assert!(body.get("state").is_none());
    assert_ne!(original[0].body, missing.body);
    assert!(parse_schema(&shapes[0], &body).is_err());

    // Only the projection source differs from the second success.
    let invalid = projection(json!(false));
    let wrong = success("", "r", &json!({"truthMode":"durable"}), &Value::Null, &invalid).unwrap();
    assert_eq!(original[1].status, wrong.status);
    assert_eq!(original[1].headers, wrong.headers);
    let body: Value = serde_json::from_slice(&wrong.body).unwrap();
    assert_eq!(body["state"], false);
    assert!(parse_schema(&shapes[1], &body).is_err());
}

#[test]
fn state_reader_keeps_legacy_strings_and_notice_compatibility() {
    let mut table = StringTable::default();
    let mut state = projection(table.decode(r#"{"runId":"r","status":"completed","tail":"\ud800"}"#).unwrap());
    state.shadows = table.snapshot();
    let bundle = json!({"projection":{"title":state.logic_view()["tail"]}});
    let request = "__fn3_http_fragment_0_0__";
    let response = success(request, "r", &json!({}), &bundle, &state).unwrap();
    let prior = service::encoded(
        200, json!({"requestId":request,"ok":true,"runId":"r","runtimeTruth":{},"codevalancheRun":bundle}),
        Some(&state), &[], true,
    ).unwrap();
    same_response(&response, &prior);
    let raw = std::str::from_utf8(&response.body).unwrap();
    assert_eq!(raw.matches(r"\ud800").count(), 2);
    assert!(raw.contains(request));

    let op = (operation_contract().export)();
    let notice = json!({"ok":true,"state":{"status":"completed"}});
    assert!(parse_schema(&op["response"], &notice).is_ok());
    assert!(parse_schema(&Snapshot::schema(), &notice).is_err());
    assert!(!read_id(""));
    assert!(!read_id("r\u{7f}"));
    assert!(!read_id("r\n"));
    assert!(read_id(&"🚀".repeat(READ_ID_MAX_SCALARS)));
    assert!(!read_id(&"🚀".repeat(READ_ID_MAX_SCALARS + 1)));
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "runs.read", &[samples], 76,
    );
}
