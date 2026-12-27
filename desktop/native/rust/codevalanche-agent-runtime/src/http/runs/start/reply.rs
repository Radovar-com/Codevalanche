//! Start owns the envelope. The service still encodes the projected state,
//! including its legacy string table, after the envelope has been written.
use super::{BUSY, PROMPT_NOT_PERSISTED, QUEUE_CLAIM_ACTIVE};
use crate::{
    http::{
        response::AgentResponse,
        runs::{
            action_reply::{receipt, Field, Flag, Plain, Projected, Receipt, Writer},
            edge, shape, CancelIssues,
        },
    },
    kernel::WireProjection,
    AgentResult,
};
use serde::Serialize;
use serde_json::{json, Value};

pub(in crate::http) enum Start {}
type Reply = Writer<Start>;

#[derive(Serialize)]
pub(super) struct Sequence(u64);

impl Field for Sequence {
    fn schema() -> Value {
        json!({"type":"integer","minimum":1})
    }
}

#[derive(Serialize)]
pub(super) struct NullableSequence(Option<Sequence>);

impl Field for NullableSequence {
    fn schema() -> Value {
        let mut schema = Sequence::schema();
        schema["type"] = json!(["integer", "null"]);
        schema
    }
}

impl NullableSequence {
    fn read(value: &Value) -> Option<Self> {
        Some(Self(if value.is_null() { None } else { Some(Sequence(value.as_u64()?)) }))
    }
}

receipt! {
    Proof<'a> {
        key: &'a str => "admissionKey",
        incident: &'a str => "incidentId",
        workspace: &'a str => "workspaceId",
        root: &'a str => "workspaceRoot",
        conversation: &'a str => "conversationId",
        run: &'a str => "runId",
        received: Flag<true> => "received",
        tool: &'a str => "toolCallId",
        scheduled: NullableSequence => "scheduledSeq",
        claim: NullableSequence => "claimSeq",
        delivered: NullableSequence => "deliveredSeq",
        terminal: NullableSequence => "terminalSeq",
        stop_requested: NullableSequence => "stopRequestedSeq",
        stop_confirmed: NullableSequence => "stopConfirmedSeq",
    }
}

impl<'a> Proof<'a> {
    fn read(value: &'a Value) -> Option<Self> {
        if value["received"] != true || value.as_object()?.len() != 14 {
            return None;
        }
        let sequence = |name: &str| NullableSequence::read(value.get(name)?);
        Some(Self {
            key: value["admissionKey"].as_str()?,
            incident: value["incidentId"].as_str()?,
            workspace: value["workspaceId"].as_str()?,
            root: value["workspaceRoot"].as_str()?,
            conversation: value["conversationId"].as_str()?,
            run: value["runId"].as_str()?,
            received: Flag,
            tool: value["toolCallId"].as_str()?,
            scheduled: sequence("scheduledSeq")?,
            claim: sequence("claimSeq")?,
            delivered: sequence("deliveredSeq")?,
            terminal: sequence("terminalSeq")?,
            stop_requested: sequence("stopRequestedSeq")?,
            stop_confirmed: sequence("stopConfirmedSeq")?,
        })
    }
}

// Older journals can lack an incident. A failure can carry the admission
// before delivery facts exist. Neither case may invent facts or lose evidence.
#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Evidence<'a, T> {
    Current(T),
    Earlier(&'a Value),
}

impl<'a, T> Evidence<'a, T> {
    fn read(value: &'a Value, current: fn(&'a Value) -> Option<T>) -> Self {
        current(value).map(Self::Current).unwrap_or(Self::Earlier(value))
    }
}

impl<T: Field> Field for Evidence<'_, T> {
    fn schema() -> Value {
        T::schema()
    }
}

receipt! {
    Accepted<'a> {
        request: &'a str => "requestId",
        ok: Flag<true> => "ok",
        run: &'a str => "runId",
        optional {
            incident: Evidence<'a, &'a str> => "incidentId",
            sequence: Sequence => "stateSeq",
            receipt: Evidence<'a, Proof<'a>> => "receipt",
        }
    }
}

impl Receipt for Accepted<'_> {
    type Route = Start;
}
impl Projected for Accepted<'_> {}

// The negotiated response extends the shared API base. Only the extension
// fields belong here. The public reader remains open to additional evidence.
pub(super) fn response_schema() -> Value {
    let shape = Accepted::schema();
    let mut fields = shape["properties"].clone();
    for key in shape::names(&shape) {
        shape::drop_key(&mut fields, key);
    }
    shape::open(&mut fields["receipt"]);
    json!({"type":"object","properties":fields,"base":{"$type":"CodevalancheAgentApiResponse"}})
}

pub(super) fn accepted(request: &str, run: &str, facts: &Value, state: &WireProjection) -> AgentResult<AgentResponse> {
    let body = Accepted {
        request,
        ok: Flag,
        run,
        incident: facts.get("incidentId").map(|v| Evidence::read(v, Value::as_str)),
        sequence: facts["stateSeq"].as_u64().map(Sequence),
        receipt: facts.get("receipt").map(|v| Evidence::read(v, Proof::read)),
    };
    let mut response = Reply::send_state(200, body, Some(state))?;
    response.headers.insert("cache-control".into(), "no-store, max-age=0".into());
    Ok(response)
}

receipt! {
    FailedDelivery<'a> {
        ok: Flag<false> => "ok",
        request: &'a str => "requestId",
        run: &'a str => "runId",
        incident: Option<&'a str> => "incidentId",
        error: &'a str => "error",
        receipt: Evidence<'a, Proof<'a>> => "receipt",
    }
}

receipt! {
    Invalid<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        optional { issues: CancelIssues<'a> => "issues", }
    }
}

receipt! {
    SendError<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        request: &'a str => "requestId",
    }
}

receipt! {
    NotPersisted<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        run: &'a str => "runId",
    }
}

receipt! {
    Reaped<'a> {
        ok: Flag<false> => "ok",
        run: &'a str => "runId",
        error: &'a str => "error",
    }
}

receipt! {
    Blocked<'a> {
        request: &'a str => "requestId",
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        optional {
            reason: &'a str => "reason",
            holding: &'a str => "holdingRunId",
        }
    }
}

receipt! {
    Refused<'a> {
        request: &'a str => "requestId",
        ok: Flag<false> => "ok",
        run: Option<&'a str> => "runId",
        error: &'a str => "error",
    }
}

macro_rules! plain {
    ($($name:ident),+) => {$(
        impl Receipt for $name<'_> { type Route = Start; }
        impl Plain for $name<'_> {}
    )+};
}
plain!(FailedDelivery, Invalid, SendError, NotPersisted, Reaped, Blocked, Refused);

// Other owners can supply a historical receipt with a different envelope.
// Only project our own six fields. Preserve their complete details otherwise.
pub(super) fn received_failure(status: u16, details: Value) -> AgentResponse {
    if let (Some(request), Some(run), Some(error)) =
        (details["requestId"].as_str(), details["runId"].as_str(), details["error"].as_str())
    {
        let incident = &details["incidentId"];
        if details["ok"] == false
            && details.get("incidentId").is_some()
            && (incident.is_null() || incident.is_string())
            && details.as_object().is_some_and(|fields| fields.len() == 6)
        {
            return Reply::send_cached(
                status,
                FailedDelivery {
                    ok: Flag,
                    request,
                    run,
                    incident: incident.as_str(),
                    error,
                    receipt: Evidence::read(&details["receipt"], Proof::read),
                },
            );
        }
    }
    crate::http::runs::service::reply(status, details, true)
}

pub(super) fn invalid(edge_result: &Value, cache: bool) -> AgentResponse {
    let status = edge_result["status"].as_u64().unwrap_or(400) as u16;
    let body = Invalid {
        ok: Flag,
        error: edge::INVALID_REQUEST_BODY,
        issues: CancelIssues::from_edge(&edge_result["body"]["issues"]),
    };
    if cache {
        Reply::send_cached(status, body)
    } else {
        Reply::send(status, body)
    }
}

pub(super) fn error(status: u16, error: &str) -> AgentResponse {
    Reply::send_cached(status, Invalid { ok: Flag, error, issues: None })
}

pub(super) fn send_error(status: u16, error: &str, request: &str) -> AgentResponse {
    Reply::send_cached(status, SendError { ok: Flag, error, request })
}

pub(super) fn not_persisted(run: &str) -> AgentResponse {
    Reply::send_cached(500, NotPersisted { ok: Flag, error: PROMPT_NOT_PERSISTED, run })
}

pub(super) fn not_persisted_after_reap(run: &str) -> AgentResponse {
    Reply::send_cached(500, Reaped { ok: Flag, run, error: PROMPT_NOT_PERSISTED })
}

pub(super) fn blocked(request: &str, error: &str) -> AgentResponse {
    Reply::send_cached(409, Blocked { request, ok: Flag, error, reason: None, holding: None })
}

pub(super) fn busy(request: &str, holding: Option<&str>) -> AgentResponse {
    Reply::send_cached(409, Blocked { request, ok: Flag, error: QUEUE_CLAIM_ACTIVE, reason: Some(BUSY), holding })
}

pub(super) fn refused(status: u16, request: &str, run: Option<&str>, error: &str) -> AgentResponse {
    Reply::send_cached(status, Refused { request, ok: Flag, run, error })
}
