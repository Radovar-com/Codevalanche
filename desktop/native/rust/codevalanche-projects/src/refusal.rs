//! The refusal of a workspace route: the screens read `error`, nothing else.
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
pub(crate) struct WorkspaceRefused {
    pub ok: bool,
    pub error: String,
}

pub fn refusal(error: impl Into<String>) -> Value {
    json!(WorkspaceRefused { ok: false, error: error.into() })
}
