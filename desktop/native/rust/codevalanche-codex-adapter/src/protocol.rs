//! JSONL codec and request correlation, independent from process ownership.
use serde_json::{json, Value};
use std::collections::BTreeMap;
const MAX_LINE: usize = 8 * 1024 * 1024;
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterError {
    pub code: String,
    pub request_error_kind: Option<String>,
    pub request_method: Option<String>,
    pub protocol_error_code: Option<i64>,
    pub startup_phase: Option<String>,
}
impl AdapterError {
    pub fn new(code: &str) -> Self {
        Self {
            code: code.into(),
            request_error_kind: None,
            request_method: None,
            protocol_error_code: None,
            startup_phase: None,
        }
    }
}
impl std::fmt::Display for AdapterError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Codex app-server: {}", self.code)
    }
}
impl std::error::Error for AdapterError {}
#[derive(Clone)]
struct Pending {
    method: String,
    params: Value,
}
pub struct Protocol {
    interactive: bool,
    metadata: bool,
    next_id: u64,
    pending: BTreeMap<u64, Pending>,
    buffer: Vec<u8>,
    events: Vec<Value>,
    responses: BTreeMap<u64, Value>,
    failure: Option<AdapterError>,
    disposed: bool,
}
impl Protocol {
    pub fn new(interactive: bool) -> Self {
        Self {
            interactive,
            metadata: false,
            next_id: 1,
            pending: BTreeMap::new(),
            buffer: Vec::new(),
            events: Vec::new(),
            responses: BTreeMap::new(),
            failure: None,
            disposed: false,
        }
    }
    pub fn metadata(interactive: bool) -> Self {
        Self {
            metadata: true,
            ..Self::new(interactive)
        }
    }
    pub fn request(&mut self, method: &str, params: Value) -> Result<Value, AdapterError> {
        if self.metadata
            && ![
                "initialize",
                "account/read",
                "account/rateLimits/read",
                "model/list",
                "permissionProfile/list",
                "skills/list",
                "config/read",
                "windowsSandbox/readiness",
                "windowsSandbox/setupStart",
            ]
            .contains(&method)
        {
            return Err(AdapterError::new("forbidden_message"));
        }
        self.healthy()?;
        if method.is_empty() {
            return Err(AdapterError::new("process_failed"));
        }
        let id = self.next_id;
        self.next_id += 1;
        self.pending.insert(
            id,
            Pending {
                method: method.into(),
                params: params.clone(),
            },
        );
        // `JSON.stringify({ id, method, params })`: no params, no key.
        if params.is_null() {
            return Ok(json!({"id":id,"method":method}));
        }
        Ok(json!({"id":id,"method":method,"params":params}))
    }
    pub fn notify(&self, method: &str) -> Result<Value, AdapterError> {
        self.healthy()?;
        if self.metadata && method != "initialized" {
            return Err(AdapterError::new("forbidden_message"));
        }
        if method.is_empty() {
            return Err(AdapterError::new("process_failed"));
        }
        Ok(json!({"method":method}))
    }
    pub fn respond(
        &self,
        id: Value,
        result: Value,
        error: Option<Value>,
    ) -> Result<Value, AdapterError> {
        self.healthy()?;
        if !id.is_string() && !id.is_number() {
            return Err(AdapterError::new("process_failed"));
        }
        Ok(match error {
            Some(error) => json!({"id":id,"error":error}),
            None => json!({"id":id,"result":result}),
        })
    }
    pub fn healthy(&self) -> Result<(), AdapterError> {
        if let Some(error) = &self.failure {
            Err(error.clone())
        } else if self.disposed {
            Err(AdapterError::new("process_failed"))
        } else {
            Ok(())
        }
    }
    pub fn failure(&self) -> Option<&AdapterError> {
        self.failure.as_ref()
    }
    pub fn feed(&mut self, bytes: &[u8]) {
        if self.failure.is_some() {
            return;
        }
        let mut start = 0;
        for (index, byte) in bytes.iter().enumerate() {
            if *byte == b'\n' {
                if index - start > MAX_LINE - self.buffer.len() {
                    self.buffer = Vec::new();
                    self.fail("invalid_output");
                    return;
                }
                self.buffer.extend_from_slice(&bytes[start..index]);
                let buffer = std::mem::take(&mut self.buffer);
                let line = String::from_utf8_lossy(&buffer);
                if !line.trim().is_empty() {
                    self.line(line.trim_end_matches('\r'));
                }
                if self.failure.is_some() {
                    return;
                }
                if buffer.capacity() <= 64 * 1024 {
                    self.buffer = buffer;
                    self.buffer.clear();
                }
                start = index + 1;
            }
        }
        if bytes.len() - start > MAX_LINE - self.buffer.len() {
            self.buffer = Vec::new();
            self.fail("invalid_output");
            return;
        }
        self.buffer.extend_from_slice(&bytes[start..]);
    }
    pub fn end(&mut self) {
        if self.failure.is_none() && !String::from_utf8_lossy(&self.buffer).trim().is_empty() {
            self.fail("invalid_output");
        }
    }
    pub fn process_closed(&mut self) {
        if !self.disposed && self.failure.is_none() {
            self.fail("process_failed");
        }
    }
    pub fn dispose(&mut self) {
        self.disposed = true;
        let error = self
            .failure
            .clone()
            .unwrap_or_else(|| AdapterError::new("process_failed"));
        self.reject_pending(&error);
    }
    pub fn events(&self) -> Vec<Value> {
        self.events.clone()
    }
    pub fn take_events(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.events)
    }
    pub fn responses(&self) -> Vec<Value> {
        self.responses.values().cloned().collect()
    }
    pub fn has_response(&self, id: u64) -> bool {
        self.responses.contains_key(&id)
    }
    pub fn take_response(&mut self, id: u64) -> Option<Value> {
        self.responses.remove(&id)
    }
    pub fn timeout(&mut self, id: u64, session_scope: bool, startup_phase: Option<&str>) {
        if !self.pending.contains_key(&id) {
            return;
        }
        let mut error = AdapterError::new("timeout");
        error.startup_phase = startup_phase.map(str::to_string);
        if session_scope {
            self.fail_error(error);
        } else {
            self.responses.insert(id, error_response(&error));
        }
    }
    fn fail(&mut self, code: &str) {
        self.fail_error(AdapterError::new(code));
    }
    fn fail_error(&mut self, error: AdapterError) {
        if self.failure.is_some() {
            return;
        }
        self.events.push(json!({"kind":"fatal","code":error.code}));
        self.buffer.clear();
        self.reject_pending(&error);
        self.failure = Some(error);
    }
    fn reject_pending(&mut self, error: &AdapterError) {
        for (id, _) in std::mem::take(&mut self.pending) {
            self.responses
                .entry(id)
                .or_insert_with(|| error_response(error));
        }
    }
    fn line(&mut self, line: &str) {
        let Ok(mut message) = serde_json::from_str::<Value>(line) else {
            self.fail("invalid_output");
            return;
        };
        crate::wire_json::normalize(&mut message);
        let Some(object) = message.as_object() else {
            self.fail("invalid_output");
            return;
        };
        if object.contains_key("id") && object.contains_key("method") {
            if (!message["id"].is_string() && !message["id"].is_number())
                || !message["method"].is_string()
            {
                self.fail("invalid_output");
                return;
            }
            if !self.interactive {
                self.fail("forbidden_message");
                return;
            }
            self.events.push(json!({"kind":"server_request","id":message["id"],"method":message["method"],"params":message["params"]}));
            return;
        }
        if object.contains_key("id") {
            let Some(id) = message["id"]
                .as_f64()
                .filter(|v| v.fract() == 0.0 && *v >= 0.0 && *v <= 9_007_199_254_740_991.0)
                .map(|n| n as u64)
            else {
                self.fail("invalid_output");
                return;
            };
            let Some(pending) = self.pending.remove(&id) else {
                self.fail("invalid_output");
                return;
            };
            if message["error"].is_object() {
                let mut error = AdapterError::new("request_failed");
                let thread = pending.params["threadId"].as_str().unwrap_or("");
                let text = message["error"]["message"].as_str().unwrap_or("");
                if ["thread/resume", "thread/fork"].contains(&pending.method.as_str())
                    && !thread.is_empty()
                {
                    if message["error"]["code"] == -32600
                        && text == format!("thread {thread} already has an active writer")
                    {
                        error.request_error_kind = Some("thread_busy".into());
                    } else if text == format!("no rollout found for thread id {thread}") {
                        error.request_error_kind = Some("thread_not_found".into());
                    }
                }
                error.request_method = Some(
                    if [
                        "initialize",
                        "account/login/start",
                        "account/read",
                        "account/rateLimits/read",
                        "model/list",
                        "permissionProfile/list",
                        "skills/list",
                        "config/read",
                        "thread/start",
                        "thread/resume",
                        "thread/fork",
                        "turn/start",
                        "turn/interrupt",
                    ]
                    .contains(&pending.method.as_str())
                    {
                        pending.method
                    } else {
                        "other".into()
                    },
                );
                error.protocol_error_code = message["error"]["code"]
                    .as_f64()
                    .filter(|n| n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0)
                    .map(|n| n as i64);
                self.responses
                    .entry(id)
                    .or_insert_with(|| error_response(&error));
            } else if object.contains_key("result") {
                self.responses.entry(id).or_insert_with(
                    || json!({"kind":"response","id":id,"result":message["result"]}),
                );
            } else {
                self.responses
                    .insert(id, error_response(&AdapterError::new("invalid_output")));
                self.fail("invalid_output");
            }
            return;
        }
        if !message["method"].as_str().is_some_and(|s| !s.is_empty()) {
            self.fail("invalid_output");
            return;
        }
        self.events.push(
            json!({"kind":"notification","method":message["method"],"params":message["params"]}),
        );
    }
}
fn error_response(error: &AdapterError) -> Value {
    let mut response = json!({"kind":"request_error","code":error.code,"requestErrorKind":error.request_error_kind,"requestMethod":error.request_method,"protocolErrorCode":error.protocol_error_code});
    if let Some(phase) = &error.startup_phase {
        response["startupPhase"] = json!(phase);
    }
    response
}

#[test]
fn p15_oversized_input_is_refused_before_copying_the_line() {
    for terminated in [true, false] {
        let mut protocol = Protocol::new(true);
        let mut input = vec![b' '; MAX_LINE + 1];
        if terminated { input.push(b'\n'); }
        protocol.feed(&input);
        assert_eq!(protocol.failure().unwrap().code, "invalid_output");
        assert_eq!(protocol.take_events().len(), 1);
        eprintln!("retained capacity after refusal={}", protocol.buffer.capacity());
        assert_eq!(protocol.buffer.capacity(), 0);
    }
}
