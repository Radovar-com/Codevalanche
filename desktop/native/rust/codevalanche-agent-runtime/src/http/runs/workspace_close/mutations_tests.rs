use super::*;
use codevalanche_projects::studio::history::parse_schema;

fn emission_samples() -> Vec<AgentResponse> {
    vec![
        closed(),
        invalid(),
        owner_error(AgentError::new(403, "lease_expired", "not the code")),
        owner_error(AgentError::new(503, "owner_unavailable", "not the code")),
    ]
}

#[test]
fn close_writes_only_the_declared_fields_and_keeps_status_and_headers() {
    use crate::http::runs::action_reply::mutations::verify_message;

    let cases = [
        (200, json!({"ok":true})),
        (400, json!({"ok":false,"error":"workspace_close_input_invalid"})),
        (403, json!({"ok":false,"error":"lease_expired"})),
        (503, json!({"ok":false,"error":"owner_unavailable"})),
    ];
    let replies = emission_samples();
    assert_eq!(replies.len(), cases.len());
    for (response, (status, wire)) in replies.iter().zip(cases) {
        let mut expected = AgentResponse::json(status, &wire);
        expected.headers.insert("cache-control".into(), "no-store".into());
        assert_eq!(response.status, expected.status);
        assert_eq!(response.headers, expected.headers);
        assert_eq!(response.body, expected.body);
    }
    // One success member and two in each refusal. Mutate each write three
    // ways and every status once, including a real 503 in the fixture.
    assert_eq!(verify_message("workspaces.close", emission_samples, 7), 25);
}

#[test]
fn close_export_keeps_historical_projection_separate_from_writer_guarantees() {
    let message = (operation_contract().export)();
    let wire = &message["response"];
    let legacy = json!({"ok":true,"extra":{"note":"older producer"}});
    assert_eq!(parse_schema(wire, &legacy).unwrap(), json!({"ok":true}));
    assert!(parse_schema(&Closed::schema(), &legacy).is_err());
    let short = json!({"ok":false});
    assert_eq!(parse_schema(wire, &short).unwrap(), short);
    assert!(parse_schema(&Refused::schema(), &short).is_err());
    for invalid in [json!({}), json!({"ok":1}), json!({"ok":false,"error":null})] {
        assert!(parse_schema(wire, &invalid).is_err(), "{invalid}");
    }
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "workspaces.close", &[emission_samples], 25,
    );
}
