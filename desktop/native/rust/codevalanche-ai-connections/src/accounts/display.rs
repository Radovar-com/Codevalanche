use serde::Serialize;
use serde_json::Value;
use std::path::PathBuf;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeDisplay {
    pub ok: bool,
    pub installed: bool,
    pub signed_in: bool,
    pub credential_present: bool,
    pub verification_state: String,
    pub executable: Option<PathBuf>,
    pub version: Option<String>,
    pub account_ref: Option<String>,
    pub connection_id: Option<String>,
    pub plan: Option<String>,
    pub verification_pending: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexDisplay {
    pub provider_id: String,
    pub status: String,
    pub authenticated: bool,
    pub auth_mode: Option<String>,
    pub cli_available: bool,
    pub message: String,
    pub detail: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeStatusDisplay {
    #[serde(flatten)]
    pub snapshot: ClaudeDisplay,
    pub action: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeActionDisplay {
    #[serde(flatten)]
    pub status: ClaudeStatusDisplay,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexCommandDisplay {
    pub ok: bool,
    pub status_code: u16,
    pub message: String,
    pub auth: Option<Value>,
    pub error: Option<String>,
}

/// Codex's own sign-in, started or refused. The page is the person's next step.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexLaunchDisplay {
    pub ok: bool,
    pub launched: bool,
    pub status_code: u16,
    pub message: String,
    pub command: Option<PathBuf>,
    pub args: Vec<String>,
    pub auth_url: Option<String>,
    pub error: Option<String>,
}

/// The same answer when Codex also gave a code to type on its page.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexDeviceLaunchDisplay {
    #[serde(flatten)]
    pub launch: CodexLaunchDisplay,
    pub user_code: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountChange {
    pub ok: bool,
    pub accounts: Vec<Value>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountNotice {
    #[serde(flatten)]
    pub change: AccountChange,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountCreated {
    #[serde(flatten)]
    pub notice: AccountNotice,
    pub profile_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountLimit {
    #[serde(flatten)]
    pub notice: AccountNotice,
    pub capacity: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRejected {
    #[serde(flatten)]
    pub notice: AccountNotice,
    pub error: String,
}

pub fn notice(ok: bool, accounts: Vec<Value>, message: impl Into<String>) -> AccountNotice {
    AccountNotice { change: AccountChange { ok, accounts }, message: message.into() }
}

pub fn changed(ok: bool, accounts: Vec<Value>, failure: &str) -> Value {
    if ok {
        serde_json::json!(AccountChange { ok, accounts })
    } else {
        serde_json::json!(notice(ok, accounts, failure))
    }
}
