//! Run-owned MCP stdio transport. Permission decisions themselves use Claude's
//! `can_use_tool` control protocol; this server forwards the product's tools.
use rand::RngCore;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::net::TcpStream;
use std::sync::{Arc, Mutex};

pub mod host;
pub mod real_browser;

pub fn nonce() -> String {
    let mut bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

#[cfg(test)]
#[path = "n10_i4_tests.rs"]
mod n10_i4_tests;

fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|v| {
                if v.is_null() {
                    String::new()
                } else {
                    js_string(Some(v))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(v) => v.to_string(),
    }
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn reply(message: &Value, field: &str, value: Value) -> Value {
    let mut response = json!({"jsonrpc":"2.0"});
    if let Some(id) = message.get("id") {
        response["id"] = id.clone();
    }
    response[field] = value;
    response
}
#[derive(Clone)]
pub struct BridgeSession {
    pub url: String,
    pub token: String,
    offered: Vec<(String, Value)>,
    listed: Vec<Value>,
    shortened: HashSet<String>,
    active: Arc<Mutex<HashMap<String, String>>>,
}
#[derive(Debug)]
pub enum Action {
    Ignore,
    Reply(Value),
    Post {
        body: Value,
        id: Option<Value>,
        computer: bool,
    },
    Cancel(Value),
}
/// Catalog group, the kind its calls travel under, and the flag that offers it.
/// The host (`host.rs`) answers the same kinds.
const GROUPS: [(&str, &str, &str); 11] = [
    (
        "computer",
        "computer_use",
        "CODEVALANCHE_COMPUTER_USE_ENABLED",
    ),
    ("browser", "browser", "CODEVALANCHE_BROWSER_TOOLS_ENABLED"),
    ("peer", "peer", "CODEVALANCHE_PEER_TOOLS_ENABLED"),
    ("preview", "preview", "CODEVALANCHE_PREVIEW_TOOLS_ENABLED"),
    ("android", "android", "CODEVALANCHE_ANDROID_TOOLS_ENABLED"),
    ("wake", "wake", "CODEVALANCHE_WAKE_TOOLS_ENABLED"),
    ("automation", "automation", "CODEVALANCHE_AUTOMATION_TOOLS_ENABLED"),
    ("supabase", "supabase", "CODEVALANCHE_SUPABASE_ENABLED"),
    ("missions", "missions", "CODEVALANCHE_MISSIONS_TOOLS_ENABLED"),
    ("pages", "pages", "CODEVALANCHE_PAGE_TOOLS_ENABLED"),
    ("reactions", "reactions", "CODEVALANCHE_REACTION_TOOL_ENABLED"),
];
/// The Coordinator's working order on a model that runs on this computer
/// (`short_text.rs` `SHORT_ON_DEVICE`). Claude Code keeps an app's tools behind
/// a search step; a local model paid about 40 seconds for it and at times
/// never took it. These four are then offered from the first request.
const FIRST_MISSIONS: [&str; 4] =
    ["missions_start_agents", "missions_list_agents", "missions_read_agent", "missions_verify_agent"];
/// A reaction is worth something only at once. Behind the search step it came about 13 s after
/// the message, or never (29 Dec 2026): Claude Code then has it from the first request.
const FIRST_REACTION: &str = "codevalanche_react";
/// One tool's definition, for an agent that is told of it without a server.
pub fn definition(group: &str, name: &str) -> Option<Value> {
    let catalog: Value = serde_json::from_str(include_str!("catalog.json")).ok()?;
    catalog[group].as_array()?.iter().find(|tool| tool["name"] == name).cloned()
}
impl BridgeSession {
    pub fn new(env: &HashMap<String, String>) -> Self {
        let catalog: Value =
            serde_json::from_str(include_str!("catalog.json")).expect("embedded catalog");
        let enabled = |key: &str| env.get(key).is_some_and(|v| v == "1");
        let mut offered = Vec::new();
        for (group, kind, flag) in GROUPS {
            if !enabled(flag) {
                continue;
            }
            for tool in catalog[group].as_array().expect("catalog group") {
                match tool["name"].as_str().unwrap_or("") {
                    "browser_screenshot" if !enabled("CODEVALANCHE_BROWSER_SCREENSHOT_ENABLED") => {
                        continue
                    }
                    "vercel_publish" if !enabled("CODEVALANCHE_VERCEL_PUBLISH_ENABLED") => continue,
                    "monitor_start" if !enabled("CODEVALANCHE_MONITOR_TOOLS_ENABLED") => continue,
                    "codevalanche_suggest_task" if !enabled("CODEVALANCHE_TASK_SUGGESTIONS_ENABLED") => continue,
                    _ => (),
                }
                offered.push((kind.to_owned(), tool.clone()));
            }
        }
        if enabled(real_browser::ENABLED) {
            for tool in real_browser::catalog() {
                if tool["name"] != real_browser::SCREENSHOT || enabled(real_browser::IMAGES) {
                    offered.push((real_browser::GROUP.into(), tool.clone()));
                }
            }
        }
        let mut shortened = HashSet::new();
        let mut names = Vec::new();
        let mut listed = Vec::new();
        for (_, tool) in &offered {
            let name = tool["name"].as_str().unwrap();
            let mut entry = tool.clone();
            if enabled("CODEVALANCHE_PROGRESSIVE_TOOLS") {
                if let Some(summary) = catalog["summaries"].get(name) {
                    entry["description"] = summary.clone();
                    shortened.insert(name.to_owned());
                    names.push(Value::String(name.into()));
                }
            }
            if name == FIRST_REACTION || enabled("CODEVALANCHE_MISSIONS_FIRST_ENABLED") && FIRST_MISSIONS.contains(&name) {
                entry["_meta"] = json!({"anthropic/alwaysLoad": true});
            }
            listed.push(entry);
        }
        if !names.is_empty() {
            let mut guide = catalog["guide"].clone();
            guide["inputSchema"]["properties"]["name"]["enum"] = names.into();
            listed.push(guide);
        }
        Self {
            url: env
                .get("CODEVALANCHE_PERMISSION_URL")
                .cloned()
                .unwrap_or_default(),
            token: env
                .get("CODEVALANCHE_PERMISSION_TOKEN")
                .cloned()
                .unwrap_or_default(),
            offered,
            listed,
            shortened,
            active: Arc::default(),
        }
    }
    /// Prepared synchronously on the reader thread so a following cancellation
    /// can observe a call before its HTTP worker has been scheduled.
    pub fn prepare(&self, line: &str) -> Action {
        let Ok(message): Result<Value, _> = serde_json::from_str(line) else {
            return Action::Ignore;
        };
        match message["method"].as_str().unwrap_or("") {
            "notifications/initialized" => Action::Ignore,
            "notifications/cancelled" => {
                let id = js_string(message["params"].get("requestId"));
                match self.active.lock().unwrap().get(&id) {
                    Some(nonce) => {
                        Action::Cancel(json!({"kind":"computer_use_cancel","callNonce":nonce}))
                    }
                    None => Action::Ignore,
                }
            }
            "initialize" => Action::Reply(reply(
                &message,
                "result",
                json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"codevalanche-permission","version":"1.0.0"}}),
            )),
            "tools/list" => Action::Reply(reply(&message, "result", json!({"tools":self.listed}))),
            "tools/call" => {
                let name = message["params"]["name"].as_str().unwrap_or("");
                if !self.shortened.is_empty() && name == "read_tool_guide" {
                    let wanted = message["params"]["arguments"]["name"]
                        .as_str()
                        .unwrap_or("")
                        .trim();
                    let tool = self.offered.iter().find(|(_, t)| t["name"] == wanted);
                    let result = match tool {
                        Some((_, t)) => {
                            json!({"content":[{"type":"text","text":format!("{}\n\n{}",wanted,t["description"].as_str().unwrap_or(""))}]})
                        }
                        None => {
                            json!({"isError":true,"content":[{"type":"text","text":format!("Unknown Codevalanche tool. Known tools: {}.",self.offered.iter().map(|(_,t)|t["name"].as_str().unwrap()).collect::<Vec<_>>().join(", "))}]})
                        }
                    };
                    return Action::Reply(reply(&message, "result", result));
                }
                let Some((kind, _)) = self.offered.iter().find(|(_, t)| t["name"] == name) else {
                    return Action::Reply(reply(
                        &message,
                        "error",
                        json!({"code":-32602,"message":"Unknown Codevalanche MCP tool"}),
                    ));
                };
                // Page receipts key retries by the provider's request id. A notification
                // has no request identity and cannot start a publication.
                if (kind == "pages" || kind == real_browser::GROUP) && !matches!(message.get("id"), Some(Value::String(_) | Value::Number(_))) {
                    return Action::Ignore;
                }
                let call_nonce = nonce();
                let call_id = js_string(message.get("id"));
                let computer = kind == "computer_use" || kind == real_browser::GROUP;
                if computer {
                    self.active
                        .lock()
                        .unwrap()
                        .insert(call_id.clone(), call_nonce.clone());
                }
                let arguments = message["params"]
                    .get("arguments")
                    .filter(|v| kind == "pages" || kind == real_browser::GROUP || truthy(v))
                    .cloned()
                    .unwrap_or(json!({}));
                Action::Post {
                    body: json!({"kind":kind,"callId":call_id,"callNonce":call_nonce,"tool":name,"arguments":arguments}),
                    id: message.get("id").cloned(),
                    computer,
                }
            }
            _ if message.get("id").is_some() => Action::Reply(reply(
                &message,
                "error",
                json!({"code":-32601,"message":"Method not found"}),
            )),
            _ => Action::Ignore,
        }
    }
    pub fn execute(&self, action: Action) -> Option<Value> {
        match action {
            Action::Ignore => None,
            Action::Reply(v) => Some(v),
            Action::Cancel(body) => {
                let _ = post(&self.url, &self.token, &body);
                None
            }
            Action::Post { body, id, computer } => {
                let result = match post(&self.url, &self.token, &body) {
                    Ok(result) if result["content"].is_array() => result,
                    Ok(result) => {
                        json!({"isError":true,"content":[{"type":"text","text":result.to_string()}]})
                    }
                    Err(error) => json!({"isError":true,"content":[{"type":"text","text":error}]}),
                };
                if computer {
                    let mut active = self.active.lock().unwrap();
                    let key = body["callId"].as_str().unwrap();
                    if active
                        .get(key)
                        .is_some_and(|v| Some(v.as_str()) == body["callNonce"].as_str())
                    {
                        active.remove(key);
                    }
                }
                let mut response = json!({"jsonrpc":"2.0","result":result});
                if let Some(id) = id {
                    response["id"] = id;
                }
                Some(response)
            }
        }
    }
}

/// HTTP intentionally has no request/read timeout: a person may take as long
/// as needed to answer an application approval. HTTP status is not projected;
/// the existing Node bridge consumes the response JSON even for 403/500.
/// A framed response completes at its declared boundary, independently of EOF.
pub fn post(url: &str, token: &str, body: &Value) -> Result<Value, String> {
    let target = url.strip_prefix("http://").ok_or("Invalid URL")?;
    let (authority, path) = target.split_once('/').unwrap_or((target, ""));
    let address = if authority.contains(':') {
        authority.to_owned()
    } else {
        format!("{authority}:80")
    };
    let mut stream = TcpStream::connect(address).map_err(|e| e.to_string())?;
    let body = serde_json::to_vec(body).map_err(|e| e.to_string())?;
    write!(stream,"POST /{} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",path.split('?').next().unwrap_or(""),authority,token,body.len()).map_err(|e|e.to_string())?;
    stream.write_all(&body).map_err(|e| e.to_string())?;
    let payload = read_http_body(&mut io::BufReader::new(stream)).map_err(|e| e.to_string())?;
    serde_json::from_slice(&payload).map_err(|e| e.to_string())
}

// Match the loopback host's intake bounds; apply them to response allocation too.
const MAX_HTTP_HEADERS: usize = 16 * 1024;
const MAX_HTTP_BODY: usize = 8 * 1024 * 1024;

fn invalid_http(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn http_line(reader: &mut impl Read, budget: &mut usize) -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    loop {
        if *budget == 0 {
            return Err(invalid_http("HTTP response headers exceed limit"));
        }
        let mut byte = [0];
        reader.read_exact(&mut byte)?;
        *budget -= 1;
        line.push(byte[0]);
        if byte[0] == b'\n' {
            if !line.ends_with(b"\r\n") {
                return Err(invalid_http("Invalid HTTP response line"));
            }
            line.truncate(line.len() - 2);
            return Ok(line);
        }
    }
}

fn http_header(line: &[u8]) -> io::Result<(&str, &str)> {
    let line = std::str::from_utf8(line).map_err(|_| invalid_http("Invalid HTTP response header"))?;
    let (name, value) = line.split_once(':').ok_or_else(|| invalid_http("Invalid HTTP response header"))?;
    if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || value.bytes().any(|b| b == b'\r' || b == 0) {
        return Err(invalid_http("Invalid HTTP response header"));
    }
    Ok((name, value.trim()))
}

fn read_http_body(reader: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut budget = MAX_HTTP_HEADERS;
    let status = http_line(reader, &mut budget)?;
    if !status.starts_with(b"HTTP/1.0 ") && !status.starts_with(b"HTTP/1.1 ") {
        return Err(invalid_http("Invalid HTTP response status"));
    }
    let mut length = None;
    let mut chunked = false;
    loop {
        let line = http_line(reader, &mut budget)?;
        if line.is_empty() { break; }
        let (name, value) = http_header(&line)?;
        if name.eq_ignore_ascii_case("content-length") {
            if length.is_some() || chunked || value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                return Err(invalid_http("Ambiguous or invalid HTTP response framing"));
            }
            let size = value.parse::<usize>().map_err(|_| invalid_http("Invalid HTTP content length"))?;
            if size > MAX_HTTP_BODY { return Err(invalid_http("HTTP response body exceeds limit")); }
            length = Some(size);
        } else if name.eq_ignore_ascii_case("transfer-encoding") {
            if chunked || length.is_some() || !value.eq_ignore_ascii_case("chunked") {
                return Err(invalid_http("Ambiguous or unsupported HTTP response framing"));
            }
            chunked = true;
        }
    }
    if let Some(length) = length {
        let mut body = vec![0; length];
        reader.read_exact(&mut body)?;
        return Ok(body);
    }
    if !chunked {
        // Compatibility for an explicitly close-delimited upstream response.
        let mut body = Vec::new();
        reader.take((MAX_HTTP_BODY + 1) as u64).read_to_end(&mut body)?;
        if body.len() > MAX_HTTP_BODY { return Err(invalid_http("HTTP response body exceeds limit")); }
        return Ok(body);
    }
    let mut decoded = Vec::new();
    loop {
        let line = http_line(reader, &mut budget)?;
        let size = line.split(|b| *b == b';').next().unwrap_or_default();
        if size.is_empty() || !size.iter().all(u8::is_ascii_hexdigit) {
            return Err(invalid_http("Invalid HTTP chunk size"));
        }
        let size = usize::from_str_radix(std::str::from_utf8(size).unwrap(), 16)
            .map_err(|_| invalid_http("Invalid HTTP chunk size"))?;
        if size == 0 {
            loop {
                let trailer = http_line(reader, &mut budget)?;
                if trailer.is_empty() { break; }
                let (name, _) = http_header(&trailer)?;
                if name.eq_ignore_ascii_case("content-length") || name.eq_ignore_ascii_case("transfer-encoding") {
                    return Err(invalid_http("Ambiguous HTTP response trailer"));
                }
            }
            return Ok(decoded);
        }
        if size > MAX_HTTP_BODY - decoded.len() {
            return Err(invalid_http("HTTP response body exceeds limit"));
        }
        let start = decoded.len();
        decoded.resize(start + size, 0);
        reader.read_exact(&mut decoded[start..])?;
        let mut terminator = [0; 2];
        reader.read_exact(&mut terminator)?;
        if terminator != *b"\r\n" {
            return Err(invalid_http("Invalid HTTP chunk terminator"));
        }
    }
}
mod private;
pub mod broker;
/// Makes an existing directory owner-only (POSIX 0700; a protected owner
/// DACL on Windows), refusing a link: the hardening the bridge's own run
/// directories get, for other per-run private files (plugin launches).
pub fn harden_private_directory(path: &std::path::Path) -> std::io::Result<()> {
    private::harden(path)
}
