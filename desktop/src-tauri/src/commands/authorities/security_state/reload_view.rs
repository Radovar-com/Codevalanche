//! Only the public runtime notification after a completed write.
use serde::Serialize;

pub const READY: &str = "ready";
pub const RESTART_REQUIRED: &str = "restart_required";
pub const RELOAD_WARNING: &str = "secret_runtime_reload_failed";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReloadView {
    pub runtime_state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<&'static str>,
}

pub(super) fn notification(ready: bool) -> serde_json::Value {
    serde_json::json!(ReloadView {
        runtime_state: if ready { READY } else { RESTART_REQUIRED },
        warning: (!ready).then_some(RELOAD_WARNING),
    })
}
