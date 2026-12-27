use super::{
    contract, edge, reply, start_failure, BINDING_MISMATCH, BUSY, LINEAGE_SCOPE, PROMPT_NOT_PERSISTED,
    QUEUE_CLAIM_ACTIVE,
};
use crate::{
    http::{
        response::AgentResponse,
        runs::{action_reply::mutations::verify_message, probe_plain, service},
    },
    kernel::WireProjection,
    workspace::BodyState,
    AgentError,
};
use codevalanche_projects::studio::history::parse_schema;
use serde_json::{json, Value};

fn proof() -> Value {
    json!({
        "admissionKey":"adm", "incidentId":"inc", "workspaceId":"ws", "workspaceRoot":"/work",
        "conversationId":"conv", "runId":"run", "received":true, "toolCallId":"tool",
        "scheduledSeq":1, "claimSeq":2, "deliveredSeq":3, "terminalSeq":null,
        "stopRequestedSeq":4, "stopConfirmedSeq":null
    })
}

fn failure(status: u16, details: Value) -> AgentResponse {
    let mut error = AgentError::new(status, "outer_code", "outer message");
    error.details = Some(details);
    start_failure(error)
}

fn decode(row: &AgentResponse) -> Value {
    serde_json::from_slice(&row.body).unwrap()
}

fn check(row: &AgentResponse, status: u16, body: Value, cache: bool) {
    let expected = service::reply(status, body.clone(), cache);
    assert_eq!(row.status, status);
    assert_eq!(row.headers, expected.headers);
    assert_eq!(decode(row), body);
}

fn bad_schema() -> Value {
    edge::schema(contract::SCHEMA, &json!({"id":17}), edge::INVALID_REQUEST_BODY, None, &[])
}

fn delivery_error() -> Value {
    json!({"ok":false,"requestId":"req","runId":"run","incidentId":"inc","error":"inner","receipt":proof()})
}

fn refusals() -> Vec<AgentResponse> {
    vec![
        reply::invalid(&edge::object(&BodyState::Json(json!(false)), false), false),
        reply::invalid(&edge::object(&BodyState::Malformed, false), false),
        reply::invalid(&bad_schema(), true),
        reply::error(403, "codevalanche_agent_run_workspace_root_required"),
        reply::error(400, "send_command_invalid"),
        reply::error(409, LINEAGE_SCOPE),
        failure(403, json!({"receipt":{"received":false}})),
        reply::send_error(503, "send", "req"),
        reply::not_persisted("run"),
        reply::not_persisted_after_reap("run"),
        reply::blocked("req", BINDING_MISMATCH),
        reply::busy("req", None),
        reply::busy("req", Some("holder")),
        reply::refused(409, "req", None, "recovery_attempt_cancelled"),
        reply::refused(200, "req", None, "refused"),
        reply::refused(200, "req", None, "start_request_conflict"),
        reply::refused(409, "req", Some("prior"), "start_request_conflict"),
        failure(502, delivery_error()),
    ]
}

#[test]
fn start_refusals_keep_status_identity_and_cache() {
    let rows = refusals();
    check(&rows[0], 400, json!({"ok":false,"error":"Invalid request body"}), false);
    check(&rows[1], 400, edge::object(&BodyState::Absent, false)["body"].clone(), false);
    check(&rows[2], 400, bad_schema()["body"].clone(), true);
    for (row, status, error) in [
        (3, 403, "codevalanche_agent_run_workspace_root_required"),
        (4, 400, "send_command_invalid"),
        (5, 409, LINEAGE_SCOPE),
        (6, 500, "outer message"),
    ] {
        check(&rows[row], status, json!({"ok":false,"error":error}), true);
    }
    check(&rows[7], 503, json!({"ok":false,"error":"send","requestId":"req"}), true);
    for row in &rows[8..10] {
        check(row, 500, json!({"ok":false,"runId":"run","error":PROMPT_NOT_PERSISTED}), true);
    }
    check(&rows[10], 409, json!({"requestId":"req","ok":false,"error":BINDING_MISMATCH}), true);
    let mut busy = json!({"requestId":"req","ok":false,"error":QUEUE_CLAIM_ACTIVE,"reason":BUSY});
    check(&rows[11], 409, busy.clone(), true);
    busy["holdingRunId"] = json!("holder");
    check(&rows[12], 409, busy, true);
    for (row, status, run, error) in [
        (13, 409, None, "recovery_attempt_cancelled"),
        (14, 200, None, "refused"),
        (15, 200, None, "start_request_conflict"),
        (16, 409, Some("prior"), "start_request_conflict"),
    ] {
        check(&rows[row], status, json!({"requestId":"req","ok":false,"runId":run,"error":error}), true);
    }
    check(&rows[17], 502, delivery_error(), true);
    assert_eq!(verify_message("runs.start", refusals, 79), 255);
}

fn state() -> WireProjection {
    let mut state = WireProjection::empty();
    std::sync::Arc::make_mut(&mut state.state)["runId"] = json!("run");
    state
}

fn cases() -> [Value; 4] {
    [
        json!({}),
        json!({"incidentId":"inc"}),
        json!({"incidentId":"inc","stateSeq":17,"receipt":proof()}),
        json!({"incidentId":"inc","receipt":proof()}),
    ]
}

fn successes() -> Vec<AgentResponse> {
    let state = state();
    cases().iter().map(|facts| reply::accepted("req", "run", facts, &state).unwrap()).collect()
}

fn expected(facts: Value) -> AgentResponse {
    let mut body = json!({"requestId":"req","ok":true,"runId":"run"});
    body.as_object_mut().unwrap().extend(facts.as_object().unwrap().clone());
    service::encoded(200, body, Some(&state()), &[], true).unwrap()
}

#[test]
fn start_projected_replies_mutate_the_writer_and_keep_the_export() {
    let response = (contract::operation_contract().export)()["response"].clone();
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    assert_eq!(response.to_string(), wire["operations"]["runs.start"]["response"].to_string());
    let fields = &response["properties"];
    assert!(parse_schema(&fields["stateSeq"], &json!(0)).is_err());
    let mut invalid = proof();
    invalid["claimSeq"] = json!(0);
    assert!(parse_schema(&fields["receipt"], &invalid).is_err());
    let (baseline, shapes, keys) = probe_plain(successes, None);
    assert_eq!(keys.len(), 46);
    let fixtures = cases();
    assert_eq!(baseline.len(), fixtures.len());
    for (i, facts) in fixtures.into_iter().enumerate() {
        let expected = expected(facts);
        let mut body = decode(&baseline[i]);
        assert_eq!(baseline[i].headers, expected.headers);
        assert_eq!(baseline[i].status, 200);
        assert_eq!(body, decode(&expected));
        assert_eq!(body["state"]["runId"], "run");
        body.as_object_mut().unwrap().remove("state");
        assert_eq!(parse_schema(&shapes[i], &body).unwrap(), body);
        for key in ["receipt", "incidentId", "stateSeq"] {
            if let Some(value) = body.get(key) {
                assert_eq!(parse_schema(&response["properties"][key], value).unwrap(), *value);
            }
        }
    }

    // The projected state is appended outside SerializeMap. Compare against
    // the complete, independent envelope, including supplied optional fields.
    let mut count = 0;
    for mode in 0..=3 {
        let n = if mode == 3 { baseline.len() } else { keys.len() };
        for index in 0..n {
            let (mutated, declarations, _) = probe_plain(successes, Some((index, mode)));
            assert_eq!(declarations, shapes);
            let target = if mode == 3 { index } else { keys[index].0 };
            for (i, (row, original)) in mutated.iter().zip(&baseline).enumerate() {
                assert_eq!(row.headers, original.headers);
                if i != target {
                    assert_eq!((row.status, &row.body), (original.status, &original.body));
                } else if mode == 3 {
                    assert_ne!(row.status, 200);
                    assert_eq!(row.body, original.body);
                } else {
                    assert_eq!(row.status, 200);
                    let mut body = decode(row);
                    assert_ne!(body, decode(original), "inactive {index}/{mode}");
                    body.as_object_mut().unwrap().remove("state");
                    let parsed = parse_schema(&shapes[i], &body);
                    let key = keys[index].1;
                    let optional_missing =
                        mode != 2 && body.get(key).is_none() && ["receipt", "incidentId", "stateSeq"].contains(&key);
                    assert!(parsed.is_err() || optional_missing, "survived {index}/{mode}");
                }
            }
            count += 1;
        }
    }
    assert_eq!(count, 142);
    assert_eq!((contract::operation_contract().export)()["response"], response);
}

#[test]
fn start_preserves_earlier_receipts_without_inventing_delivery() {
    let mut earlier = proof();
    earlier.as_object_mut().unwrap().remove("incidentId");
    for facts in [json!({"receipt":earlier}), json!({"incidentId":null,"receipt":earlier})] {
        let row = reply::accepted("req", "run", &facts, &state()).unwrap();
        assert_eq!(decode(&row), decode(&expected(facts)));
    }

    let mut partial = delivery_error();
    partial["incidentId"] = Value::Null;
    partial["receipt"] = json!({"received":true,"runId":"run"});
    let extended = json!({"ok":true,"receipt":{"received":true},"code":"original","error":"inner"});
    let mut extra = delivery_error();
    extra["receipt"]["extra"] = json!(true);
    for details in [partial, extended, extra] {
        check(&failure(409, details.clone()), 409, details, true);
    }
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "runs.start", &[successes, refusals], 397,
    );
}
