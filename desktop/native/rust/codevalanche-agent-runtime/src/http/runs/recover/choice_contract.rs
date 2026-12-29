use super::{DECISIONS, DISPLAY_PROMPT_MAX_UNITS, INVALID_DECISION, OUTCOME_UNKNOWN, START_BOUND_MS};
use super::super::service::RECOVER_SCHEMA;
use serde_json::{json, Value};

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method":"POST", "path":"/api/codevalanche-desktop/agent/runs/{runId}/recover", "action":"agent.run",
        "nativeSchema":RECOVER_SCHEMA,
        "request":{
            "$schema":"https://json-schema.org/draft/2020-12/schema","type":"object",
            "properties":{
                "id":{"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "timestamp":{"anyOf":[{"type":"string","maxLength":128},{"type":"null"}]},
                "decision":{},"displayPrompt":{}
            },
            "additionalProperties":{}
        },
        "studio":{"fields":{"decision":{"enum":DECISIONS},"displayPrompt":{"type":"string"}},"required":["id","decision"]},
        "response":{"type":"object","properties":{"nextRunId":{"anyOf":[{"type":"string"},{"type":"null"}]}},"base":{"$type":"CodevalancheAgentApiResponse"}},
        "browser":{
            "params":{"runId":"id"},"payload":{"decision":"enum:continue,verify,repeat,stop","displayPrompt":"string","id":"id","timestamp":"string"},
            "requiredPayload":["decision"],"query":[],"kind":"http"
        },
        "policy":{
            "errors":[INVALID_DECISION,OUTCOME_UNKNOWN,"invalid_agent_protocol_response"],
            "limits":{"displayPrompt":{"value":DISPLAY_PROMPT_MAX_UNITS,"unit":"utf16CodeUnits"}},
            "deadlines":{"engineStart":{"value":START_BOUND_MS,"unit":"ms"},"clientAttempt":{"value":45000,"unit":"ms"}}
        }
    })
}

#[cfg(test)]
pub(in crate::http::runs) fn verify_choice() {
    let wire: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
    let mut op = (operation_contract().export)();
    op.as_object_mut().unwrap().remove("policy").unwrap();
    assert_eq!(op, wire["operations"]["runs.recover"]);
    assert_eq!(op["request"], schemas[RECOVER_SCHEMA]);
    assert_eq!(super::START_BOUND.as_millis(), u128::from(START_BOUND_MS));
}
