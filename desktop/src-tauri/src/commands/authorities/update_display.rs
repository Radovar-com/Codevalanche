//! Public display projection only. The authorities retain all update decisions.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInstall {
    pub outcome: String,
    pub target_version: String,
    pub restored_version: String,
    pub reason: String,
    pub attempt_id: String,
}

// Retain the former BTreeMap order even with serde_json/preserve_order.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateDisplay {
    pub current_version: String,
    pub enabled: bool,
    pub last_install: Option<DisplayInstall>,
    pub latest_version: String,
    pub message: String,
    pub minimum_supported_version: String,
    pub percent: f64,
    pub release_date: String,
    pub release_name: String,
    pub release_notes: String,
    pub status: String,
    pub update_mode: String,
}

#[derive(Serialize)]
pub struct DisplayRefusal {
    pub ok: bool,
    pub error: String,
}

pub(super) fn refused(code: &str) -> Value {
    json!(DisplayRefusal { ok: false, error: code.to_owned() })
}
