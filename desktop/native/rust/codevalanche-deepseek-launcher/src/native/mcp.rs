//! The MCP servers a session is given in `session/new` (`mcpServers`), as an
//! ACP client gives them: each stdio server runs under the same supervisor as
//! a tool child, for the life of the session, and its tools are offered to
//! the model next to the composition's own. 27 Nov 2026: this is how the
//! app's tools (pages among them) reach this harness, on the path every other
//! agent takes; the server decides what each call may do.
use codevalanche_agent_process::{AgentProcess, Launch, ProcessEvent};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
    time::{Duration, Instant},
};

/// Each of `initialize` and `tools/list`; the host waits 15 s for `session/new`.
pub const START_TIMEOUT: Duration = Duration::from_secs(6);
/// One `tools/call`; Stop ends it sooner.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(600);
const OUTPUT_LIMIT: usize = 256 * 1024;
const MAX_SERVERS: usize = 8;
const MAX_TOOLS: usize = 128;

/// One stdio server as `session/new` names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerSpec {
    pub name: String,
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

/// Reads `mcpServers`: only stdio servers (`command`, `args`, `env` as
/// `{name, value}` pairs); an HTTP or SSE server is refused, never ignored.
pub fn read_specs(raw: &Value) -> Result<Vec<ServerSpec>, String> {
    let Some(list) = raw.as_array() else {
        return if raw.is_null() { Ok(Vec::new()) } else { Err("mcpServers must be a list".into()) };
    };
    if list.len() > MAX_SERVERS {
        return Err("too many mcpServers".into());
    }
    let mut names = BTreeSet::new();
    list.iter().map(|server| {
        if server.get("type").and_then(Value::as_str).is_some_and(|kind| kind != "stdio") {
            return Err("only stdio mcpServers are supported".to_owned());
        }
        let name = server["name"].as_str().filter(|n| !n.trim().is_empty()).ok_or("an mcpServer needs a name")?.to_owned();
        if !names.insert(name.clone()) {
            return Err("mcpServer names must be unique".into());
        }
        let command = server["command"].as_str().filter(|c| !c.trim().is_empty()).ok_or("an mcpServer needs a command")?;
        let args = match &server["args"] {
            Value::Null => Vec::new(),
            Value::Array(args) => args.iter().map(|a| a.as_str().map(str::to_owned).ok_or("mcpServer args must be strings")).collect::<Result<_, _>>()?,
            _ => return Err("mcpServer args must be a list".into()),
        };
        let mut env = BTreeMap::new();
        for pair in server["env"].as_array().into_iter().flatten() {
            let (Some(key), Some(value)) = (pair["name"].as_str(), pair["value"].as_str()) else {
                return Err("mcpServer env entries are {name, value}".into());
            };
            env.insert(key.to_owned(), value.to_owned());
        }
        Ok(ServerSpec { name, command: PathBuf::from(command), args, env })
    }).collect()
}

/// A newline JSON-RPC line protocol over a supervised child.
pub trait Wire: Send {
    fn send(&mut self, frame: &Value) -> Result<(), String>;
    /// The next whole frame, `Ok(None)` when none arrived in time.
    fn next(&mut self, timeout: Duration) -> Result<Option<Value>, String>;
    fn close(&mut self) -> std::io::Result<()>;
}

struct ChildWire {
    process: AgentProcess,
    partial: FrameBuffer,
}
impl Wire for ChildWire {
    fn send(&mut self, frame: &Value) -> Result<(), String> {
        let mut bytes = serde_json::to_vec(frame).map_err(|_| "unwritable frame".to_owned())?;
        bytes.push(b'\n');
        self.process.write(&bytes).map_err(|e| format!("the tool server stopped: {e}"))
    }
    fn next(&mut self, timeout: Duration) -> Result<Option<Value>, String> {
        next_frame(&mut self.partial, timeout, |wait| self.process.recv_timeout(wait))
    }
    fn close(&mut self) -> std::io::Result<()> {
        self.process.stop()
    }
}

/// Keep at most one unfinished frame and the last pipe read. A timeout does
/// not rescan the unfinished frame. A coalesced line is parsed in place.
#[derive(Default)]
struct FrameBuffer {
    line: Vec<u8>,
    read: Vec<u8>,
    offset: usize,
}

impl FrameBuffer {
    fn next(&mut self) -> Result<Option<Value>, String> {
        while self.offset < self.read.len() {
            let unread = &self.read[self.offset..];
            let prefix = unread.iter().position(|b| *b == b'\n').unwrap_or(unread.len());
            if prefix > super::INPUT_BYTES - self.line.len() {
                *self = Self::default();
                return Err("the tool server frame exceeds the limit".into());
            }
            let complete = prefix < unread.len();
            self.offset += prefix + usize::from(complete);
            let result = if complete && self.line.is_empty() {
                serde_json::from_slice::<Value>(&unread[..prefix])
            } else {
                let required = self.line.len() + prefix;
                if required > self.line.capacity() {
                    let ceiling = required.next_power_of_two().min(super::INPUT_BYTES);
                    self.line.reserve_exact(ceiling - self.line.len());
                }
                self.line.extend_from_slice(&unread[..prefix]);
                if !complete {
                    break;
                }
                let result = serde_json::from_slice::<Value>(&self.line);
                if self.line.capacity() > 32 * 1024 {
                    self.line = Vec::new();
                } else {
                    self.line.clear();
                }
                result
            };
            if let Ok(frame) = result {
                return Ok(Some(frame));
            }
        }
        Ok(None)
    }
}

fn next_frame(
    partial: &mut FrameBuffer,
    timeout: Duration,
    mut receive: impl FnMut(Duration) -> std::io::Result<ProcessEvent>,
) -> Result<Option<Value>, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(frame) = partial.next()? {
            return Ok(Some(frame));
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(None);
        }
        match receive(left.min(Duration::from_millis(50))) {
            Ok(ProcessEvent::Stdout(bytes)) => {
                partial.read = bytes;
                partial.offset = 0;
            }
            Ok(ProcessEvent::Exit(_)) => return Err("the tool server stopped".into()),
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {}
            Err(_) => return Err("the tool server stopped".into()),
        }
    }
}

struct Server {
    wire: Mutex<Box<dyn Wire>>,
    next_id: std::sync::atomic::AtomicU64,
}
impl Server {
    /// One request to its answer; a request the server sends meanwhile is
    /// answered "not found" (this client offers no roots or sampling).
    fn request(&self, method: &str, params: Value, timeout: Duration, cancel: &AtomicBool) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::AcqRel);
        let mut wire = self.wire.lock().map_err(|_| "tool server poisoned".to_owned())?;
        wire.send(&json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
        let deadline = Instant::now() + timeout;
        loop {
            if cancel.load(Ordering::Acquire) {
                let _ = wire.send(&json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":id,"reason":"cancelled"}}));
                return Err("cancelled".into());
            }
            if Instant::now() >= deadline {
                return Err(format!("the tool server did not answer {method} in time"));
            }
            let Some(mut frame) = wire.next(Duration::from_millis(50))? else { continue };
            if frame.get("method").is_some() {
                if let Some(asked) = frame.get("id").filter(|v| !v.is_null()) {
                    wire.send(&json!({"jsonrpc":"2.0","id":asked,"error":{"code":-32601,"message":"Method not found"}}))?;
                }
                continue;
            }
            if frame["id"].as_u64() != Some(id) {
                continue;
            }
            if let Some(error) = frame.get("error") {
                return Err(error["message"].as_str().unwrap_or("the tool server refused the request").to_owned());
            }
            return Ok(frame.get_mut("result").map(Value::take).unwrap_or(Value::Null));
        }
    }
    fn notify(&self, method: &str) -> Result<(), String> {
        self.wire.lock().map_err(|_| "tool server poisoned".to_owned())?.send(&json!({"jsonrpc":"2.0","method":method}))
    }
}

fn tool_text(result: &Value) -> String {
    const MARK: &str = "\n[output truncated]";
    let mut text = String::new();
    for block in result["content"].as_array().into_iter().flatten() {
        let piece = match block["type"].as_str() {
            Some("text") => block["text"].as_str().unwrap_or(""),
            Some("image") => "[image]",
            Some("resource") => block["resource"]["text"].as_str().unwrap_or("[resource]"),
            _ => continue,
        };
        // Apply the existing UTF-8 output policy before copying the block.
        let separator = if text.is_empty() { "" } else { "\n" };
        for part in [separator, piece] {
            let remaining = OUTPUT_LIMIT - text.len();
            if part.len() > remaining {
                let mut end = remaining;
                while !part.is_char_boundary(end) {
                    end -= 1;
                }
                text.reserve_exact(end + MARK.len());
                text.push_str(&part[..end]);
                text.push_str(MARK);
                return text;
            }
            if text.len() + part.len() > text.capacity() && text.capacity() > OUTPUT_LIMIT / 2 {
                text.reserve_exact(remaining + MARK.len());
            }
            text.push_str(part);
        }
    }
    text
}

struct Offered {
    server: usize,
    definition: Value,
}

/// The session's servers and the tools they offered, by name.
#[derive(Default)]
pub struct McpTools {
    servers: Vec<Server>,
    tools: BTreeMap<String, Offered>,
}
impl McpTools {
    /// Starts every server and reads its tools. A name the composition's own
    /// tools already use, or an earlier server's, is not offered twice.
    pub fn start(specs: &[ServerSpec], cwd: &Path, helper: &Path, base_env: &BTreeMap<String, String>, reserved: &[&str]) -> Result<Self, String> {
        let mut wires: Vec<(String, Box<dyn Wire>)> = Vec::new();
        for spec in specs {
            let mut env = base_env.clone();
            env.extend(spec.env.clone());
            let process = AgentProcess::spawn(Launch { helper: helper.to_owned(), executable: spec.command.clone(), args: spec.args.clone(), cwd: cwd.to_owned(), env })
                .map_err(|e| format!("the tool server {} could not be started: {e}", spec.name));
            match process {
                Ok(process) => wires.push((spec.name.clone(), Box::new(ChildWire { process, partial: FrameBuffer::default() }) as Box<dyn Wire>)),
                Err(error) => {
                    for (_, mut wire) in wires { let _ = wire.close(); }
                    return Err(error);
                }
            }
        }
        Self::over(wires, reserved)
    }

    /// The handshake over already started wires (tests give their own).
    pub fn over(wires: Vec<(String, Box<dyn Wire>)>, reserved: &[&str]) -> Result<Self, String> {
        let mut tools = Self { servers: wires.into_iter().map(|(_, wire)| Server { wire: Mutex::new(wire), next_id: 1.into() }).collect(), tools: BTreeMap::new() };
        let never = AtomicBool::new(false);
        for index in 0..tools.servers.len() {
            let server = &tools.servers[index];
            let started = server
                .request("initialize", json!({"protocolVersion":"2025-06-18","capabilities":{},
                    "clientInfo":{"name":super::AGENT_NAME,"version":super::AGENT_VERSION}}), START_TIMEOUT, &never)
                .and_then(|_| server.notify("notifications/initialized"))
                .and_then(|_| server.request("tools/list", json!({}), START_TIMEOUT, &never));
            let listed = match started {
                Ok(listed) => listed,
                Err(error) => {
                    let _ = tools.stop();
                    return Err(error);
                }
            };
            for tool in listed["tools"].as_array().into_iter().flatten() {
                let Some(name) = tool["name"].as_str().filter(|n| valid_name(n)) else { continue };
                if reserved.contains(&name) || tools.tools.contains_key(name) || tools.tools.len() >= MAX_TOOLS {
                    continue;
                }
                let parameters = match &tool["inputSchema"] {
                    schema @ Value::Object(_) => schema.clone(),
                    _ => json!({"type":"object","properties":{}}),
                };
                let definition = json!({"type":"function","function":{"name":name,
                    "description":tool["description"].as_str().unwrap_or(""),"parameters":parameters}});
                tools.tools.insert(name.to_owned(), Offered { server: index, definition });
            }
        }
        Ok(tools)
    }

    pub fn definitions(&self) -> impl Iterator<Item = &Value> {
        self.tools.values().map(|offered| &offered.definition)
    }

    pub fn offers(&self, name: &str) -> bool {
        self.tools.contains_key(name)
    }

    /// `tools/call`: the text the server answered, and whether it said the
    /// call failed (`isError`).
    pub fn call(&self, name: &str, args: &Value, cancel: &AtomicBool) -> (bool, String) {
        let Some(offered) = self.tools.get(name) else { return (false, format!("unknown tool {name}")) };
        match self.servers[offered.server].request("tools/call", json!({"name":name,"arguments":args}), CALL_TIMEOUT, cancel) {
            Ok(result) => (result["isError"] != true, tool_text(&result)),
            Err(error) => (false, error),
        }
    }

    /// Ends every server; closure is confirmed only when each one closed.
    pub fn stop(&self) -> std::io::Result<()> {
        let mut unconfirmed = false;
        for server in &self.servers {
            match server.wire.lock() {
                Ok(mut wire) => unconfirmed |= wire.close().is_err(),
                Err(_) => unconfirmed = true,
            }
        }
        if unconfirmed { Err(std::io::Error::other("tool server closure unconfirmed")) } else { Ok(()) }
    }
}

/// The model's function names (`^[A-Za-z0-9_-]{1,64}$`).
fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 64 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "mcp_pressure_tests.rs"]
mod pressure_tests;
