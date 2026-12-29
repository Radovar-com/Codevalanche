//! HTTP envelope only. The projects registry has already emitted the ProjectRow,
//! including its extension fields, before registration returns to this route.
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
pub struct ImportedProject {
    pub ok: bool,
    pub workspace: Value,
}

#[derive(Serialize)]
pub struct ImportIssue {
    pub code: String,
    pub path: Vec<String>,
    pub message: String,
}

#[derive(Serialize)]
pub struct ImportRefusal {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issues: Option<Vec<ImportIssue>>,
}

pub(super) fn created(workspace: Value) -> Value {
    json!(ImportedProject { ok: true, workspace })
}

pub(super) fn refused(code: Option<&str>, error: impl Into<String>) -> Value {
    json!(ImportRefusal {
        ok: false,
        code: code.map(str::to_owned),
        error: error.into(),
        issues: None,
    })
}

pub(super) fn invalid_json() -> Value {
    json!(ImportRefusal {
        ok: false,
        code: None,
        error: super::INVALID_REQUEST.into(),
        issues: Some(vec![ImportIssue {
            code: "invalid_json".into(),
            path: Vec::new(),
            message: super::INVALID_JSON.into(),
        }]),
    })
}
