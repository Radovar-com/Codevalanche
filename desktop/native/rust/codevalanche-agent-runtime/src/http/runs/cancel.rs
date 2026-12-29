//! Stop reads one press and returns the native receipt for that exact run.
#[cfg(test)]
use super::action_reply::mutations::{choose, Source};
use super::{
    action_contract::{ActionContract, ActionPolicy, ACTION_SUCCESS_STATUS},
    action_reply::{receipt, state_schema, writers, Field, Flag, Stop, Writer},
    action_routes::{CANCEL, RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED},
    command_receipts as headers, edge, query,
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
    AgentContext, AgentResult,
};
use serde::Deserialize;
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

// Each closed field kind owns its Serde field, JSON schema and browser format.
// A field cannot change Rust type, wire schema or browser converter independently.
macro_rules! cancel_field {
    (@struct [ $($out:tt)* ]) => {
        #[derive(Deserialize)]
        struct CancelRequest<'a> {
            $($out)*
        }
    };
    (@struct [ $($out:tt)* ] $field:ident => $name:literal : nullable_id($max:expr); $($rest:tt)*) => {
        cancel_field!(@struct [ $($out)* #[serde(borrow)] #[serde(rename = $name)] $field: Option<&'a str>, ] $($rest)*);
    };
    (@struct [ $($out:tt)* ] $field:ident => $name:literal : nullable_text($max:expr); $($rest:tt)*) => {
        cancel_field!(@struct [ $($out)* #[serde(borrow)] #[serde(rename = $name)] $field: Option<&'a str>, ] $($rest)*);
    };
    (@struct [ $($out:tt)* ] $field:ident => $name:literal : bounded_text($min:expr, $max:expr); $($rest:tt)*) => {
        cancel_field!(@struct [ $($out)* #[serde(borrow)] #[serde(rename = $name)] $field: Option<&'a str>, ] $($rest)*);
    };
    (@struct [ $($out:tt)* ] $field:ident => $name:literal : safe_u64($min:expr, $max:expr); $($rest:tt)*) => {
        cancel_field!(@struct [ $($out)* #[serde(rename = $name)] $field: Option<u64>, ] $($rest)*);
    };
    (@struct [ $($out:tt)* ] $field:ident => $name:literal : nullable_bool; $($rest:tt)*) => {
        cancel_field!(@struct [ $($out)* #[serde(rename = $name)] $field: Option<bool>, ] $($rest)*);
    };
    (@struct [ $($out:tt)* ] $($unknown:tt)+) => {
        compile_error!("Unsupported Stop request field specification");
    };
    (@schema nullable_id($max:expr)) => {{
        let max: usize = $max;
        json!({"anyOf":[{"type":"string","maxLength":max},{"type":"null"}]})
    }};
    (@schema nullable_text($max:expr)) => {{
        let max: usize = $max;
        json!({"anyOf":[{"type":"string","maxLength":max},{"type":"null"}]})
    }};
    (@schema bounded_text($min:expr, $max:expr)) => {{
        let (min, max): (usize, usize) = ($min, $max);
        json!({"type":"string","minLength":min,"maxLength":max})
    }};
    (@schema safe_u64($min:expr, $max:expr)) => {{
        let (min, max): (u64, u64) = ($min, $max);
        json!({"type":"integer","minimum":min,"maximum":max})
    }};
    (@schema nullable_bool) => {
        json!({"type":["boolean","null"]})
    };
    (@schema $($unknown:tt)*) => {
        compile_error!("Unsupported Stop request field specification")
    };
    (@browser nullable_id($max:expr)) => { "id" };
    (@browser nullable_text($max:expr)) => { "string" };
    (@browser bounded_text($min:expr, $max:expr)) => {{
        let max: usize = $max;
        format!("boundedText:{max}")
    }};
    (@browser safe_u64($min:expr, $max:expr)) => { "integer" };
    (@browser nullable_bool) => { "boolean" };
    (@browser $($unknown:tt)*) => {
        compile_error!("Unsupported Stop request field specification")
    };
}

// Validation precedes deserialization so the existing issue paths survive.
macro_rules! cancel_body {
    ($($field:ident => $name:literal : $kind:ident $(($($arg:tt)*))?;)+) => {
        cancel_field!(@struct [] $($field => $name : $kind $(($($arg)*))?;)+);
        fn request_schema() -> Value {
            let mut properties = serde_json::Map::new();
            $(properties.insert($name.into(), cancel_field!(@schema $kind $(($($arg)*))?));)+
            json!({
                "$schema":"https://json-schema.org/draft/2020-12/schema",
                "type":"object", "properties":Value::Object(properties),
                "additionalProperties":{}
            })
        }
        fn browser_payload() -> Value {
            let mut payload = serde_json::Map::new();
            $(payload.insert($name.into(), Value::from(cancel_field!(@browser $kind $(($($arg)*))?)));)+
            Value::Object(payload)
        }
    };
    ($($unknown:tt)*) => {
        compile_error!("Unsupported Stop request field specification");
    };
}

cancel_body! {
    id => "id": nullable_id(REQUEST_ID_MAX);
    _timestamp => "timestamp": nullable_text(TIME_MAX);
    pressed_at => "pressedAt": nullable_text(TIME_MAX);
    view_epoch => "viewEpoch": bounded_text(EPOCH_MIN, EPOCH_MAX);
    view_seq => "viewSeq": safe_u64(SEQ_MIN, SEQ_MAX);
    reason => "reason": nullable_text(REASON_MAX);
    _auto_cancel_if_safe => "autoCancelIfSafe": nullable_bool;
}

pub(super) struct CancelPress {
    pub(super) context: AgentContext,
    pub(super) reason: String,
    pub(super) pressed_at_ms: Option<i64>,
    pub(super) view_cursor: Option<(String, u64)>,
}

// An absent body is accepted. A non-object has no issues member. Malformed
// JSON and schema failures keep the bounded issues supplied by the edge.
#[derive(serde::Serialize, Deserialize)]
#[serde(untagged)]
enum PathPart<'a> {
    Key(&'a str),
    Index(u64),
    Signed(i64),
}

#[derive(serde::Serialize)]
pub(super) struct IssuePath<'a>(Vec<PathPart<'a>>);

impl Field for IssuePath<'_> {
    fn schema() -> Value {
        json!({"type":"array","items":{"type":["string","integer"]}})
    }
}

receipt! {
    CancelIssue<'a> {
        code: &'a str => "code",
        path: IssuePath<'a> => "path",
        message: &'a str => "message",
    }
}

#[derive(serde::Serialize)]
pub(in crate::http) struct CancelIssues<'a>(Vec<CancelIssue<'a>>);

impl Field for CancelIssues<'_> {
    fn schema() -> Value {
        json!({"type":"array","items":CancelIssue::schema()})
    }
}

impl<'a> CancelIssues<'a> {
    pub(in crate::http) fn from_edge(value: &'a Value) -> Option<Self> {
        let rows = value.as_array()?;
        let mut issues = Vec::with_capacity(rows.len());
        for row in rows {
            issues.push(CancelIssue {
                code: row["code"].as_str()?,
                path: IssuePath(Vec::<PathPart<'a>>::deserialize(&row["path"]).ok()?),
                message: row["message"].as_str()?,
            });
        }
        Some(Self(issues))
    }
}

receipt! {
    BodyRefusal<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        optional {
            issues: CancelIssues<'a> => "issues",
        }
    }
}

receipt! {
    PressRefusal<'a> {
        request_id: &'a str => "requestId",
        ok: Flag<false> => "ok",
        run_id: &'a str => "runId",
        error: &'a str => "error",
    }
}

type Reply = Writer<Stop>;
writers! { Stop {
    CancelReceipt: Projected,
    BodyRefusal: Plain,
    PressRefusal: Plain,
} }

fn invalid_body(issues: Option<&Value>) -> AgentResponse {
    Reply::send(400, BodyRefusal {
        ok: Flag::<false>,
        error: INVALID_BODY,
        issues: issues.and_then(CancelIssues::from_edge),
    })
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
        Reply::send(ACTION_SUCCESS_STATUS, PressRefusal {
            request_id: &ctx.request_id,
            ok: Flag::<false>,
            run_id: id,
            error: self.code(),
        })
    }
}

pub(super) fn cancel_press(
    ctx: &AgentContext,
    id: &str,
    request: &AgentRequest,
) -> Result<CancelPress, AgentResponse> {
    let parsed = edge::object(&request.body, true);
    if parsed["ok"] != true {
        return Err(invalid_body(parsed["body"].get("issues")));
    }
    let parsed = edge::schema(BODY_SCHEMA, &parsed["body"], INVALID_BODY, None, &[]);
    if parsed["ok"] != true {
        return Err(invalid_body(parsed["body"].get("issues")));
    }
    let body = CancelRequest::deserialize(&parsed["body"])
        .map_err(|_| invalid_body(None))?;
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

// Keep the runtime outcome private to the owner. Its borrowed transport
// projection controls both Serde and the exported response properties.
receipt! {
    Pause<'a> {
        attempted: bool => "attempted",
        paused: bool => "paused",
        error: Option<&'a str> => "error",
    }
}

receipt! {
    CancelReceipt<'a> {
        request_id: &'a str => "requestId",
        ok: bool => "ok",
        run_id: &'a str => "runId",
        queue_pause: Pause<'a> => "queuePause",
        optional {
            stopped_run_id: &'a str => "stoppedRunId",
            answer_kept: Flag<true> => "answerKept",
            error: &'a str => "error",
        }
    }
}

pub(super) fn cancel_answer(
    context: &AgentContext,
    id: &str,
    outcome: CancelOutcome,
) -> AgentResult<AgentResponse> {
    // A pause receipt survives a refusal. A successful request can still
    // have a pending, interrupted or completed state.
    let result = outcome.result.as_ref();
    let QueuePauseOutcome { attempted, paused, error } = &outcome.queue_pause;
    let pause_error = error.as_deref();
    #[cfg(test)]
    let pause_error = choose(Source::LostPauseError, pause_error, None);
    let receipt = CancelReceipt {
        request_id: &context.request_id,
        ok: result.is_ok(),
        run_id: id,
        queue_pause: Pause {
            attempted: *attempted,
            paused: *paused,
            error: pause_error,
        },
        stopped_run_id: outcome.stopped_run_id.as_deref(),
        answer_kept: outcome.answer_kept.then_some(Flag::<true>),
        error: result.err().map(|error| error.message.as_str()),
    };
    Reply::send_state(ACTION_SUCCESS_STATUS, receipt, result.ok())
}

fn response_schema(receipt: &Value) -> Value {
    // Keep the revision-2 open object and its original key order. The
    // producer never emits successorKept or a pause on preflight refusal.
    let fields = &receipt["properties"];
    let pause = &fields["queuePause"];
    json!({
        "type":receipt["type"],
        "properties":{
            "queuePause":{
                "type":pause["type"],
                "properties":pause["properties"],
                "required":pause["required"]
            },
            "answerKept":fields["answerKept"],
            "stoppedRunId":fields["stoppedRunId"],
            "successorKept":<&str as Field>::schema()
        },
        "base":{"$type":"CodevalancheAgentApiResponse"}
    })
}

fn receipt_schema(receipt: &Value, wire: &Value) -> Value {
    // Older engines may omit IDs and the pause. Unknown statuses carry no
    // confirmation. Every supplied ID is also checked against the route.
    let source = &receipt["properties"];
    let nullable = |field: &Value| json!({"type":[field["type"],"null"]});
    let mut fields = wire["properties"].clone();
    fields["ok"] = source["ok"].clone();
    fields["requestId"] = source["requestId"].clone();
    fields["runId"] = nullable(&source["runId"]);
    fields["state"] = state_schema();
    fields["error"] = nullable(&source["error"]);
    // The historical reader accepts extra issue fields. Keep its original
    // ordering without changing the exact shape of the typed native writer.
    let invalid = BodyRefusal::schema();
    let press = PressRefusal::schema();
    let issues = &invalid["properties"]["issues"];
    let item = &issues["items"];
    let properties = &item["properties"];
    fields["issues"] = json!({"type":issues["type"],"items":{
        "type":item["type"],"required":item["required"],
        "properties":{
            "code":properties["code"],"message":properties["message"],
            "path":properties["path"]
        }
    }});
    let pause = &mut fields["queuePause"];
    let variant = |attempted: bool, paused: bool, error: Value| json!({
        "type":"object", "required":source["queuePause"]["required"],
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
            {"type":"object","properties":{"ok":press["properties"]["ok"],"error":invalid["properties"]["error"]},
                "required":["ok","error"]}
        ]
    })
}

pub(super) fn operation_contract() -> ActionContract {
    use codevalanche_projects::studio::history;
    use crate::runtime;
    let request = &*REQUEST_SCHEMA;
    let receipt = CancelReceipt::schema();
    let response = response_schema(&receipt);
    let scalars = |value: usize| json!({"value":value,"unit":"unicodeScalars"});
    let items = |value: u64| json!({"value":value,"unit":"items"});
    let ms = |value: u128| json!({"value":value,"unit":"ms"});
    ActionContract {
        route: CANCEL,
        native_schema: Some(BODY_SCHEMA),
        wire_request: request.clone(),
        required: json!(["id","reason","autoCancelIfSafe"]),
        wire_response: response.clone(),
        browser: Some(json!({
            "params":{"runId":"id"}, "payload":browser_payload(),
            "requiredPayload":[], "query":[], "kind":"http"
        })),
        policy: ActionPolicy {
            request: request.clone(),
            response: receipt_schema(&receipt, &response),
            errors: [
                RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED,
                headers::COMMAND_ID_INVALID, headers::COMMAND_ID_CONFLICT, headers::COMMAND_IN_PROGRESS,
                INVALID_BODY, edge::INVALID_JSON, PressFailure::InvalidTime.code(), PressFailure::InvalidCursor.code(),
                STARTED_AFTER_PRESS, NO_LONGER_CURRENT, TERMINAL_PREFIX,
                runtime::RUN_NOT_FOUND, runtime::RUN_OWNER_POISONED,
                runtime::cancellation::LEASE_INVALID, runtime::cancellation::LEASE_HELD,
            ].into_iter().map(str::to_owned).collect(),
            limits: json!({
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
            }),
            deadlines: json!({
                "engine":{"value":null,"unit":"ms"},
                "clientAttempt":ms(u128::from(ATTEMPT_MS)),
                "commandWait":ms(IN_FLIGHT_WAIT.as_millis()),
                "receiptTtl":ms(RECEIPT_TTL.as_millis()),
                "durableCancelWindow":ms(DURABLE_CANCEL_WINDOW.as_millis()),
                "durableCancelTick":ms(DURABLE_CANCEL_TICK.as_millis())
            }),
            values: json!({
                "defaultReason":[DEFAULT_REASON],
                "terminalErrorPrefix":[TERMINAL_PREFIX],
                "targetStartedAfterPress":[STARTED_AFTER_PRESS],
                "pendingStatus":[RunStatus::CancelRequested.wire()],
                "confirmedStatus":[RunStatus::Cancelled.wire()],
                "issueCodes":[edge::INVALID_JSON, history::ISSUE_INVALID_TYPE, history::ISSUE_TOO_SMALL, history::ISSUE_TOO_BIG]
            }),
        },
    }
}
#[cfg(test)]
#[path = "cancel_tests.rs"]
mod tests;

#[cfg(test)]
fn sample_context() -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: Default::default(),
            profile_dir: Default::default(),
            home_dir: Default::default(),
            tenant_id: "fixture".into(),
            owner_id: "fixture".into(),
            now: String::new(),
            authorization: None,
        },
        request_id: "req_1".into(),
        now: String::new(),
    }
}

#[cfg(test)]
fn sample_press(body: crate::workspace::BodyState) -> Result<CancelPress, AgentResponse> {
    let request = AgentRequest {
        method: CANCEL.method.into(),
        path: CANCEL.path.replace("{runId}", "run_1"),
        query: Default::default(),
        query_pairs: Vec::new(),
        headers: Default::default(),
        body,
        cancelled: Default::default(),
    };
    cancel_press(&sample_context(), "run_1", &request)
}

#[cfg(test)]
pub(in crate::http::runs) fn preflight_samples() -> Vec<AgentResponse> {
    use crate::workspace::BodyState;
    [
        BodyState::Json(json!(false)),
        BodyState::Malformed,
        BodyState::Json(json!({"id":1})),
        BodyState::Json(json!({"id":"press_1","pressedAt":"not-a-time"})),
        BodyState::Json(json!({"viewEpoch":"e"})),
    ].into_iter().map(|body| sample_press(body).err().expect("preflight refusal")).collect()
}

#[cfg(test)]
mod preflight_tests {
    use super::*;
    use crate::workspace::BodyState;
    use codevalanche_projects::studio::history::parse_schema;

    fn body(sample: &AgentResponse, status: u16, schema: &Value) -> Value {
        assert_eq!(sample.status, status);
        let value: Value = serde_json::from_slice(&sample.body).unwrap();
        assert_eq!(parse_schema(schema, &value).unwrap(), value);
        value
    }

    #[test]
    fn cancel_preflight_edge_keeps_absent_and_non_object_distinct() {
        assert!(sample_press(BodyState::Absent).is_ok());
        let schema = BodyRefusal::schema();
        let samples = preflight_samples();
        let plain = json!({"ok":false,"error":"Invalid request body"});
        assert_eq!(body(&samples[0], 400, &schema), plain);
        assert_eq!(body(&invalid_body(None), 400, &schema), plain);
        assert_eq!(body(&samples[1], 400, &schema), json!({
            "ok":false,"error":"Invalid request body",
            "issues":[{"code":"invalid_json","path":[],"message":"Request body is not valid JSON."}]
        }));
        let issue = body(&samples[2], 400, &schema);
        assert_eq!(issue["issues"][0]["code"], "invalid_type");
        assert_eq!(issue["issues"][0]["path"], json!(["id"]));
        for raw in [
            json!({"id":1}), json!({"viewSeq":0}), json!({"viewEpoch":"x".repeat(129)}),
            json!({"viewSeq":1.5,"id":2,"viewEpoch":""}),
        ] {
            let edge = edge::schema(BODY_SCHEMA, &raw, INVALID_BODY, None, &[]);
            let response = sample_press(BodyState::Json(raw)).err().unwrap();
            assert_eq!(body(&response, 400, &schema), edge["body"]);
        }
    }

    #[test]
    fn cancel_preflight_time_and_cursor_keep_request_identity_without_queue() {
        let schema = PressRefusal::schema();
        let samples = preflight_samples();
        for (index, request_id, error) in [
            (3, "press_1", INVALID_TIME),
            (4, "req_1", INVALID_CURSOR),
        ] {
            assert_eq!(body(&samples[index], 200, &schema), json!({
                "requestId":request_id,"ok":false,"runId":"run_1","error":error
            }));
        }
    }

    #[test]
    fn cancel_preflight_export_matches_the_writers_and_preserves_issue_shapes() {
        let operation = Value::from(operation_contract());
        let policy = &operation["policy"]["schemas"]["response"];
        let fields = &policy["properties"];
        let invalid = BodyRefusal::schema();
        let press = PressRefusal::schema();
        let receipt = CancelReceipt::schema();
        for key in ["requestId", "runId", "error"] {
            assert_eq!(press["properties"][key], receipt["properties"][key]);
        }
        assert_eq!(invalid["properties"]["ok"], press["properties"]["ok"]);
        assert_eq!(invalid["properties"]["error"], press["properties"]["error"]);
        assert_eq!(press["properties"]["ok"], policy["anyOf"][1]["properties"]["ok"]);
        assert_eq!(invalid["properties"]["error"], policy["anyOf"][1]["properties"]["error"]);
        let issue = CancelIssue::schema();
        assert_eq!(fields["issues"]["items"]["properties"], issue["properties"]);
        assert_eq!(fields["issues"]["items"]["required"], issue["required"]);
        for rows in [json!([]), json!([{"code":"example","message":"fixture","path":["id",0]}])] {
            let response = invalid_body(Some(&rows));
            assert_eq!(body(&response, 400, &invalid)["issues"], rows);
        }
    }
}

#[cfg(test)]
mod request_consistency_tests;

// Exercise the real encoder with inert outcomes. No run, queue or service is started.
#[cfg(test)]
pub(in crate::http::runs) fn emission_samples() -> Vec<AgentResponse> {
    use crate::kernel::WireProjection;
    let context = sample_context();
    let success = |status: RunStatus, kept: bool| {
        let mut state = WireProjection::empty();
        state.state = std::sync::Arc::new(json!({"runId":"run_1","status":status.wire()}));
        CancelOutcome {
            result: Ok(state),
            queue_pause: QueuePauseOutcome { attempted: kept, paused: kept, error: None },
            stopped_run_id: kept.then(|| "run_1".to_owned()),
            answer_kept: kept,
        }
    };
    [
        success(RunStatus::CancelRequested, false),
        success(RunStatus::Cancelled, true),
        CancelOutcome {
            result: Err(crate::AgentError::new(409, "refused", "refused")),
            queue_pause: QueuePauseOutcome {
                attempted: true,
                paused: false,
                error: Some("queue failed".into()),
            },
            stopped_run_id: None,
            answer_kept: false,
        },
    ].into_iter().map(|outcome| cancel_answer(&context, "run_1", outcome).unwrap()).collect()
}

#[cfg(test)]
mod emitter_tests {
    use super::*;
    use codevalanche_projects::studio::history::parse_schema;

    fn body(sample: &AgentResponse) -> Value {
        assert_eq!(sample.status, 200);
        let value: Value = serde_json::from_slice(&sample.body).unwrap();
        let mut envelope = value.clone();
        if let Some(state) = envelope.as_object_mut().unwrap().remove("state") {
            parse_schema(&state_schema(), &state).unwrap();
        }
        let schema = CancelReceipt::schema();
        assert_eq!(parse_schema(&schema, &envelope).unwrap(), envelope);
        value
    }

    #[test]
    fn cancel_emitter_success_preserves_exact_target_and_optional_fields() {
        let samples = emission_samples();
        assert_eq!(body(&samples[0]), json!({
            "requestId":"req_1","ok":true,"runId":"run_1",
            "queuePause":{"attempted":false,"paused":false,"error":null},
            "state":{"runId":"run_1","status":"cancel_requested"}
        }));
        assert_eq!(body(&samples[1]), json!({
            "requestId":"req_1","ok":true,"runId":"run_1",
            "queuePause":{"attempted":true,"paused":true,"error":null},
            "stoppedRunId":"run_1","answerKept":true,
            "state":{"runId":"run_1","status":"cancelled"}
        }));
    }

    #[test]
    fn cancel_emitter_refusal_preserves_queue_and_error() {
        let samples = emission_samples();
        assert_eq!(body(&samples[2]), json!({
            "requestId":"req_1","ok":false,"runId":"run_1",
            "queuePause":{"attempted":true,"paused":false,"error":"queue failed"},
            "error":"refused"
        }));
    }
}

#[cfg(test)]
mod request_cross_tests;
