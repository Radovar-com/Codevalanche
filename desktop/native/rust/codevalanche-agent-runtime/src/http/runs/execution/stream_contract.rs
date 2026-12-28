//! Unlike observation, execution lasts until the run or caller ends it.
use super::super::action_reply::{receipt, Field, Plain, Receipt, Writer};
use super::{AgentResponse, AgentResult, ExecutionPort, PumpPort};
use crate::sse::protocol;
use serde_json::{json, Value};

pub(in crate::http) enum ExecutionStream {}

receipt! { StreamError<'a> {
    message: &'a str => "message",
} }
impl Receipt for StreamError<'_> {
    type Route = ExecutionStream;
}
impl Plain for StreamError<'_> {}

impl StreamError<'_> {
    const EVENT: &'static str = "error";

    fn wire_schema() -> Value {
        // Revision 2 accepts extra fields even though our writer is closed.
        let mut schema = Self::schema();
        if let Value::Object(fields) = &mut schema {
            fields.remove("additionalProperties");
        }
        schema
    }

    fn encode(self) -> Vec<u8> {
        let (_, payload) = Writer::<ExecutionStream>::metadata(200, self);
        protocol::frame(Self::EVENT, &codevalanche_projects::fs::json_stringify(&payload, false))
    }
}

pub(super) fn error(message: &str) -> Vec<u8> {
    StreamError { message }.encode()
}

// These two payloads already have wire owners. Never round-trip their escaped
// legacy UTF-16 through a JSON Value just to add the event line.
struct AgentEvent<'a> {
    port: &'a ExecutionPort,
    header: &'a Value,
}

impl AgentEvent<'_> {
    const EVENT: &'static str = "agent_event";

    fn schema() -> Value {
        json!({"$type":"CodevalancheAgentEvent"})
    }

    fn encode(self) -> AgentResult<Vec<u8>> {
        let data = self.port.encode_event(self.header)?;
        Ok(protocol::frame(Self::EVENT, &data))
    }
}

impl ExecutionPort {
    pub(super) fn event_frame(&self, header: &Value) -> AgentResult<Vec<u8>> {
        AgentEvent { port: self, header }.encode()
    }
}

pub(super) struct FinalResponse(pub(super) AgentResponse);

impl FinalResponse {
    const EVENT: &'static str = "final_response";

    fn schema() -> Value {
        json!({"$type":"CodevalancheAgentApiResponse"})
    }

    pub(super) fn encode(self) -> Vec<u8> {
        match String::from_utf8(self.0.body) {
            Ok(data) => protocol::frame(Self::EVENT, &data),
            Err(_) => error("agent_response_invalid"),
        }
    }
}

pub(super) const QUERY: &str = "RunStreamBodySchema";
pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "POST",
        "path": "/api/codevalanche-desktop/agent/runs/{runId}/run/stream",
        "action": "agent.run",
        "nativeSchema": QUERY,
        "request": {
            "$schema":"https://json-schema.org/draft/2020-12/schema",
            "type":"object",
            "properties":{
                "id":{"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "timestamp":{"anyOf":[{"type":"string","maxLength":128},{"type":"null"}]}
            },
            "additionalProperties":{}
        },
        "studio":{},
        "sse": {
            (AgentEvent::EVENT): AgentEvent::schema(),
            "projects_action": {"$type": "CodevalancheProjectsActionChange"},
            "heartbeat": {"$type": "CodevalancheAgentRunStreamHeartbeat"},
            "lagged": {"$type": "CodevalancheAgentLagged"},
            (StreamError::EVENT): StreamError::wire_schema(),
            (FinalResponse::EVENT): FinalResponse::schema()
        },
        "policy": {
            "limits": {
                "heldEvents":{"value":512,"unit":"events"},
                "decodeSlice":{"value":65536,"unit":"bytes"},
                "frame":{"value":1048576,"unit":"utf16CodeUnits"},
                "activityId":{"value":256,"unit":"utf16CodeUnits"}
            },
            "errors":["stream_run_missing_body","stream_run_no_final_response","stream_run_error","stream_run_incomplete_projection"],
            "deadlines":{"engine":{"value":null,"unit":"ms"},"clientAttempt":{"value":null,"unit":"ms"}}
        }
    })
}

#[cfg(test)]
#[path = "stream_contract/emissions_tests.rs"]
mod emissions;

#[cfg(test)]
pub(in crate::http::runs) fn verify_execution_stream() {
    emissions::verify();
    let contract: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, contract["operations"]["runs.execute.stream"]);
    assert_eq!(op["request"], schemas[QUERY]);
    assert_eq!(super::super::edge::schema(QUERY, &json!({}), "Invalid request body", None, &[])["ok"], true);
}
