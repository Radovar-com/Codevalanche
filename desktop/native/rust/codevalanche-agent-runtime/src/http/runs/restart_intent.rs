//! `POST` / `DELETE /agent/restart-intent`, ported from the retained Node route
//! (`app/api/codevalanche-desktop/agent/restart-intent/route.ts`): the Studio
//! records "Restart now" over running work before it asks the shell to
//! restart, and takes it back when the restart did not happen.
use super::{edge, service::RunsService};
use crate::{
    http::{response::AgentResponse, AgentRequest, RequestLease},
    projection::js_trim,
    AgentContext,
};
use codevalanche_projects::http::refusal;
use serde::Serialize;
use serde_json::{json, Map, Value};

pub const RESTART_INTENT_PATH: &str = "/api/codevalanche-desktop/agent/restart-intent";

const INTENT_ACCEPTED: u16 = 200;
// The client limits the time spent recording the decision, not the lifetime of the record.
pub const INTENT_WAIT_MS: u64 = 3_000;

#[derive(Serialize)]
pub struct IntentRecorded {
    pub ok: bool,
    pub runs: usize,
}

#[derive(Serialize)]
pub struct IntentWithdrawn {
    pub ok: bool,
}

fn reply(status: u16, body: &Value, headers: &[(&str, &str)]) -> AgentResponse {
    let mut response = AgentResponse::json(status, body);
    for (key, value) in headers {
        response.headers.insert((*key).to_owned(), (*value).to_owned());
    }
    response
}

fn type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// `parseRouteInput(z.object({ field: z.string().trim().max(n).optional(), ... }))`:
/// every declared field that is present must be a string, trimmed (JS trim),
/// then at most `n` code points. Unknown keys are dropped; the output keeps the
/// schema's key order. `Err` is the route's 400 body (`error` + bounded issues).
pub fn trimmed_strings(body: &Value, fields: &[(&str, usize)], error: &str) -> Result<Map<String, Value>, Value> {
    let mut data = Map::new();
    let mut issues = vec![];
    for (key, max) in fields {
        let Some(value) = body.get(*key) else { continue };
        match value.as_str() {
            Some(s) => {
                let trimmed = js_trim(s);
                if trimmed.chars().count() > *max {
                    issues.push(json!({"code":"too_big","path":[key],"message":format!("Too big: expected string to have <={max} characters")}));
                } else {
                    data.insert((*key).to_owned(), json!(trimmed));
                }
            }
            None => issues.push(json!({"code":"invalid_type","path":[key],
                "message":format!("Invalid input: expected string, received {}", type_name(value))})),
        }
    }
    if issues.is_empty() {
        Ok(data)
    } else {
        issues.truncate(20);
        Err(json!({"ok":false,"error":error,"issues":issues}))
    }
}

impl RunsService {
    pub(super) fn dispatch_restart_intent(
        &self,
        _ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
    ) -> Option<AgentResponse> {
        if request.path != RESTART_INTENT_PATH {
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
        const NO_STORE: (&str, &str) = ("cache-control", "no-store");
        if let Err(error) = lease.assert_current() {
            return Some(reply(500, &refusal(error.message), &[]));
        }
        if request.method == "DELETE" {
            self.runtime.withdraw_restart_intent();
            return Some(reply(INTENT_ACCEPTED, &json!(IntentWithdrawn { ok: true }), &[NO_STORE]));
        }
        let body = edge::object(&request.body, true);
        if body["ok"] != true {
            return Some(reply(body["status"].as_u64().unwrap_or(400) as u16, &body["body"], &[]));
        }
        let parsed = match trimmed_strings(&body["body"], &[("reason", 64)], "restart_intent_reason_invalid") {
            Ok(parsed) => parsed,
            Err(refusal) => return Some(reply(400, &refusal, &[NO_STORE])),
        };
        // "rollback" stays readable in old journals but is no longer recorded.
        let reason = parsed.get("reason").and_then(Value::as_str).unwrap_or("");
        if !matches!(reason, "update" | "service") {
            return Some(reply(400, &refusal("restart_intent_reason_invalid"), &[NO_STORE]));
        }
        Some(match self.runtime.record_restart_intent(reason, self.runtime.clock.unix_ms() as i64) {
            Ok(runs) => reply(INTENT_ACCEPTED, &json!(IntentRecorded { ok: true, runs }), &[NO_STORE]),
            Err(error) => reply(500, &refusal(error.message), &[]),
        })
    }
}
