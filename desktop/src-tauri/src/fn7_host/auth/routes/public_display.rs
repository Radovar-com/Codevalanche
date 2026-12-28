//! Public response fields only. No request headers.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub struct SignedOut {
    pub ok: bool,
    pub revoked: bool,
}

#[derive(Serialize)]
pub(super) struct Refused {
    pub ok: bool,
    pub error: &'static str,
    pub reasons: [&'static str; 1],
}

#[derive(Serialize)]
pub struct Acknowledged {
    pub ok: bool,
}

type ProjectRoles = std::collections::BTreeMap<String, Vec<String>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDisplay {
    pub tenant_id: Value,
    pub user_id: Value,
    pub display_name: Value,
    pub email: Value,
    pub avatar_url: Value,
    pub auth_provider: Value,
    pub identity_source: Value,
    pub entitlements_source: String,
    pub source_version: Option<String>,
    pub global_roles: Vec<String>,
    pub project_roles: ProjectRoles,
    pub apps: Vec<String>,
    pub request_id: String,
    pub identity_adapter: String,
    pub enterprise_required: bool,
}
