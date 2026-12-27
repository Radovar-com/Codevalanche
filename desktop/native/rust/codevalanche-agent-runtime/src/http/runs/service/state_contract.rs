//! One persisted run, consumed by review evidence, diff inspection and automation notices.
use super::super::{
    action_reply::{receipt, Field, Flag, Plain, Projected, Receipt, Writer},
    action_routes::{RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED},
    query::READ_ID_MAX_SCALARS,
    reads::READ_SUCCESS,
    shape,
};
use super::RUN_PATH;
use crate::{http::response::AgentResponse, kernel::WireProjection, AgentResult};
use serde::Serialize;
use serde_json::{json, Value};

#[cfg(test)]
mod tests;

pub(super) const NOT_FOUND: &str = "run_not_found";

pub(in crate::http) enum StateRead {}
type Output = Writer<StateRead>;

// Store diagnostics and the Run-OS bundle are extensible objects. Their
// contents belong to those owners, not to the state reader.
#[derive(Serialize)]
#[serde(transparent)]
pub(super) struct ReadObject<'a>(&'a Value);

impl Field for ReadObject<'_> {
    fn schema() -> Value {
        json!({"type":"object","additionalProperties":{}})
    }
}

receipt! {
    Metadata<'a> {
        request_id: &'a str => "requestId",
        ok: Flag<true> => "ok",
        run_id: &'a str => "runId",
        runtime_truth: ReadObject<'a> => "runtimeTruth",
        optional {
            bundle: ReadObject<'a> => "codevalancheRun",
        }
    }
}

// Only the metadata passes through serde. The final field must travel
// through the projection codec, including its legacy string table.
#[derive(Serialize)]
#[serde(transparent)]
struct Snapshot<'a> {
    metadata: Metadata<'a>,
    #[serde(skip)]
    state: &'a WireProjection,
}

impl Field for Snapshot<'_> {
    fn schema() -> Value {
        let mut shape = Metadata::schema();
        shape["properties"]["state"] = ReadObject::schema();
        shape::require(&mut shape, "state");
        shape
    }
}

receipt! {
    Failed<'a> {
        request_id: &'a str => "requestId",
        ok: Flag<false> => "ok",
        run_id: &'a str => "runId",
        error: &'a str => "error",
    }
}

receipt! {
    Refused<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
    }
}

impl Receipt for Snapshot<'_> { type Route = StateRead; }
impl Projected for Snapshot<'_> {}
impl Receipt for Failed<'_> { type Route = StateRead; }
impl Plain for Failed<'_> {}
impl Receipt for Refused<'_> { type Route = StateRead; }
impl Plain for Refused<'_> {}

pub(super) fn success(
    request_id: &str,
    run_id: &str,
    truth: &Value,
    bundle: &Value,
    state: &WireProjection,
) -> AgentResult<AgentResponse> {
    let reply = Snapshot {
        metadata: Metadata {
            request_id,
            ok: Flag,
            run_id,
            runtime_truth: ReadObject(truth),
            bundle: (!bundle.is_null()).then_some(ReadObject(bundle)),
        },
        state,
    };
    let projection = Some(reply.state);
    #[cfg(test)]
    let projection = projection.filter(|_| !tests::OMIT_NEXT_STATE.replace(false));
    let mut response = Output::send_state(READ_SUCCESS, reply, projection)?;
    response.headers.insert("cache-control".into(), "no-store, max-age=0".into());
    Ok(response)
}

pub(super) fn failed(request_id: &str, run_id: &str, error: &str) -> AgentResponse {
    Output::send_cached(200, Failed { request_id, ok: Flag, run_id, error })
}

pub(super) fn invalid_id() -> AgentResponse {
    Output::send_cached(400, Refused { ok: Flag, error: RUN_ID_INVALID })
}

pub(super) fn forbidden() -> AgentResponse {
    Output::send_cached(403, Refused { ok: Flag, error: WORKSPACE_NOT_AUTHORIZED })
}

pub(super) fn internal(error: &str) -> AgentResponse {
    Output::send_cached(500, Refused { ok: Flag, error })
}

// Revision 2 negotiates only the common reader surface. Older notices
// may have no runId and an opaque state. Keep the producer strict above.
fn response_schema() -> Value {
    let mut shape = Snapshot::schema();
    shape::open(&mut shape);
    let mut fields = json!({});
    for (name, field) in shape::fields(&shape).filter(|(name, _)| matches!(name.as_str(), "ok" | "runId" | "state")) {
        fields[name] = if field["const"].is_boolean() {
            bool::schema()
        } else if field["type"] == "object" {
            json!({})
        } else {
            field.clone()
        };
    }
    let failure = Failed::schema();
    let refusal = Refused::schema();
    assert_eq!(failure["properties"]["error"], refusal["properties"]["error"]);
    fields["error"] = failure["properties"]["error"].clone();
    shape["properties"] = fields;
    let mut required = shape::required(&shape);
    required.retain(|key| key == "ok");
    shape["required"] = Value::Array(required);
    shape
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET",
        "path": RUN_PATH,
        "action": "agent.run",
        "response": (response_schema()),
        "policy": {
            "errors": [RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED, NOT_FOUND],
            "limits": {"runId": {"value": READ_ID_MAX_SCALARS, "unit": "unicodeScalars"}},
            "deadlines": {
                "engine": {"value": null, "unit": "ms"},
                "inspection": {"value": 35000, "unit": "ms"},
                "review": {"value": 60000, "unit": "ms"},
                "notice": {"value": 15000, "unit": "ms"}
            }
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_state() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["runs.read"]);
    assert!(super::super::query::read_id(&"x".repeat(READ_ID_MAX_SCALARS)));
    assert!(!super::super::query::read_id(&"x".repeat(READ_ID_MAX_SCALARS + 1)));
}
