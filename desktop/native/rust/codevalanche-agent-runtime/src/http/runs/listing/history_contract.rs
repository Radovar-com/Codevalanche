//! Transport and wait policy for the run history, independent of the running feed.
mod replies;
mod rows;
#[cfg(test)]
mod tests;

use super::RUNS_PATH;
pub(super) use replies::{failure, invalid_query, page};
use serde_json::{json, Value};

pub(super) const QUERY: &str = "RunHistoryQuerySchema";
pub(super) const INVALID_QUERY: &str = "run_history_query_invalid";
const ROOT_SCALARS: usize = 4096;
const CAPABILITY_SCALARS: usize = 512;

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET",
        "path": RUNS_PATH,
        "action": "agent.run",
        "nativeSchema": QUERY,
        "querySchema": {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "properties": {
                "workspaceRoot": {"type": "string", "maxLength": ROOT_SCALARS},
                "capabilityId": {"type": "string", "maxLength": CAPABILITY_SCALARS}
            },
            "additionalProperties": {}
        },
        "browser": {
            "params": {"workspaceRoot": "?workspaceRoot", "capabilityId": "?id"},
            "payload": null,
            "requiredPayload": [],
            "query": ["workspaceRoot", "capabilityId"],
            "kind": "http"
        },
        "policy": {
            "response": {
                "success": replies::success_schema(),
                "invalidQuery": replies::invalid_schema(),
                "failure": replies::failure_schema()
            },
            "errors": [INVALID_QUERY, "invalid_agent_run_history_response", "agent_run_history_unavailable"],
            "limits": {
                "workspaceRoot": {"value": ROOT_SCALARS, "unit": "unicodeScalars"},
                "capabilityId": {"value": CAPABILITY_SCALARS, "unit": "unicodeScalars"}
            },
            "deadlines": {"engine": {"value": null, "unit": "ms"}, "clientAttempt": {"value": 35000, "unit": "ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_history() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
    let mut op = (operation_contract().export)();
    let policy = op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["runs.list"]);
    assert_eq!(op["querySchema"], schemas[QUERY]);
    let parse =
        |root: &str| super::super::edge::schema(QUERY, &json!({"workspaceRoot": root}), INVALID_QUERY, None, &[]);
    assert_eq!(parse(&"x".repeat(ROOT_SCALARS))["ok"], true);
    assert_eq!(parse(&"x".repeat(ROOT_SCALARS + 1))["ok"], false);
    tests::verify(&policy["response"]);
}
