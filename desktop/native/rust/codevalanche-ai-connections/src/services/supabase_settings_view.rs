//! Public GET reply. Stored bindings were checked by `bindings` and are sent as they are.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub(super) struct SupabaseProjectChoice {
    pub id: String,
    pub name: String,
}

/// The project a folder works with, as it is stored and shown.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SupabaseProjectLink {
    pub project: SupabaseProjectChoice,
    pub allow_changes: bool,
    pub revision: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SupabaseSettingsPage {
    pub ok: bool,
    pub available: bool,
    pub state: String,
    pub projects: Value,
    pub binding: Option<Value>,
    pub results: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The caller checked that both members are text.
pub(super) fn project(row: &Value) -> SupabaseProjectChoice {
    let member = |name: &str| row[name].as_str().unwrap_or_default().to_owned();
    SupabaseProjectChoice {
        id: member("id"),
        name: member("name"),
    }
}
