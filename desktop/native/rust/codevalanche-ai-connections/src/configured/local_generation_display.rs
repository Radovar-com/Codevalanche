//! Public presentation of an already resolved local generation receipt.
use crate::Response;
use serde::Serialize;
use serde_json::{json, Value};

const UNAVAILABLE: u16 = 503;
const ERROR: &str = "local_generation_receipt_unavailable";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalGenerationProof<'a> {
    pub model: &'a str,
    pub observed_at_ms: u64,
}

#[derive(Serialize)]
pub struct GenerationSnapshot<'a> {
    pub ok: bool,
    pub endpoint: &'a str,
    pub proof: Option<LocalGenerationProof<'a>>,
}

#[derive(Serialize)]
pub struct ReceiptUnavailable<'a> {
    pub ok: bool,
    pub endpoint: &'a str,
    pub error: &'static str,
}

pub(super) fn unavailable(endpoint: &str) -> Response {
    Response::json(UNAVAILABLE, json!(ReceiptUnavailable { ok: false, endpoint, error: ERROR }))
}

pub(super) fn snapshot(endpoint: &str, value: &Value) -> Response {
    let proof = if value.is_null() {
        None
    } else {
        let (Some(model), Some(observed_at_ms)) =
            (value["model"].as_str(), value["observedAtMs"].as_u64())
        else {
            return unavailable(endpoint);
        };
        Some(LocalGenerationProof { model, observed_at_ms })
    };
    Response::json(200, json!(GenerationSnapshot { ok: true, endpoint, proof }))
}
