//! Explicit project closure ends only that caller's workspace-owned processes.
//! Merely switching project views never reaches this mutation.
use super::{edge, query, service::RunsService};
use crate::{http::{response::AgentResponse, AgentRequest, RequestLease}, AgentContext};
use serde_json::{json, Value};

pub const PATH: &str = "/api/codevalanche-desktop/agent/workspace-close";

fn reply(status: u16, body: Value) -> AgentResponse {
    let mut response = AgentResponse::json(status, &body);
    response.headers.insert("cache-control".into(), "no-store".into());
    response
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
        if request.method != "POST" {
            return Some(AgentResponse { status: 405, headers: Default::default(), body: vec![] });
        }
        if let Err(error) = lease.assert_current() {
            return Some(reply(error.status, json!({"ok":false,"error":error.code})));
        }
        let parsed = edge::object(&request.body, false);
        if parsed["ok"] != true { return Some(reply(400, json!({"ok":false,"error":"workspace_close_input_invalid"}))); }
        let body = &parsed["body"];
        let workspace_id = body["workspaceId"].as_str().unwrap_or("");
        if !query::read_id(workspace_id)
            || workspace_id.contains(['/', '\\', '\0'])
            || matches!(workspace_id, "." | "..")
            || workspace_id.chars().any(char::is_control)
            || body.as_object().is_none_or(|object| object.len() != 1) {
            return Some(reply(400, json!({"ok":false,"error":"workspace_close_input_invalid"})));
        }
        Some(match self.runtime.close_workspace(ctx, workspace_id) {
            Ok(()) => reply(200, json!({"ok":true})),
            Err(error) => reply(error.status, json!({"ok":false,"error":error.code})),
        })
    }
}
