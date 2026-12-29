//! Public acknowledgement only. The caller supplies the existing public error code.
use super::{reconnect, valid_name};
use serde::Serialize;
use serde_json::Value;

#[derive(Serialize)]
pub(super) struct VercelActionReply {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The body of a settings action, refused before any account is touched.
pub(crate) fn valid_body(v: &Value) -> bool {
    let Some(o) = v.as_object() else { return false };
    match v["action"].as_str() {
        Some("connect" | "reconnect") => reconnect::valid_connection(v, o.len()),
        Some("disconnect") => o.len() == 1,
        Some("link") => {
            o.len() == 5
                && v["workspaceId"]
                    .as_str()
                    .is_some_and(|s| (1..=256).contains(&s.chars().count()))
                && v["scope"].as_str().is_some_and(valid_name)
                && v["project"].as_str().is_some_and(valid_name)
                && v["create"].is_boolean()
        }
        _ => false,
    }
}
