//! Explicit project closure ends only that caller's workspace-owned processes.
//! Merely switching project views never reaches this mutation.
use super::action_reply::{receipt, writers, Field, Flag, Plain, Receipt, WorkspaceClose, Writer};
use super::{edge, query::{self, READ_ID_MAX_SCALARS}, service::RunsService, shape};
use crate::{http::{response::AgentResponse, AgentRequest, RequestLease}, AgentContext, AgentError};
use serde_json::{json, Value};

#[cfg(test)]
#[path = "workspace_close/mutations_tests.rs"]
mod mutations;

pub const PATH: &str = "/api/codevalanche-desktop/agent/workspace-close";

const METHOD: &str = "POST";
const INVALID: &str = "workspace_close_input_invalid";
const FORBIDDEN_NAMES: &[&str] = &[".", ".."];
const SEPARATORS: &[&str] = &["/", "\\"];

fn valid_workspace_id(value: &str) -> bool {
    query::read_id(value)
        && !SEPARATORS.iter().any(|separator| value.contains(*separator))
        && !FORBIDDEN_NAMES.contains(&value)
        && !value.chars().any(char::is_control)
}

pub(in crate::http::runs) const fn operation_contract() -> crate::http::runs::message_contract::Message {
    crate::http::runs::message_contract::declare!({
        "method": METHOD,
        "path": PATH,
        "action": "workspace.edit",
        "request": {
            "type": "object",
            "properties": {"workspaceId": {"type": "string"}},
            "required": ["workspaceId"],
            "additionalProperties": false
        },
        "studio": {},
        "response": (response_schema()),
        "policy": {
            "errors": [INVALID],
            "limits": {"workspaceId": {"value": READ_ID_MAX_SCALARS, "unit": "unicodeScalars"}},
            "values": {"forbiddenNames": FORBIDDEN_NAMES, "separators": SEPARATORS},
            "deadlines": {
                "engine": {"value": null, "unit": "ms"},
                "clientAttempt": {"value": 35000, "unit": "ms"}
            }
        }
    })
}

receipt! { Closed {
    ok: Flag<true> => "ok",
} }
receipt! { Refused<'a> {
    ok: Flag<false> => "ok",
    error: &'a str => "error",
} }
impl Receipt for Closed {
    type Route = WorkspaceClose;
}
impl Plain for Closed {}
writers! { WorkspaceClose { Refused: Plain, } }

// Both writers have a fixed discriminator. The historical projection accepts
// either value, permits an absent error and leaves room for legacy metadata.
fn response_schema() -> Value {
    let closed = Closed::schema();
    let mut response = Refused::schema();
    let flag = shape::names(&closed).next().unwrap_or_default();
    response["properties"][flag] = bool::schema();
    response["required"] = closed["required"].clone();
    shape::open(&mut response);
    response
}

fn closed() -> AgentResponse {
    Writer::<WorkspaceClose>::send_no_store(200, Closed { ok: Flag })
}

fn refused(status: u16, code: &str) -> AgentResponse {
    Writer::<WorkspaceClose>::send_no_store(status, Refused { ok: Flag, error: code })
}

fn invalid() -> AgentResponse {
    refused(400, INVALID)
}

fn owner_error(error: AgentError) -> AgentResponse {
    refused(error.status, &error.code)
}

impl RunsService {
    pub(super) fn dispatch_workspace_close(
        &self, ctx: &AgentContext, request: &AgentRequest, lease: &dyn RequestLease,
    ) -> Option<AgentResponse> {
        if request.path != PATH { return None; }
        if request.method == "OPTIONS" {
            let mut response = AgentResponse { status: 204, headers: Default::default(), body: vec![] };
            let route = crate::http::routes::route_for(PATH)?;
            response.headers.insert("allow".into(), route.definition.allowed_methods().join(", "));
            return Some(response);
        }
        if request.method != METHOD {
            return Some(AgentResponse { status: 405, headers: Default::default(), body: vec![] });
        }
        if let Err(error) = lease.assert_current() {
            return Some(owner_error(error));
        }
        let parsed = edge::object(&request.body, false);
        if parsed["ok"] != true { return Some(invalid()); }
        let body = &parsed["body"];
        let workspace_id = body["workspaceId"].as_str().unwrap_or("");
        if !valid_workspace_id(workspace_id)
            || body.as_object().is_none_or(|object| object.len() != 1) {
            return Some(invalid());
        }
        Some(match self.runtime.close_workspace(ctx, workspace_id) {
            Ok(()) => closed(),
            Err(error) => owner_error(error),
        })
    }
}

#[cfg(test)]
#[test]
fn workspace_close_contract() {
    let contract: Value = serde_json::from_str(include_str!("../message_contract.json")).unwrap();
    let mut op = (operation_contract().export)();
    assert!(op.as_object_mut().unwrap().remove("policy").is_some());
    assert_eq!(op, contract["operations"]["workspaces.close"]);
    let corpus = include_str!("../../../../../../../tests/contracts/workspace-close-ids.json");
    let cases: Vec<(String, bool)> = serde_json::from_str(corpus).unwrap();
    for (id, allowed) in cases {
        assert_eq!(valid_workspace_id(&id), allowed, "{id:?}");
    }
}
