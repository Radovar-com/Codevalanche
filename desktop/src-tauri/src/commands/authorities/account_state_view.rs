//! Shapes emitted by the existing public state projection.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateView {
    pub phase: String,
    pub mode: Option<String>,
    pub error_code: Option<String>,
    pub user: Value,
    pub offline: Value,
    pub capabilities: Value,
}

#[derive(Serialize)]
pub(super) struct StateReply {
    pub ok: bool,
    pub state: Value,
}

pub(super) fn answer(state: Value) -> Value {
    serde_json::json!(StateReply { ok: true, state })
}
