//! Request checks and the Studio policy for one queued message.
//! The existing QueuedSteerOutcome::route_body remains the response owner.
use super::QUEUED_STEER_PATH;
use crate::http::runs::{action_routes::WORKSPACE_NOT_AUTHORIZED, edge::INVALID_REQUEST_BODY, restart_intent::trimmed_strings};
use serde_json::{json, Value};

pub(super) const METHOD: &str = "POST";
const STEER: &str = "steer";
const RESEND: &str = "resend";
pub(super) const NOT_FOUND: &str = "run_not_found";
pub(super) const SCOPE_MISMATCH: &str = "queued_steer_scope_mismatch";
const RECONCILE: &str = "reconcile";
const DISCARD: &str = "discard";
const IDENTITY_REQUIRED: &str = "queued_steer_identity_required";
const UNKNOWN_ACTION: &str = "queued_steer_action_unknown";
const ID_SCALARS: usize = 512;
const ACTION_SCALARS: usize = 64;
const TOKEN_BYTES: usize = 200;
const ROW_PREFIX: &str = "pqr_";
const FIELDS: &[(&str, usize)] = &[
    ("workspaceId", ID_SCALARS),
    ("conversationId", ID_SCALARS),
    ("rowId", ID_SCALARS),
    ("promptId", ID_SCALARS),
    ("runId", ID_SCALARS),
    ("deliveryId", ID_SCALARS),
    ("action", ACTION_SCALARS),
];

fn identifier(s: &str) -> bool {
    (1..=TOKEN_BYTES).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

fn row_id(s: &str) -> bool {
    s.strip_prefix(ROW_PREFIX)
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
}

pub(super) fn parse_input(body: &Value) -> Result<Value, Value> {
    let mut parsed = Value::Object(trimmed_strings(body, FIELDS, IDENTITY_REQUIRED)?);
    if parsed["action"].as_str().unwrap_or("").is_empty() {
        parsed["action"] = json!(STEER);
    }
    let read = |key: &str| parsed[key].as_str().unwrap_or("");
    let action = read("action");
    if !matches!(action, STEER | RECONCILE | RESEND | DISCARD) {
        return Err(json!({"ok":false,"error":UNKNOWN_ACTION}));
    }
    if read("workspaceId").is_empty()
        || read("conversationId").is_empty()
        || !row_id(read("rowId"))
        || (needs_run(action) && !identifier(read("runId")))
        || (action == STEER && (!identifier(read("promptId")) || !identifier(read("deliveryId"))))
    {
        return Err(json!({"ok":false,"error":IDENTITY_REQUIRED}));
    }
    Ok(parsed)
}

pub(super) fn needs_run(action: &str) -> bool {
    matches!(action, STEER | RESEND)
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": METHOD,
        "path": QUEUED_STEER_PATH,
        "action": "agent.run",
        "request": {
            "type": "object",
            "properties": {
                "workspaceId": {"type": "string", "maxLength": ID_SCALARS},
                "conversationId": {"type": "string", "maxLength": ID_SCALARS},
                "rowId": {"type": "string", "maxLength": ID_SCALARS},
                "promptId": {"type": "string", "maxLength": ID_SCALARS},
                "runId": {"type": "string", "maxLength": ID_SCALARS},
                "deliveryId": {"type": "string", "maxLength": ID_SCALARS},
                "action": {"enum": [STEER, RECONCILE, RESEND, DISCARD]}
            },
            "additionalProperties": {}
        },
        "studio": {"required": ["action", "workspaceId", "conversationId", "rowId", "runId"]},
        "policy": {
            "response": {
                "status": 200,
                "fields": ["ok", "status", "reason", "messageId", "createdAt", "body", "snapshot"],
                "nullableText": ["reason", "messageId", "createdAt", "body"]
            },
            "errors": [IDENTITY_REQUIRED, UNKNOWN_ACTION, NOT_FOUND, WORKSPACE_NOT_AUTHORIZED, SCOPE_MISMATCH, INVALID_REQUEST_BODY],
            "limits": {
                "identity": {"value": ID_SCALARS, "unit": "unicodeScalars"},
                "action": {"value": ACTION_SCALARS, "unit": "unicodeScalars"},
                "token": {"value": TOKEN_BYTES, "unit": "bytes"}
            },
            "values": {
                "rowPrefix": ROW_PREFIX,
                "defaultAction": STEER,
                "requiresRun": [STEER, RESEND],
                "statuses": ["delivered", "refused", "uncertain", "needs_decision", "discarded"],
                "success": ["delivered", "discarded"]
            },
            "deadlines": {
                "engine": {"value": null, "unit": "ms"},
                "clientAttempt": {"value": 35000, "unit": "ms"},
                "reconcileCooldown": {"value": 10000, "unit": "ms"},
                "staleReservation": {"value": 60000, "unit": "ms"}
            }
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_queued_steer() {
    use crate::runtime::queued_steer::QueuedSteerOutcome;
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    let policy = op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["runs.queuedSteer"]);
    for &(key, limit) in FIELDS {
        if key != "action" {
            assert_eq!(op["request"]["properties"][key]["maxLength"], limit);
        }
    }
    let values = &policy["values"];
    for action in op["request"]["properties"]["action"]["enum"].as_array().unwrap() {
        assert_eq!(needs_run(action.as_str().unwrap()), values["requiresRun"].as_array().unwrap().contains(action));
        let body = json!({"workspaceId":"w","conversationId":"c","rowId":"pqr_a","action":action});
        assert_eq!(parse_input(&body).is_err(), needs_run(action.as_str().unwrap()));
    }
    let mut body = json!({"workspaceId":"w","conversationId":"c","rowId":"pqr_a","runId":"r","promptId":"p","deliveryId":"d"});
    assert_eq!(parse_input(&body).unwrap()["action"], STEER);
    let corpus = include_str!("../../../../../../../../tests/contracts/queued-steer-actions.json");
    let cases: Vec<(Value, String)> = serde_json::from_str(corpus).unwrap();
    for (fields, expected) in cases {
        let mut sample = body.clone();
        sample.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        let observed = match parse_input(&sample) {
            Ok(parsed) => parsed["action"].clone(),
            Err(refusal) => refusal["error"].clone(),
        };
        assert_eq!(observed, json!(expected), "{sample}");
    }
    body["workspaceId"] = json!("😀".repeat(ID_SCALARS));
    assert!(parse_input(&body).is_ok());
    body["runId"] = json!("a".repeat(TOKEN_BYTES + 1));
    assert_eq!(parse_input(&body).unwrap_err()["error"], IDENTITY_REQUIRED);
    body["action"] = json!("future");
    assert_eq!(parse_input(&body).unwrap_err()["error"], UNKNOWN_ACTION);
    for status in values["statuses"].as_array().unwrap() {
        let reply = QueuedSteerOutcome {
            status: status.as_str().unwrap().into(), reason: None, snapshot: Value::Null,
            message_id: None, created_at: None, body: None,
        }.route_body();
        let fields = policy["response"]["fields"].as_array().unwrap();
        assert_eq!(reply.as_object().unwrap().len(), fields.len());
        assert!(fields.iter().all(|key| reply.get(key.as_str().unwrap()).is_some()));
        assert!(policy["response"]["nullableText"].as_array().unwrap().iter().all(|key| {
            reply.get(key.as_str().unwrap()).is_some_and(Value::is_null)
        }));
        assert_eq!(&reply["status"], status);
        assert_eq!(reply["ok"], values["success"].as_array().unwrap().contains(status));
    }
}
