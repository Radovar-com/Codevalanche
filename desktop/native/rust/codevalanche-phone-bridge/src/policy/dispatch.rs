//! The route dispatch of `server.mjs`, from a resolved and authenticated
//! request to its answer, forwarding to the desktop engine IN-PROCESS.
//!
//! What the listener (part a) and pairing (part b) do BEFORE calling
//! [`Dispatcher::dispatch`], exactly as server.mjs orders it:
//! 1. `/health` and `/pair` (route kind [`RouteKind::Bridge`]) are theirs.
//! 2. [`resolve_route`](super::resolve_route); a refusal is answered only after
//!    the device is authenticated (data routes never reveal query details).
//! 3. A write's body is read bounded by [`Route::body_cap`](super::Route::body_cap)
//!    (413 `body_too_large` past it), the signature verified over those bytes,
//!    and the write signature claimed once (409 `signature_already_used`).
//!
//! Everything after that is here: body rebuild, the closed upstream guards,
//! detach windows, the run-start sequence, the audit outcome of each write,
//! binary relay, long poll, the event streams and catalog text deltas.

use super::bodies::{build_companion_external_agent_input_body, build_companion_protocol_run_start_body};
use super::js::{parse_json, parse_json_object, parse_path, to_json, utf16_len};
use super::{
    is_companion_run_orchestration_write_allowed, is_upstream_request_allowed, is_upstream_write_allowed, RouteDecision, RouteKind,
};
use crate::events::delivery::{legacy_stream, long_poll, paged_stream, parse_long_poll_wait, LongPoll, StreamTiming, Upstream, UpstreamRead};
use crate::events::paging::checked_bridge_page_outcome;
use crate::events::query::PageRead;
use crate::events::text_delta::{read_phone_text_delta_query, TextDeltaProducer};
use bytes::Bytes;
use hyper::body::{Body, Frame};
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Operator log: an event name and its fields (never a secret or a body).
pub type Log = Arc<dyn Fn(&str, Value) + Send + Sync>;

/// One request to the desktop engine's native routes.
#[derive(Clone, Debug)]
pub struct EngineRequest {
    pub method: &'static str,
    /// Path and query, e.g. `/api/codevalanche-desktop/agent/runs`.
    pub path: String,
    /// A JSON body (`None` for GET and the body-less DELETE).
    pub body: Option<Bytes>,
    /// The Node bridge sent `x-codevalanche-message-contract` on these paths
    /// (`/agent/runs...` and `/agent/admissions/receipt`): the in-process
    /// engine must apply the same message-contract generation to them.
    pub message_route: bool,
    /// An upper bound the engine call must respect (attached writes, binary reads).
    pub timeout: Option<Duration>,
    /// Extra request headers for the engine: only the command id and its
    /// scope ([`COMMAND_ID_HEADER`], [`COMMAND_SCOPE_HEADER`]) today.
    pub headers: Vec<(&'static str, String)>,
}

#[derive(Clone, Debug)]
pub struct EngineResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub body: Bytes,
    /// The engine answered from a stored command receipt
    /// (`x-codevalanche-command-replayed: 1`), not by running it again.
    pub command_replayed: bool,
}

/// One command id per user action (17 Dec 2026, `commandIdentity.mjs`): a
/// phone or PC may send `commandId` with a Send, a Stop or an approval or
/// question answer, minted once per action and reused on every retry. The
/// bridge forwards it as a header, scoped to the device, and the engine runs
/// the command once per id; a retry gets the first answer, marked
/// [`COMMAND_REPLAYED_HEADER`]. Without `commandId` nothing changes.
pub const COMMAND_ID_HEADER: &str = "x-codevalanche-command-id";
pub const COMMAND_SCOPE_HEADER: &str = "x-codevalanche-command-scope";
pub const COMMAND_REPLAYED_HEADER: &str = "x-codevalanche-command-replayed";
/// The routes whose command may carry an id.
pub const COMMAND_ROUTE_IDS: [&str; 4] = ["companion-run-start", "companion-run-cancel", "companion-run-approval", "companion-question"];

/// A sender's command: its id and who sent it (`device:<deviceId>`).
#[derive(Clone, Debug, Default)]
pub struct Command {
    pub id: String,
    pub scope: String,
    /// Set when any engine step answered from its receipt.
    pub replayed: Arc<std::sync::atomic::AtomicBool>,
    admission: Option<Admission>,
}

#[derive(Clone)]
struct Admission(Arc<dyn Fn() -> bool + Send + Sync>);

impl std::fmt::Debug for Admission {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Admission")
    }
}

impl Command {
    pub fn new(id: String, scope: String) -> Self {
        Self { id, scope, replayed: Arc::default(), admission: None }
    }
    pub(crate) fn while_authorized(mut self, check: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        self.admission = Some(Admission(Arc::new(check)));
        self
    }
    fn saw(command: Option<&Command>, response: &EngineResponse) {
        if let (Some(command), true) = (command, response.command_replayed) {
            command.replayed.store(true, std::sync::atomic::Ordering::SeqCst);
        }
    }
    pub fn was_replayed(&self) -> bool {
        self.replayed.load(std::sync::atomic::Ordering::SeqCst)
    }
}

/// `readCommandId`: `Ok(None)` when absent or not a command route, `Err` when malformed.
pub fn read_command_id(route_id: &str, raw: &Value) -> Result<Option<String>, ()> {
    if !COMMAND_ROUTE_IDS.contains(&route_id) {
        return Ok(None);
    }
    match raw.as_object().and_then(|object| object.get("commandId")) {
        None => Ok(None),
        Some(Value::String(id)) if (8..=128).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') => Ok(Some(id.clone())),
        Some(_) => Err(()),
    }
}

/// `commandHeaders`: the headers one engine POST carries for `command`. A run
/// start is three POSTs; `/input` and `/run` get ids derived from the action's.
pub fn command_headers(command: Option<&Command>, method: &str, path: &str) -> Vec<(&'static str, String)> {
    let Some(command) = command.filter(|_| method.eq_ignore_ascii_case("POST")) else { return Vec::new() };
    let pathname = path.split(['?', '#']).next().unwrap_or("");
    let step = pathname
        .strip_prefix("/api/codevalanche-desktop/agent/runs/")
        .and_then(|rest| rest.split_once('/'))
        .filter(|(run, step)| !run.is_empty() && !run.contains('/') && matches!(*step, "input" | "run"))
        .map(|(_, step)| step);
    let id = match step {
        Some(step) => format!("{}:{step}", command.id),
        None => command.id.clone(),
    };
    vec![(COMMAND_ID_HEADER, id), (COMMAND_SCOPE_HEADER, command.scope.clone())]
}

#[derive(Clone, Debug)]
pub struct EngineError(pub String);

/// The desktop engine, reached IN-PROCESS. Today the Node bridge reaches the
/// same native routes over loopback HTTP through the Tauri proxy with the
/// private `x-codevalanche-proxy-host-capability` header
/// (`nativeProxy.mjs`, `proxy::bridge_proxy_credentials_for_origin`); the
/// integrator implements this trait on those routes directly, as the
/// local-owner session, without that header or any cookie.
///
/// The returned future is `'static`: a detached write keeps running after the
/// phone got its 202, exactly as the Node bridge let its fetch continue.
pub trait Engine: Send + Sync + 'static {
    fn call(&self, request: EngineRequest) -> BoxFuture<'static, Result<EngineResponse, EngineError>>;
}

/// Live pairing state (part b): is this device still paired?
pub trait DeviceAuthority: Send + Sync + 'static {
    fn authorized(&self, device_id: &str) -> bool;
}

/// One audit entry (part d keeps the hash-linked chain).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditEntry {
    pub device_id: String,
    pub route_id: String,
    pub run_id: Option<String>,
    pub decision: Option<String>,
    pub outcome: &'static str,
}

pub trait AuditSink: Send + Sync + 'static {
    fn append(&self, entry: AuditEntry) -> BoxFuture<'static, ()>;
}

/// An HTTP answer: status, headers and a body the listener serves.
pub struct RouteResponse {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: RouteBody,
}

impl std::fmt::Debug for RouteResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RouteResponse").field("status", &self.status).field("headers", &self.headers).finish()
    }
}

impl RouteResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
    }
    /// The whole body of a non-streaming answer.
    pub fn text(&self) -> String {
        match &self.body {
            RouteBody::Full(Some(bytes)) => String::from_utf8_lossy(bytes).into_owned(),
            _ => String::new(),
        }
    }
    pub fn json(&self) -> Value {
        parse_json(self.text().as_bytes()).unwrap_or(Value::Null)
    }
}

pub enum RouteBody {
    Full(Option<Bytes>),
    Sse(crate::events::sse::SseBody),
}

impl RouteBody {
    pub fn full(text: impl Into<Bytes>) -> Self {
        RouteBody::Full(Some(text.into()))
    }
}

impl Body for RouteBody {
    type Data = Bytes;
    type Error = std::io::Error;
    fn poll_frame(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        match self.get_mut() {
            RouteBody::Full(bytes) => Poll::Ready(bytes.take().map(|bytes| Ok(Frame::data(bytes)))),
            RouteBody::Sse(body) => Pin::new(body).poll_frame(cx),
        }
    }
    fn is_end_stream(&self) -> bool {
        matches!(self, RouteBody::Full(None))
    }
}

/// `sendJson(res, status, payload)`.
pub fn json_response(status: u16, payload: &Value) -> RouteResponse {
    let body = to_json(payload);
    RouteResponse {
        status,
        headers: vec![
            ("Content-Type", "application/json; charset=utf-8".to_owned()),
            ("Content-Length", body.len().to_string()),
            ("Cache-Control", "no-store".to_owned()),
        ],
        body: RouteBody::full(body),
    }
}

/// A relayed upstream JSON answer, byte for byte.
fn relay_response(status: u16, text: String) -> RouteResponse {
    RouteResponse {
        status,
        headers: vec![("Content-Type", "application/json; charset=utf-8".to_owned()), ("Cache-Control", "no-store".to_owned())],
        body: RouteBody::full(text),
    }
}

fn refusal(status: u16, error: &str) -> RouteResponse {
    json_response(status, &json!({ "ok": false, "error": error }))
}

/// Timings and bounds of the dispatch (server.mjs constants).
#[derive(Clone)]
pub struct DispatchConfig {
    /// How long a write waits before detaching (`WRITE_SYNC_WAIT_MS`).
    pub write_sync_wait: Duration,
    /// F12: a recover waits this long for its answer (`RECOVER_SYNC_WAIT_MS`).
    pub recover_sync_wait: Duration,
    /// Attached writes (voice, uploads, receipts, Steer, queue/goals,
    /// conversation control).
    pub attached_write_timeout: Duration,
    /// The attachment read (`BROWSER_UPSTREAM_READ_TIMEOUT_MS`).
    pub binary_read_timeout: Duration,
    /// `ATTACHMENT_RELAY_MAX_BYTES`.
    pub attachment_relay_max_bytes: usize,
    /// `companionProtocol.contract.json`, stamped into `/companion/options`.
    pub companion_protocol: Value,
    pub timing: StreamTiming,
}

/// `desktop/bridge/companionProtocol.contract.json`, embedded.
pub fn default_companion_protocol() -> Value {
    json!({
        "companionBridgeProtocolVersion": super::COMPANION_BRIDGE_PROTOCOL_VERSION,
        "agentRunEventsPageVersions": [1],
        "agentRunEventDetailEncoding": "base64",
        "conversationControlVersions": [1],
    })
}

impl Default for DispatchConfig {
    fn default() -> Self {
        DispatchConfig {
            write_sync_wait: Duration::from_millis(2_500),
            recover_sync_wait: Duration::from_millis(40_000),
            attached_write_timeout: Duration::from_secs(120),
            binary_read_timeout: Duration::from_secs(120),
            attachment_relay_max_bytes: 16 * 1024 * 1024,
            companion_protocol: default_companion_protocol(),
            timing: StreamTiming::default(),
        }
    }
}

/// An authenticated inbound request, as the listener hands it over.
#[derive(Clone, Copy, Debug)]
pub struct Inbound<'a> {
    pub device_id: &'a str,
    /// `url.pathname + url.search` as received.
    pub raw_path: &'a str,
    /// The exact body bytes the signature covered (empty for reads).
    pub body: &'a [u8],
    /// The `Last-Event-ID` header, if any.
    pub last_event_id: Option<&'a str>,
}

/// The outcome of a write: the relayed answer, or detached past its window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WriteOutcome {
    Relayed { status: u16, text: String },
    Detached { run_id: Option<String> },
}

const MESSAGE_ROUTE_PREFIX: &str = "/api/codevalanche-desktop/agent/";

/// `^/api/codevalanche-desktop/agent/(?:runs(?:/|$)|admissions/receipt$)` on the pathname.
pub fn is_message_route(path: &str) -> bool {
    let pathname = path.split(['?', '#']).next().unwrap_or("");
    let Some(rest) = pathname.strip_prefix(MESSAGE_ROUTE_PREFIX) else { return false };
    rest == "runs" || rest.starts_with("runs/") || rest == "admissions/receipt"
}

struct Shared {
    engine: Arc<dyn Engine>,
    companion_protocol: Value,
    log: Log,
}

impl Shared {
    async fn call(&self, method: &'static str, path: &str, body: Option<&Value>, timeout: Option<Duration>) -> Result<EngineResponse, EngineError> {
        self.call_as(method, path, body, timeout, None).await
    }

    async fn call_as(&self, method: &'static str, path: &str, body: Option<&Value>, timeout: Option<Duration>, command: Option<&Command>) -> Result<EngineResponse, EngineError> {
        let request = EngineRequest {
            method,
            path: path.to_owned(),
            body: body.map(|body| Bytes::from(to_json(body))),
            message_route: is_message_route(path),
            timeout,
            headers: command_headers(command, method, path),
        };
        // Each step may outlive the browser response. Recheck before every native write.
        if command.and_then(|c| c.admission.as_ref()).is_some_and(|check| !(check.0)()) {
            return Err(EngineError("web_remote_not_approved".into()));
        }
        let call = self.engine.call(request);
        let response = match timeout {
            Some(limit) => tokio::time::timeout(limit, call).await.map_err(|_| EngineError("upstream_timeout".into()))??,
            None => call.await?,
        };
        // A secret-bearing request never follows a redirect (native-proxy-upstream).
        if (300..400).contains(&response.status) {
            return Err(EngineError("upstream_redirect_refused".into()));
        }
        Ok(response)
    }
}

/// The guarded upstream GET (`callUpstream`).
struct GuardedReader(Arc<Shared>);

impl UpstreamRead for GuardedReader {
    fn get(&self, path: String) -> BoxFuture<'static, Result<Upstream, String>> {
        let shared = self.0.clone();
        Box::pin(async move {
            if !is_upstream_request_allowed("GET", &path) {
                // Unreachable via the table; a standing guard against a careless entry.
                return Err("upstream_request_refused".into());
            }
            let response = shared.call("GET", &path, None, None).await.map_err(|error| error.0)?;
            let mut text = String::from_utf8_lossy(&response.body).into_owned();
            if path == "/api/codevalanche-desktop/agent/companion" && response.status == 200 {
                if let Some(mut payload) = parse_json_object(&text).filter(|p| p.get("ok") == Some(&Value::Bool(true))) {
                    payload.insert("companionProtocol".into(), shared.companion_protocol.clone());
                    text = to_json(&Value::Object(payload));
                }
            }
            Ok(Upstream { status: response.status, text })
        })
    }
}

/// The dispatcher: one per bridge.
pub struct Dispatcher {
    shared: Arc<Shared>,
    reader: Arc<GuardedReader>,
    authority: Arc<dyn DeviceAuthority>,
    audit: Arc<dyn AuditSink>,
    config: DispatchConfig,
    text_delta: Arc<TextDeltaProducer>,
}

fn successful(outcome: &WriteOutcome) -> Option<serde_json::Map<String, Value>> {
    match outcome {
        WriteOutcome::Relayed { status, text } if (200..300).contains(status) => {
            parse_json_object(text).filter(|payload| payload.get("ok") != Some(&Value::Bool(false)))
        }
        _ => None,
    }
}

fn permission_audit_decision(body: &Value) -> Option<String> {
    let permission = body.get("permission")?;
    let contract = permission.get("contractId")?.as_str()?;
    let value = permission.get("value")?.as_str()?;
    let cut = |text: &str| -> String {
        let mut out = String::new();
        for c in text.chars() {
            if utf16_len(&out) + c.len_utf16() > 48 {
                break;
            }
            out.push(c);
        }
        out
    };
    Some(format!("permission:{}:{}", cut(contract), cut(value)))
}

impl Dispatcher {
    pub fn new(engine: Arc<dyn Engine>, authority: Arc<dyn DeviceAuthority>, audit: Arc<dyn AuditSink>, log: Log, config: DispatchConfig) -> Self {
        let shared = Arc::new(Shared { engine, companion_protocol: config.companion_protocol.clone(), log });
        Dispatcher {
            reader: Arc::new(GuardedReader(shared.clone())),
            shared,
            authority,
            audit,
            config,
            text_delta: Arc::new(TextDeltaProducer::default()),
        }
    }

    /// The guarded upstream reader, for other parts (web remote) that reuse the phone policy.
    pub fn upstream_reader(&self) -> Arc<dyn UpstreamRead> {
        self.reader.clone()
    }

    fn log(&self, event: &str, fields: Value) {
        (self.shared.log)(event, fields);
    }

    fn authorized_fn(&self, device_id: &str) -> crate::events::delivery::Authorized {
        let authority = self.authority.clone();
        let device = device_id.to_owned();
        Arc::new(move || authority.authorized(&device))
    }

    /// POST (or the route's own verb) and wait at most `wait`; past it the
    /// call keeps running in the background and the phone gets a 202.
    async fn write_with_detach(&self, method: &'static str, path: &str, body: Option<Value>, wait: Duration, command: Option<Command>) -> Result<WriteOutcome, String> {
        let shared = self.shared.clone();
        let owned_path = path.to_owned();
        let task = tokio::spawn(async move {
            shared.call_as(method, &owned_path, body.as_ref(), None, command.as_ref()).await.map(|r| {
                Command::saw(command.as_ref(), &r);
                (r.status, String::from_utf8_lossy(&r.body).into_owned())
            })
        });
        self.settle(task, path, wait, None).await
    }

    async fn settle(&self, mut task: tokio::task::JoinHandle<Result<(u16, String), EngineError>>, path: &str, wait: Duration, run_id: Option<Arc<std::sync::Mutex<Option<String>>>>) -> Result<WriteOutcome, String> {
        match tokio::time::timeout(wait, &mut task).await {
            Ok(Ok(Ok((status, text)))) => Ok(WriteOutcome::Relayed { status, text }),
            Ok(Ok(Err(error))) => Err(error.0),
            Ok(Err(join)) => Err(join.to_string()),
            Err(_) => {
                // The upstream keeps running; log its eventual outcome so the operator can correlate.
                let log = self.shared.log.clone();
                let owned_path = path.to_owned();
                let accepted = run_id.as_ref().and_then(|cell| cell.lock().ok().and_then(|run| run.clone()));
                tokio::spawn(async move {
                    match task.await {
                        Ok(Ok((status, _))) => log("detached_write_settled", json!({ "path": owned_path, "status": status })),
                        Ok(Err(error)) => log("detached_write_failed", json!({ "path": owned_path, "message": error.0 })),
                        Err(error) => log("detached_write_failed", json!({ "path": owned_path, "message": error.to_string() })),
                    }
                });
                Ok(WriteOutcome::Detached { run_id: accepted })
            }
        }
    }

    /// `callUpstreamWrite`: the closed write guard, then attached or detached.
    pub async fn call_upstream_write(&self, path: &str, body: Value, method: &'static str) -> Result<WriteOutcome, String> {
        self.call_upstream_write_as(path, body, method, None).await
    }

    pub(crate) async fn call_upstream_write_as(&self, path: &str, body: Value, method: &'static str, command: Option<Command>) -> Result<WriteOutcome, String> {
        if !is_upstream_write_allowed(method, path) {
            return Err("upstream_request_refused".into());
        }
        // Attached: the answer itself is what the phone asked for (the text, the
        // file's id, whether a message was received); "accepted" would not be one.
        let attached = path == "/api/codevalanche-desktop/voice/transcribe"
            || path.ends_with("/agent/chat-attachments")
            || path.ends_with("/agent/admissions/receipt")
            || path.ends_with("/steer")
            || super::queue_goals::is_queue_goal_upstream_write_allowed(path)
            || super::conversations::is_conversation_control_upstream_write_allowed(method, path);
        let body = (!body.is_null()).then_some(body);
        if attached {
            let response = self.shared.call_as(method, path, body.as_ref(), Some(self.config.attached_write_timeout), command.as_ref()).await.map_err(|e| e.0)?;
            Command::saw(command.as_ref(), &response);
            return Ok(WriteOutcome::Relayed { status: response.status, text: String::from_utf8_lossy(&response.body).into_owned() });
        }
        let wait = if path.ends_with("/recover") { self.config.recover_sync_wait } else { self.config.write_sync_wait };
        self.write_with_detach(method, path, body, wait, command).await
    }

    /// One signed run start drives the desktop-protocol sequence the Studio
    /// composer drives: create the run, hand the turn to the external-agent
    /// door, execute it. The WHOLE sequence detaches, never a single step.
    pub async fn resolve_companion_run_start(&self, body: Value, start_path: &str) -> Result<WriteOutcome, String> {
        self.resolve_companion_run_start_as(body, start_path, None).await
    }

    pub(crate) async fn resolve_companion_run_start_as(&self, body: Value, start_path: &str, command: Option<Command>) -> Result<WriteOutcome, String> {
        if let Some(resume) = body.get("resumeRunId").and_then(Value::as_str) {
            let run_path = format!("/api/codevalanche-desktop/agent/runs/{}/run", super::js::encode_component(resume));
            if !is_companion_run_orchestration_write_allowed("POST", &run_path) {
                return Err("run_orchestration_write_refused".into());
            }
            let outcome = self.write_with_detach("POST", &run_path, Some(json!({})), self.config.write_sync_wait, command).await?;
            return Ok(match outcome {
                WriteOutcome::Detached { .. } => WriteOutcome::Detached { run_id: Some(resume.to_owned()) },
                relayed => relayed,
            });
        }
        let shared = self.shared.clone();
        let accepted = Arc::new(std::sync::Mutex::new(None::<String>));
        let accepted_in_task = accepted.clone();
        let start_path_owned = start_path.to_owned();
        let task = tokio::spawn(async move {
            let write = |path: String, payload: Value, orchestration: bool| {
                let shared = shared.clone();
                let command = command.clone();
                async move {
                    let allowed = if orchestration { is_companion_run_orchestration_write_allowed("POST", &path) } else { is_upstream_write_allowed("POST", &path) };
                    if !allowed {
                        return Err(EngineError("run_orchestration_write_refused".into()));
                    }
                    let response = shared.call_as("POST", &path, Some(&payload), None, command.as_ref()).await?;
                    Command::saw(command.as_ref(), &response);
                    Ok::<_, EngineError>(WriteOutcome::Relayed { status: response.status, text: String::from_utf8_lossy(&response.body).into_owned() })
                }
            };
            let as_pair = |outcome: WriteOutcome| match outcome {
                WriteOutcome::Relayed { status, text } => (status, text),
                WriteOutcome::Detached { .. } => (202, String::new()),
            };
            let started = write(start_path_owned, build_companion_protocol_run_start_body(&body), false).await?;
            let Some(payload) = successful(&started) else { return Ok(as_pair(started)) };
            let Some(run_id) = payload.get("runId").and_then(Value::as_str).filter(|id| super::contracts::run_id(id)).map(str::to_owned) else {
                return Ok((502, to_json(&json!({ "ok": false, "error": "companion_run_start_run_id_missing" }))));
            };
            if let Ok(mut cell) = accepted_in_task.lock() {
                *cell = Some(run_id.clone());
            }
            let base = format!("/api/codevalanche-desktop/agent/runs/{}", super::js::encode_component(&run_id));
            let requested = write(format!("{base}/input"), build_companion_external_agent_input_body(&body, &run_id), true).await?;
            if successful(&requested).is_none() {
                return Ok(as_pair(requested));
            }
            let executed = write(format!("{base}/run"), json!({}), true).await?;
            match successful(&executed) {
                Some(mut answer) => {
                    answer.insert("runId".into(), json!(run_id));
                    let (status, _) = as_pair(executed);
                    Ok((status, to_json(&Value::Object(answer))))
                }
                None => Ok(as_pair(executed)),
            }
        });
        self.settle(task, start_path, self.config.write_sync_wait, Some(accepted)).await
    }

    async fn audit(&self, device_id: &str, route_id: &str, run_id: Option<String>, decision: Option<String>, outcome: &'static str) {
        self.audit.append(AuditEntry { device_id: device_id.to_owned(), route_id: route_id.to_owned(), run_id, decision, outcome }).await;
    }

    /// Answer one resolved, authenticated request.
    pub async fn dispatch(&self, decision: RouteDecision, inbound: Inbound<'_>) -> RouteResponse {
        let route = decision.route;
        let params = decision.params;
        let upstream_path = decision.upstream_path.unwrap_or_default();
        let device = inbound.device_id;
        let authorized = self.authorized_fn(device);
        match route.kind {
            RouteKind::Bridge => refusal(500, "internal_error"),
            RouteKind::UpstreamBinary => self.relay_binary(&upstream_path, device).await,
            RouteKind::Stream => {
                let query = parse_path(inbound.raw_path).map(|p| p.query).unwrap_or_default();
                match params.page_read {
                    Some(PageRead::Page { after_seq, page_size, .. }) => paged_stream(
                        self.reader.clone(),
                        upstream_path,
                        params.run_id.unwrap_or_default(),
                        page_size,
                        after_seq,
                        authorized,
                        self.config.timing.clone(),
                    ),
                    _ => legacy_stream(
                        self.reader.clone(),
                        device.to_owned(),
                        upstream_path,
                        query.get("since").map(str::to_owned),
                        inbound.last_event_id.map(str::to_owned),
                        authorized,
                        self.config.timing.clone(),
                        self.shared.log.clone(),
                    ),
                }
            }
            RouteKind::UpstreamWrite | RouteKind::UpstreamWriteLarge => self.write(route, &params, &upstream_path, inbound).await,
            RouteKind::Upstream => self.read(route.id, params, &upstream_path, inbound, authorized).await,
        }
    }

    async fn relay_binary(&self, path: &str, device: &str) -> RouteResponse {
        if !is_upstream_request_allowed("GET", path) {
            return refusal(403, "upstream_request_refused");
        }
        let response = match self.shared.call("GET", path, None, Some(self.config.binary_read_timeout)).await {
            Ok(response) => response,
            Err(error) => {
                self.log("upstream_error", json!({ "message": error.0, "path": path }));
                return refusal(502, "upstream_unreachable");
            }
        };
        if response.status != 200 {
            return if response.status == 404 { refusal(404, "attachment_not_found") } else { refusal(502, "upstream_status") };
        }
        if response.body.len() > self.config.attachment_relay_max_bytes {
            return refusal(413, "attachment_too_large");
        }
        // The read may outlive a revocation: recheck before releasing any byte.
        if !self.authority.authorized(device) {
            return refusal(401, "unauthorized");
        }
        RouteResponse {
            status: 200,
            headers: vec![
                ("Content-Type", response.content_type.unwrap_or_else(|| "application/octet-stream".to_owned())),
                ("Content-Length", response.body.len().to_string()),
                ("Cache-Control", "private, max-age=300".to_owned()),
            ],
            body: RouteBody::Full(Some(response.body)),
        }
    }

    async fn write(&self, route: &'static super::Route, params: &super::Params, upstream_path: &str, inbound: Inbound<'_>) -> RouteResponse {
        let device = inbound.device_id;
        let parsed = if inbound.body.is_empty() { Some(json!({})) } else { parse_json(inbound.body) };
        let Some(parsed) = parsed else { return refusal(400, "body_not_json") };
        let Some(builder) = route.body else { return refusal(500, "internal_error") };
        let command = match read_command_id(route.id, &parsed) {
            Ok(id) => id.map(|id| Command::new(id, format!("device:{device}"))),
            Err(()) => return json_response(400, &json!({ "ok": false, "error": "command_id_invalid" })),
        };
        let rebuilt = match builder(&parsed, params) {
            Ok(rebuilt) => rebuilt,
            Err(reason) => {
                self.audit(device, route.id, params.run_id.clone(), Some(reason.clone()), "write_refused").await;
                return json_response(400, &json!({ "ok": false, "error": reason }));
            }
        };
        let decision = params.decision.clone().or_else(|| if route.id == "companion-run-permission-mode" { permission_audit_decision(&rebuilt) } else { None });
        let outcome = if route.id == "companion-run-start" {
            self.resolve_companion_run_start_as(rebuilt, upstream_path, command.clone()).await
        } else {
            self.call_upstream_write_as(upstream_path, rebuilt, route.upstream_method.unwrap_or("POST"), command.clone()).await
        };
        let replayed = command.as_ref().is_some_and(Command::was_replayed);
        match outcome {
            Ok(WriteOutcome::Detached { run_id }) => {
                self.log("write_detached", json!({ "path": upstream_path }));
                let run_id = run_id.filter(|id| !id.is_empty());
                self.audit(device, route.id, run_id.clone().or_else(|| params.run_id.clone()), decision, "write_detached").await;
                if !self.authority.authorized(device) {
                    return refusal(401, "unauthorized");
                }
                let mut answer = json!({ "ok": true, "accepted": true, "detached": true });
                if let Some(run_id) = run_id {
                    answer["runId"] = json!(run_id);
                }
                json_response(202, &answer)
            }
            Ok(WriteOutcome::Relayed { status, text }) => {
                self.log("write_relayed", json!({ "path": upstream_path, "status": status }));
                let answered = parse_json_object(&text).and_then(|p| p.get("runId").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_owned));
                self.audit(device, route.id, answered.or_else(|| params.run_id.clone()), decision, "write_relayed").await;
                if !self.authority.authorized(device) {
                    return refusal(401, "unauthorized");
                }
                let mut response = relay_response(status, text);
                if replayed {
                    response.headers.push((COMMAND_REPLAYED_HEADER, "1".to_owned()));
                }
                response
            }
            Err(message) => {
                self.log("upstream_error", json!({ "message": message, "path": upstream_path }));
                refusal(502, "upstream_unreachable")
            }
        }
    }

    async fn read(&self, route_id: &'static str, params: super::Params, upstream_path: &str, inbound: Inbound<'_>, authorized: crate::events::delivery::Authorized) -> RouteResponse {
        let query = parse_path(inbound.raw_path).map(|p| p.query).unwrap_or_default();
        // Several PCs: `view=placement` is a one-shot read of the workspaces
        // (with repoKey) and nothing else. It combines with no other key.
        if route_id == "companion-options" && query.get_all("view") > 0 {
            if query.0.len() != 1 || query.get("view") != Some("placement") {
                return refusal(400, "catalog_view_invalid");
            }
            return self.read_placement_view(upstream_path, authorized).await;
        }
        // Agent D: only the catalog read speaks text deltas, and only to a client that asked.
        // A garbled or unknown delta query is refused; the phone then stops asking.
        let delta = if route_id == "companion-options" {
            match read_phone_text_delta_query(&query) {
                Ok(delta) => delta,
                Err(()) => return refusal(400, "text_delta_query_invalid"),
            }
        } else {
            None
        };
        // A delta reader wakes on a change from the catalog it holds (`base`)
        // when it names no long-poll fingerprint.
        let base = delta.as_ref().and_then(|request| request.base.clone());
        let encode: Option<Box<dyn Fn(u16, String) -> String + Send + Sync>> = delta.map(|request| {
            let producer = self.text_delta.clone();
            let client = inbound.device_id.to_owned();
            Box::new(move |status: u16, text: String| producer.encode(&client, &request, status, text)) as Box<dyn Fn(u16, String) -> String + Send + Sync>
        });
        if encode.is_some() {
            self.text_delta.pace(inbound.device_id).await;
        }
        let wait_ms = if matches!(route_id, "run-events" | "companion-options") {
            parse_long_poll_wait(query.get("wait"), self.config.timing.long_poll_max_wait_ms)
        } else {
            0
        };
        if wait_ms > 0 {
            let poll = LongPoll {
                route_id: if route_id == "run-events" { "run-events" } else { "companion-options" },
                wait_ms,
                since: query.get("since").map(str::to_owned),
                fingerprint: match base {
                    Some(base) => Some(query.get("fingerprint").filter(|f| !f.is_empty()).map(str::to_owned).unwrap_or(base)),
                    None => query.get("fingerprint").map(str::to_owned),
                },
                page_read: params.page_read.clone(),
                run_id: params.run_id.clone(),
                encode,
            };
            return long_poll(self.reader.as_ref(), upstream_path, poll, authorized, &self.config.timing, &self.shared.log).await;
        }
        let answer = match self.reader.get(upstream_path.to_owned()).await {
            Ok(answer) => answer,
            Err(message) => {
                self.log("upstream_error", json!({ "message": message, "path": upstream_path }));
                return refusal(502, "upstream_unreachable");
            }
        };
        let page = params.page_read.as_ref().filter(|read| read.is_paged());
        let (status, text, _) = checked_bridge_page_outcome(answer.status, answer.text, page, params.run_id.as_deref().unwrap_or(""));
        let text = match &encode {
            Some(encode) => encode(status, text),
            None => text,
        };
        if !authorized() {
            return refusal(401, "unauthorized");
        }
        relay_response(status, text)
    }
}

impl Dispatcher {
    async fn read_placement_view(&self, upstream_path: &str, authorized: crate::events::delivery::Authorized) -> RouteResponse {
        let answer = match self.reader.get(super::COMPANION_PLACEMENT_UPSTREAM.to_owned()).await {
            Ok(answer) => answer,
            Err(message) => {
                self.log("upstream_error", json!({ "message": message, "path": upstream_path }));
                return refusal(502, "upstream_unreachable");
            }
        };
        let text = placement_view(answer.status, answer.text);
        if !authorized() {
            return refusal(401, "unauthorized");
        }
        relay_response(answer.status, text)
    }
}

/// The placement view of a catalog answer: `{ok, view, workspaces}` with the
/// workspaces' own fields only. An older engine that ignores `view` and
/// sends the full catalog is narrowed here, so no conversation crosses.
pub fn placement_view(status: u16, text: String) -> String {
    let Some(catalog) = parse_json_object(&text).filter(|catalog| status == 200 && catalog.get("ok") == Some(&Value::Bool(true))) else { return text };
    let workspaces: Vec<Value> = catalog
        .get("workspaces")
        .and_then(Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Value::as_object)
                .map(|row| {
                    let kept = row.iter().filter(|(key, _)| matches!(key.as_str(), "id" | "name" | "slug" | "rootDir" | "updatedAt" | "repoKey"));
                    Value::Object(kept.map(|(key, value)| (key.clone(), value.clone())).collect())
                })
                .collect()
        })
        .unwrap_or_default();
    json!({ "ok": true, "view": "placement", "workspaces": workspaces }).to_string()
}

#[cfg(test)]
mod command_id_tests {
    use super::*;

    #[test]
    fn a_command_id_is_read_only_on_the_four_command_routes_and_only_when_well_formed() {
        assert_eq!(read_command_id("companion-run-start", &json!({ "commandId": "abcd_1234" })), Ok(Some("abcd_1234".into())));
        assert_eq!(read_command_id("companion-run-start", &json!({})), Ok(None));
        assert_eq!(read_command_id("companion-run-steer", &json!({ "commandId": "x" })), Ok(None), "other routes ignore it");
        for bad in [json!("short"), json!("has space__"), json!(12345678), json!("a".repeat(129))] {
            assert_eq!(read_command_id("companion-question", &json!({ "commandId": bad })), Err(()));
        }
    }

    #[test]
    fn a_send_derives_one_id_per_engine_step_and_reads_carry_none() {
        let command = Command::new("cmd_12345678".into(), "device:dev_1".into());
        let base = "/api/codevalanche-desktop/agent/runs";
        assert_eq!(command_headers(Some(&command), "POST", base)[0].1, "cmd_12345678");
        assert_eq!(command_headers(Some(&command), "POST", &format!("{base}/run_1/input"))[0].1, "cmd_12345678:input");
        assert_eq!(command_headers(Some(&command), "POST", &format!("{base}/run_1/run"))[0].1, "cmd_12345678:run");
        assert_eq!(command_headers(Some(&command), "POST", &format!("{base}/run_1/cancel"))[0].1, "cmd_12345678");
        assert_eq!(command_headers(Some(&command), "POST", base)[1], (COMMAND_SCOPE_HEADER, "device:dev_1".to_owned()));
        assert!(command_headers(Some(&command), "GET", base).is_empty());
        assert!(command_headers(None, "POST", base).is_empty());
    }
}
