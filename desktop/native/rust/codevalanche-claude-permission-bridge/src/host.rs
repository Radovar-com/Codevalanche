//! Token-keyed, process-shared HTTP host and run-owned MCP configurations.
use crate::nonce;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::{self, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Condvar, Mutex, OnceLock, Weak,
};
use tempfile::TempDir;
const MAX_HTTP_HEADERS: usize = 16 * 1024;
const MAX_HTTP_BODY: usize = 8 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 128;

#[derive(Clone, Default)]
pub struct Cancellation {
    run: Arc<AtomicBool>,
    call: Arc<AtomicBool>,
}
impl Cancellation {
    pub fn is_cancelled(&self) -> bool {
        self.run.load(Ordering::SeqCst) || self.call.load(Ordering::SeqCst)
    }
}
pub type ToolHandler = Arc<dyn Fn(Value, Cancellation) -> Result<Value, String> + Send + Sync>;
struct RunEntry {
    handler: ToolHandler,
    run_id: String,
    flags: HashMap<String, String>,
    cancelled: Arc<AtomicBool>,
    calls: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pre_cancelled: Mutex<HashSet<String>>,
}
impl RunEntry {
    fn handle(&self, mut body: Value) -> Result<Value, String> {
        let kind = body["kind"].as_str().unwrap_or("").to_owned();
        if kind == "computer_use_cancel" {
            if let Some(nonce) = body["callNonce"].as_str() {
                if let Some(call) = self.calls.lock().unwrap().get(nonce) {
                    call.store(true, Ordering::SeqCst);
                } else {
                    self.pre_cancelled.lock().unwrap().insert(nonce.into());
                }
                return Ok(json!({"ok":true}));
            }
        }
        let (group, flag, error) = match kind.as_str() {
            "computer_use" => (
                "computer",
                "CODEVALANCHE_COMPUTER_USE_ENABLED",
                "claude_computer_use_tool_unavailable",
            ),
            crate::real_browser::GROUP => (crate::real_browser::GROUP, crate::real_browser::ENABLED, "user_browser_tool_unavailable"),
            "browser" => (
                "browser",
                "CODEVALANCHE_BROWSER_TOOLS_ENABLED",
                "embedded_browser_tool_unavailable",
            ),
            "peer" => (
                "peer",
                "CODEVALANCHE_PEER_TOOLS_ENABLED",
                "peer_tool_unavailable",
            ),
            "preview" => (
                "preview",
                "CODEVALANCHE_PREVIEW_TOOLS_ENABLED",
                "preview_tool_unavailable",
            ),
            "android" => (
                "android",
                "CODEVALANCHE_ANDROID_TOOLS_ENABLED",
                "android_tool_unavailable",
            ),
            "wake" => (
                "wake",
                "CODEVALANCHE_WAKE_TOOLS_ENABLED",
                "wake_tool_unavailable",
            ),
            "automation" => (
                "automation",
                "CODEVALANCHE_AUTOMATION_TOOLS_ENABLED",
                "automation_tool_unavailable",
            ),
            "supabase" => (
                "supabase",
                "CODEVALANCHE_SUPABASE_ENABLED",
                "supabase_tool_unavailable",
            ),
            "missions" => (
                "missions",
                "CODEVALANCHE_MISSIONS_TOOLS_ENABLED",
                "missions_tool_unavailable",
            ),
            "pages" => ("pages", "CODEVALANCHE_PAGE_TOOLS_ENABLED", "page_tool_unavailable"),
            "reactions" => ("reactions", "CODEVALANCHE_REACTION_TOOL_ENABLED", "reaction_tool_unavailable"),
            _ => return Err("claude_permission_bridge_tool_unknown".into()),
        };
        let catalog: Value = serde_json::from_str(include_str!("catalog.json")).unwrap();
        let enabled = |flag: &str| self.flags.get(flag).is_some_and(|v| v == "1");
        let listed = if group == crate::real_browser::GROUP {
            crate::real_browser::offered(body["tool"].as_str().unwrap_or(""), enabled(crate::real_browser::IMAGES))
                && body["arguments"].is_object()
                && body["callId"].as_str().is_some_and(|id| !id.trim().is_empty())
        } else {
            catalog[group].as_array().is_some_and(|tools| tools.iter().any(|t| t["name"] == body["tool"]))
        };
        if !enabled(flag)
            || !listed
            || (kind == "peer" && !body["callId"].is_string())
            || (kind == "pages" && !body["callId"].as_str().is_some_and(|id| !id.trim().is_empty()))
        {
            return Err(error.into());
        }
        if kind == "pages" && !body["arguments"].is_object() {
            return Err("Page arguments must be an object.".into());
        }
        if !body["arguments"].is_object() {
            body["arguments"] = json!({});
        }
        let call = Arc::new(AtomicBool::new(false));
        let mut call_nonce = None;
        if kind == "computer_use" || kind == crate::real_browser::GROUP {
            let key = body["callNonce"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    body.get("callId")
                        .map(|v| crate::js_string(Some(v)))
                        .unwrap_or_else(nonce)
                });
            let mut calls = self.calls.lock().unwrap();
            if calls.contains_key(&key) {
                return Err("computer_use_request_id_duplicate".into());
            }
            if self.pre_cancelled.lock().unwrap().remove(&key) {
                call.store(true, Ordering::SeqCst);
            }
            calls.insert(key.clone(), call.clone());
            call_nonce = Some(key);
            if !body["turn_id"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
            {
                body["turn_id"] = format!("claude:{}", self.run_id).into();
            }
        }
        let answer = (self.handler)(
            body,
            Cancellation {
                run: self.cancelled.clone(),
                call,
            },
        );
        if let Some(key) = call_nonce {
            self.calls.lock().unwrap().remove(&key);
        }
        answer
    }
}
#[derive(Clone)]
enum Target {
    Run(Arc<RunEntry>),
    Parked,
    Hold,
}
type HeldAnswer = Arc<(Mutex<Option<Target>>, Condvar)>;
struct RouteState {
    target: Target,
    held: Vec<HeldAnswer>,
}
struct Route {
    state: Mutex<RouteState>,
}
impl Route {
    fn dispatch(&self, body: Value) -> Result<Value, String> {
        let mut state = self.state.lock().unwrap();
        let target = if matches!(state.target, Target::Hold) {
            let answer = Arc::new((Mutex::new(None), Condvar::new()));
            state.held.push(answer.clone());
            drop(state);
            let (slot, changed) = &*answer;
            let mut selected = slot.lock().unwrap();
            while selected.is_none() {
                selected = changed.wait(selected).unwrap();
            }
            selected.take().unwrap()
        } else {
            let target = state.target.clone();
            drop(state);
            target
        };
        match target {
            Target::Run(entry) => entry.handle(body),
            _ => Err("claude_permission_bridge_run_ended".into()),
        }
    }
    fn set(&self, target: Target) {
        let mut state = self.state.lock().unwrap();
        state.target = target.clone();
        if !matches!(target, Target::Hold) {
            // A held request belongs to the handler captured at route(), even if the
            // child's token is immediately parked or routed again before it resumes.
            for answer in state.held.drain(..) {
                let (slot, changed) = &*answer;
                *slot.lock().unwrap() = Some(target.clone());
                changed.notify_one();
            }
        }
    }
}
struct State {
    addr: std::net::SocketAddr,
    routes: Mutex<HashMap<String, Arc<Route>>>,
    preparing: AtomicUsize,
    stopped: AtomicBool,
    /// The same socket the request is served on, never a duplicate: on Windows a
    /// duplicate passes to every child started meanwhile and keeps the call open.
    connections: Mutex<HashMap<String, Arc<TcpStream>>>,
}
pub struct BridgeHost {
    url: String,
    state: Arc<State>,
}
/// A new actor owns no token yet. Keep the listener alive until its route
/// is published, including while its private configuration is written.
pub struct BridgeReservation(Arc<BridgeHost>);
impl BridgeReservation {
    pub fn prepare(self, options: RunOptions, handler: ToolHandler) -> io::Result<BridgePlan> {
        self.0.prepare(options, handler)
    }
}
impl Drop for BridgeReservation {
    fn drop(&mut self) {
        if self.0.state.preparing.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.0.release_if_idle();
        }
    }
}

static SHARED: OnceLock<Mutex<Weak<BridgeHost>>> = OnceLock::new();
impl BridgeHost {
    pub fn reserve() -> io::Result<BridgeReservation> {
        loop {
            if let Some(reservation) = Self::acquire()?.reserve_if_running()? {
                return Ok(reservation);
            }
        }
    }

    fn reserve_if_running(self: &Arc<Self>) -> io::Result<Option<BridgeReservation>> {
        // Serialize only this handoff with release_if_idle. No file I/O
        // under the route lock, and no reuse of a stopped listener.
        let _routes = self.state.routes.lock()
            .map_err(|_| io::Error::other("bridge_routes_poisoned"))?;
        if self.state.stopped.load(Ordering::SeqCst) {
            return Ok(None);
        }
        self.state.preparing.fetch_add(1, Ordering::SeqCst);
        Ok(Some(BridgeReservation(self.clone())))
    }

    pub fn acquire() -> io::Result<Arc<Self>> {
        let mut shared = SHARED
            .get_or_init(|| Mutex::new(Weak::new()))
            .lock()
            .unwrap();
        if let Some(host) = shared.upgrade() {
            if !host.state.stopped.load(Ordering::SeqCst) {
                return Ok(host);
            }
        }
        let listener = TcpListener::bind(("127.0.0.1", 0))?;
        let addr = listener.local_addr()?;
        let host = Arc::new(Self {
            url: format!(
                "http://127.0.0.1:{}/permission",
                addr.port()
            ),
            state: Arc::new(State {
                addr,
                routes: Mutex::default(),
                preparing: AtomicUsize::new(0),
                stopped: AtomicBool::new(false),
                connections: Mutex::default(),
            }),
        });
        let state = host.state.clone();
        std::thread::spawn(move || {
            while !state.stopped.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        if state.stopped.load(Ordering::SeqCst) {
                            drop(stream);
                            break;
                        }
                        let key = nonce();
                        let mut connections = state.connections.lock().unwrap();
                        if connections.len() >= MAX_CONNECTIONS {
                            drop(connections);
                            drop(stream);
                            continue;
                        }
                        let stream = Arc::new(stream);
                        connections.insert(key.clone(), stream.clone());
                        drop(connections);
                        let state = state.clone();
                        std::thread::spawn(move || {
                            let _ = serve(&stream, &state);
                            state.connections.lock().unwrap().remove(&key);
                        });
                    }
                    Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });
        *shared = Arc::downgrade(&host);
        Ok(host)
    }
    pub fn url(&self) -> &str {
        &self.url
    }
    pub fn stats(&self) -> (usize, usize) {
        (
            usize::from(!self.state.stopped.load(Ordering::SeqCst)),
            self.state.routes.lock().unwrap().len(),
        )
    }
    pub fn prepare(
        self: &Arc<Self>,
        options: RunOptions,
        handler: ToolHandler,
    ) -> io::Result<BridgePlan> {
        if self.state.stopped.load(Ordering::SeqCst) {
            return Err(io::Error::other("claude_permission_bridge_run_ended"));
        }
        let run_dir = private_run_dir(&options.private_base)?;
        let config_path = run_dir.path().join("mcp.json");
        let token = nonce();
        let mut env = options.flags.clone();
        env.insert("CODEVALANCHE_PERMISSION_URL".into(), self.url.clone());
        env.insert("CODEVALANCHE_PERMISSION_TOKEN".into(), token.clone());
        let server = json!({"command":options.executable,"args":[],"env":env});
        let mut config = if options.base_settings.is_object() {
            options.base_settings
        } else {
            json!({})
        };
        if !config["mcpServers"].is_object() {
            config["mcpServers"] = json!({});
        }
        config["mcpServers"][&options.server_name] = server.clone();
        let mut file = codevalanche_fs_atomic::atomic::create_new_handle(&config_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(serde_json::to_string(&config)?.as_bytes())?;
        let entry = Arc::new(RunEntry {
            handler,
            run_id: options.run_id,
            flags: options.flags,
            cancelled: Arc::new(AtomicBool::new(false)),
            calls: Mutex::default(),
            pre_cancelled: Mutex::default(),
        });
        let mut routes = self.state.routes.lock().unwrap();
        if self.state.stopped.load(Ordering::SeqCst) {
            return Err(io::Error::other("claude_permission_bridge_run_ended"));
        }
        routes.insert(
            token.clone(),
            Arc::new(Route {
                state: Mutex::new(RouteState {
                    target: Target::Run(entry.clone()),
                    held: Vec::new(),
                }),
            }),
        );
        let session = crate::BridgeSession::new(&env);
        let pre_allowed_tool_names = if session.shortened.is_empty() {
            Vec::new()
        } else {
            vec![format!("mcp__{}__read_tool_guide", options.server_name)]
        };
        Ok(BridgePlan {
            host: self.clone(),
            token,
            entry,
            config_path,
            run_dir: Mutex::new(Some(run_dir)),
            leased: AtomicBool::new(false),
            cleaned: AtomicBool::new(false),
            server,
            pre_allowed_tool_names,
        })
    }
    fn release_if_idle(&self) {
        let routes = self.state.routes.lock().unwrap();
        if routes.is_empty() && self.state.preparing.load(Ordering::SeqCst) == 0 {
            self.state.stopped.store(true, Ordering::SeqCst);
            let _ = TcpStream::connect(self.state.addr);
            for stream in self.state.connections.lock().unwrap().values() {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }
}
pub struct RunOptions {
    pub private_base: PathBuf,
    pub executable: PathBuf,
    pub run_id: String,
    pub flags: HashMap<String, String>,
    pub base_settings: Value,
    pub server_name: String,
}
impl RunOptions {
    pub fn new(base: impl AsRef<Path>, executable: PathBuf, run_id: &str) -> Self {
        Self {
            private_base: base.as_ref().into(),
            executable,
            run_id: run_id.into(),
            flags: [
                "COMPUTER_USE",
                "BROWSER_TOOLS",
                "USER_BROWSER_TOOLS",
                "USER_BROWSER_SCREENSHOT",
                "PEER_TOOLS",
                "PREVIEW_TOOLS",
                "ANDROID_TOOLS",
                "PAGE_TOOLS",
                "WAKE_TOOLS",
                "MONITOR_TOOLS",
                "BROWSER_SCREENSHOT",
                "VERCEL_PUBLISH",
                "SUPABASE",
            ]
            .into_iter()
            .map(|s| (format!("CODEVALANCHE_{s}_ENABLED"), "0".into()))
            .collect(),
            base_settings: json!({}),
            server_name: "codevalanche_permission".into(),
        }
    }
    pub fn enable(mut self, flag: &str) -> Self {
        self.flags.insert(flag.into(), "1".into());
        self
    }
}
pub struct BridgePlan {
    host: Arc<BridgeHost>,
    token: String,
    entry: Arc<RunEntry>,
    config_path: PathBuf,
    run_dir: Mutex<Option<TempDir>>,
    leased: AtomicBool,
    cleaned: AtomicBool,
    pub server: Value,
    pub pre_allowed_tool_names: Vec<String>,
}
impl BridgePlan {
    pub fn token(&self) -> &str {
        &self.token
    }
    pub fn config_path(&self) -> &Path {
        &self.config_path
    }
    pub fn lease(&self) -> BridgeLease {
        self.leased.store(true, Ordering::SeqCst);
        BridgeLease {
            host: self.host.clone(),
            token: self.token.clone(),
            route: self
                .host
                .state
                .routes
                .lock()
                .unwrap()
                .get(&self.token)
                .unwrap()
                .clone(),
        }
    }
    pub fn cleanup(&self) -> io::Result<()> {
        if self.cleaned.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        if !self.leased.load(Ordering::SeqCst) {
            self.host.state.routes.lock().unwrap().remove(&self.token);
        }
        self.entry.cancelled.store(true, Ordering::SeqCst);
        self.entry.calls.lock().unwrap().clear();
        self.entry.pre_cancelled.lock().unwrap().clear();
        let result = self
            .run_dir
            .lock()
            .unwrap()
            .take()
            .map(TempDir::close)
            .unwrap_or(Ok(()));
        self.host.release_if_idle();
        result
    }
}
impl Drop for BridgePlan {
    fn drop(&mut self) {
        let _ = self.cleanup();
    }
}
pub struct BridgeLease {
    host: Arc<BridgeHost>,
    token: String,
    route: Arc<Route>,
}
impl BridgeLease {
    pub fn hold(&self) {
        self.route.set(Target::Hold);
    }
    pub fn route(&self, plan: Option<&BridgePlan>) {
        self.route.set(
            plan.map(|p| Target::Run(p.entry.clone()))
                .unwrap_or(Target::Parked),
        );
    }
    pub fn release(&self) {
        self.host.state.routes.lock().unwrap().remove(&self.token);
        self.route.set(Target::Parked);
        self.host.release_if_idle();
    }
}
impl Drop for BridgeLease {
    fn drop(&mut self) {
        self.release();
    }
}
fn serve(mut stream: &TcpStream, state: &State) -> io::Result<()> {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(std::time::Duration::from_secs(30)))?;
    stream.set_write_timeout(Some(std::time::Duration::from_secs(30)))?;
    let mut bytes = Vec::new();
    let mut buffer = [0; 4096];
    let split;
    loop {
        let n = read_before_deadline(stream, &mut buffer, deadline)?;
        if n == 0 {
            return Ok(());
        }
        let scan_from = bytes.len().saturating_sub(3);
        bytes.extend_from_slice(&buffer[..n]);
        if let Some(end) = bytes[scan_from..]
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|n| n + scan_from)
        {
            if end > MAX_HTTP_HEADERS {
                return refuse_http(stream, "431 Request Header Fields Too Large");
            }
            split = end;
            break;
        }
        if bytes.len() > MAX_HTTP_HEADERS {
            return refuse_http(stream, "431 Request Header Fields Too Large");
        }
    }
    let headers = String::from_utf8_lossy(&bytes[..split]);
    let method = headers
        .lines()
        .next()
        .unwrap_or("")
        .split_whitespace()
        .next()
        .unwrap_or("");
    let header = |name: &str| {
        headers
            .lines()
            .filter_map(|l| l.split_once(':'))
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim())
    };
    let token = header("authorization")
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");
    let route = state.routes.lock().unwrap().get(token).cloned();
    if method != "POST" || route.is_none() {
        return stream.write_all(
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
    }
    let Ok(length) = header("content-length").unwrap_or("0").parse::<usize>() else {
        return refuse_http(stream, "400 Bad Request");
    };
    if length > MAX_HTTP_BODY {
        return refuse_http(stream, "413 Payload Too Large");
    }
    let end = split
        .checked_add(4)
        .and_then(|n| n.checked_add(length))
        .ok_or_else(|| io::Error::other("bridge request size overflow"))?;
    while bytes.len() < end {
        let n = read_before_deadline(stream, &mut buffer, deadline)?;
        if n == 0 {
            return Ok(());
        }
        bytes.extend_from_slice(&buffer[..n]);
    }
    // A person's approval has no deadline; the bound applies only to receiving the request.
    stream.set_read_timeout(None)?;
    let result = serde_json::from_slice::<Value>(&bytes[split + 4..end])
        .map_err(|e| e.to_string())
        .and_then(|body| route.unwrap().dispatch(body));
    let (status, body) = match result {
        Ok(v) => ("200 OK", v),
        Err(e) => ("500 Internal Server Error", json!({"message":e})),
    };
    let encoded = serde_json::to_vec(&body)?;
    write!(stream,"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",encoded.len())?;
    stream.write_all(&encoded)
}
fn refuse_http(mut stream: &TcpStream, status: &str) -> io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    )
}
fn read_before_deadline(
    mut stream: &TcpStream,
    buffer: &mut [u8],
    deadline: std::time::Instant,
) -> io::Result<usize> {
    let left = deadline.saturating_duration_since(std::time::Instant::now());
    if left.is_zero() {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "bridge intake deadline",
        ));
    }
    stream.set_read_timeout(Some(left))?;
    let count = stream.read(buffer)?;
    if std::time::Instant::now() >= deadline {
        return Err(io::Error::new(
            io::ErrorKind::TimedOut,
            "bridge intake deadline",
        ));
    }
    Ok(count)
}

#[cfg(test)]
#[path = "../../../../../tests/agents/fn3a-permission-intake.rs"]
mod intake_tests;

#[cfg(test)]
#[path = "../../../../../tests/agents/fn3a-permission-routing.rs"]
mod routing_tests;
pub fn resolve_private_root(env: &HashMap<String, String>) -> Option<PathBuf> {
    let value = env.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR")?.trim();
    if value.is_empty() || !Path::new(value).is_absolute() {
        None
    } else {
        Some(Path::new(value).join("harness-private"))
    }
}
fn private_run_dir(base: &Path) -> io::Result<TempDir> {
    let directory = tempfile::Builder::new()
        .prefix("codevalanche-claude-permission-run-")
        .tempdir_in(base)?;
    super::private::harden(directory.path())?;
    Ok(directory)
}

impl Drop for BridgeHost {
    fn drop(&mut self) {
        self.state.stopped.store(true, Ordering::SeqCst);
    }
}
/// A configured root that cannot be hardened falls back to a fresh private
/// temporary directory, matching the existing bridge's preparation contract.
pub fn ensure_private_root(env: &HashMap<String, String>) -> Option<PathBuf> {
    let root = resolve_private_root(env)?;
    std::fs::create_dir_all(&root).ok()?;
    super::private::harden(&root).ok()?;
    Some(root)
}

#[cfg(test)]
#[test]
fn reservation_refuses_poisoned_routes_without_leaking_a_preparation() {
    let host = Arc::new(BridgeHost {
        url: String::new(),
        state: Arc::new(State {
            addr: std::net::SocketAddr::from(([127, 0, 0, 1], 0)),
            routes: Mutex::default(),
            preparing: AtomicUsize::new(0),
            stopped: AtomicBool::new(false),
            connections: Mutex::default(),
        }),
    });
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = host.state.routes.lock().unwrap();
        panic!("simulate a failed route writer");
    }));
    assert!(host.state.routes.is_poisoned());
    assert!(host.reserve_if_running().is_err());
    assert_eq!(host.state.preparing.load(Ordering::SeqCst), 0);
}
