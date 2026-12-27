use serde::Serialize;

pub const TRUSTED: &str = "trusted";
pub const DECLINED: &str = "declined";
pub const UNKNOWN: &str = "unknown";

#[derive(Serialize)]
pub struct FolderTrust {
    pub ok: bool,
    pub trusted: bool,
    pub state: String,
}

pub(super) fn reply(state: super::TrustState) -> serde_json::Value {
    serde_json::json!(FolderTrust {
        ok: true,
        trusted: state == super::TrustState::Trusted,
        state: state.as_str().into(),
    })
}
