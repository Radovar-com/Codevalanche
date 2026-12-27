//! Public activity rows, after the existing conversation and row checks.
use crate::json_compat::ValueGuard;
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
pub struct ActionRow<'a> {
    pub id: &'a str,
    pub service: &'a str,
    pub operation: &'a str,
    pub outcome: &'a str,
    pub target: &'a str,
    pub at: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link: Option<&'a str>,
}

#[derive(Serialize)]
pub struct ConversationView<'a> {
    pub ok: bool,
    pub available: Vec<&'a str>,
    pub actions: Vec<ActionRow<'a>>,
}

#[derive(Serialize)]
pub struct HistoryRefused {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
}

pub(super) fn reply(available: Vec<&str>, actions: Vec<Value>) -> Value {
    let source = ValueGuard::new(Value::Array(actions));
    let actions = source.as_array().into_iter().flatten().map(|row| ActionRow {
        id: super::text(&row["id"]),
        service: super::text(&row["service"]),
        operation: super::text(&row["operation"]),
        outcome: super::text(&row["outcome"]),
        target: super::text(&row["target"]),
        at: super::text(&row["at"]),
        link: row.get("link").and_then(Value::as_str),
    }).collect();
    json!(ConversationView { ok: true, available, actions })
}

pub(super) fn refusal(error: Option<&'static str>) -> Value {
    json!(HistoryRefused { ok: false, error })
}
