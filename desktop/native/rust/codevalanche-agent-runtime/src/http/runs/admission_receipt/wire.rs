//! The current HTTP writer is closed. Older replies need only the six lookup fields.
use crate::http::{
    response::AgentResponse,
    runs::{
        action_reply::{receipt, writers, AdmissionReceipt, Field, Flag, Writer},
        CancelIssues,
    },
};
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::http::runs) enum Status {
    Accepted,
    Pending,
    NotFound,
}

impl Field for Status {
    fn schema() -> Value {
        json!({"enum":[Self::Accepted, Self::Pending, Self::NotFound]})
    }
}

// An unobserved fact of a Send is null. A pre-Send lookup omits it entirely.
#[derive(Serialize)]
#[serde(transparent)]
pub(in crate::http::runs) struct Sequence(Option<u64>);

impl Field for Sequence {
    fn schema() -> Value {
        json!({"type":["integer","null"],"minimum":1})
    }
}

receipt! {
    Lookup<'a> {
        ok: Flag<true> => "ok",
        admission_key: &'a str => "admissionKey",
        workspace_root: &'a str => "workspaceRoot",
        conversation_id: Option<&'a str> => "conversationId",
        status: Status => "status",
        run_id: Option<&'a str> => "runId",
        optional {
            incident_id: &'a str => "incidentId",
            workspace_id: &'a str => "workspaceId",
            received: bool => "received",
            stop_requested: Sequence => "stopRequestedSeq",
            stop_confirmed: Sequence => "stopConfirmedSeq",
            tool_call_id: &'a str => "toolCallId",
            scheduled: Sequence => "scheduledSeq",
            claimed: Sequence => "claimSeq",
            delivered: Sequence => "deliveredSeq",
            terminal: Sequence => "terminalSeq",
        }
    }
}

receipt! {
    Refusal<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        optional {
            issues: CancelIssues<'a> => "issues",
        }
    }
}

writers! { AdmissionReceipt {
    Lookup: Plain,
    Refusal: Plain,
} }

pub(super) fn response_schema() -> Value {
    let mut schema = Lookup::schema();
    // Keep the open revision-2 consumer and the original projection order.
    if let Some(object) = schema.as_object_mut() {
        object.shift_remove("additionalProperties");
    }
    if let Some(properties) = schema["properties"].as_object_mut() {
        for name in ["stopRequestedSeq", "stopConfirmedSeq", "status", "runId"] {
            if let Some(value) = properties.shift_remove(name) {
                properties.insert(name.to_owned(), value);
            }
        }
    }
    schema
}

pub(super) fn failure(status: u16, error: &str) -> AgentResponse {
    Writer::<AdmissionReceipt>::send_cached(status, Refusal { ok: Flag, error, issues: None })
}

pub(super) fn invalid(mut issues: Vec<Value>) -> AgentResponse {
    issues.truncate(20);
    let rows = Value::Array(issues);
    Writer::<AdmissionReceipt>::send_cached(400, Refusal {
        ok: Flag, error: super::contract::INVALID_SCOPE, issues: CancelIssues::from_edge(&rows),
    })
}

pub(super) fn lookup(
    admission_key: &str,
    workspace_root: &str,
    conversation_id: Option<&str>,
    run_id: Option<&str>,
    incident_id: Option<&str>,
    send: Option<&Value>,
) -> AgentResponse {
    // When present, the committed Send owns the canonical workspace and
    // conversation. Read all its delivery and Stop facts from the same prefix.
    let field = |name: &str| send.and_then(|receipt| receipt.get(name));
    let text = |name: &str| field(name).and_then(Value::as_str);
    let seq = |name: &str| field(name).map(|v| Sequence(v.as_u64()));
    let received = field("received").and_then(Value::as_bool);
    let status = match send {
        Some(_) if received != Some(true) => Status::Pending,
        Some(_) => Status::Accepted,
        None if run_id.is_some() => Status::Accepted,
        None => Status::NotFound,
    };
    Writer::<AdmissionReceipt>::send_cached(200, Lookup {
        ok: Flag,
        admission_key: text("admissionKey").unwrap_or(admission_key),
        workspace_root: text("workspaceRoot").unwrap_or(workspace_root),
        conversation_id: field("conversationId").map(Value::as_str).unwrap_or(conversation_id),
        status,
        run_id: text("runId").or(run_id),
        incident_id: text("incidentId").or(incident_id),
        workspace_id: text("workspaceId"),
        received,
        stop_requested: seq("stopRequestedSeq"),
        stop_confirmed: seq("stopConfirmedSeq"),
        tool_call_id: text("toolCallId"),
        scheduled: seq("scheduledSeq"),
        claimed: seq("claimSeq"),
        delivered: seq("deliveredSeq"),
        terminal: seq("terminalSeq"),
    })
}
