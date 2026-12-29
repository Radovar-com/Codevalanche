use super::{contract, find_receipt, parse_body, wire};
use crate::http::{response::AgentResponse, runs::probe_plain};
use codevalanche_projects::studio::history::parse_schema;
use serde_json::{json, Value};

fn history() -> Value {
    serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/admission-receipt-node.json"
    ))).unwrap()
}

fn decoded(response: &AgentResponse) -> Value {
    serde_json::from_slice(&response.body).unwrap()
}

fn samples() -> Vec<AgentResponse> {
    // The local HTTP emitter gets the same flat facts as NativeRuntime::send_receipt.
    let delivered = json!({
        "admissionKey":"sent","runId":"run_2","workspaceId":"w2","workspaceRoot":"/canonical",
        "conversationId":"derived","incidentId":"inc_2","received":true,"toolCallId":"external_run_2",
        "scheduledSeq":2,"claimSeq":3,"deliveredSeq":4,"stopRequestedSeq":5,"stopConfirmedSeq":6,"terminalSeq":6
    });
    let pending = json!({
        "admissionKey":"waiting","runId":"run_3","workspaceId":"w3","workspaceRoot":"/w3",
        "conversationId":"chat","received":false,"toolCallId":"external_run_3",
        "scheduledSeq":null,"claimSeq":null,"deliveredSeq":null,"stopRequestedSeq":null,
        "stopConfirmedSeq":null,"terminalSeq":null
    });
    vec![
        wire::lookup("missing", "/old", None, None, None, None),
        wire::lookup("legacy", "/old", Some("c1"), Some("run_1"), None, None),
        wire::lookup("sent", "/alias", None, Some("run_2"), Some("inc_2"), Some(&delivered)),
        wire::lookup("waiting", "/w3", Some("chat"), Some("run_3"), None, Some(&pending)),
        wire::invalid(parse_body(&Value::Null).unwrap_err()),
        wire::invalid(parse_body(&json!({})).unwrap_err()),
        wire::failure(403, "workspace_root_not_authorized"),
        wire::failure(403, "codevalanche_agent_run_caller_required"),
        wire::failure(500, "read failed"),
    ]
}

fn matches(response: &AgentResponse, schema: &Value, expected: &(u16, Value)) -> bool {
    if response.status != expected.0 ||
        response.headers.get("cache-control").map(String::as_str) != Some("no-store, max-age=0") ||
        response.headers.get("content-type").map(String::as_str) != Some("application/json") {
        return false;
    }
    let body = decoded(response);
    // Comparing the complete expected object also catches a missing optional
    // fact, a different value of the correct type or a silently dropped key.
    parse_schema(schema, &body).is_ok_and(|validated| validated == body) && body == expected.1
}

pub(super) fn verify_emission() {
    let exported = (contract::operation_contract().export)();
    let schema = &exported["response"];
    let old = history();
    let cases = [
        (200, json!({"ok":true,"admissionKey":"missing","workspaceRoot":"/old",
            "conversationId":null,"status":"not_found","runId":null})),
        (200, json!({"ok":true,"admissionKey":"legacy","workspaceRoot":"/old",
            "conversationId":"c1","status":"accepted","runId":"run_1"})),
        (200, json!({"ok":true,"admissionKey":"sent","workspaceRoot":"/canonical",
            "conversationId":"derived","status":"accepted","runId":"run_2","incidentId":"inc_2",
            "workspaceId":"w2","received":true,"stopRequestedSeq":5,"stopConfirmedSeq":6,
            "toolCallId":"external_run_2","scheduledSeq":2,"claimSeq":3,"deliveredSeq":4,"terminalSeq":6})),
        (200, json!({"ok":true,"admissionKey":"waiting","workspaceRoot":"/w3",
            "conversationId":"chat","status":"pending","runId":"run_3","workspaceId":"w3",
            "received":false,"stopRequestedSeq":null,"stopConfirmedSeq":null,
            "toolCallId":"external_run_3","scheduledSeq":null,"claimSeq":null,"deliveredSeq":null,"terminalSeq":null})),
        (400, old["refusals"][0]["response"].clone()),
        (400, old["refusals"][3]["response"].clone()),
        (403, json!({"ok":false,"error":"workspace_root_not_authorized"})),
        (403, json!({"ok":false,"error":"codevalanche_agent_run_caller_required"})),
        (500, json!({"ok":false,"error":"read failed"})),
    ];
    let (baseline, shapes, members) = probe_plain(samples, None);
    assert_eq!(baseline.len(), cases.len());
    assert_eq!(members.len(), 67);
    for (i, response) in baseline.iter().enumerate() {
        assert!(matches(response, &shapes[i], &cases[i]), "admission {i}");
        if response.status == 200 {
            let body = decoded(response);
            assert_eq!(parse_schema(schema, &body).unwrap(), body);
            assert_eq!(shapes[i]["properties"], schema["properties"]);
            assert_eq!(shapes[i]["required"], schema["required"]);
            assert_eq!(body["ok"], true);
        }
    }

    let mut count = 0;
    let mut check = |target: usize, fault| {
        let (actual, declarations, _) = probe_plain(samples, Some(fault));
        assert_eq!(shapes, declarations);
        assert_eq!(actual.len(), baseline.len());
        for (i, reply) in actual.iter().enumerate() {
            if i == target {
                assert!(reply.status != baseline[i].status || reply.body != baseline[i].body,
                    "inactive admission mutation {fault:?}");
                assert!(!matches(reply, &shapes[i], &cases[i]), "surviving admission mutation {fault:?}");
            } else {
                assert_eq!(reply.status, baseline[i].status);
                assert_eq!(reply.body, baseline[i].body);
            }
        }
        count += 1;
    };
    for (member, &(index, _)) in members.iter().enumerate() {
        for mode in 0..3 {
            check(index, (member, mode));
        }
    }
    for i in 0..cases.len() {
        check(i, (i, 3));
    }
    assert_eq!(count, 210);
}

#[test]
fn admission_receipt_writer_matches_the_export() {
    verify_emission();
}

#[test]
fn retained_requests_and_lookups_keep_their_original_answers() {
    let old = history();
    for case in old["refusals"].as_array().unwrap() {
        match parse_body(&case["body"]) {
            Ok((key, root, chat)) => {
                assert_eq!(case["ok"], true);
                assert_eq!(json!({"admissionKey":key,"workspaceRoot":root,"conversationId":chat}), case["data"]);
            }
            Err(issues) => {
                let response = wire::invalid(issues);
                assert_eq!(case["status"], response.status);
                assert_eq!(case["response"], decoded(&response));
                assert_eq!(case["headers"], json!(response.headers));
            }
        }
    }
    for query in old["queries"].as_array().unwrap() {
        let starts = old["events"].as_array().unwrap().iter().map(|event| (event["runId"].as_str().unwrap(), event));
        let key = query["admissionKey"].as_str().unwrap();
        let chat = query["conversationId"].as_str();
        let run = find_receipt(starts, key, "workspace_fixture", "/fixture", chat, "fixture-user");
        let response = wire::lookup(key, "/fixture", chat, run.as_deref(), None, None);
        let status = if query["runId"].is_null() { "not_found" } else { "accepted" };
        assert_eq!(response.status, 200);
        assert_eq!(decoded(&response), json!({"ok":true,"admissionKey":key,"workspaceRoot":"/fixture",
            "conversationId":chat,"status":status,"runId":query["runId"]}));
    }
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "admissions.receipt", &[samples], 210,
    );
}
