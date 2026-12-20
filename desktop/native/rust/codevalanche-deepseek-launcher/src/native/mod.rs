//! The DeepSeek Harness as an in-process ACP agent: the desktop runs it
//! without Node. The host (`HostedHarness`, `DeepseekProtocol`) is
//! unchanged: it writes the same newline JSON-RPC frames and reads the same
//! frames back as stdout events, so projection, approvals and journal events
//! are those of the hosted child it replaces.
pub mod http;
pub mod mcp;
mod output;
pub mod tools;
pub mod turn;

use codevalanche_agent_process::ProcessEvent;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    hash::{BuildHasher, Hasher},
    io,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        mpsc, Arc, Mutex,
    },
    thread::JoinHandle,
    time::{Duration, Instant},
};

/// `initialize`'s agent info, as the pinned ACP server reported it.
pub const AGENT_NAME: &str = "deepseek-harness-acp";
pub const AGENT_VERSION: &str = "0.0.1";

#[derive(Clone)]
pub struct NativeConfig {
    pub base_url: String,
    pub token: String,
    pub model: String,
    pub permission_mode: String,
    pub sessions_root: PathBuf,
    /// The process supervisor every tool child runs under.
    pub helper: PathBuf,
    /// The environment a tool child gets (the harness's child environment
    /// without the engine credential).
    pub tool_env: BTreeMap<String, String>,
}

const INPUT_BYTES: usize = codevalanche_acp_client::DEFAULT_MAX_FRAME_BYTES;
const INPUT_FRAMES: usize = 32;
const OUTPUT_FRAMES: usize = 64;
const OUTPUT_CHUNK: usize = 64 * 1024;

struct Inbound {
    line: Vec<u8>,
    cancel_epoch: u64,
}

struct Shared {
    config: NativeConfig,
    out: Mutex<mpsc::SyncSender<ProcessEvent>>,
    queued_bytes: AtomicUsize,
    cancel_epoch: AtomicU64,
    stop: AtomicBool,
    cancel: Arc<AtomicBool>,
    pending: Mutex<HashMap<u64, mpsc::SyncSender<Value>>>,
    next_id: AtomicU64,
    sessions: Mutex<HashMap<String, turn::Session>>,
    worker: Mutex<Option<JoinHandle<()>>>,
    tools: Arc<tools::ToolChildren>,
}
impl Shared {
    fn send(&self, frame: &Value) {
        if let Ok(out) = self.out.lock() {
            let _ = output::write(&out, frame);
        }
    }
    fn reply(&self, id: &Value, result: Value) {
        self.send(&json!({"jsonrpc":"2.0","id":id,"result":result}));
    }
    fn refuse(&self, id: &Value, code: i64, message: &str) {
        self.send(&json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}}));
    }
}

/// Transport handle with the shape of a supervised child.
pub struct NativeAgent {
    shared: Arc<Shared>,
    inbox: Option<mpsc::SyncSender<Inbound>>,
    events: mpsc::Receiver<ProcessEvent>,
    partial: Vec<u8>,
    dispatcher: Option<JoinHandle<()>>,
    closed: bool,
}

fn session_id() -> String {
    let random = |salt: u64| {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_u64(salt);
        hasher.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        hasher.finish()
    };
    let mut bytes = [0u8; 16];
    bytes[..8].copy_from_slice(&random(1).to_le_bytes());
    bytes[8..].copy_from_slice(&random(2).to_le_bytes());
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

struct Io {
    shared: Arc<Shared>,
    session_id: String,
}
impl turn::TurnIo for Io {
    fn notify(&self, update: Value) {
        self.shared.send(&json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":self.session_id,"update":update}}));
    }
    fn ask(&self, tool_call: Value, options: Value) -> Option<String> {
        let id = self.shared.next_id.fetch_add(1, Ordering::AcqRel);
        let (answer, wait) = mpsc::sync_channel(1);
        self.shared.pending.lock().ok()?.insert(id, answer);
        self.shared.send(&json!({"jsonrpc":"2.0","id":id,"method":"session/request_permission",
            "params":{"sessionId":self.session_id,"toolCall":tool_call,"options":options}}));
        let result = loop {
            if self.shared.cancel.load(Ordering::Acquire) || self.shared.stop.load(Ordering::Acquire) {
                break None;
            }
            match wait.recv_timeout(Duration::from_millis(50)) {
                Ok(result) => break Some(result),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => break None,
            }
        };
        if let Ok(mut pending) = self.shared.pending.lock() {
            pending.remove(&id);
        }
        let result = result?;
        (result["outcome"]["outcome"] == "selected").then(|| result["outcome"]["optionId"].as_str().map(str::to_owned)).flatten()
    }
    fn cancelled(&self) -> &AtomicBool {
        &self.shared.cancel
    }
}

fn dispatch(shared: &Arc<Shared>, frame: Value, epoch: u64) {
    let id = frame.get("id").cloned().filter(|id| !id.is_null());
    let Some(method) = frame["method"].as_str() else {
        // A response to one of our permission questions.
        if let Some(number) = id.as_ref().and_then(Value::as_u64) {
            if let Some(answer) = shared.pending.lock().ok().and_then(|mut p| p.remove(&number)) {
                let _ = answer.send(frame.get("result").cloned().unwrap_or(Value::Null));
            }
        }
        return;
    };
    let params = &frame["params"];
    match (method, id) {
        ("session/cancel", None) => {
            // n10 NATIV / B2-stop3 (native rule, no-kill rule): the turn is
            // cancelled (a running command ends as its shell does); what the
            // agent started stays until the agent closes.
            shared.cancel.store(true, Ordering::Release);
        }
        ("initialize", Some(id)) => shared.reply(&id, json!({"protocolVersion":1,
            "agentInfo":{"name":AGENT_NAME,"version":AGENT_VERSION},
            "agentCapabilities":{"loadSession":false,"promptCapabilities":{"image":false,"audio":false,"embeddedContext":false}},
            "authMethods":[]})),
        ("session/new", Some(id)) => {
            let Some(cwd) = params["cwd"].as_str().map(PathBuf::from).filter(|p| p.is_absolute() && p.is_dir()) else {
                return shared.refuse(&id, -32602, "cwd must be an absolute directory");
            };
            if params["additionalDirectories"].as_array().is_some_and(|dirs| !dirs.is_empty()) {
                return shared.refuse(&id, -32602, "additionalDirectories is not supported");
            }
            // 27 Nov 2026: stdio MCP servers, as an ACP client gives them (the app's tools).
            let specs = match mcp::read_specs(&params["mcpServers"]) {
                Ok(specs) => specs,
                Err(message) => return shared.refuse(&id, -32602, &message),
            };
            let servers = if specs.is_empty() {
                mcp::McpTools::default()
            } else {
                let config = &shared.config;
                match mcp::McpTools::start(&specs, &cwd, &config.helper, &config.tool_env, &tools::built_in_names()) {
                    Ok(servers) => servers,
                    Err(message) => return shared.refuse(&id, -32603, &message),
                }
            };
            let session_id = session_id();
            let system = turn::system_prompt(&shared.config.model, &cwd);
            if let Ok(mut sessions) = shared.sessions.lock() {
                sessions.insert(session_id.clone(), turn::Session { id: session_id.clone(), cwd,
                    messages: vec![json!({"role":"system","content":system})], mcp: Arc::new(servers) });
            }
            shared.reply(&id, json!({"sessionId":session_id}));
        }
        ("session/prompt", Some(id)) => {
            let session_id = params["sessionId"].as_str().unwrap_or("").to_owned();
            let text: String = params["prompt"].as_array().into_iter().flatten()
                .filter(|block| block["type"] == "text").filter_map(|block| block["text"].as_str()).collect::<Vec<_>>().join("\n");
            let mut worker = match shared.worker.lock() { Ok(worker) => worker, Err(_) => return };
            if worker.as_ref().is_some_and(|w| !w.is_finished()) {
                return shared.refuse(&id, -32600, "a prompt is already running");
            }
            let Some(mut session) = shared.sessions.lock().ok().and_then(|mut s| s.remove(&session_id)) else {
                return shared.refuse(&id, -32602, "unknown session");
            };
            // A Stop sent after the prompt was queued must survive dispatch.
            shared.cancel.store(false, Ordering::Release);
            if shared.cancel_epoch.load(Ordering::Acquire) != epoch || shared.stop.load(Ordering::Acquire) {
                shared.cancel.store(true, Ordering::Release);
            }
            let owned = shared.clone();
            *worker = Some(std::thread::spawn(move || {
                let config = &owned.config;
                let route = turn::ModelRoute { base_url: config.base_url.clone(), token: config.token.clone(), model: config.model.clone() };
                let host = tools::ToolHost { workspace: session.cwd.clone(), policy: tools::Policy::from_mode(&config.permission_mode),
                    helper: config.helper.clone(), env: config.tool_env.clone(), children: owned.tools.clone() };
                let io = Io { shared: owned.clone(), session_id: session.id.clone() };
                let outcome = turn::run(&route, &host, &mut session, &text, &io);
                if let Ok(mut sessions) = owned.sessions.lock() {
                    sessions.insert(session.id.clone(), session);
                }
                match outcome {
                    Ok(stop) => owned.reply(&id, json!({"stopReason":stop})),
                    Err(message) => owned.refuse(&id, -32603, &message),
                }
            }));
        }
        (_, Some(id)) => shared.refuse(&id, -32601, "Method not found"),
        _ => {}
    }
}

impl NativeAgent {
    pub fn start(config: NativeConfig) -> Self {
        let (out, events) = mpsc::sync_channel(OUTPUT_FRAMES);
        let (inbox, frames) = mpsc::sync_channel::<Inbound>(INPUT_FRAMES);
        let shared = Arc::new(Shared {
            config,
            out: Mutex::new(out),
            queued_bytes: AtomicUsize::new(0),
            cancel_epoch: AtomicU64::new(0),
            stop: AtomicBool::new(false),
            cancel: Arc::new(AtomicBool::new(false)),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            sessions: Mutex::new(HashMap::new()),
            worker: Mutex::new(None),
            tools: Arc::default(),
        });
        let owned = shared.clone();
        let dispatcher = std::thread::spawn(move || loop {
            if owned.stop.load(Ordering::Acquire) {
                break;
            }
            match frames.recv_timeout(Duration::from_millis(50)) {
                Ok(input) => {
                    owned.queued_bytes.fetch_sub(input.line.len(), Ordering::AcqRel);
                    if let Ok(frame) = serde_json::from_slice(&input.line) {
                        dispatch(&owned, frame, input.cancel_epoch);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => break,
            }
        });
        Self { shared, inbox: Some(inbox), events, partial: Vec::new(), dispatcher: Some(dispatcher), closed: false }
    }
    pub fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        let inbox = self.inbox.as_ref().ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "closed"))?;
        // The host also owns the reader. Never park it behind a blocked
        // response writer. Charge the encoded bytes, not a parsed JSON tree.
        for piece in bytes.split_inclusive(|b| *b == b'\n') {
            let last = piece.ends_with(b"\n");
            let data = &piece[..piece.len() - usize::from(last)];
            if data.len() > INPUT_BYTES - self.partial.len() {
                self.partial = Vec::new();
                return Err(io::Error::from(io::ErrorKind::InvalidData));
            }
            self.partial.extend_from_slice(data);
            if !last {
                continue;
            }
            let line = std::mem::take(&mut self.partial).into_boxed_slice().into_vec();
            #[derive(serde::Deserialize)]
            struct Envelope {
                method: Option<String>,
                id: Option<serde::de::IgnoredAny>,
            }
            if matches!(serde_json::from_slice::<Envelope>(&line), Ok(Envelope {method: Some(method), id: None}) if method == "session/cancel") {
                self.shared.cancel_epoch.fetch_add(1, Ordering::AcqRel);
                self.shared.cancel.store(true, Ordering::Release);
                continue;
            }
            let size = line.len();
            if self.shared.queued_bytes.load(Ordering::Acquire) > INPUT_BYTES - size {
                return Err(io::Error::from(io::ErrorKind::WouldBlock));
            }
            let cancel_epoch = self.shared.cancel_epoch.load(Ordering::Acquire);
            self.shared.queued_bytes.fetch_add(size, Ordering::AcqRel);
            if let Err(error) = inbox.try_send(Inbound { line, cancel_epoch }) {
                self.shared.queued_bytes.fetch_sub(size, Ordering::AcqRel);
                return Err(io::Error::from(match error {
                    mpsc::TrySendError::Full(_) => io::ErrorKind::WouldBlock,
                    mpsc::TrySendError::Disconnected(_) => io::ErrorKind::BrokenPipe,
                }));
            }
        }
        Ok(())
    }
    pub fn recv_timeout(&mut self, timeout: Duration) -> io::Result<ProcessEvent> {
        self.events.recv_timeout(timeout).map_err(|e| {
            io::Error::new(if matches!(e, mpsc::RecvTimeoutError::Timeout) { io::ErrorKind::TimedOut } else { io::ErrorKind::UnexpectedEof }, "native agent")
        })
    }
    /// Cancels the turn (which stops a running tool child under its
    /// supervisor) and joins both threads; closure is confirmed only when
    /// they ended within the deadline.
    pub fn stop_and_drain(&mut self) -> io::Result<Vec<ProcessEvent>> {
        if self.closed {
            return Ok(Vec::new());
        }
        self.shared.stop.store(true, Ordering::Release);
        self.shared.cancel.store(true, Ordering::Release);
        self.inbox = None;
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut tail = Vec::new();
        // Drain before joining. The dispatcher can still be installing the
        // last worker or writing a reply while holding the worker lock.
        for dispatcher in [true, false] {
            let handle = if dispatcher {
                self.dispatcher.take()
            } else {
                self.shared.worker.lock().ok().and_then(|mut slot| slot.take())
            };
            let Some(handle) = handle else { continue };
            while !handle.is_finished() {
                if Instant::now() >= deadline {
                    if dispatcher {
                        self.dispatcher = Some(handle);
                    } else if let Ok(mut slot) = self.shared.worker.lock() {
                        *slot = Some(handle);
                    }
                    return Err(io::Error::other("native agent did not stop"));
                }
                if let Ok(event) = self.events.recv_timeout(Duration::from_millis(2)) {
                    tail.push(event);
                }
            }
            let _ = handle.join();
        }
        tail.extend(self.events.try_iter());
        self.shared.tools.stop()?;
        let sessions: Vec<Arc<mcp::McpTools>> = self.shared.sessions.lock().map(|s| s.values().map(|s| s.mcp.clone()).collect()).unwrap_or_default();
        for servers in sessions {
            servers.stop()?;
        }
        self.closed = true;
        Ok(tail)
    }
    pub fn closure_confirmed(&self) -> bool {
        self.closed
    }
}
impl Drop for NativeAgent {
    fn drop(&mut self) {
        let _ = self.stop_and_drain();
    }
}

#[cfg(test)]
mod pressure_tests;
