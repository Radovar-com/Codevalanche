//! Operation metadata exported with the registered route. The deployed message
//! projection stays stable while Studio validates the full schemas below.
use super::{forms, questions, wire};
use super::super::{
    action_routes, command_receipts as headers, edge, query, recover, recovery_attempts,
    unwaited_approval,
};
use crate::runtime::{self, command_receipts, controls};
use serde_json::{json, Value};

fn limits() -> Value {
    let utf16 = |value: usize| json!({"value":value,"unit":"utf16"});
    let bytes = |value: usize| json!({"value":value,"unit":"bytes"});
    let items = |value: usize| json!({"value":value,"unit":"items"});
    json!({
        "id":{"value":wire::MAX_ID_SCALARS,"unit":"unicodeScalars"},
        "runId":{"value":query::READ_ID_MAX_SCALARS,"unit":"unicodeScalars"},
        "commandId":bytes(headers::COMMAND_ID_MAX_BYTES),
        "commandScope":bytes(headers::COMMAND_SCOPE_MAX_BYTES),
        "receiptCapacity":items(command_receipts::RECEIPT_LIMIT),
        "questions": items(questions::MAX_QUESTIONS),
        "questionId": bytes(questions::MAX_ID_ASCII_BYTES),
        "questionPrompt": utf16(questions::MAX_PROMPT_UTF16),
        "questionHeader": utf16(questions::MAX_HEADER_UTF16),
        "questionOptions": items(questions::MAX_OPTIONS),
        "optionLabel": utf16(questions::MAX_LABEL_UTF16),
        "optionDescription": utf16(questions::MAX_DESCRIPTION_UTF16),
        "renderedAnswer": utf16(questions::MAX_RENDERED_ANSWER_UTF16),
        "resumePrompt": utf16(unwaited_approval::PROMPT_MAX_UNITS),
        "elicitationFields": items(forms::MAX_FIELDS),
        "elicitationMessage": utf16(forms::MAX_TEXT),
        "elicitationServer": utf16(forms::MAX_SERVER_UTF16),
        "elicitationUrl": bytes(forms::MAX_URL_BYTES),
        "elicitationFieldName": bytes(forms::MAX_NAME_BYTES),
        "elicitationTitle": utf16(forms::MAX_TITLE_UTF16),
        "elicitationDescription": utf16(forms::MAX_DESCRIPTION_UTF16),
        "elicitationOptionValue": bytes(forms::MAX_ENUM_BYTES),
        "elicitationOptions": items(forms::MAX_ENUM_ITEMS),
        "elicitationInput":{"value":forms::MAX_INPUT_SCALARS,"unit":wire::MCP_INPUT_UNIT}
    })
}

fn deadlines() -> Value {
    let wait = |duration: std::time::Duration| json!({"value":duration.as_millis(),"unit":"ms"});
    json!({
        "engine":{"value":null,"unit":"ms"},
        "clientAttempt":{"value":action_routes::DECISION_CLIENT_ATTEMPT_MS,"unit":"ms"},
        "nativeReply":wait(controls::NATIVE_REPLY_WAIT),
        "actorExit":wait(controls::QUESTION_EXIT_WAIT),
        "recoveryLock":wait(recovery_attempts::LOCK_TIMEOUT),
        "recoveryStart":wait(recover::START_BOUND),
        "commandWait":wait(command_receipts::IN_FLIGHT_WAIT),
        "receiptLifetime":wait(command_receipts::RECEIPT_TTL),
        "cardLifetime":{"value":questions::CARD_LIFETIME_MS,"unit":"ms"}
    })
}

fn policy(request: &Value, response: &Value) -> Value {
    json!({
        "schemas":{"request":request,"response":response},
        "errors":[
            action_routes::RUN_ID_INVALID, action_routes::WORKSPACE_NOT_AUTHORIZED,
            headers::COMMAND_ID_INVALID,headers::COMMAND_ID_CONFLICT,headers::COMMAND_IN_PROGRESS,
            edge::INVALID_REQUEST_BODY,edge::INVALID_JSON,
            questions::MISSING_REQUEST,questions::MISSING_ANSWERS,
            format!("{},{}",questions::MISSING_REQUEST,questions::MISSING_ANSWERS),
            questions::ANSWER_INVALID,questions::IDENTITY_MISMATCH,questions::ALREADY_SETTLED,
            forms::CONTENT_INVALID,forms::CLOSED,controls::NATIVE_APPROVAL_NOT_DELIVERED,
            runtime::RUN_NOT_FOUND,runtime::RUN_OWNER_POISONED,runtime::RUN_TERMINAL
        ],
        "limits":limits(),
        "deadlines":deadlines(),
        "values":{
            "closedRequestErrors":[questions::IDENTITY_MISMATCH,questions::ALREADY_SETTLED,forms::CLOSED],
            "invalidFormErrors":[forms::CONTENT_INVALID],
            "questionPromptCodes":[questions::UNWORDED],
            "elicitationActions":forms::ACTIONS,
            "elicitationFormats":forms::FORMATS,
            "elicitationEmailPattern":[forms::EMAIL_PATTERN],
            "elicitationDatePattern":[forms::DATE_PATTERN],
            "elicitationDateTimePattern":[forms::DATE_TIME_PATTERN],
            "elicitationRules":forms::RULES,
            "terminalErrorPrefix":[runtime::TERMINAL_ERROR_PREFIX]
        }
    })
}

pub(super) fn operation() -> Value {
    let request = wire::request_schema();
    let response = wire::response_schema();
    let mut fields = request["properties"].clone();
    // The older protocol models both maps as open objects and does not
    // distinguish the two alternatives until the answer reaches the owner.
    fields["requestId"] = json!({"type":"string"});
    fields["answers"] = json!({"type":"object"});
    fields["elicitation"] = json!({"type":"object"});
    let reply = &response["properties"];
    json!({
        "method":action_routes::QUESTION.method,
        "path":action_routes::QUESTION.path,
        "action":action_routes::QUESTION.action,
        "request":{"type":"object","properties":fields,"additionalProperties":{}},
        "studio":{"required":request["required"]},
        "response":{
            "type":"object",
            "properties":{
                "details":{"type":"object","properties":{"field":{},"rule":{}}},
                "delivered":reply["delivered"],"resumed":reply["resumed"],
                "nextRunId":reply["nextRunId"]
            },
            "base":{"$type":"CodevalancheAgentApiResponse"}
        },
        "policy":policy(&request, &response)
    })
}
