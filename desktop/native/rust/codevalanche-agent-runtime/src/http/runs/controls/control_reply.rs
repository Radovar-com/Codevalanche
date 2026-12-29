//! Serialize only the outcome already decided by the run. The picker, model
//! binding and permission response have independent owners.
use super::super::service::reply;
use crate::http::{response::AgentResponse, runs::action_reply::Flag};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

type Yes = Flag<true>;
type No = Flag<false>;

const SUCCESS: u16 = 200;
const INVALID: u16 = 400;
const LIVE: &str = "live";
const NEXT: &str = "next_turn";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedNow {
    pub ok: Yes,
    pub applied: String,
    pub run_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Deferred {
    pub ok: Yes,
    pub applied: String,
    pub reason: String,
    pub run_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rejected {
    pub ok: No,
    pub error: String,
    pub run_id: String,
}

#[derive(Serialize)]
pub struct Invalid {
    #[serde(flatten)]
    pub refusal: Rejected,
    pub issues: Vec<SettingIssue>,
}

#[derive(Serialize, Deserialize)]
pub struct SettingIssue {
    pub code: String,
    pub path: Vec<PathPart>,
    pub message: String,
}

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub enum PathPart {
    Name(String),
    Index(u64),
}

pub(in crate::http::runs) fn invalid(id: &str, body: &Value) -> AgentResponse {
    let (Some(error), Ok(issues)) = (body["error"].as_str(), Vec::<SettingIssue>::deserialize(&body["issues"])) else {
        return reply(INVALID, body.clone(), false);
    };
    let refusal = Rejected { ok: Flag, error: error.into(), run_id: id.into() };
    reply(INVALID, json!(Invalid { refusal, issues }), false)
}

pub(super) fn live_setting(id: &str, mut result: Value) -> AgentResponse {
    let fields = result.as_object().map_or(0, |row| row.len());
    if result["ok"] == true {
        match (result["applied"].as_str(), result["reason"].as_str()) {
            (Some(LIVE), None) if fields == 2 => return reply(SUCCESS, json!(AppliedNow {
                ok: Flag, applied: LIVE.into(), run_id: id.into(),
            }), false),
            (Some(NEXT), Some(reason)) if fields == 3 => return reply(SUCCESS, json!(Deferred {
                ok: Flag, applied: NEXT.into(), reason: reason.into(), run_id: id.into(),
            }), false),
            _ => {}
        }
    } else if let Some(error) = result["error"].as_str().filter(|_| fields == 2 && result["ok"] == false) {
        return reply(INVALID, json!(Rejected { ok: Flag, error: error.into(), run_id: id.into() }), false);
    }
    // Never invent an acknowledgement for an unrecognized owner response.
    let status = if result["ok"] == true { SUCCESS } else { INVALID };
    result["runId"] = json!(id);
    reply(status, result, false)
}

const CONFLICT: u16 = 409;

#[derive(Serialize)]
pub struct Delivered {
    pub ok: Yes,
}

#[derive(Serialize)]
pub struct ControlDenied {
    pub ok: No,
    pub error: String,
}

pub(super) fn invalid_control() -> AgentResponse {
    reply(INVALID, json!(ControlDenied { ok: Flag, error: "subagent_control_invalid".into() }), false)
}

pub(super) fn subagent(result: Result<(), String>) -> AgentResponse {
    match result {
        Ok(()) => reply(SUCCESS, json!(Delivered { ok: Flag }), false),
        Err(error) => reply(CONFLICT, json!(ControlDenied { ok: Flag, error }), false),
    }
}
