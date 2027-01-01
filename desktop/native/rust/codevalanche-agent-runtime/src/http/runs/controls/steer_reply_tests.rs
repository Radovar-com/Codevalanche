use super::*;
use codevalanche_agent_control::steer::{body_hash, intent_key, validate_receipt};
use codevalanche_projects::studio::history::parse_schema;

const RUN: &str = "run_1";
const INTENT: &str = "intent_1";
const WORDS: &str = "Keep this line";
const MESSAGE_ID: &str = "desktop-run-steer:run_1:intent_1";
const CREATED: &str = "2026-01-01T00:00:00.000Z";
const ACCEPTED: &str = "2026-01-01T00:00:01.000Z";
const NOW: &str = "2026-01-01T00:00:02.000Z";

fn evidence(phase: &str) -> Value {
    let scope = json!({
        "tenantId":"tenant_1","userId":"user_1","workspaceId":"workspace_1",
        "conversationId":"conversation_1","runId":RUN,"intentId":INTENT
    });
    let receipt = json!({
        "format":"codevalanche.steer_receipt.v1","scope":scope,"key":intent_key(&scope),
        "bodySha256":body_hash(WORDS),"message":WORDS,"materials":[],
        "attemptId":"00000000-0000-4000-8000-000000000001","phase":phase,"createdAt":CREATED,
        "native":(phase == "accepted").then(|| json!({"harnessId":"codex","acceptedAt":ACCEPTED})),
        "refusal":(phase == "refused").then_some("run_not_live"),"projection":"pending"
    });
    validate_receipt(&receipt, &scope, WORDS).expect("synthetic durable receipt");
    receipt
}

fn early(body: Value) -> AgentResponse {
    respond(RUN, NOW, &body, |_| panic!("unexpected delivery"), untouched).unwrap()
}

fn projected(action: &str, outcome: Value) -> AgentResponse {
    let body = json!({"action":action,"message":WORDS,"messageId":" intent_1 ","materials":[]});
    respond(RUN, NOW, &body, |input| {
        assert_eq!(input, &json!({"action":action,"message":WORDS,"messageId":INTENT}));
        Ok(outcome)
    }, untouched).unwrap()
}

fn untouched(_: &str, _: UnreadAction) -> Result<(), String> {
    panic!("a delivery asks nothing about a message already sent")
}

fn unread(action: &str, expected: UnreadAction, answer: Result<(), String>) -> AgentResponse {
    let body = json!({"action":action,"message":WORDS,"messageId":" intent_1 ","materials":[]});
    respond(RUN, NOW, &body, |_| panic!("sent a second time"), |message_id, action| {
        assert_eq!((message_id, action), (INTENT, expected));
        answer
    }).unwrap()
}

fn emission_samples() -> Vec<AgentResponse> {
    vec![
        early(json!({"message":" ","messageId":"invalid!"})),
        early(json!({"message":WORDS,"messageId":"invalid!"})),
        early(json!({"message":WORDS,"messageId":INTENT,"attachmentIds":["a"],"mode":"now"})),
        early(json!({"message":WORDS,"messageId":INTENT,"mode":"now"})),
        projected("deliver", json!({"status":"accepted","receipt":evidence("accepted")})),
        projected("reconcile", json!({
            "status":"refused","reason":"run_not_live","receipt":evidence("refused")
        })),
        projected("deliver", json!({
            "status":"refused","reason":"steer_message_identity_conflict","receipt":null
        })),
        projected("deliver", json!({
            "status":"unknown","reason":"delivery_indeterminate","receipt":evidence("dispatching")
        })),
        projected("reconcile", json!({
            "status":"unknown","reason":"steer_receipt_unverified","receipt":null
        })),
        unread("send_now", UnreadAction::SendNow, Ok(())),
        unread("take_back", UnreadAction::TakeBack, Err("message_not_waiting".into())),
    ]
}

fn check(response: &AgentResponse, status: u16, expected: Value) {
    assert_eq!(response.status, status);
    assert_eq!(response.headers.len(), 1);
    assert_eq!(response.headers["content-type"], "application/json");
    let body: Value = serde_json::from_slice(&response.body).unwrap();
    assert_eq!(body, expected);
    assert!(body.get("state").is_none());
    assert!(body.get("requestId").is_none());
    parse_schema(&response_schema(), &body).expect("existing client projection");
}

fn verify_cases() {
    let rows = emission_samples();
    assert_eq!(rows.len(), 11);
    check(&rows[9], 200, json!({"ok":true,"runId":RUN}));
    for (i, status, error) in [
        (0, 400, "steer_message_required"),
        (1, 400, "steer_message_identity_required"),
        (2, 409, "steer_attachments_unsupported"),
        (3, 409, "steer_now_unsupported"),
        (10, 409, "message_not_waiting"),
    ] {
        check(&rows[i], status, json!({"ok":false,"runId":RUN,"error":error}));
    }
    check(&rows[4], 200, json!({
        "ok":true,"runId":RUN,"messageId":MESSAGE_ID,"createdAt":ACCEPTED,
        "receipt":evidence("accepted")
    }));
    for (i, status, error, phase) in [
        (5, 409, "steer_run_not_live", Some("refused")),
        (6, 409, "steer_message_identity_conflict", None),
        (7, 503, "steer_delivery_indeterminate", Some("dispatching")),
        (8, 503, "steer_delivery_indeterminate", None),
    ] {
        let mut expected = json!({
            "ok":false,"runId":RUN,"error":error,"messageId":MESSAGE_ID,"createdAt":NOW
        });
        if let Some(phase) = phase {
            expected["receipt"] = evidence(phase);
        }
        check(&rows[i], status, expected);
    }
}

pub(super) fn verify() {
    verify_cases();
    // 5 x 3 early fields, 2 for a message sent on, 5 accepted, 2 x 6 with and 2 x 5 without a receipt.
    let mutations = crate::http::runs::action_reply::mutations::verify_message(
        "runs.steer", emission_samples, 44,
    );
    assert_eq!(mutations, 143);
}

#[test]
fn steer_writer_rejects_live_mutations() {
    verify();
}

#[test]
fn steer_preserves_fallbacks_and_propagates_owner_errors() {
    check(&early(json!({"message":WORDS,"messageId":INTENT,"materials":[{}]})), 400,
        json!({"ok":false,"runId":RUN,"error":"steer_materials_unsupported"}));
    let files = json!([{"type":"attachment","batchId":"batch","id":"picture"}]);
    let body = json!({"action":"deliver","message":WORDS,"messageId":INTENT,"materials":files});
    respond(RUN, NOW, &body, |input| {
        assert_eq!(input["materials"], files, "the files go with their words");
        Ok(json!({"status":"accepted","receipt":evidence("accepted")}))
    }, untouched).unwrap();
    check(&projected("deliver", json!({"status":"accepted","receipt":{"native":{}}})), 200,
        json!({"ok":true,"runId":RUN,"messageId":MESSAGE_ID,"createdAt":NOW,"receipt":{"native":{}}}));
    check(&projected("deliver", json!({"status":"accepted","receipt":null})), 503,
        json!({"ok":false,"runId":RUN,"error":"steer_delivery_indeterminate",
            "messageId":MESSAGE_ID,"createdAt":NOW}));
    let body = json!({"action":"deliver","message":"  untrimmed  ","messageId":"x".repeat(200)});
    let result = respond(RUN, NOW, &body, |input| {
        assert_eq!(input, &body);
        Err(crate::AgentError::new(409, "synthetic", "owner error"))
    }, untouched);
    let error = result.err().expect("owner error");
    assert_eq!(error.code, "synthetic");
    assert_eq!(error.status, 409);
}

#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "runs.steer", &[emission_samples], 143,
    );
}
