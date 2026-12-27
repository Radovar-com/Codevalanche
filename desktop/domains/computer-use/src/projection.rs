mod preview_display;
mod rule_display;

use crate::*;
use codevalanche_computer_use_protocol::*;
use serde_json::{Value, json};
use std::collections::BTreeMap;
pub const COMPUTER_USE_ROUTE: &str = "/api/codevalanche-desktop/computer-use";
#[derive(Clone, Debug)]
pub struct HttpReply {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}
impl HttpReply {
    fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            headers: BTreeMap::from([("Content-Type".into(), "application/json".into())]),
            body,
        }
    }
    fn private(mut self) -> Self {
        self.headers
            .insert("Cache-Control".into(), "no-store, private".into());
        self
    }
}
fn failure(status: u16, message: &str) -> HttpReply {
    HttpReply::json(status, json!({"ok":false,"error":message}))
}
pub fn is_terminal(snapshot: &RuntimeSnapshot) -> bool {
    let a = &snapshot.authority;
    a.applied_state == AppliedState::Stopped
        && snapshot.active_session.is_none()
        && a.pending_admissions == 0
        && a.pending_approvals == 0
        && a.in_flight_effects == 0
        && a.stop_error.is_none()
}
/// Read-only projection of already captured, approved-window pixels. No capture or AX call.
pub fn project_observation(
    observation: Option<&Observation>,
    target: Option<&str>,
    now_ms: u64,
    include_accessibility: bool,
) -> Value {
    let Some(o) = observation.filter(|o| {
        Some(o.target_id.as_str()) == target
            && !o.id.is_empty()
            && o.captured_at_ms <= 8_640_000_000_000_000
    }) else {
        return Value::Null;
    };
    let screenshot = o.screenshot.as_ref().filter(|s| {
        !s.id.is_empty()
            && matches!(s.mime_type.as_str(), "image/png" | "image/jpeg")
            && !s.data_base64.is_empty()
            && s.width > 0
            && s.height > 0
            && s.origin_x.is_finite()
            && s.origin_y.is_finite()
            && s.scale_factor.is_finite()
            && s.scale_factor > 0.
    });
    let mut errors = json!({});
    if screenshot.is_none() {
        errors["screenshot"] = json!(if o.screenshot.is_some() {
            "invalid"
        } else {
            "unavailable"
        });
    }
    if include_accessibility && o.accessibility.is_none() {
        errors["accessibility"] = json!("unavailable");
    }
    json!({"observationId":o.id,"targetId":o.target_id,"capturedAtMs":o.captured_at_ms,"ageMs":now_ms.saturating_sub(o.captured_at_ms),"screenshot":screenshot,"accessibility":if include_accessibility{o.accessibility.as_ref()}else{None},"channelErrors":errors})
}
impl ComputerUseRuntime {
    pub fn projection(&self) -> Value {
        let s = self.read_snapshot();
        let observation = project_observation(
            s.latest_observation.as_ref(),
            s.active_session.as_ref().map(|s| s.target.id.as_str()),
            crate::model::now_ms(),
            false,
        );
        let terminal = is_terminal(&s);
        json!({"authority":s.authority,"session":s.active_session,"sessionId":s.active_session.as_ref().map(|s|&s.id),"sessionTitle":s.active_session.as_ref().and_then(|s|s.target.title.as_ref()),"targetId":s.active_session.as_ref().map(|s|&s.target.id),"sessionState":if s.authority.applied_state==AppliedState::Stopped&&!terminal{AppliedState::Unknown}else{s.authority.applied_state},"imageAvailability":if observation["screenshot"].is_object(){"available"}else{"none"},"observation":observation,"stopWarning":s.authority.stop_error,"terminal":terminal})
    }
    pub fn preview(&self, session_id: Option<&str>) -> HttpReply {
        let s = self.read_snapshot();
        if session_id.is_some_and(|id| {
            !id.is_empty() && s.active_session.as_ref().map(|s| s.id.as_str()) != Some(id)
        }) {
            return failure(409, "computer_use_pip_session_stale").private();
        }
        let Some(session) = s.active_session else {
            return HttpReply::json(200,json!({"ok":false,"error":"computer_use_pip_session_none","authority":s.authority,"session":null,"observation":null})).private();
        };
        let projected = project_observation(
            s.latest_observation.as_ref(),
            Some(&session.target.id),
            crate::model::now_ms(),
            false,
        );
        let observation = if projected["screenshot"].is_object() {
            json!({"id":projected["observationId"],"targetId":projected["targetId"],"capturedAtMs":projected["capturedAtMs"],"screenshot":projected["screenshot"]})
        } else {
            Value::Null
        };
        HttpReply::json(
            200,
            json!(preview_display::PreviewDisplay {
                ok: true,
                authority: s.authority,
                session,
                observation,
            }),
        )
        .private()
    }
    /// The central launch-token gate runs before this handler. `session_admitted`
    /// is supplied by the existing tenant-session guard; Stop is the exit exception.
    pub fn handle(&self, method: &str, body: Value, session_admitted: bool) -> HttpReply {
        if method != "POST" {
            let mut r = failure(405, "method_not_allowed");
            r.headers.insert("Allow".into(), "POST".into());
            return r;
        }
        let Some(body) = body.as_object() else {
            return failure(400, "computer_use_settings_request_invalid");
        };
        let Some(action) = body.get("action").and_then(Value::as_str) else {
            return failure(400, "computer_use_settings_request_invalid");
        };
        let Some(request) = body.get("request") else {
            return failure(400, "computer_use_settings_request_invalid");
        };
        if action != "stop" && !session_admitted {
            return failure(401, "desktop_session_required");
        }
        let result: std::result::Result<Value, ComputerUseError> = match action {
            "status" if request.is_null() => self.status(),
            "stop" if request.is_null() => {
                Ok(serde_json::to_value(self.stop_active_session()).unwrap_or(Value::Null))
            }
            "upsert_rule" if request["decision"] == "deny" && nonempty(&request["appId"]) => self
                .upsert_denied_rule(request["appId"].as_str().unwrap())
                .map(|rule| json!(rule_display::RuleUpserted { ok: true, rule })),
            "revoke_rule" if nonempty(&request["grantId"]) => self
                .revoke_rule(request["grantId"].as_str().unwrap())
                .map(|()| json!(rule_display::RuleRevoked { ok: true })),
            "preview" => {
                let request = if request.is_object() {
                    request.clone()
                } else {
                    json!({})
                };
                if request.get("sessionId").is_some_and(|v| !v.is_string()) {
                    return failure(400, "computer_use_pip_request_invalid");
                }
                return self.preview(request.get("sessionId").and_then(Value::as_str));
            }
            _ => return failure(400, "computer_use_settings_request_invalid"),
        };
        match result {
            Ok(body) => HttpReply::json(200, body),
            Err(e) => {
                let message = if e.message.starts_with("computer_use_")
                    && e.message
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
                {
                    e.message.as_str()
                } else {
                    "computer_use_authority_failed"
                };
                failure(409, message)
            }
        }
    }
}
fn nonempty(value: &Value) -> bool {
    value.as_str().is_some_and(|s| !s.is_empty())
}
