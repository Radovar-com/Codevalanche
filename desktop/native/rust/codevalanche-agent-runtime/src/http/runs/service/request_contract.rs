//! Generic POST to a run. The retained operation has no Studio sender.
use super::super::{edge::INVALID_REQUEST_BODY, query::READ_ID_MAX_SCALARS};
use super::RUN_PATH;
use crate::projection::truthy;
use serde_json::{json, Value};

pub(super) const SCHEMA: &str = "RunRequestBodySchema";
pub(super) const GET_STATE: &str = "get_state";
const ID_MAX: usize = 512;
const TIMESTAMP_MAX: usize = 128;
const MISSING_ID: &str = "missing_request_id";
const MISSING_TIMESTAMP: &str = "missing_timestamp";
const MISSING_ACTION: &str = "missing_action";

pub(super) fn missing_fields(body: &Value) -> Vec<&'static str> {
    let mut errors = vec![];
    if !truthy(&body["id"]) {
        errors.push(MISSING_ID);
    }
    if !truthy(&body["timestamp"]) {
        errors.push(MISSING_TIMESTAMP);
    }
    if !truthy(&body["payload"]["action"]) {
        errors.push(MISSING_ACTION);
    }
    errors
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "POST",
        "path": RUN_PATH,
        "action": "agent.run",
        "nativeSchema": SCHEMA,
        "request": {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "properties": {
                "id": {"anyOf": [{"type": "string", "maxLength": ID_MAX}, {"type": "null"}]},
                "timestamp": {"anyOf": [{"type": "string", "maxLength": TIMESTAMP_MAX}, {"type": "null"}]},
                "payload": {"type": "object", "propertyNames": {"type": "string"}, "additionalProperties": {}}
            },
            "additionalProperties": {}
        },
        "policy": {
            "response": {
                "status": 200, "stateAction": "runs.read",
                "success": ["requestId", "ok", "runId", "state"],
                "refusal": ["ok", "runId", "error"], "optional": ["requestId"]
            },
            "errors": [INVALID_REQUEST_BODY, MISSING_ID, MISSING_TIMESTAMP, MISSING_ACTION],
            "stateAction": GET_STATE,
            "limits": {
                "runId": {"value": READ_ID_MAX_SCALARS, "unit": "unicodeScalars"},
                "id": {"value": ID_MAX, "unit": "unicodeScalars"},
                "timestamp": {"value": TIMESTAMP_MAX, "unit": "unicodeScalars"}
            },
            "deadlines": {"engine": {"value": null, "unit": "ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_request() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["runs.request"]);
    assert_eq!(op["request"], schemas[SCHEMA]);
    let body = |id, time| json!({"id":"😀".repeat(id),"timestamp":"x".repeat(time),"payload":{"action":GET_STATE}});
    let parse = |value: &Value| super::super::edge::schema(SCHEMA, value, INVALID_REQUEST_BODY, None, &[]);
    let accepted = parse(&body(ID_MAX, TIMESTAMP_MAX));
    assert_eq!(accepted["ok"], true);
    assert!(missing_fields(&accepted["body"]).is_empty());
    assert_eq!(parse(&body(ID_MAX + 1, TIMESTAMP_MAX))["ok"], false);
    assert_eq!(parse(&body(ID_MAX, TIMESTAMP_MAX + 1))["ok"], false);
    assert_eq!(missing_fields(&json!({})), vec![MISSING_ID, MISSING_TIMESTAMP, MISSING_ACTION]);
}
