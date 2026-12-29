//! HTTP result envelopes. The command owner keeps the individual rows.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub struct BrowserList {
    pub ok: bool,
    pub commands: Vec<Value>,
}

#[derive(Serialize)]
pub struct BrowserAck {
    pub ok: bool,
}

pub(super) fn ack(ok: bool) -> Value {
    serde_json::json!(BrowserAck { ok })
}
