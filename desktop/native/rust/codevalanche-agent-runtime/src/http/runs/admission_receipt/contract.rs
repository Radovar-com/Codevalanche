//! A caller can look up an accepted start without sending it again.
use super::{wire::response_schema, RECEIPT_PATH};
use serde_json::{json, Value};

pub(super) const KEY_PATTERN: &str = "^[A-Za-z0-9_-]{1,128}$";
pub(super) const WORKSPACE_PATTERN: &str = "^[A-Za-z0-9_.-]{1,128}$";
pub(super) const CONVERSATION_PATTERN: &str = "^[A-Za-z0-9:_./-]{1,256}$";
pub(super) const ROOT_SCALARS: usize = 1024;
pub(super) const INVALID_SCOPE: &str = "admission_scope_invalid";

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "POST",
        "path": RECEIPT_PATH,
        "action": "agent.run",
        "request": {
            "type": "object",
            "properties": {
                "admissionKey": {"type": "string", "pattern": KEY_PATTERN},
                "workspaceRoot": {"type": "string", "maxLength": ROOT_SCALARS, "pattern": "\\S"},
                "workspaceId": {"anyOf": [{"type": "string", "pattern": WORKSPACE_PATTERN}, {"type": "null"}]},
                "conversationId": {"anyOf": [{"type": "string", "pattern": CONVERSATION_PATTERN}, {"type": "null"}]}
            },
            "required": ["admissionKey", "workspaceRoot", "conversationId"]
        },
        "response": (response_schema()),
        "policy": {
            "errors": [INVALID_SCOPE],
            "values": {"successStatus":200},
            "limits": {"workspaceRoot": {"value": ROOT_SCALARS, "unit": "unicodeScalars"}},
            "deadlines": {
                "engine": {"value": null, "unit": "ms"},
                "clientAttempt": {"value": 10000, "unit": "ms"},
                "pendingStop": {"value": 2500, "unit": "ms"}
            }
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_receipt() {
    super::tests::verify_emission();
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["admissions.receipt"]);
    let mut body = json!({"admissionKey":"a","workspaceRoot":"😀".repeat(ROOT_SCALARS),"conversationId":"c"});
    assert!(super::parse_body(&body).is_ok());
    body["workspaceRoot"] = json!("x".repeat(ROOT_SCALARS + 1));
    assert_eq!(super::parse_body(&body).unwrap_err()[0]["code"], "too_big");
}
