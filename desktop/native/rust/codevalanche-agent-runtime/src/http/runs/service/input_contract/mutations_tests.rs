use super::*;
use crate::http::runs::{action_reply::{mutations::verify_message, state_schema}, probe_plain};
use codevalanche_projects::studio::history::parse_schema;

const REQUEST: &str = "req_1";
const RUN: &str = "run_2";

fn projection() -> WireProjection {
    let mut state = WireProjection::empty();
    let value = std::sync::Arc::make_mut(&mut state.state);
    value["runId"] = json!(RUN);
    value["status"] = json!("running");
    state
}

fn success() -> Vec<AgentResponse> {
    vec![accepted(REQUEST, RUN, &projection()).unwrap()]
}

fn failures() -> Vec<AgentResponse> {
    vec![
        retired(),
        refused(200, REQUEST, RUN, AgentError::new(500, "input_failed", "refused")),
        refused(409, REQUEST, RUN, AgentError::new(400, "codevalanche_agent_run_workspace_root_mismatch", "mismatch")),
    ]
}

fn check_wire(response: &AgentResponse, expected: AgentResponse) {
    assert_eq!(response.status, expected.status);
    assert_eq!(response.headers, expected.headers);
    assert_eq!(response.body, expected.body);
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    let sample = json!({"status":response.status,"body":body});
    println!("\nCV_INPUT_SAMPLE {sample}");
}

fn valid_success(response: &AgentResponse, shape: &Value) -> bool {
    if response.status != 200 { return false; }
    let Ok(mut body) = serde_json::from_slice::<Value>(&response.body) else { return false };
    let Some(state) = body.as_object_mut().and_then(|object| object.remove("state")) else { return false };
    body["requestId"] == REQUEST && body["runId"] == RUN && state["runId"] == RUN
        && parse_schema(&state_schema(), &state).is_ok()
        && parse_schema(shape, &body).is_ok_and(|validated| validated == body)
}

#[test]
fn input_writes_projected_state_and_original_refusals() {
    let (baseline, shapes, keys) = probe_plain(success, None);
    assert_eq!(shapes, vec![Accepted::schema()]);
    assert_eq!(keys, vec![(0, "requestId"), (0, "ok"), (0, "runId")]);
    let expected = super::super::encoded(200, json!({"requestId":REQUEST,"ok":true,"runId":RUN}),
        Some(&projection()), &[], false).unwrap();
    check_wire(&baseline[0], expected);
    assert!(valid_success(&baseline[0], &shapes[0]));
    let mut total = 0;
    for mode in 0..=3 {
        let count = if mode == 3 { 1 } else { keys.len() };
        for index in 0..count {
            let (changed, probe, _) = probe_plain(success, Some((index, mode)));
            assert_eq!(probe, shapes);
            assert!(!valid_success(&changed[0], &shapes[0]), "accepted {index}/{mode}");
            total += 1;
        }
    }
    let rows = failures();
    check_wire(&rows[0], AgentResponse::json(400, &json!({"ok":false,"error":"codevalanche_provider_options_retired"})));
    for (index, status, message) in [(1, 200, "refused"), (2, 409, "mismatch")] {
        check_wire(&rows[index], AgentResponse::json(status,
            &json!({"requestId":REQUEST,"ok":false,"runId":RUN,"error":message})));
    }
    total += verify_message("runs.input", failures, 10);
    assert_eq!(total, 43);
}

#[test]
fn input_legacy_wire_and_correlations() {
    verify_input();
    let (mut original, shapes, _) = probe_plain(success, None);
    let shape = &shapes[0];
    let row = original.pop().unwrap();
    let mut old: Value = serde_json::from_slice(&row.body).unwrap();
    old.as_object_mut().unwrap().remove("state").unwrap();
    // An older in-process adapter can omit state. HTTP success cannot.
    assert!(parse_schema(shape, &old).is_ok());
    assert!(!valid_success(&AgentResponse::json(200, &old), shape));
    let early: Value = serde_json::from_slice(&retired().body).unwrap();
    assert!(parse_schema(&Retired::schema(), &early).is_ok());
    assert!(parse_schema(&Refused::schema(), &early).is_err());
    let wrong = accepted(RUN, REQUEST, &projection()).unwrap();
    assert!(!valid_success(&wrong, shape));
    let mut state = projection();
    std::sync::Arc::make_mut(&mut state.state)["runId"] = json!("other");
    assert!(!valid_success(&accepted(REQUEST, RUN, &state).unwrap(), shape));
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "runs.input", &[success, failures], 43,
    );
}
