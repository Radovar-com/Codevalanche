//! Existing public status documents, in their original wire order.
use crate::AuthoritySnapshot;
use codevalanche_computer_use_protocol::{
    Application, ApplicationRule, CapabilitySnapshot, ComputerUseSession,
};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnabledStatus {
    pub ok: bool,
    pub enabled: bool,
    pub capabilities: CapabilitySnapshot,
    pub rules: Vec<ApplicationRule>,
    pub apps: Vec<Application>,
    pub active_session: Option<ComputerUseSession>,
    pub authority: AuthoritySnapshot,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisabledStatus {
    pub ok: bool,
    pub enabled: bool,
    pub active_session: Option<ComputerUseSession>,
    pub rules: Vec<ApplicationRule>,
    pub apps: Vec<Application>,
    pub capabilities: CapabilitySnapshot,
}

pub(crate) fn enabled(
    capabilities: CapabilitySnapshot,
    rules: Vec<ApplicationRule>,
    apps: Vec<Application>,
    active_session: Option<ComputerUseSession>,
    authority: AuthoritySnapshot,
) -> serde_json::Value {
    serde_json::json!(EnabledStatus { ok: true, enabled: true, capabilities, rules, apps, active_session, authority })
}
