use super::{rows::Rows, INVALID_QUERY};
use crate::{
    http::{
        response::AgentResponse,
        runs::{
            action_reply::{receipt, Field, Flag, Plain, Receipt, Writer},
            edge::MAX_ISSUES,
            listing::{raw_json, NO_STORE},
            CancelIssues,
        },
    },
    projection_legacy_strings::{encode, ShadowStrings},
    AgentError,
};
use serde::{Serialize, Serializer};
use serde_json::{json, Value};

pub(in crate::http) enum History {}
type Output = Writer<History>;

const SUCCESS: u16 = 200;
const INVALID: u16 = 400;
const FAILURE: u16 = 500;

receipt! {
    Page<'a> {
        ok: Flag<true> => "ok",
        runs: Rows<'a> => "runs",
    }
}

pub(super) struct InvalidQueryCode;

impl Serialize for InvalidQueryCode {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(INVALID_QUERY)
    }
}

impl Field for InvalidQueryCode {
    fn schema() -> Value {
        json!({"const": INVALID_QUERY})
    }
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Issues<'a> {
    Native(CancelIssues<'a>),
    Empty([(); 0]),
}

impl Field for Issues<'_> {
    fn schema() -> Value {
        let mut shape = CancelIssues::schema();
        shape["maxItems"] = json!(MAX_ISSUES);
        shape
    }
}

receipt! {
    InvalidQuery<'a> {
        ok: Flag<false> => "ok",
        error: InvalidQueryCode => "error",
        issues: Issues<'a> => "issues",
    }
}

#[derive(Serialize)]
pub(super) struct EmptyRuns([(); 0]);

impl Field for EmptyRuns {
    fn schema() -> Value {
        json!({"type": "array", "maxItems": 0})
    }
}

receipt! {
    Failure<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
        runs: EmptyRuns => "runs",
    }
}

impl Receipt for Page<'_> {
    type Route = History;
}
impl Plain for Page<'_> {}
impl Receipt for InvalidQuery<'_> {
    type Route = History;
}
impl Plain for InvalidQuery<'_> {}
impl Receipt for Failure<'_> {
    type Route = History;
}
impl Plain for Failure<'_> {}

fn response<T: Plain<Route = History>>(status: u16) -> Value {
    let mut shape = T::schema();
    shape["status"] = json!(status);
    shape
}

pub(super) fn success_schema() -> Value {
    response::<Page>(SUCCESS)
}

pub(super) fn invalid_schema() -> Value {
    response::<InvalidQuery>(INVALID)
}

pub(super) fn failure_schema() -> Value {
    response::<Failure>(FAILURE)
}

pub(in crate::http::runs::listing) fn page(rows: &[Value], shadows: Option<&ShadowStrings>) -> AgentResponse {
    let (status, body) = Output::metadata(
        SUCCESS,
        Page {
            ok: Flag,
            runs: Rows(rows),
        },
    );
    let raw = match shadows {
        Some(shadows) => encode(&body, shadows),
        None => codevalanche_projects::fs::json_stringify(&body, false),
    };
    raw_json(status, raw, &[("cache-control", NO_STORE)])
}

pub(in crate::http::runs::listing) fn invalid_query(body: &Value) -> AgentResponse {
    // Keep the 400 even if the edge cannot supply structured diagnostics.
    let issues = CancelIssues::from_edge(&body["issues"])
        .map(Issues::Native)
        .unwrap_or(Issues::Empty([]));
    Output::send_cached(
        INVALID,
        InvalidQuery {
            ok: Flag,
            error: InvalidQueryCode,
            issues,
        },
    )
}

pub(in crate::http::runs::listing) fn failure(error: AgentError) -> AgentResponse {
    Output::send_cached(
        FAILURE,
        Failure {
            ok: Flag,
            error: &error.message,
            runs: EmptyRuns([]),
        },
    )
}
