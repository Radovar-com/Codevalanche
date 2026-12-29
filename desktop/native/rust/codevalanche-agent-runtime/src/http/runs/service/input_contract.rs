//! Studio also sends generic tools to the retained adapter. The native
//! provider pair applies only to the engine, never to that adapter.
use serde_json::{json, Value};
use crate::{
    http::{response::AgentResponse, runs::{action_reply::{receipt, Field, Flag, Plain, Projected, Receipt, Writer}, shape}},
    kernel::WireProjection, AgentError, AgentResult,
};

#[cfg(test)]
#[path = "input_contract/mutations_tests.rs"]
mod mutations;

pub(in crate::http) enum Input {}
type Output = Writer<Input>;

receipt! { Accepted<'a> {
    request_id: &'a str => "requestId",
    ok: Flag<true> => "ok",
    run_id: &'a str => "runId",
} }
impl Receipt for Accepted<'_> { type Route = Input; }
impl Projected for Accepted<'_> {}

receipt! { Refused<'a> {
    request_id: &'a str => "requestId",
    ok: Flag<false> => "ok",
    run_id: &'a str => "runId",
    error: &'a str => "error",
} }
impl Receipt for Refused<'_> { type Route = Input; }
impl Plain for Refused<'_> {}

// This early HTTP 400 predates the agent API envelope. It has no request ID.
receipt! { Retired<'a> {
    ok: Flag<false> => "ok",
    error: &'a str => "error",
} }
impl Receipt for Retired<'_> { type Route = Input; }
impl Plain for Retired<'_> {}

pub(super) fn retired() -> AgentResponse {
    Output::send(400, Retired { ok: Flag, error: "codevalanche_provider_options_retired" })
}

pub(super) fn accepted(request_id: &str, run_id: &str, state: &WireProjection) -> AgentResult<AgentResponse> {
    Output::send_state(200, Accepted { request_id, ok: Flag, run_id }, Some(state))
}

pub(super) fn refused(status: u16, request_id: &str, run_id: &str, error: AgentError) -> AgentResponse {
    Output::send(status, Refused { request_id, ok: Flag, run_id, error: &error.message })
}

// The stored wire document names a TypeScript type, not an inline schema.
// Only export its name if both agent envelopes still implement that projection.
// The accepted state is appended by send_state using the original wire encoder.
fn response_type() -> &'static str {
    for (shape, success) in [(Accepted::schema(), true), (Refused::schema(), false)] {
        let fields = &shape["properties"];
        let text = <&str as Field>::schema();
        assert_eq!(fields["requestId"], text);
        assert_eq!(fields["runId"], text);
        assert_eq!(fields["ok"]["const"], success);
        if !success {
            assert_eq!(fields["error"], text);
        }
        assert_eq!(shape::fields(&shape).count(), if success { 3 } else { 4 });
        assert_eq!(shape::names(&shape).count(), shape::fields(&shape).count());
    }
    "CodevalancheAgentApiResponse"
}

pub(super) const INPUT_SCHEMA: &str = "ToolInputBodySchema";
pub(super) const INPUT_INVALID: &str = "native_harness_binding_required";
const TOOL_ID_MAX: usize = 512;

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method":"POST", "path":"/api/codevalanche-desktop/agent/runs/{runId}/input", "action":"agent.run",
        "nativeSchema":INPUT_SCHEMA,
        "request":{
            "$schema":"https://json-schema.org/draft/2020-12/schema","type":"object",
            "properties":{
                "id":{"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "timestamp":{"anyOf":[{"type":"string","maxLength":128},{"type":"null"}]},
                "capabilityId":{"type":"string","const":"external_agent.run"},
                "providerId":{"type":"string","const":"external-agent"},
                "toolCallId":{"anyOf":[{"type":"string","maxLength":TOOL_ID_MAX},{"type":"null"}]},
                "toolInput":{"anyOf":[{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{}},{"type":"null"}]}
            },
            "required":["capabilityId","providerId"],"additionalProperties":{}
        },
        "studio":{
            "fields":{"capabilityId":{"type":"string"},"providerId":{"type":"string"},"toolInput":{},
                "deadlineAt":{"anyOf":[{"type":"string"},{"type":"null"}]}},
            "required":["id","capabilityId","providerId","toolCallId","toolInput"]
        },
        "response":{"$type":response_type()},
        "browser":{
            "params":{"runId":"id"},"payload":{"id":"json","timestamp":"json","capabilityId":"json","providerId":"json","toolCallId":"json","toolInput":"json","deadlineAt":"json"},
            "requiredPayload":[],"query":[],"kind":"http"
        },
        "policy":{
            "errors":[INPUT_INVALID],
            "values":{"successStatus":200},
            "limits":{"toolCallId":{"value":TOOL_ID_MAX,"unit":"unicodeScalars"}},
            "deadlines":{"engine":{"value":null,"unit":"ms"},"clientAttempt":{"value":null,"unit":"ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_input() {
    let contract: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, contract["operations"]["runs.input"]);
    assert_eq!(op["request"], schemas[INPUT_SCHEMA]);
    let query = |length| super::super::edge::schema(INPUT_SCHEMA, &json!({
        "capabilityId":"external_agent.run", "providerId":"external-agent", "toolCallId":"😀".repeat(length)
    }), INPUT_INVALID, None, &[]);
    assert_eq!(query(TOOL_ID_MAX)["ok"], true);
    assert_eq!(query(TOOL_ID_MAX + 1)["ok"], false);
}
