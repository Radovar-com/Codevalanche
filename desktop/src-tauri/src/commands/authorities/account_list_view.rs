//! Public list envelope after account selection and row projection.
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountList {
    pub ok: bool,
    pub active_account_ref: Option<String>,
    pub accounts: Vec<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnavailableList {
    pub ok: bool,
    pub reason: String,
    pub active_account_ref: Option<String>,
    pub accounts: Vec<Value>,
}
