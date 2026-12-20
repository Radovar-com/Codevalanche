//! `zcodeSubscriptionProtocolClient.ts`: the newline JSON the ZCode 0.16
//! `app-server` speaks on stdio. Requests are `{id:"<n>",method,params}` (no
//! `jsonrpc` field); the server answers `{id,result|error}`, announces
//! `{method,params}` notifications, and asks `{id,method,params}` of the client.
//! Pure state: the actor owns the process and feeds bytes in.
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

pub const MAX_BUFFER_BYTES: usize = 8 * 1024 * 1024;
const MAX_REQUEST_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING: usize = 4;
/// The methods a native session may send.
const NATIVE_METHODS: [&str; 10] = [
    "session/create",
    "session/resume",
    "session/read",
    "session/subscribe",
    "session/send",
    "session/stop",
    "session/close",
    "session/setModel",
    "session/setMode",
    "session/setThoughtLevel",
];
/// Handshake requests, not work: a turn has no deadline, these do.
fn timeout(method: &str) -> Option<Duration> {
    Some(Duration::from_millis(match method {
        "session/create" | "session/resume" => 60_000,
        "session/read" | "session/subscribe" | "session/send" => 30_000,
        "session/setModel" | "session/setMode" | "session/setThoughtLevel" | "session/close" => 15_000,
        "session/stop" => 10_000,
        _ => return None,
    }))
}

/// What the server sent.
#[derive(Debug, PartialEq)]
pub enum Inbound {
    /// The answer to a request this client made.
    Response { id: u64, method: String, result: Result<Value, RpcError> },
    Notification { method: String, params: Value },
    /// A request the server makes of the client; answered with [`Client::respond`].
    ServerRequest { id: Value, method: String, params: Value },
}
#[derive(Debug, PartialEq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Value,
}

struct Pending {
    method: String,
    deadline: Option<Instant>,
}
#[derive(Default)]
pub struct Client {
    next: u64,
    pending: BTreeMap<u64, Pending>,
    buffer: Vec<u8>,
}
impl Client {
    pub fn new() -> Self {
        Self { next: 1, ..Self::default() }
    }
    /// `request`: the request's id and the line to write. `Err` is Node's rejection message.
    pub fn request(&mut self, method: &str, params: Value) -> Result<(u64, Vec<u8>), String> {
        if !NATIVE_METHODS.contains(&method) {
            return Err("zcode_protocol_method_forbidden".into());
        }
        if self.pending.len() >= MAX_PENDING {
            return Err("zcode_protocol_pending_limit_exceeded".into());
        }
        let id = self.next;
        let mut line = serde_json::to_vec(&json!({"id": id.to_string(), "method": method, "params": params}))
            .map_err(|_| "zcode_protocol_request_not_serializable".to_owned())?;
        line.push(b'\n');
        if line.len() > MAX_REQUEST_BYTES {
            return Err("zcode_protocol_request_too_large".into());
        }
        self.next += 1;
        self.pending.insert(id, Pending { method: method.into(), deadline: timeout(method).map(|t| Instant::now() + t) });
        Ok((id, line))
    }
    /// The answer to a server request (`respond`).
    pub fn respond(id: &Value, result: Option<Value>, error: Option<Value>) -> Vec<u8> {
        let mut line = serde_json::to_vec(&match error {
            Some(error) => json!({"id": id, "error": error}),
            None => json!({"id": id, "result": result.unwrap_or(Value::Null)}),
        })
        .unwrap_or_default();
        line.push(b'\n');
        line
    }
    pub fn pending(&self) -> usize {
        self.pending.len()
    }
    /// Requests whose handshake budget ran out: only that request fails.
    pub fn expire(&mut self, now: Instant) -> Vec<(u64, String)> {
        let due: Vec<u64> = self.pending.iter().filter(|(_, p)| p.deadline.is_some_and(|d| now >= d)).map(|(id, _)| *id).collect();
        due.into_iter().filter_map(|id| self.pending.remove(&id).map(|p| (id, p.method))).collect()
    }
    /// Bytes from stdout. `Err` is a protocol failure: the client is failed closed.
    pub fn feed(&mut self, chunk: &[u8]) -> Result<Vec<Inbound>, String> {
        if chunk.len() > MAX_BUFFER_BYTES.saturating_sub(self.buffer.len()) {
            return Err("zcode_protocol_output_too_large".into());
        }
        let mut partial = std::mem::take(&mut self.buffer);
        let mut out = Vec::new();
        crate::actors::cli_lines::feed(
            &mut partial,
            chunk,
            MAX_BUFFER_BYTES,
            || "zcode_protocol_output_too_large".to_owned(),
            |line| {
                let text = String::from_utf8_lossy(line);
                let text = text.trim();
                if !text.is_empty() {
                    if let Some(inbound) = self.handle(text)? {
                        out.push(inbound);
                    }
                }
                Ok(())
            },
        )?;
        self.buffer = partial;
        Ok(out)
    }
    fn handle(&mut self, line: &str) -> Result<Option<Inbound>, String> {
        let message: Value = serde_json::from_str(line).map_err(|_| "zcode_protocol_invalid_json".to_owned())?;
        let Some(object) = message.as_object() else { return Ok(None) };
        if object.contains_key("method") && object.contains_key("id") {
            let id = &object["id"];
            return match object["method"].as_str() {
                Some(method) if id.is_string() || id.is_number() => Ok(Some(Inbound::ServerRequest {
                    id: id.clone(),
                    method: method.into(),
                    params: object.get("params").cloned().unwrap_or(Value::Null),
                })),
                _ => Err("zcode_protocol_forbidden_client_request".into()),
            };
        }
        if !object.contains_key("id") {
            return Ok(object["method"].as_str().map(|method| Inbound::Notification {
                method: method.into(),
                params: object.get("params").cloned().unwrap_or(Value::Null),
            }));
        }
        let id_text = match &object["id"] {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let valid = !id_text.is_empty() && !id_text.starts_with('0') && id_text.bytes().all(|b| b.is_ascii_digit());
        let id: u64 = match id_text.parse() {
            Ok(id) if valid && id <= 9_007_199_254_740_991 => id,
            _ => return Err("zcode_protocol_invalid_response_id".into()),
        };
        let Some(pending) = self.pending.remove(&id) else { return Ok(None) };
        if let Some(error) = object.get("error").filter(|e| e.is_object()) {
            let code = error["code"].as_i64().filter(|c| *c != 0).unwrap_or(-32000);
            return Ok(Some(Inbound::Response {
                method: pending.method,
                id,
                result: Err(RpcError {
                    code,
                    message: error["message"].as_str().unwrap_or("ZCode protocol request failed.").into(),
                    data: error["data"].clone(),
                }),
            }));
        }
        let Some(result) = object.get("result") else {
            return Err("zcode_protocol_invalid_response".into());
        };
        Ok(Some(Inbound::Response { id, method: pending.method, result: Ok(result.clone()) }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn requests_and_responses_follow_nodes_framing() {
        let mut client = Client::new();
        let (_, line) = client.request("session/read", json!({"sessionId": "sess_x"})).unwrap();
        assert_eq!(String::from_utf8(line).unwrap(), "{\"id\":\"1\",\"method\":\"session/read\",\"params\":{\"sessionId\":\"sess_x\"}}\n");
        assert_eq!(client.request("workspace/generateText", json!({})).unwrap_err(), "zcode_protocol_method_forbidden");
        let inbound = client.feed(b"{\"id\":\"1\",\"result\":{\"a\":1}}\n{\"method\":\"session/event\",\"params\":{}}\n{\"id\":\"9\",\"method\":\"interaction/requestPermission\"}\n").unwrap();
        assert_eq!(inbound.len(), 3);
        assert!(matches!(&inbound[0], Inbound::Response { method, result: Ok(_), .. } if method == "session/read"));
        assert!(matches!(&inbound[2], Inbound::ServerRequest { id, .. } if id == "9"));
        assert_eq!(client.feed(b"{\"id\":\"0\",\"result\":1}\n").unwrap_err(), "zcode_protocol_invalid_response_id");
        assert_eq!(client.feed(b"nope\n").unwrap_err(), "zcode_protocol_invalid_json");
    }
    #[test]
    fn four_requests_may_wait_and_a_fifth_is_refused() {
        let mut client = Client::new();
        for _ in 0..4 {
            client.request("session/read", json!({})).unwrap();
        }
        assert_eq!(client.request("session/read", json!({})).unwrap_err(), "zcode_protocol_pending_limit_exceeded");
    }
}

#[cfg(test)]
#[path = "cli_pressure_tests.rs"]
mod cli_pressure_tests;
