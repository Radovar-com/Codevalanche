//! Public acknowledgements displayed by the Devices card.
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessChanged {
    pub ok: bool,
    pub access_enabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessActivation {
    pub temporary: bool,
    pub expires_at: Option<u64>,
}

pub type Label = &'static str;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileState {
    pub ok: bool,
    pub status: String,
    pub access_enabled: bool,
    pub access_activation: AccessActivation,
    pub delegation: Label,
    pub port: u16,
    pub endpoints: Vec<String>,
    pub device_count: usize,
    pub last_audit_at: Option<u64>,
    pub transport: Label,
    pub bound_host: Label,
    pub pairing: Label,
}
