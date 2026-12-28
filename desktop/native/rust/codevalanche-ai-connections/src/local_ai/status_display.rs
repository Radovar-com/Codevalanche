//! GET presentation after the shared public projection. Preserve owner extensions.
use super::browse_views::BrowseFailure;
use crate::Response;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Number, Value};

const READ_OK: u16 = 200;
type Extra = Map<String, Value>;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayJob {
    pub id: String,
    pub action: String,
    pub model_id: String,
    pub model_tag: String,
    pub label: String,
    pub percent: Option<Number>,
    pub completed_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub resumable: bool,
    pub started_at: String,
    pub status: String,
    pub message: String,
    pub error: Option<String>,
    pub speed_bytes_per_sec: Option<Number>,
    pub eta_seconds: Option<u64>,
    pub finished_at: Option<String>,
    pub updated_at: String,
    #[serde(flatten)]
    pub other: Extra,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayAvailability {
    pub model_id: String,
    pub available: bool,
    pub size_bytes: u64,
    pub resumable: bool,
    pub reason: Option<String>,
    pub checked_at: String,
    #[serde(flatten)]
    pub other: Extra,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplaySpace {
    pub root: String,
    pub exists: bool,
    pub total_bytes: u64,
    pub installed_artifact_bytes: u64,
    pub imported_blob_bytes: u64,
    pub staging_bytes: u64,
    pub orphan_bytes: u64,
    pub metadata_bytes: u64,
    #[serde(flatten)]
    pub other: Extra,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayStatus {
    pub ok: bool,
    pub jobs: Vec<DisplayJob>,
    pub availability_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub availability: Option<Vec<DisplayAvailability>>,
    pub store_usage: DisplaySpace,
    #[serde(flatten)]
    pub other: Extra,
}

fn display(value: Value) -> Option<DisplayStatus> {
    let Value::Object(mut other) = value else { return None };
    Some(DisplayStatus {
        ok: other.remove("ok")?.as_bool()?,
        jobs: serde_json::from_value(other.remove("jobs")?).ok()?,
        availability_pending: other.remove("availabilityPending")?.as_bool()?,
        availability: other.remove("availability").map(serde_json::from_value).transpose().ok()?,
        store_usage: serde_json::from_value(other.remove("storeUsage")?).ok()?,
        other,
    })
}

pub(super) fn reply(answer: Response) -> Response {
    let status = answer.status;
    if let Ok(value) = crate::json_compat::from_slice(&answer.body) {
        let view = super::super::public_payload::safe(&value, Some(status));
        if status == READ_OK {
            if let Some(body) = display(view) {
                return Response::json(READ_OK, json!(body));
            }
        } else if let Ok(body) = serde_json::from_value::<BrowseFailure>(view) {
            return Response::json(status, json!(body));
        }
    }
    let invalid = super::super::LocalError::new(502, "local_models_unavailable", "Unavailable");
    super::super::public_payload::response(super::super::local_error(invalid, None))
}
