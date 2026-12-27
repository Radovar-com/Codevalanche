//! Public reply fields only. Runtime results and defaults remain opaque.
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalActionView<'a> {
    pub ok: bool,
    pub action: &'a str,
    pub message: &'a str,
    pub model_id: Option<&'a str>,
    pub role: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reclaimed_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRoleReceipt<'a> {
    pub ok: bool,
    pub action: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_settings: Option<Value>,
    pub defaults: &'a Value,
}

pub(super) fn notice(
    action: &str,
    message: &str,
    model_id: Option<&str>,
    role: Value,
    reclaimed_bytes: Option<u64>,
) -> Value {
    json!(LocalActionView {
        ok: true, action, message, model_id, role, reclaimed_bytes,
    })
}
