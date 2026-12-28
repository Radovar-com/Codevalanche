//! Preserve the legacy message shape and its key order for older clients.
use super::action_contract::{ActionContract, ACTION_SUCCESS_STATUS};
use serde_json::{json, Value};

impl From<ActionContract> for Value {
    fn from(contract: ActionContract) -> Self {
        let route = contract.route;
        let policy = contract.policy;
        let mut wire = json!({
            "method":route.method, "path":route.path, "action":route.action,
        });
        if let Some(schema) = contract.native_schema {
            wire["nativeSchema"] = json!(schema);
        }
        wire["request"] = contract.wire_request;
        wire["studio"] = json!({"required":contract.required});
        wire["response"] = contract.wire_response;
        if let Some(browser) = contract.browser {
            wire["browser"] = browser;
        }
        wire["policy"] = json!({
            "successStatus":ACTION_SUCCESS_STATUS,
            "schemas":{"request":policy.request, "response":policy.response},
            "errors":policy.errors,
            "limits":policy.limits,
            "deadlines":policy.deadlines,
            "values":policy.values
        });
        wire
    }
}
