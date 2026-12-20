//! `POST /agent/queued-steer`, ported from the retained Node route
//! (`app/api/codevalanche-desktop/agent/queued-steer/route.ts`): "steer this
//! queued row" as one server-owned operation. The edge validates identities
//! and gates the two actions that write into a run on that run; the operation
//! itself is `NativeRuntime::queued_steer`.
use super::{edge, restart_intent::trimmed_strings, service::RunsService};
use crate::{
    http::{response::AgentResponse, AgentRequest, RequestLease},
    projection::text,
    runtime::queued_steer::{NativeSteerChannel, QueuedSteerScope, SteerChannel},
    AgentContext,
};
use serde_json::{json, Value};

pub const QUEUED_STEER_PATH: &str = "/api/codevalanche-desktop/agent/queued-steer";
const FIELDS: &[(&str, usize)] = &[
    ("workspaceId", 512),
    ("conversationId", 512),
    ("rowId", 512),
    ("promptId", 512),
    ("runId", 512),
    ("deliveryId", 512),
    ("action", 64),
];

/// `^[A-Za-z0-9_.-]{1,200}$`.
fn identifier(s: &str) -> bool {
    (1..=200).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}
/// `^pqr_[A-Za-z0-9_-]+$`.
fn row_id(s: &str) -> bool {
    s.strip_prefix("pqr_")
        .is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
}

impl RunsService {
    pub(super) fn dispatch_queued_steer(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
    ) -> Option<AgentResponse> {
        if request.path != QUEUED_STEER_PATH {
            return None;
        }
        let route = crate::http::routes::route_for(&request.path)?;
        if request.method == "OPTIONS" {
            let mut response = AgentResponse { status: 204, headers: Default::default(), body: vec![] };
            response.headers.insert("allow".into(), route.definition.allowed_methods().join(", "));
            return Some(response);
        }
        if route.definition.action(&request.method).is_none() || request.method == "HEAD" {
            return Some(AgentResponse { status: 405, headers: Default::default(), body: vec![] });
        }
        let channel = NativeSteerChannel { runtime: &self.runtime, ctx };
        Some(match lease.assert_current().and_then(|_| self.queued_steer_with(ctx, request, &channel)) {
            Ok(response) => response,
            Err(error) => AgentResponse::json(500, &json!({"ok":false,"error":error.message})),
        })
    }

    /// The route over an explicit harness channel (tests supply their own).
    pub fn queued_steer_with(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        channel: &dyn SteerChannel,
    ) -> crate::AgentResult<AgentResponse> {
        let body = edge::object(&request.body, true);
        if body["ok"] != true {
            return Ok(AgentResponse::json(body["status"].as_u64().unwrap_or(400) as u16, &body["body"]));
        }
        let parsed = match trimmed_strings(&body["body"], FIELDS, "queued_steer_identity_required") {
            Ok(parsed) => Value::Object(parsed),
            Err(refusal) => return Ok(AgentResponse::json(400, &refusal)),
        };
        let read = |key: &str| parsed[key].as_str().unwrap_or("");
        let (workspace_id, conversation_id, row, prompt_id, run_id, delivery_id) =
            (read("workspaceId"), read("conversationId"), read("rowId"), read("promptId"), read("runId"), read("deliveryId"));
        let action = if read("action").is_empty() { "steer" } else { read("action") };
        if !matches!(action, "steer" | "reconcile" | "resend" | "discard") {
            return Ok(AgentResponse::json(400, &json!({"ok":false,"error":"queued_steer_action_unknown"})));
        }
        let needs_delivery = action == "steer";
        let needs_run = needs_delivery || action == "resend";
        if workspace_id.is_empty()
            || conversation_id.is_empty()
            || !row_id(row)
            || (needs_run && !identifier(run_id))
            || (needs_delivery && (!identifier(prompt_id) || !identifier(delivery_id)))
        {
            return Ok(AgentResponse::json(400, &json!({"ok":false,"error":"queued_steer_identity_required"})));
        }
        if needs_run {
            let events = self.runtime.store.read_run(run_id)?;
            let Some(start) = events.iter().find(|e| e["kind"] == "run.started") else {
                return Ok(AgentResponse::json(404, &json!({"ok":false,"error":"run_not_found"})));
            };
            let workspace = &start["payload"]["workspace"];
            let not_authorized = || AgentResponse::json(403, &json!({"ok":false,"error":"codevalanche_agent_run_workspace_not_authorized"}));
            if text(&workspace["id"]).is_empty() || !text(&workspace["rootRef"]).starts_with("local:") {
                return Ok(not_authorized());
            }
            if let Err(error) = self.runtime.authorize_run(ctx, run_id) {
                if error.status == 403
                    || error.status == 404
                    || matches!(
                        error.code.as_str(),
                        "codevalanche_agent_run_caller_required"
                            | "codevalanche_agent_run_workspace_root_mismatch"
                            | "codevalanche_agent_run_workspace_not_authorized"
                    )
                {
                    return Ok(not_authorized());
                }
                return Err(error);
            }
            // A row may only be steered into the run its own conversation owns.
            let run_conversation = workspace["conversationId"].as_str().unwrap_or("");
            if workspace["id"] != workspace_id || run_conversation != conversation_id {
                return Ok(AgentResponse::json(409, &json!({"ok":false,"error":"queued_steer_scope_mismatch"})));
            }
        }
        let scope = QueuedSteerScope { workspace_id, conversation_id, row_id: row };
        let outcome = self.runtime.queued_steer(ctx, &scope, action, prompt_id, run_id, delivery_id, channel)?;
        Ok(AgentResponse::json(200, &outcome.route_body()))
    }
}
