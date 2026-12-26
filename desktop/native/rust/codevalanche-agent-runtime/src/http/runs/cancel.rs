//! Stop reads one press and returns the native receipt for that exact run.
use super::{
    action_routes::{CANCEL, RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED},
    command_receipts as headers, edge, query,
    service::{api_error, encoded, reply},
};
use crate::{
    http::{response::AgentResponse, AgentRequest},
    kernel::RunStatus,
    runtime::{
        cancellation::{
            DURABLE_CANCEL_TICK, DURABLE_CANCEL_WINDOW, INVALID_CURSOR, NO_LONGER_CURRENT,
            STARTED_AFTER_PRESS,
        },
        command_receipts::{IN_FLIGHT_WAIT, RECEIPT_LIMIT, RECEIPT_TTL},
        CancelOutcome, QueuePauseOutcome, TERMINAL_ERROR_PREFIX as TERMINAL_PREFIX,
    },
    AgentContext, AgentError, AgentResult,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub(super) const BODY_SCHEMA: &str = "CancelBodySchema";
use super::edge::INVALID_REQUEST_BODY as INVALID_BODY;

pub(super) static REQUEST_SCHEMA: std::sync::LazyLock<Value> =
    std::sync::LazyLock::new(request_schema);
const INVALID_TIME: &str = "stop_press_time_invalid";
const DEFAULT_REASON: &str = "user";
const REQUEST_ID_MAX: usize = 512;
const TIME_MAX: usize = 128;
const EPOCH_MIN: usize = 1;
const EPOCH_MAX: usize = 128;
const SEQ_MIN: u64 = 1;
const SEQ_MAX: u64 = 9_007_199_254_740_991;
const REASON_MAX: usize = 4096;
const ATTEMPT_MS: u64 = 8_000;
const TIMEOUT_RETRIES: usize = 1;

fn nullable_text(max: usize) -> Value {
    json!({"anyOf":[{"type":"string","maxLength":max},{"type":"null"}]})
}

// The field names drive both Serde and the two generated input projections.
// Validation precedes deserialization so the existing issue paths survive.
macro_rules! cancel_body {
    ($($(#[$attr:meta])* $field:ident : $ty:ty => $name:literal, $rule:expr, $browser:expr;)+) => {
        #[derive(Deserialize)]
        struct CancelRequest<'a> {
            $($(#[$attr])* #[serde(rename = $name)] $field: Option<$ty>,)+
        }
        fn request_schema() -> Value {
            json!({
                "$schema":"https://json-schema.org/draft/2020-12/schema",
                "type":"object", "properties":{ $($name: $rule),+ },
                "additionalProperties":{}
            })
        }
        fn browser_payload() -> Value {
            json!({ $($name: $browser),+ })
        }
    };
}

cancel_body! {
    #[serde(borrow)] id: &'a str => "id", nullable_text(REQUEST_ID_MAX), "id";
    #[serde(borrow)] _timestamp: &'a str => "timestamp", nullable_text(TIME_MAX), "string";
    #[serde(borrow)] pressed_at: &'a str => "pressedAt", nullable_text(TIME_MAX), "string";
    #[serde(borrow)] view_epoch: &'a str => "viewEpoch",
        json!({"type":"string","minLength":EPOCH_MIN,"maxLength":EPOCH_MAX}),
        format!("boundedText:{EPOCH_MAX}");
    view_seq: u64 => "viewSeq",
        json!({"type":"integer","minimum":SEQ_MIN,"maximum":SEQ_MAX}), "integer";
    #[serde(borrow)] reason: &'a str => "reason", nullable_text(REASON_MAX), "string";
    _auto_cancel_if_safe: bool => "autoCancelIfSafe", json!({"type":["boolean","null"]}), "boolean";
}

pub(super) struct CancelPress {
    pub(super) context: AgentContext,
    pub(super) reason: String,
    pub(super) pressed_at_ms: Option<i64>,
    pub(super) view_cursor: Option<(String, u64)>,
}

enum PressFailure {
    InvalidTime,
    InvalidCursor,
}

impl PressFailure {
    fn code(&self) -> &'static str {
        match self {
            Self::InvalidTime => INVALID_TIME,
            Self::InvalidCursor => INVALID_CURSOR,
        }
    }

    fn response(self, ctx: &AgentContext, id: &str) -> AgentResponse {
        let code = self.code();
        api_error(200, ctx, id, AgentError::new(400, code, code), false)
    }
}

pub(super) fn cancel_press(
    ctx: &AgentContext,
    id: &str,
    request: &AgentRequest,
) -> Result<CancelPress, AgentResponse> {
    let parsed = edge::object(&request.body, true);
    if parsed["ok"] != true {
        return Err(reply(400, parsed["body"].clone(), false));
    }
    let parsed = edge::schema(BODY_SCHEMA, &parsed["body"], INVALID_BODY, None, &[]);
    if parsed["ok"] != true {
        return Err(reply(400, parsed["body"].clone(), false));
    }
    let body = CancelRequest::deserialize(&parsed["body"])
        .map_err(|_| reply(400, json!({"ok":false,"error":INVALID_BODY}), false))?;
    let mut context = ctx.clone();
    if let Some(request_id) = body.id.filter(|s| !s.is_empty()) {
        context.request_id = request_id.into();
    }
    // A timestamp can veto the target, never select another run.
    let pressed_at_ms = body.pressed_at.map(|text| {
        crate::journal_compaction::parse_iso(text)
            .ok_or_else(|| PressFailure::InvalidTime.response(&context, id))
    }).transpose()?;
    // The edge normalizes mathematically integral JSON numbers before decoding.
    let cursor = body.view_epoch.zip(body.view_seq);
    if (body.view_epoch.is_some() || body.view_seq.is_some())
        && (cursor.is_none() || pressed_at_ms.is_none())
    {
        return Err(PressFailure::InvalidCursor.response(&context, id));
    }
    Ok(CancelPress {
        context,
        reason: body.reason.filter(|s| !s.is_empty()).unwrap_or(DEFAULT_REASON).to_owned(),
        pressed_at_ms,
        view_cursor: cursor.map(|(epoch, seq)| (epoch.to_owned(), seq)),
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CancelReceipt<'a> {
    request_id: &'a str,
    ok: bool,
    run_id: &'a str,
    queue_pause: &'a QueuePauseOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    stopped_run_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    answer_kept: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
}

pub(super) fn cancel_answer(
    context: &AgentContext,
    id: &str,
    outcome: CancelOutcome,
) -> AgentResult<AgentResponse> {
    // A pause receipt survives a refusal. A successful request can still
    // have a pending, interrupted or completed state.
    let result = outcome.result.as_ref();
    let receipt = CancelReceipt {
        request_id: &context.request_id,
        ok: result.is_ok(),
        run_id: id,
        queue_pause: &outcome.queue_pause,
        stopped_run_id: outcome.stopped_run_id.as_deref(),
        answer_kept: outcome.answer_kept.then_some(true),
        error: result.err().map(|error| error.message.as_str()),
    };
    encoded(200, json!(receipt), result.ok(), &[], false)
}

fn response_schema() -> Value {
    // successorKept is accepted on older replies. The current producer
    // never synthesizes it or a queue receipt for a preflight refusal.
    json!({
        "type":"object",
        "properties":{
            "queuePause":{
                "type":"object",
                "properties":{
                    "attempted":{"type":"boolean"},
                    "paused":{"type":"boolean"},
                    "error":{"anyOf":[{"type":"string"},{"type":"null"}]}
                },
                "required":["attempted","paused","error"]
            },
            "answerKept":{"const":true},
            "stoppedRunId":{"type":"string"},
            "successorKept":{"type":"string"}
        },
        "base":{"$type":"CodevalancheAgentApiResponse"}
    })
}

fn receipt_schema(wire: &Value) -> Value {
    // Older engines may omit IDs and the pause. Unknown statuses carry no
    // confirmation. Every supplied ID is also checked against the route.
    let mut fields = wire["properties"].clone();
    fields["ok"] = json!({"type":"boolean"});
    fields["requestId"] = json!({"type":"string"});
    fields["runId"] = json!({"type":["string","null"]});
    fields["state"] = json!({
        "type":"object","required":["status"],
        "properties":{"runId":{"type":"string"},"status":{"type":"string"}}
    });
    fields["error"] = json!({"type":["string","null"]});
    fields["issues"] = json!({"type":"array","items":{
        "type":"object","required":["code","path","message"],
        "properties":{
            "code":{"type":"string"},"message":{"type":"string"},
            "path":{"type":"array","items":{"type":["string","integer"]}}
        }
    }});
    let pause = &mut fields["queuePause"];
    let variant = |attempted: bool, paused: bool, error: Value| json!({
        "type":"object", "required":["attempted","paused","error"],
        "properties":{"attempted":{"const":attempted},"paused":{"const":paused},"error":error}
    });
    let failed = variant(true, false, pause["properties"]["error"].clone());
    pause["anyOf"] = json!([
        variant(false, false, json!({"type":"null"})),
        variant(true, true, json!({"type":"null"})),
        failed
    ]);
    json!({
        "type":"object","properties":fields,"required":["ok"],
        "anyOf":[
            {"type":"object","properties":{"ok":{"const":true},
                "error":{"anyOf":[{"const":""},{"type":"null"}]}},"required":["ok"]},
            {"type":"object","properties":{"ok":{"const":false},"error":{"type":"string"}},
                "required":["ok","error"]}
        ]
    })
}

pub(super) fn operation_contract() -> Value {
    let request = &*REQUEST_SCHEMA;
    let response = response_schema();
    let scalars = |value: usize| json!({"value":value,"unit":"unicodeScalars"});
    let items = |value: u64| json!({"value":value,"unit":"items"});
    let ms = |value: u128| json!({"value":value,"unit":"ms"});
    json!({
        "method":CANCEL.method, "path":CANCEL.path, "action":CANCEL.action,
        "nativeSchema":BODY_SCHEMA,
        "request":request,
        "studio":{"required":["id","reason","autoCancelIfSafe"]},
        "response":response,
        "browser":{
            "params":{"runId":"id"}, "payload":browser_payload(),
            "requiredPayload":[], "query":[], "kind":"http"
        },
        "policy":{
            "schemas":{"request":request,"response":receipt_schema(&response)},
            "errors":[
                RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED,
                headers::COMMAND_ID_INVALID, headers::COMMAND_ID_CONFLICT, headers::COMMAND_IN_PROGRESS,
                INVALID_BODY, edge::INVALID_JSON, PressFailure::InvalidTime.code(), PressFailure::InvalidCursor.code(),
                STARTED_AFTER_PRESS, NO_LONGER_CURRENT, TERMINAL_PREFIX
            ],
            "limits":{
                "runId":scalars(query::READ_ID_MAX_SCALARS),
                "commandId":{"value":headers::COMMAND_ID_MAX_BYTES,"unit":"bytes"},
                "commandScope":{"value":headers::COMMAND_SCOPE_MAX_BYTES,"unit":"bytes"},
                "issues":items(edge::MAX_ISSUES as u64),
                "issuePath":items(edge::MAX_ISSUE_PATH as u64),
                "issueKeyPrefix":{"value":edge::MAX_ISSUE_KEY_UTF16,"unit":"utf16"},
                "issueMessagePrefix":{"value":edge::MAX_ISSUE_MESSAGE_UTF16,"unit":"utf16"},
                "id":scalars(REQUEST_ID_MAX),
                "timestamp":scalars(TIME_MAX),
                "pressedAt":scalars(TIME_MAX),
                "viewEpochMin":scalars(EPOCH_MIN),
                "viewEpoch":scalars(EPOCH_MAX),
                "viewSeqMin":items(SEQ_MIN),
                "viewSeq":items(SEQ_MAX),
                "reason":scalars(REASON_MAX),
                "timeoutRetries":items(TIMEOUT_RETRIES as u64),
                "commandReceipts":items(RECEIPT_LIMIT as u64)
            },
            "deadlines":{
                "engine":{"value":null,"unit":"ms"},
                "clientAttempt":ms(u128::from(ATTEMPT_MS)),
                "commandWait":ms(IN_FLIGHT_WAIT.as_millis()),
                "receiptTtl":ms(RECEIPT_TTL.as_millis()),
                "durableCancelWindow":ms(DURABLE_CANCEL_WINDOW.as_millis()),
                "durableCancelTick":ms(DURABLE_CANCEL_TICK.as_millis())
            },
            "values":{
                "defaultReason":[DEFAULT_REASON],
                "terminalErrorPrefix":[TERMINAL_PREFIX],
                "targetStartedAfterPress":[STARTED_AFTER_PRESS],
                "pendingStatus":[RunStatus::CancelRequested.wire()],
                "confirmedStatus":[RunStatus::Cancelled.wire()]
            }
        }
    })
}
#[cfg(test)]
#[path = "cancel_tests.rs"]
mod tests;
