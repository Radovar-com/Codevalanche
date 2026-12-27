//! The registry requires these sections even when test-only exports are disabled.
//! The export verifier separately checks the contents and units of each schema.
use super::action_routes::RunAction;
use serde_json::Value;

// Shared by the native response writers and the Studio projection.
pub(super) const ACTION_SUCCESS_STATUS: u16 = 200;

pub(super) struct ActionContract {
    pub(super) route: RunAction,
    pub(super) native_schema: Option<&'static str>,
    pub(super) wire_request: Value,
    pub(super) required: Value,
    pub(super) wire_response: Value,
    pub(super) browser: Option<Value>,
    pub(super) policy: ActionPolicy,
}

pub(super) struct ActionPolicy {
    pub(super) request: Value,
    pub(super) response: Value,
    pub(super) errors: Vec<String>,
    pub(super) limits: Value,
    pub(super) deadlines: Value,
    pub(super) values: Value,
}
