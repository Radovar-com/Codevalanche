//! Ordinary ACP mutation replies. Streaming authentication has a separate format.
use crate::commands::shell_reply::Refused;
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpResult {
    pub ok: bool,
    pub connection_id: Value,
    pub state: Value,
}

pub(super) fn completed(done: &Value) -> Value {
    serde_json::json!(AcpResult {
        ok: true,
        connection_id: done["connectionId"].clone(),
        state: done["state"].clone(),
    })
}

pub(super) fn refused(error: String) -> Value {
    serde_json::json!(Refused::new(error))
}
