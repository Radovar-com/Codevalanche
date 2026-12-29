//! Public reply shapes. The update service still owns every decision.
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveState {
    pub ok: bool,
    pub cli_id: String,
    pub in_use: bool,
}

// Internal to the two native components. The Studio projection exports ActiveState only.
#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAcquired {
    pub ok: bool,
    pub cli_id: String,
    pub in_use: bool,
    pub lease_id: String,
}

#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateReleased {
    pub ok: bool,
    pub cli_id: String,
}
