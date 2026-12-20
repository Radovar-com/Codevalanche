//! `POST /api/codevalanche-desktop/prompt-queue/tick`, ported from the retained
//! Node route: the shell's background wakeup of the durable prompt queue
//! (`workspace::queue_tick`). Native-only: the caller's identity is the current
//! native session, never one a scheduler or a renderer supplies; a browser
//! request (Origin or Referer) or one without the session cookie is refused.
//!
//! Mounted only when the composition has supplied the wakeup's ports
//! ([`RunsService::with_queue_tick`]); until then this answers nothing and the
//! request keeps its incumbent owner.
use super::service::RunsService;
use crate::{
    http::{response::AgentResponse, AgentRequest, RequestLease},
    workspace::{queue_tick, BodyState},
    AgentContext,
};
use serde_json::{json, Value};

pub const PROMPT_QUEUE_TICK_PATH: &str = "/api/codevalanche-desktop/prompt-queue/tick";

fn hex(s: &str) -> bool {
    s.bytes().all(|b| b.is_ascii_hexdigit())
}
/// Zod 4 `z.string().uuid()`: versions 1-8 with the RFC variant, the nil and the max UUID.
pub fn zod_uuid(s: &str) -> bool {
    if s == "00000000-0000-0000-0000-000000000000" || s == "ffffffff-ffff-ffff-ffff-ffffffffffff" {
        return true;
    }
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 5
        && parts.iter().zip([8, 4, 4, 4, 12]).all(|(p, n)| p.len() == n && hex(p))
        && matches!(parts[2].as_bytes()[0], b'1'..=b'8')
        && matches!(parts[3].as_bytes()[0], b'8' | b'9' | b'a' | b'b' | b'A' | b'B')
}
fn reply(status: u16, body: &Value) -> AgentResponse {
    let mut response = AgentResponse::json(status, body);
    response.headers.insert("cache-control".into(), "no-store".into());
    response
}

impl RunsService {
    pub(super) fn dispatch_prompt_queue_tick(
        &self,
        ctx: &AgentContext,
        request: &AgentRequest,
        lease: &dyn RequestLease,
    ) -> Option<AgentResponse> {
        if request.path != PROMPT_QUEUE_TICK_PATH {
            return None;
        }
        let ports = self.queue_tick.clone()?;
        let route = crate::http::routes::route_for(&request.path)?;
        if request.method == "OPTIONS" {
            let mut response = AgentResponse { status: 204, headers: Default::default(), body: vec![] };
            response.headers.insert("allow".into(), route.definition.allowed_methods().join(", "));
            return Some(response);
        }
        if route.definition.action(&request.method).is_none() || request.method == "HEAD" {
            return Some(AgentResponse { status: 405, headers: Default::default(), body: vec![] });
        }
        let header = |name: &str| request.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str());
        if header("origin").is_some() || header("referer").is_some() || header("cookie").is_none_or(str::is_empty) {
            return Some(reply(403, &json!({"ok":false,"reason":"native_current_session_required"})));
        }
        let wake_id = match &request.body {
            BodyState::Json(Value::Object(body)) if body.len() == 1 => body.get("wakeId").and_then(Value::as_str).filter(|id| zod_uuid(id)),
            _ => None,
        };
        let Some(wake_id) = wake_id.map(str::to_owned) else {
            return Some(reply(400, &json!({"ok":false,"reason":"invalid_queue_wake"})));
        };
        if let Err(error) = lease.assert_current() {
            return Some(reply(error.status, &json!({"ok":false,"error":error.message})));
        }
        // THE SHELL IS ANSWERED BEFORE THE RUNS THIS WAKEUP STARTED HAVE ENDED:
        // once every selected job ended or handed its head to its run. The
        // wakeup goes on, still in progress, until those runs end.
        // L3b: the resume sweep is the shell beat's, per local tenant
        // (`NativeRuntime::sweep_scheduler_tenants`), not this wake's.
        let (sender, answered) = std::sync::mpsc::sync_channel(1);
        let projects = ctx.projects.clone();
        let clock = ports.clock();
        std::thread::spawn(move || {
            queue_tick::tick(&projects, ports, &wake_id, clock, Box::new(move |answer| {
                let _ = sender.send(answer);
            }))
        });
        Some(match answered.recv() {
            Ok(Ok(body)) => reply(200, &body),
            Ok(Err(reason @ (queue_tick::SESSION_EXPIRED_REFUSAL | "authenticated_session_required"))) =>
                reply(401, &json!({"ok":false,"error":reason})),
            Ok(Err(reason)) => reply(500, &json!({"ok":false,"error":reason})),
            Err(_) => reply(500, &json!({"ok":false,"error":"queue_wake_failed"})),
        })
    }
}
