//! Public owner view only. Keep the existing field order and preserve any
//! value supplied by the service, including explicit nulls.
use crate::commands::shell_reply::Refused;
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub struct WebRemoteOwnerView<'a> {
    pub available: bool,
    pub enabled: &'a Value,
    pub relay: &'a Value,
    pub pending: &'a Value,
    pub matching: &'a Value,
    pub browsers: &'a Value,
}

#[derive(Serialize)]
pub struct WebRemoteRead<'a> {
    pub ok: bool,
    pub state: WebRemoteOwnerView<'a>,
}

fn render(available: bool, input: &Value, encode: impl for<'a> FnOnce(WebRemoteOwnerView<'a>) -> serde_json::Result<String>) -> String {
    let empty = Value::Array(Vec::new());
    let off = Value::String("off".into());
    encode(WebRemoteOwnerView {
        available,
        enabled: input.get("enabled").unwrap_or(&Value::Bool(false)),
        relay: input.get("relay").unwrap_or(&off),
        pending: input.get("pending").unwrap_or(&empty),
        matching: input.get("matching").unwrap_or(&empty),
        browsers: input.get("browsers").unwrap_or(&empty),
    }).unwrap_or_default()
}

pub(super) fn reply(available: bool, input: &Value) -> String {
    render(available, input, |state| serde_json::to_string(&WebRemoteRead { ok: true, state }))
}

pub(super) fn state(available: bool, input: &Value) -> String {
    render(available, input, |state| serde_json::to_string(&state))
}

pub(super) fn failure(error: &str) -> String {
    serde_json::to_string(&Refused::new(error))
        .unwrap_or_default()
}
