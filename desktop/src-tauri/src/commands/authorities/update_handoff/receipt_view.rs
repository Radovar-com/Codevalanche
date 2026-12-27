//! Public success fields shared by both managed update commands.
//! Keep verification and identity as the original JSON, including null.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallMetadata<'a> {
    pub ok: bool,
    pub version: &'a str,
    pub audited: bool,
    pub updater_verification: &'a Value,
    pub handoff_identity: &'a Value,
    pub process_id: u64,
}
