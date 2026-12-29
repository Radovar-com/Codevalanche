//! HTTP envelope for full, cursor and paged reads. The existing codec owns
//! the raw state and event tails so historical UTF-16 survives verbatim.
use super::{encoded, reads, AgentResponse, AgentResult, RunStatus, WireProjection};
use super::super::action_reply::{receipt, Field, Flag, Plain, Receipt, Writer};
use serde::Serialize;
use serde_json::{json, Value};

pub(in crate::http) enum EventRead {}
type Output = Writer<EventRead>;
const BAD_QUERY: u16 = 400;
pub(super) const VERSION_ERROR: &str = "page_version_unsupported";

#[derive(Serialize)]
#[serde(transparent)]
pub(super) struct Object<'a>(&'a Value);
impl Field for Object<'_> {
    fn schema() -> Value {
        json!({"type":"object","additionalProperties":{}})
    }
}

#[derive(Serialize)]
#[serde(transparent)]
pub(super) struct Supported([u8; 1]);
impl Field for Supported {
    fn schema() -> Value {
        json!({"type":"array","items":{"const":reads::PAGE_VERSION},"minItems":1,"maxItems":1})
    }
}

receipt! {
    Refused<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        optional {
            supported: Supported => "supportedPageVersions",
        }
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
    Header<'a> {
        request_id: &'a str => "requestId",
        ok: Flag<true> => "ok",
        run_id: &'a str => "runId",
        truth: Object<'a> => "runtimeTruth",
        optional {
            bundle: Object<'a> => "codevalancheRun",
            outcome: &'static str => "nativeTerminalOutcome",
            control: Object<'a> => "control",
        }
    }
}

impl Receipt for Refused<'_> { type Route = EventRead; }
impl Plain for Refused<'_> {}
impl Receipt for Failed<'_> { type Route = EventRead; }
impl Plain for Failed<'_> {}

pub(super) fn refused(code: &str) -> AgentResponse {
    Output::send_cached(BAD_QUERY, Refused {
        ok: Flag, error: code,
        supported: (code == VERSION_ERROR).then_some(Supported([reads::PAGE_VERSION])),
    })
}

pub(super) fn failed(request_id: &str, run_id: &str, error: &str) -> AgentResponse {
    Output::send_cached(reads::READ_SUCCESS, Failed { request_id, ok: Flag, run_id, error })
}

pub(super) enum Fragment {
    Page(String),
    Events(String),
}

pub(super) enum Head<'a> {
    Partial,
    Control(Value),
    State(&'a WireProjection),
    Full(&'a WireProjection, &'a Value),
}

#[derive(Serialize)]
#[serde(transparent)]
struct Envelope<'a>(Header<'a>);

const STATE: &str = "state";
const PAGE: &str = "page";
const EVENTS: &str = "events";

impl Field for Envelope<'_> {
    fn schema() -> Value {
        let mut shape = Header::schema();
        let properties = &mut shape["properties"];
        properties[STATE] = Object::schema();
        properties[PAGE] = Object::schema();
        properties[EVENTS] = json!({"type":"array","items":Object::schema()});
        shape
    }
}
impl Receipt for Envelope<'_> { type Route = EventRead; }
impl Plain for Envelope<'_> {}

pub(super) fn success(
    request_id: &str,
    run_id: &str,
    truth: &Value,
    head: Head<'_>,
    fragment: Fragment,
    status: Option<RunStatus>,
) -> AgentResult<AgentResponse> {
    let (state, bundle, control) = match &head {
        Head::Partial => (None, None, None),
        Head::Control(value) => (None, None, Some(Object(value))),
        Head::State(state) => (Some(*state), None, None),
        Head::Full(state, value) => (Some(*state), (!value.is_null()).then_some(Object(value)), None),
    };
    let tail = match fragment {
        Fragment::Page(raw) => (PAGE, raw),
        Fragment::Events(raw) => (EVENTS, raw),
    };
    let (code, body) = Output::metadata(reads::READ_SUCCESS, Envelope(Header {
        request_id, ok: Flag, run_id, truth: Object(truth), bundle,
        outcome: status.and_then(RunStatus::terminal_outcome), control,
    }));
    encoded(code, body, state, &[tail], true)
}

pub(in crate::http::runs) fn schema() -> Value {
    json!({
        "success": {"status":reads::READ_SUCCESS,"body":Envelope::schema()},
        "failed": {"status":reads::READ_SUCCESS,"body":Failed::schema()},
        "refused": {"status":BAD_QUERY,"body":Refused::schema()}
    })
}

#[cfg(test)]
mod tests;
