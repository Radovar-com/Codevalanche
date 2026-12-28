//! ACP JSON-RPC framing and request correlation, without process or provider policy.
//!
//! The standalone validators mirror `lib/desktop/acpProtocolValidation.ts`.
//! They do not gate provider payloads in the legacy DeepSeek ingress mode.
//! Unknown extensions and session/update params are retained verbatim.
#![cfg_attr(
    not(test),
    deny(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::todo,
        clippy::undocumented_unsafe_blocks
    )
)]

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

include!("activity_wire_constants.generated.rs");

pub const DEFAULT_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_SAFE_ID: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpError {
    pub code: String,
    pub message: String,
}
impl AcpError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}
impl std::fmt::Display for AcpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}
impl std::error::Error for AcpError {}

#[derive(Debug, Clone)]
pub struct AcpConfig {
    pub max_frame_bytes: usize,
}
impl Default for AcpConfig {
    fn default() -> Self {
        Self {
            max_frame_bytes: DEFAULT_MAX_FRAME_BYTES,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AcpEvent {
    Response {
        id: Value,
        method: String,
        result: Value,
        frame: Value,
    },
    ErrorResponse {
        id: Value,
        method: String,
        error: Value,
        frame: Value,
    },
    SessionUpdate {
        params: Value,
        frame: Value,
    },
    Notification {
        method: String,
        params: Value,
        frame: Value,
    },
    PermissionRequest {
        id: Value,
        params: Value,
        frame: Value,
    },
    UnknownRequest {
        id: Value,
        method: String,
        params: Value,
        frame: Value,
    },
    OrphanResponse {
        frame: Value,
    },
    RequestFailed {
        id: Value,
        method: String,
        error: AcpError,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    AllowOnce,
    AllowSession,
    Deny,
}
struct Pending {
    id: Value,
    method: String,
    deadline: Option<Instant>,
}

pub struct AcpClient {
    config: AcpConfig,
    legacy_ingress: bool,
    next_id: u64,
    buffer: Vec<u8>,
    pending: BTreeMap<u64, Pending>,
    closed: Option<AcpError>,
}
impl Default for AcpClient {
    fn default() -> Self {
        Self::new()
    }
}
impl AcpClient {
    pub fn new() -> Self {
        Self::with_config(AcpConfig::default())
    }
    pub fn with_config(config: AcpConfig) -> Self {
        Self {
            config,
            legacy_ingress: false,
            next_id: 1,
            buffer: Vec::new(),
            pending: BTreeMap::new(),
            closed: None,
        }
    }
    /// Preserve the existing DeepSeek client's property-based consumption rules.
    /// Diagnostics and non-object JSON are ignored; framing/UTF-8 errors are fatal.
    pub fn with_legacy_ingress(config: AcpConfig) -> Self {
        Self {
            legacy_ingress: true,
            ..Self::with_config(config)
        }
    }
    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, AcpError> {
        self.enqueue(method, params, None)
    }
    /// The host polls `expire_timeouts`; this library owns no worker or timer.
    /// A zero duration leaves the request without a deadline, matching the TS client.
    pub fn request_with_timeout(
        &mut self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpError> {
        let deadline = if timeout.is_zero() {
            None
        } else {
            Some(
                Instant::now()
                    .checked_add(timeout)
                    .ok_or_else(|| AcpError::new("acp_invalid_timeout", "deadline overflow"))?,
            )
        };
        self.enqueue(method, params, deadline)
    }
    fn enqueue(
        &mut self,
        method: &str,
        params: Value,
        deadline: Option<Instant>,
    ) -> Result<Value, AcpError> {
        if let Some(error) = &self.closed {
            return Err(error.clone());
        }
        if method.is_empty()
            || !(params.is_object() || params.is_array())
            || !within_dynamic_limits(&params)
        {
            return Err(AcpError::new(
                "acp_invalid_request",
                "method must be nonempty and params must be a JSON object or array",
            ));
        }
        if self.next_id > MAX_SAFE_ID {
            return Err(AcpError::new(
                "acp_id_exhausted",
                "safe request ID range exhausted",
            ));
        }
        let id = self.next_id;
        let frame = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        if serde_json::to_vec(&frame)
            .map_err(|_| AcpError::new("acp_invalid_json", "request cannot be encoded"))?
            .len()
            > self.config.max_frame_bytes
        {
            return Err(AcpError::new(
                "acp_frame_too_large",
                "outgoing ACP frame exceeds byte limit",
            ));
        }
        self.next_id += 1;
        self.pending.insert(
            id,
            Pending {
                id: json!(id),
                method: method.into(),
                deadline,
            },
        );
        Ok(frame)
    }
    /// Consume UTF-8 NDJSON. Bytes are bounded before allocation; incomplete UTF-8
    /// stays buffered until LF. A fatal error poisons ingress; call `fail_all` to
    /// obtain failures for every pending request. No partial line is truncated.
    pub fn feed(&mut self, bytes: &[u8]) -> Result<Vec<AcpEvent>, AcpError> {
        if let Some(error) = &self.closed {
            return Err(error.clone());
        }
        let mut frames = Vec::new();
        for &byte in bytes {
            if byte == b'\n' {
                let line = std::mem::take(&mut self.buffer);
                let text = match std::str::from_utf8(&line) {
                    Ok(text) => text.trim_matches(is_js_trim_character),
                    Err(_) => {
                        return self.fault(AcpError::new(
                            "acp_invalid_utf8",
                            "ACP line is not valid UTF-8",
                        ))
                    }
                };
                if text.is_empty() {
                    continue;
                }
                let frame: Value = match serde_json::from_str(text) {
                    Ok(frame) => frame,
                    // serde_json exposes the recursion guard as a syntax error,
                    // without a public error-code accessor. This distinct parser
                    // resource failure must not be mistaken for a diagnostic line:
                    // otherwise a valid response vanishes and its call may wait
                    // forever. The behavioral regression covers this sentinel.
                    Err(error) if error.to_string().starts_with("recursion limit exceeded") => {
                        return self.fault(AcpError::new(
                            "acp_json_depth_exceeded",
                            "ACP JSON exceeds the bounded parser nesting depth",
                        ))
                    }
                    Err(_) if self.legacy_ingress => continue,
                    Err(_) => {
                        return self.fault(AcpError::new(
                            "acp_invalid_json",
                            "ACP line is not valid JSON within parser depth limits",
                        ))
                    }
                };
                if self.legacy_ingress {
                    if !frame.is_object() {
                        continue;
                    }
                } else if !validate_envelope(&frame) {
                    return self.fault(AcpError::new(
                        "acp_invalid_envelope",
                        "invalid ACP JSON-RPC envelope",
                    ));
                }
                frames.push(frame);
            } else {
                if self.buffer.len() >= self.config.max_frame_bytes {
                    return self.fault(AcpError::new(
                        "acp_frame_too_large",
                        "incoming ACP frame exceeds byte limit",
                    ));
                }
                self.buffer.push(byte);
            }
        }
        Ok(frames
            .into_iter()
            .filter_map(|frame| self.route(frame))
            .collect())
    }
    fn fault<T>(&mut self, error: AcpError) -> Result<T, AcpError> {
        self.buffer.clear();
        self.closed = Some(error.clone());
        Err(error)
    }
    fn route(&mut self, frame: Value) -> Option<AcpEvent> {
        let id = frame.get("id");
        let is_response = if self.legacy_ingress {
            id.is_some_and(Value::is_number)
                && (frame.get("result").is_some() || frame.get("error").is_some())
        } else {
            frame.get("method").is_none()
        };
        if is_response {
            // JS numeric IDs compare by number value; 1.0 must settle request 1,
            // while the string "1" is opaque and cannot settle it.
            let numeric_id = id
                .and_then(Value::as_f64)
                .filter(|number| {
                    *number >= 0.0 && *number <= MAX_SAFE_ID as f64 && number.fract() == 0.0
                })
                .map(|number| number as u64);
            let Some(pending) = numeric_id.and_then(|id| self.pending.remove(&id)) else {
                return Some(AcpEvent::OrphanResponse { frame });
            };
            let id = id.cloned().unwrap_or(Value::Null);
            if frame.get("error").is_some_and(js_truthy) {
                return Some(AcpEvent::ErrorResponse {
                    id,
                    method: pending.method,
                    error: frame["error"].clone(),
                    frame,
                });
            }
            return Some(AcpEvent::Response {
                id,
                method: pending.method,
                result: frame.get("result").cloned().unwrap_or(Value::Null),
                frame,
            });
        }
        let method = frame.get("method").and_then(Value::as_str)?.to_owned();
        let params = frame.get("params").cloned().unwrap_or(Value::Null);
        if method == "session/update" {
            return Some(AcpEvent::SessionUpdate { params, frame });
        }
        if method == "session/request_permission" && id.is_some() {
            return Some(AcpEvent::PermissionRequest {
                id: id.cloned().unwrap_or(Value::Null),
                params,
                frame,
            });
        }
        if let Some(id) = id {
            return Some(AcpEvent::UnknownRequest {
                id: id.clone(),
                method,
                params,
                frame,
            });
        }
        Some(AcpEvent::Notification {
            method,
            params,
            frame,
        })
    }
    /// EOF never promotes an unterminated frame into a response. Complete EOF
    /// closes the client and returns failures for any remaining requests.
    pub fn finish(&mut self) -> Result<Vec<AcpEvent>, AcpError> {
        if let Some(error) = &self.closed {
            return Err(error.clone());
        }
        if self.buffer.iter().any(|byte| !byte.is_ascii_whitespace()) {
            return self.fault(AcpError::new(
                "acp_truncated_frame",
                "EOF before ACP line terminator",
            ));
        }
        Ok(self.fail_all("ACP stream ended"))
    }
    pub fn expire_timeouts(&mut self, now: Instant) -> Vec<AcpEvent> {
        let expired: Vec<u64> = self
            .pending
            .iter()
            .filter_map(|(id, entry)| {
                entry
                    .deadline
                    .filter(|deadline| *deadline <= now)
                    .map(|_| *id)
            })
            .collect();
        expired
            .into_iter()
            .filter_map(|id| self.pending.remove(&id))
            .map(|entry| {
                let error = AcpError::new(
                    "acp_request_timeout",
                    format!("ACP request timed out: {}", entry.method),
                );
                AcpEvent::RequestFailed {
                    id: entry.id,
                    method: entry.method,
                    error,
                }
            })
            .collect()
    }
    pub fn fail_all(&mut self, reason: impl Into<String>) -> Vec<AcpEvent> {
        let error = AcpError::new("acp_transport_closed", reason);
        if self.closed.is_none() {
            self.closed = Some(error.clone());
        }
        self.buffer.clear();
        std::mem::take(&mut self.pending)
            .into_values()
            .map(|entry| AcpEvent::RequestFailed {
                id: entry.id,
                method: entry.method,
                error: error.clone(),
            })
            .collect()
    }
}

/// ECMAScript WhiteSpace and LineTerminator code points. Rust's Unicode
/// whitespace differs: it includes U+0085 and excludes the U+FEFF BOM.
fn is_js_trim_character(character: char) -> bool {
    matches!(character,
        '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}'
        | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}'
        | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64() != Some(0.0),
        Value::String(value) => !value.is_empty(),
        _ => true,
    }
}
fn nonempty(value: &Value) -> bool {
    value.as_str().is_some_and(|value| !value.is_empty())
}
fn integer(value: &Value) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.is_finite() && number.fract() == 0.0)
}
fn optional(object: &Map<String, Value>, key: &str, accept: impl FnOnce(&Value) -> bool) -> bool {
    object.get(key).is_none_or(accept)
}
fn request_id(value: &Value) -> bool {
    nonempty(value)
        || (integer(value)
            && value
                .as_f64()
                .is_some_and(|number| number.abs() <= MAX_SAFE_ID as f64))
}
fn response_id(value: &Value) -> bool {
    value.is_null() || value.is_number() || value.is_string()
}
fn within_dynamic_limits(value: &Value) -> bool {
    let mut pending = vec![value];
    let mut nodes = 0usize;
    let mut units = 0usize;
    while let Some(value) = pending.pop() {
        nodes += 1;
        if nodes > DEFAULT_MAX_FRAME_BYTES {
            return false;
        }
        match value {
            Value::String(value) => units += value.encode_utf16().count(),
            Value::Array(value) => pending.extend(value),
            Value::Object(value) => {
                for (key, value) in value {
                    units += key.encode_utf16().count();
                    pending.push(value);
                }
            }
            _ => {}
        }
        if units > DEFAULT_MAX_FRAME_BYTES {
            return false;
        }
    }
    true
}

pub fn validate_envelope(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if !within_dynamic_limits(value) || object.get("jsonrpc") != Some(&json!("2.0")) {
        return false;
    }
    if let Some(method) = object.get("method") {
        nonempty(method)
            && optional(object, "id", request_id)
            && optional(object, "params", |value| {
                value.is_object() || value.is_array()
            })
            && !object.contains_key("result")
            && !object.contains_key("error")
    } else {
        object.get("id").is_some_and(response_id)
            && (object.contains_key("result") != object.contains_key("error"))
            && optional(object, "error", Value::is_object)
    }
}
fn session_state(object: &Map<String, Value>) -> bool {
    [
        ("models", "currentModelId", "availableModels"),
        ("modes", "currentModeId", "availableModes"),
    ]
    .into_iter()
    .all(|(key, current, available)| {
        optional(object, key, |value| {
            value.as_object().is_some_and(|object| {
                optional(object, current, nonempty)
                    && optional(object, available, |value| {
                        value
                            .as_array()
                            .is_some_and(|values| values.iter().all(Value::is_object))
                    })
            })
        })
    })
}
pub fn validate_result(method: &str, value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    if !within_dynamic_limits(value) {
        return false;
    }
    match method {
        "initialize" => {
            object.get("protocolVersion").is_some_and(integer)
                && optional(object, "authMethods", |value| {
                    value.as_array().is_some_and(|values| {
                        values.iter().all(|value| {
                            value.as_object().is_some_and(|object| {
                                object.get("id").is_some_and(nonempty)
                                    && optional(object, "name", Value::is_string)
                                    && optional(object, "description", Value::is_string)
                            })
                        })
                    })
                })
                && optional(object, "agentCapabilities", |value| {
                    value.as_object().is_some_and(|object| {
                        optional(object, "loadSession", Value::is_boolean)
                            && optional(object, "promptCapabilities", |value| {
                                value.as_object().is_some_and(|object| {
                                    ["image", "audio", "embeddedContext"]
                                        .into_iter()
                                        .all(|key| optional(object, key, Value::is_boolean))
                                })
                            })
                    })
                })
        }
        "session/new" => object.get("sessionId").is_some_and(nonempty) && session_state(object),
        "session/load" => session_state(object),
        "session/prompt" => object.get("stopReason").is_some_and(nonempty),
        _ => true,
    }
}
pub fn validate_update(value: &Value) -> bool {
    within_dynamic_limits(value)
        && value.as_object().is_some_and(|object| {
            object.get("sessionId").is_some_and(Value::is_string)
                && object
                    .get("update")
                    .and_then(Value::as_object)
                    .is_some_and(|object| object.get("sessionUpdate").is_some_and(nonempty))
        })
}
pub fn validate_permission(value: &Value) -> bool {
    within_dynamic_limits(value)
        && value
            .as_object()
            .is_some_and(|object| object.get("sessionId").is_some_and(Value::is_string))
}
pub fn validate_permission_option(value: &Value) -> bool {
    within_dynamic_limits(value)
        && value.as_object().is_some_and(|object| {
            object.get("optionId").is_some_and(nonempty)
                && object
                    .get("kind")
                    .and_then(Value::as_str)
                    .is_some_and(|kind| {
                        matches!(
                            kind,
                            "allow_once" | "allow_always" | "reject_once" | "reject_always"
                        )
                    })
        })
}

/// Select only a concrete offered option. AllowSession intentionally degrades
/// to AllowOnce. An explicit standing-allow kind can never be disguised by its
/// opaque ID. Legacy `allow`/`reject` kinds accept only their named one-time IDs.
pub fn build_permission_response(
    id: &Value,
    params: &Value,
    decision: PermissionDecision,
) -> Result<Value, AcpError> {
    if !response_id(id) {
        return Err(AcpError::new(
            "acp_invalid_id",
            "permission ID must be a number, string or null",
        ));
    }
    let options = params.get("options").and_then(Value::as_array);
    let select = |kind: &str| {
        options.and_then(|options| {
            options.iter().find(|option| {
                option.get("optionId").is_some_and(nonempty)
                    && option.get("kind").and_then(Value::as_str) == Some(kind)
            })
        })
    };
    let legacy = |allow: bool| {
        options.and_then(|options| {
            options.iter().find(|option| {
                let Some(id) = option.get("optionId").and_then(Value::as_str) else {
                    return false;
                };
                let kind = option.get("kind").and_then(Value::as_str).unwrap_or("");
                let id = id.to_ascii_lowercase().replace('-', "_");
                if allow {
                    matches!(kind, "" | "allow") && matches!(id.as_str(), "allow_once" | "allow")
                } else {
                    matches!(kind, "" | "reject" | "deny")
                        && matches!(id.as_str(), "reject_once" | "deny_once" | "reject" | "deny")
                }
            })
        })
    };
    let selected = match decision {
        PermissionDecision::AllowOnce | PermissionDecision::AllowSession => {
            select("allow_once").or_else(|| legacy(true))
        }
        PermissionDecision::Deny => select("reject_once")
            .or_else(|| legacy(false))
            .or_else(|| select("reject_always")),
    };
    let outcome = match selected {
        Some(option) => json!({"outcome":"selected","optionId":option["optionId"]}),
        None => json!({"outcome":"cancelled"}),
    };
    Ok(json!({"jsonrpc":"2.0","id":id,"result":{"outcome":outcome}}))
}

/// Plan in chat 1.3 (Maintainer, 7 Dec 2026): an ACP agent's plan as the
/// `codevalanche.agent_plan.v1` envelope the chat draws for every agent. ACP
/// sends the whole list on each update -- `sessionUpdate: "plan"` with
/// `entries`, or the newer `"plan_update"` with `plan.entries` -- each entry
/// `{content, status: pending|in_progress|completed}`. Entries carry no ids,
/// so a step is named by its place. None for any other update, an empty or
/// overlong list, or an entry the protocol does not describe.
pub fn plan_envelope(update: &Value, updated_at: &str) -> Option<Value> {
    let entries = match update.get("sessionUpdate").and_then(Value::as_str)? {
        "plan" => update.get("entries"),
        "plan_update" => update.get("plan").and_then(|plan| plan.get("entries")),
        _ => None,
    }?
    .as_array()?;
    if entries.is_empty() || entries.len() > AGENT_PLAN_MAX_STEPS {
        return None;
    }
    let mut steps = Vec::with_capacity(entries.len());
    let mut current = Value::Null;
    for (index, entry) in entries.iter().enumerate() {
        let title = entry.get("content").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty())?;
        let state = match entry.get("status").and_then(Value::as_str)? {
            "pending" => "pending",
            "in_progress" => "in_progress",
            "completed" => "done",
            _ => return None,
        };
        let id = format!("acp_step_{}", index + 1);
        if state == "in_progress" && current.is_null() {
            current = Value::String(id.clone());
        }
        // The chat counts UTF-16 units and drops a plan with a longer title.
        let mut units = 0;
        let title: String = title.chars().take_while(|c| { units += c.len_utf16(); units <= AGENT_PLAN_STEP_TITLE_UTF16 }).collect();
        steps.push(serde_json::json!({"id": id, "title": title, "state": state}));
    }
    Some(serde_json::json!({
        "format": "codevalanche.agent_plan.v1",
        "source": "acp_agent",
        "planId": "acp_plan",
        "steps": steps,
        "currentStepId": current,
        "updatedAt": updated_at,
    }))
}
