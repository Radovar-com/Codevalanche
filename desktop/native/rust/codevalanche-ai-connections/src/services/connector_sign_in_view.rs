//! What the Studio reads while a service sign-in is open in the browser.
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorSignInStart {
    pub ok: bool,
    pub pending_id: String,
    pub connector_id: String,
    pub authorization_url: String,
    pub expires_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ConnectorSignInStep {
    Pending,
    Connected,
    Failed,
    Unknown,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectorSignInState {
    pub ok: bool,
    pub state: ConnectorSignInStep,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub connector_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn step(state: ConnectorSignInStep, connector: Option<&str>) -> ConnectorSignInState {
    ConnectorSignInState {
        ok: true,
        state,
        connector_id: connector.map(Into::into),
        account_label: None,
        error: None,
    }
}

pub(super) fn unknown() -> Value {
    json!(step(ConnectorSignInStep::Unknown, None))
}

pub(super) fn pending(connector: &str) -> Value {
    json!(step(ConnectorSignInStep::Pending, Some(connector)))
}

pub(super) fn connected(connector: &str, account: Option<&str>) -> Value {
    json!(ConnectorSignInState {
        account_label: account.map(Into::into),
        ..step(ConnectorSignInStep::Connected, Some(connector))
    })
}

pub(super) fn failed(connector: &str, error: &str) -> Value {
    json!(ConnectorSignInState {
        error: Some(error.into()),
        ..step(ConnectorSignInStep::Failed, Some(connector))
    })
}
