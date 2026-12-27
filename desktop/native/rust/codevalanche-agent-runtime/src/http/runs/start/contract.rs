//! Start owns both its JSON admission and the optional Send stream.
//! The observer lifetime is renewable. It is not a timeout for execution.
use super::reply::response_schema;
use super::{
    BINDING_MISMATCH, BUSY, LINEAGE_INVALID, LINEAGE_MISSING, LINEAGE_SCOPE,
    PROMPT_NOT_PERSISTED, QUEUE_CLAIM_ACTIVE,
};
use super::super::{edge::INVALID_REQUEST_BODY, listing::RUNS_PATH};
use crate::sse::pump::OBSERVATION_MAX_MS;
use serde_json::{json, Value};

pub(super) const SCHEMA: &str = "StartRunBodySchema";

// What the browser bridge may send, as its own table lists it.
fn browser() -> Value {
    serde_json::from_str(include_str!("browser.json")).unwrap_or_default()
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "POST",
        "path": RUNS_PATH,
        "action": "agent.run",
        "nativeSchema": SCHEMA,
        "request": {
            "$schema": "https://json-schema.org/draft/2020-12/schema",
            "type": "object",
            "properties": {
                "id": {"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "timestamp": {"anyOf":[{"type":"string","maxLength":128},{"type":"null"}]},
                "admissionKey": {"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "incidentId": {"type":"string","maxLength":128,"pattern":"^[A-Za-z0-9_-]{1,128}$"},
                "send": {
                    "type": "object",
                    "properties": {
                        "voiceTurn": {"type":"boolean"},
                        "capabilityId": {"enum":["external_agent.run"]},
                        "providerId": {"enum":["external-agent"]},
                        "toolInput": {
                            "type": "object",
                            "properties": {
                                "workspaceRoot": {"type":"string"},
                                "prompt": {"type":"string"},
                                "displayPrompt": {"type":"string"},
                                "selectedModelId": {"type":"string"},
                                "modelChoice": {"type":"object"},
                                "reasoningEffort": {"type":"string"},
                                "mode": {"enum":["chat","write","evaluate","plan"]},
                                "nativePermission": {"type":["object","null"]},
                                "nativeParameter": {"type":["object","null"]},
                                "executionContext": {"type":["object","null"]},
                                "submittedAt": {"type":"string"},
                                "attachmentBatchId": {"type":"string"},
                                "attachmentIds": {"type":"array","items":{"type":"string"}}
                            },
                            "required": ["workspaceRoot","prompt"],
                            "additionalProperties": false
                        }
                    },
                    "required": ["voiceTurn","capabilityId","providerId","toolInput"],
                    "additionalProperties": false
                },
                "retryOfRunId": {"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                "workspace": {
                    "anyOf": [
                        {
                            "type": "object",
                            "properties": {
                                "id": {"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                                "rootRef": {"anyOf":[{"type":"string","maxLength":4096},{"type":"null"}]},
                                "conversationId": {"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]}
                            },
                            "additionalProperties": {}
                        },
                        {"type":"null"}
                    ]
                },
                "engine": {
                    "anyOf": [
                        {
                            "type": "object",
                            "properties": {
                                "selectedModelId": {"anyOf":[{"type":"string","maxLength":512},{"type":"null"}]},
                                "reasoningEffort": {"anyOf":[{"type":"string","maxLength":64},{"type":"null"}]}
                            },
                            "additionalProperties": {}
                        },
                        {"type":"null"}
                    ]
                }
            },
            "additionalProperties": {}
        },
        "studio": {
            "fields": {
                "acceptedPrompt": {"type":"string"},
                "nativePermission": {},
                "nativeParameter": {},
                "executionContext": {},
                "goal": {}
            },
            "workspaceFields": {"queueClaim":{},"queueRequest":{}},
            "required": ["id","acceptedPrompt","workspace"]
        },
        "response": (response_schema()),
        "sse": {
            "send_receipt": {
                "$ref": "#/operations/runs.start/response",
                "properties": {
                    "ok": {"const":true},
                    "requestId": {"type":"string"},
                    "runId": {"type":"string"},
                    "decisionVersion": {"const":1},
                    "state": {
                        "type": "object",
                        "$type": "NonNullable<CodevalancheAgentApiResponse[\"state\"]>"
                    }
                },
                "required": ["ok","requestId","runId","incidentId","state","receipt"]
            },
            "agent_event": {"$type":"CodevalancheAgentEvent"},
            "run_decisions": {
                "type": "object",
                "properties": {
                    "runId": {"type":"string"},
                    "stateSeq": {"type":"integer","minimum":1},
                    "decisions": {
                        "anyOf": [
                            {"type":"null"},
                            {
                                "type": "object",
                                "properties": {
                                    "status": {"$type":"CodevalancheAgentRunStatus"},
                                    "cancelRequested": {"type":"boolean"},
                                    "pendingApprovalIds": {"type":"array","items":{"type":"string"}},
                                    "requestedApprovalToolIds": {"type":"array","items":{"type":"string"}},
                                    "question": {
                                        "$type": "Pick<NonNullable<NonNullable<CodevalancheAgentApiResponse[\"state\"]>[\"pendingUserQuestion\"]>, \"requestId\" | \"toolCallId\" | \"providerId\" | \"status\"> | null"
                                    },
                                    "planId": {"type":["string","null"]},
                                    "runningExternalToolCallId": {"type":["string","null"]},
                                    "activeTool": {
                                        "$type": "Pick<NonNullable<CodevalancheAgentApiResponse[\"state\"]>[\"toolCalls\"][number], \"capabilityId\" | \"cancelPolicy\"> | null"
                                    }
                                },
                                "required": [
                                    "status",
                                    "cancelRequested",
                                    "pendingApprovalIds",
                                    "requestedApprovalToolIds",
                                    "question",
                                    "planId",
                                    "runningExternalToolCallId",
                                    "activeTool"
                                ]
                            }
                        ]
                    }
                },
                "required": ["runId","stateSeq","decisions"]
            },
            "run_state": {
                "type": "object",
                "properties": {
                    "runId": {"type":"string"},
                    "stateSeq": {"type":"integer","minimum":1},
                    "partial": {"type":"boolean"},
                    "state": {
                        "$type": "Pick<NonNullable<CodevalancheAgentApiResponse[\"state\"]>, \"status\" | \"cancelRequested\" | \"stopBoundary\">"
                    },
                    "status": {"$type":"CodevalancheAgentRunStatus"},
                    "cancelRequested": {"type":"boolean"},
                    "pendingApprovalIds": {"anyOf":[{"type":"null"},{"type":"array","items":{"type":"string"}}]},
                    "pendingUserQuestion": {
                        "$type": "NonNullable<CodevalancheAgentApiResponse[\"state\"]>[\"pendingUserQuestion\"]"
                    },
                    "recovery": {"$type":"NonNullable<CodevalancheAgentApiResponse[\"state\"]>[\"recovery\"]"}
                },
                "required": [
                    "runId",
                    "stateSeq",
                    "partial",
                    "status",
                    "cancelRequested",
                    "pendingApprovalIds",
                    "pendingUserQuestion",
                    "recovery"
                ]
            },
            "projects_action": {"$type":"CodevalancheProjectsActionChange"},
            "heartbeat": {"$type":"CodevalancheAgentRunStreamHeartbeat"},
            "lagged": {"$type":"CodevalancheAgentLagged"},
            "error": {"type":"object","properties":{"message":{"type":"string"}},"required":["message"]},
            "final_response": {
                "base": {"$type":"CodevalancheAgentApiResponse"},
                "type": "object",
                "properties": {
                    "runId": {"type":"string"},
                    "headSeq": {"type":"integer","minimum":0},
                    "nativeTerminalOutcome": {"enum":["succeeded","failed","stopped"]},
                    "assistantBodySha256": {"type":"string","pattern":"^[0-9a-f]{64}$"},
                    "usageRateLimit": {
                        "type": "object",
                        "properties": {
                            "providerId": {"type":"string"},
                            "fiveHourStatus": {"type":["string","null"]},
                            "fiveHourResetsAt": {"type":["number","null"]},
                            "rateLimitType": {"type":["string","null"]},
                            "rateLimitObservedAt": {"type":["number","null"]}
                        },
                        "required": ["providerId"]
                    }
                },
                "required": ["runId","headSeq"]
            }
        },
        "browser": (browser()),
        "policy": {
            "limits": {"decisionFrame":{"value":65536,"unit":"bytes"}},
            "deadlines": {
                "firstReceipt": {"value":45000,"unit":"ms"},
                "observationRenewal": {"value":OBSERVATION_MAX_MS,"unit":"ms"}
            },
            "values": {"busy":BUSY,"successStatus":200},
            "errors": [
                INVALID_REQUEST_BODY,
                QUEUE_CLAIM_ACTIVE,
                BINDING_MISMATCH,
                PROMPT_NOT_PERSISTED,
                LINEAGE_INVALID,
                LINEAGE_MISSING,
                LINEAGE_SCOPE,
                "send_command_invalid",
                "codevalanche_agent_run_workspace_root_required",
                "codevalanche_agent_run_caller_required",
                "recovery_attempt_cancelled",
                "start_request_conflict",
                "send_observation_renew"
            ]
        }
    })
}

#[cfg(test)]
#[test]
fn start_body_matches_the_native_parser() {
    let schemas: Value = serde_json::from_str(include_str!("../../input_schemas.json")).unwrap();
    assert_eq!((operation_contract().export)()["request"], schemas[SCHEMA]);
}
