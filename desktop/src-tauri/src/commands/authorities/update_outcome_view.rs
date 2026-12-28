//! Output only. No command, observation, or acknowledgement handling.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartObservation<'a> {
    pub schema: &'static str,
    pub nonce: &'a str,
    pub fingerprint: &'a str,
    pub version: &'a str,
    pub rollback: bool,
    pub active_task_count: Value,
    pub observed_at_ms: u64,
}

#[derive(Serialize)]
pub struct ObserveResult {
    pub ok: bool,
    pub observation: Value,
}
#[derive(Serialize)]
pub struct QuitAvailable<'a> {
    pub ok: bool,
    pub version: &'a str,
    pub available: bool,
}

#[derive(Serialize)]
pub struct QuitArmed<'a> {
    pub ok: bool,
    pub version: &'a str,
    pub armed: bool,
}
