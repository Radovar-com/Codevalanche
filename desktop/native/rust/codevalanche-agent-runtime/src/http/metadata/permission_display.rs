//! The observed starting mode displayed in Studio. No catalog or launch policy.
use crate::{AgentError, AgentResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedMode {
    pub harness_id: String,
    pub mode_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_policy: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals_reviewer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_sandbox: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartingPermission<'a> {
    pub ok: bool,
    pub harness_id: &'a str,
    pub mode: Option<ReportedMode>,
    pub profile_id: Option<String>,
}

pub(super) fn reply(harness_id: &str, mode: Option<Value>, profile_id: Option<String>) -> AgentResult<Value> {
    let mode = serde_json::from_value::<Option<ReportedMode>>(mode.unwrap_or(Value::Null))
        .map_err(|_| AgentError::new(503, "permission_discovery_invalid_response", "permission_discovery_invalid_response"))?;
    Ok(json!(StartingPermission { ok: true, harness_id, mode, profile_id }))
}
