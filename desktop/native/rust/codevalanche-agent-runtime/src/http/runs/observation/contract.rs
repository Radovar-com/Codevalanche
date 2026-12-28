//! Passive observation has a renewal boundary. It never drives the run.
use super::super::{
    action_reply::{receipt, Field, Flag, Plain, Receipt, Writer},
    action_routes::{RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED},
    reads::{BAD_CURSOR, LARGEST},
};
use crate::sse::pump::{OBSERVATION_MAX_MS, OBSERVE_RENEW, OBSERVE_SETTLED};
use crate::{http::response::AgentResponse, AgentError};
use serde_json::{json, Value};

pub(in crate::http) enum Observe {}

receipt! {
    Rejected<'a> {
        ok: Flag<false> => "ok",
        error: &'a str => "error",
    }
}

impl Receipt for Rejected<'_> {
    type Route = Observe;
}
impl Plain for Rejected<'_> {}

const RUN_NOT_FOUND: &str = "run_not_found";
const BAD_REQUEST: u16 = 400;
const FORBIDDEN: u16 = 403;
const NOT_FOUND: u16 = 404;
const INTERNAL_ERROR: u16 = 500;

pub(super) enum Refusal<'a> {
    InvalidId,
    Unauthorized,
    MissingRun,
    InvalidCursor,
    Internal(&'a AgentError),
}

impl Refusal<'_> {
    pub(super) fn send(self) -> AgentResponse {
        let (status, error) = match self {
            Self::InvalidId => (BAD_REQUEST, RUN_ID_INVALID),
            Self::Unauthorized => (FORBIDDEN, WORKSPACE_NOT_AUTHORIZED),
            Self::MissingRun => (NOT_FOUND, RUN_NOT_FOUND),
            Self::InvalidCursor => (BAD_REQUEST, BAD_CURSOR),
            // Before the stream opens the historical fallback uses the message, even for a non-500 source.
            Self::Internal(error) => (INTERNAL_ERROR, error.message.as_str()),
        };
        Writer::<Observe>::send(status, Rejected { ok: Flag, error })
    }
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": "GET",
        "path": "/api/codevalanche-desktop/agent/runs/{runId}/events/stream",
        "action": "agent.run",
        "querySchema": {"type":"object","properties":{"afterSeq":{"type":"integer","minimum":0}}},
        "sse": {
            "agent_event": {"$type": "CodevalancheAgentEvent"},
            "projects_action": {"$type": "CodevalancheProjectsActionChange"},
            "heartbeat": {"$type": "CodevalancheAgentRunStreamHeartbeat"},
            "lagged": {"$type": "CodevalancheAgentLagged"},
            "error": {"type":"object","properties":{"message":{"type":"string"}},"required":["message"]},
            "observe_end": {
                "type":"object",
                "properties":{"runId":{"type":"string"},"reason":{"enum":[OBSERVE_SETTLED, OBSERVE_RENEW]},"lastObservedSeq":{"type":"integer"}},
                "required":["runId","reason","lastObservedSeq"]
            }
        },
        "policy": {
            "limits": {"cursor":{"value":LARGEST,"unit":"sequence"}},
            "errors": [BAD_CURSOR, RUN_ID_INVALID, WORKSPACE_NOT_AUTHORIZED, RUN_NOT_FOUND],
            "response": {
                "refused": (Rejected::schema()),
                "statuses": [BAD_REQUEST, FORBIDDEN, NOT_FOUND, INTERNAL_ERROR]
            },
            "deadlines": {
                "engine":{"value":OBSERVATION_MAX_MS,"unit":"ms"},
                "clientAttempt":{"value":null,"unit":"ms"},
                "idle":{"value":40000,"unit":"ms"}
            }
        }
    })
}

#[cfg(test)]
#[test]
pub(in crate::http::runs) fn verify_observe() {
    let contract: Value = serde_json::from_str(include_str!("../../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    let policy = op.as_object_mut().unwrap().remove("policy").unwrap();
    verify_refusals(&policy);
    assert_eq!(op, contract["operations"]["runs.observe"]);
    let cursor = |n: u64| super::super::query::cursor(&[("afterSeq".to_owned(), n.to_string())]);
    assert_eq!(cursor(0), 0);
    assert_eq!(cursor(LARGEST), LARGEST);
    assert_eq!(cursor(LARGEST + 1), "invalid");
}

#[cfg(test)]
fn refusal_samples() -> Vec<AgentResponse> {
    vec![
        Refusal::InvalidCursor.send(),
        Refusal::InvalidId.send(),
        Refusal::Unauthorized.send(),
        Refusal::MissingRun.send(),
        Refusal::Internal(&AgentError::new(503, "not_the_message", "busy\n\"β\"")).send(),
        Refusal::Internal(&AgentError::new(409, "no_fallback", "")).send(),
    ]
}

#[cfg(test)]
fn verify_refusals(policy: &Value) {
    use crate::http::runs::{action_reply::mutations::verify_message, probe_plain};

    let expected = [
        (400, "after_seq_invalid"),
        (400, "run_id_invalid"),
        (403, "codevalanche_agent_run_workspace_not_authorized"),
        (404, "run_not_found"),
        (500, "busy\n\"β\""),
        (500, ""),
    ];
    let (rows, shapes, _) = probe_plain(refusal_samples, None);
    assert_eq!(rows.len(), expected.len());
    assert_eq!(policy["response"]["statuses"], json!([400, 403, 404, 500]));
    let codes: Vec<_> = expected[..4].iter().map(|&(_, code)| code).collect();
    assert_eq!(policy["errors"], json!(codes));
    for (i, (status, error)) in expected.into_iter().enumerate() {
        assert_eq!(shapes[i], policy["response"]["refused"]);
        let legacy = AgentResponse::json(status, &json!({"ok":false, "error":error}));
        assert_eq!(rows[i].status, status);
        assert_eq!(rows[i].headers.len(), 1);
        assert_eq!(rows[i].headers["content-type"], "application/json");
        assert_eq!(rows[i].body, legacy.body);
    }
    assert_eq!(verify_message("runs.observe", refusal_samples, 12), 42);
}

#[cfg(test)]
#[test]
fn export_message_samples() {
    crate::http::runs::action_reply::mutations::export_samples(
        "runs.observe", &[refusal_samples], 42,
    );
}
