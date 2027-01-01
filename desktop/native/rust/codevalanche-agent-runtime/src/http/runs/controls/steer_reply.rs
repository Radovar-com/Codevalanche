//! The direct steer endpoint. The durable owner supplies the inner receipt.
//! This layer neither recomputes it nor treats a refusal as delivery.
use super::steer_contract as contract;
use crate::{
    actors::UnreadAction,
    http::{
        response::AgentResponse,
        runs::{action_reply::{receipt, writers, Field, Flag, Steer, Writer}, shape},
    },
    projection::{js_trim, text},
    AgentResult,
};
use serde_json::{json, Value};

receipt! {
    Declined<'a> {
        ok: Flag<false> => "ok",
        run_id: &'a str => "runId",
        error: &'a str => "error",
    }
}

// Preserve both the owner's object order and any non-null legacy extension.
// Only an object is part of the advertised receipt contract.
#[derive(serde::Serialize)]
#[serde(untagged)]
pub(in crate::http::runs) enum Evidence<'a> {
    Object(&'a serde_json::Map<String, Value>),
    Extension(&'a Value),
}

impl<'a> Evidence<'a> {
    fn read(value: &'a Value) -> Self {
        match value.as_object() {
            Some(fields) => Self::Object(fields),
            None => Self::Extension(value),
        }
    }
}

impl Field for Evidence<'_> {
    fn schema() -> Value {
        json!({"type":"object","additionalProperties":{}})
    }
}

receipt! {
    Accepted<'a> {
        ok: Flag<true> => "ok",
        run_id: &'a str => "runId",
        message_id: &'a str => "messageId",
        created_at: &'a str => "createdAt",
        receipt: Evidence<'a> => "receipt",
    }
}

receipt! {
    Moved<'a> {
        ok: Flag<true> => "ok",
        run_id: &'a str => "runId",
    }
}

receipt! {
    Refused<'a> {
        ok: Flag<false> => "ok",
        run_id: &'a str => "runId",
        error: &'a str => "error",
        message_id: &'a str => "messageId",
        created_at: &'a str => "createdAt",
        optional {
            receipt: Evidence<'a> => "receipt",
        }
    }
}

type Reply = Writer<Steer>;
writers! { Steer {
    Declined: Plain,
    Moved: Plain,
    Accepted: Projected,
    Refused: Projected,
} }

// The deployed projection exposes the union of the fields and requires only
// the common ones. Keep first occurrence order, including error before messageId.
pub(super) fn response_schema() -> Value {
    let first = Declined::schema();
    let mut fields = first["properties"].clone();
    let mut required = shape::required(&first);
    for variant in [Accepted::schema(), Refused::schema()] {
        let names = shape::required(&variant);
        required.retain(|name| names.contains(name));
        for (name, field) in shape::fields(&variant) {
            if let Some(previous) = fields.get_mut(name) {
                if previous["const"].is_boolean() && field["const"].is_boolean()
                    && previous["const"] != field["const"]
                {
                    *previous = bool::schema();
                }
            } else {
                fields[name] = field.clone();
            }
        }
    }
    // Revision 2 uses the implicit open-object spelling for the receipt.
    shape::open(&mut fields["receipt"]);
    json!({"type":first["type"],"properties":fields,"required":required})
}

fn declined(status: u16, run_id: &str, error: &str) -> AgentResponse {
    Reply::send(status, Declined { ok: Flag::<false>, run_id, error })
}

pub(super) fn respond(
    id: &str,
    now: &str,
    body: &Value,
    deliver: impl FnOnce(&Value) -> AgentResult<Value>,
    unread: impl FnOnce(&str, UnreadAction) -> Result<(), String>,
) -> AgentResult<AgentResponse> {
    let message = text(&body["message"]);
    if js_trim(message).is_empty() {
        return Ok(declined(400, id, contract::MESSAGE_REQUIRED));
    }
    let identity = js_trim(text(&body["messageId"]));
    if !regex::Regex::new(contract::NATIVE_ID).is_ok_and(|intent| intent.is_match(identity)) {
        return Ok(declined(400, id, contract::ID_REQUIRED));
    }
    let action = match text(&body["action"]) {
        contract::SEND_NOW => Some(UnreadAction::SendNow),
        contract::TAKE_BACK => Some(UnreadAction::TakeBack),
        _ => None,
    };
    if let Some(action) = action {
        return Ok(match unread(identity, action) {
            Ok(()) => Reply::send(200, Moved { ok: Flag::<true>, run_id: id }),
            Err(error) => declined(409, id, &error),
        });
    }
    // Files ride as `materials`; never deliver the words alone if they came another way.
    if body["attachmentIds"].as_array().is_some_and(|ids| !ids.is_empty()) {
        return Ok(declined(409, id, "steer_attachments_unsupported"));
    }
    let materials = body.get("materials").filter(|items| items.as_array().is_none_or(|items| !items.is_empty()));
    if materials.is_some_and(|items| !codevalanche_agent_control::steer::valid_materials(items)) {
        return Ok(declined(400, id, contract::UNSUPPORTED));
    }
    if body["mode"] == contract::MODE {
        return Ok(declined(409, id, "steer_now_unsupported"));
    }
    let mut input = json!({"action":body["action"],"message":message,"messageId":identity});
    if let Some(materials) = materials {
        input["materials"] = materials.clone();
    }
    let outcome = deliver(&input)?;
    let receipt = &outcome["receipt"];
    let message_id = format!("{}{id}:{identity}", contract::PREFIX);
    // Retain the public text projection of encoded(..., None, &[], false).
    // No run state is attached to either result.
    if outcome["status"] == "accepted" && receipt["native"].is_object() {
        return Reply::send_state(200, Accepted {
            ok: Flag::<true>,
            run_id: id,
            message_id: &message_id,
            created_at: receipt["native"]["acceptedAt"].as_str().unwrap_or(now),
            receipt: Evidence::read(receipt),
        }, None);
    }
    let error = crate::runtime::queued_steer::reported_refusal(&outcome);
    let status = if matches!(error, "delivery_indeterminate" | "delivery_failed") { 503 } else { 409 };
    Reply::send_state(status, Refused {
        ok: Flag::<false>,
        run_id: id,
        error: &format!("steer_{error}"),
        message_id: &message_id,
        created_at: now,
        receipt: (!receipt.is_null()).then(|| Evidence::read(receipt)),
    }, None)
}

#[cfg(test)]
#[path = "steer_reply_tests.rs"]
mod tests;

#[cfg(test)]
pub(super) fn verify() {
    tests::verify();
}
