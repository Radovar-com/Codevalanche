//! Final replies only. Progress and recovery snapshots use display.rs.
use crate::commands::shell_reply::Refused;
use serde::Serialize;
use serde_json::{json, Value};

pub(super) const INSTALLED: &str = "installed";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliInstalled<'a> {
    pub ok: bool,
    pub outcome: &'static str,
    pub cli_id: &'a str,
    pub route_kind: &'a str,
    pub before_version: (),
    pub after_version: &'a str,
    pub pending_restart: bool,
}

pub(super) fn refused(error: &str) -> Value {
    json!(Refused::new(error))
}

pub(super) const UPDATED: &str = "updated";
pub(super) const PENDING_RESTART: &str = "pending_restart";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliUpdated<'a> {
    pub ok: bool,
    pub outcome: &'static str,
    pub cli_id: &'a str,
    pub route_kind: &'a str,
    pub before_version: &'a str,
    pub after_version: &'a str,
    pub pending_restart: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliPendingRestart<'a> {
    pub ok: bool,
    pub outcome: &'static str,
    pub cli_id: &'a str,
    pub route_kind: &'a str,
    pub pending_restart: bool,
    pub staged_version: Option<&'a str>,
}
