//! Only the public response for showing a saved result. Text arrives already prepared.
use crate::Response;
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
pub struct SupabaseOutcomeBody {
    pub ok: bool,
    pub text: String,
}

#[derive(Serialize)]
pub struct MissingResult {
    pub ok: bool,
}

pub(super) fn visible(text: String) -> Value {
    json!(SupabaseOutcomeBody { ok: true, text })
}

pub(super) fn missing() -> Response {
    Response::json(404, json!(MissingResult { ok: false }))
}
