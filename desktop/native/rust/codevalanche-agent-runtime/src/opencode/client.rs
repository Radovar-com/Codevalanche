//! `codevalancheOpenCodeHttpClient.ts`: OpenCode's loopback HTTP/SSE API as pure
//! state. The actor owns the sockets: every request the client wants comes back
//! as an [`Out::Http`] and is answered with [`Client::http_reply`]; the event
//! feed's bytes come in through [`Client::stream_chunk`]. Node's promise
//! reactions run after the synchronous work that scheduled them, so a failure
//! caused by an abort is queued and delivered at the end of the call that
//! caused it.
mod stop;

use super::usage::{find, put, TurnTokens};
use super::sse::{Item, Parser, EVENT_CHARACTER_LIMIT};
use codevalanche_agent_process::redaction;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};

/// `CodevalancheOpenCodeHttpError`.
#[derive(Clone, Debug, PartialEq)]
pub struct HttpError {
    pub code: String,
    pub may_have_executed: bool,
    /// OpenCode's own error object, its secrets already masked.
    pub native: Option<Value>,
}
pub fn error(code: &str, executed: bool) -> HttpError {
    HttpError { code: code.to_owned(), may_have_executed: executed, native: None }
}
type Fail = HttpError;

#[derive(Clone, Debug)]
pub struct Config {
    pub base_url: String,
    pub server_password: String,
    pub workspace_root: String,
    pub provider_id: String,
}

#[derive(Clone, Debug, Default)]
pub struct PromptRequest {
    pub session_id: String,
    pub text: String,
    pub model_id: Option<String>,
    pub agent: Option<String>,
    pub variant: Option<String>,
}
#[derive(Clone, Debug)]
pub enum Call {
    Health,
    Providers,
    ListAuthMethods,
    Authorize { method: i64, inputs: Option<Map<String, Value>> },
    Callback { method: i64, code: Option<String> },
    SetApiKey(String),
    Create { title: Option<String> },
    Read(String),
    Messages(String),
    Prompt(PromptRequest),
    Cancel,
    Close,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Method {
    Get,
    Post,
    Put,
}
impl Method {
    pub fn as_str(self) -> &'static str {
        match self {
            Method::Get => "GET",
            Method::Post => "POST",
            Method::Put => "PUT",
        }
    }
}

/// What the actor learned from the socket.
#[derive(Clone, Debug)]
pub enum Reply {
    /// Connect, send or timeout failure, or an aborted request.
    Failed,
    /// Raised by the client itself: it was closed before the request was made.
    Closed,
    /// A complete JSON-call response.
    Response { status: u16, body: Body },
    /// The event feed's response head.
    Stream { status: u16, has_body: bool, event_stream: bool },
}
#[derive(Clone, Debug)]
pub enum Body {
    None,
    Bytes(Vec<u8>),
    /// More than the 8 MiB a JSON answer may carry.
    TooLarge,
    ReadFailed,
}
pub const MAX_BODY: usize = 8 * 1024 * 1024;

#[derive(Debug)]
pub enum Out {
    /// A request. The actor adds the headers from [`Client::headers`], the
    /// content type for a body and `accept` for the feed.
    Http { req: u64, method: Method, path: String, body: Option<Value>, stream: bool, timeout_ms: u64 },
    /// The request is no longer wanted: close its socket.
    AbortHttp(u64),
    SetTimer { id: u64, ms: u64 },
    ClearTimer(u64),
    /// `onAssistantText`.
    Text(String),
    /// `onToolCall`.
    Tool(Value),
    /// `onPromptAccepted`.
    Accepted(String),
    /// `resolvePermission(request)`; answer with [`Client::permission_answer`].
    Permission { ticket: u64, request: Value },
    /// `askUserQuestion(request)`; answer with [`Client::question_answer`].
    Question { ticket: u64, request: Value },
    /// A call settled.
    Settled { op: u64, result: Result<Value, HttpError> },
}

// ---------------------------------------------------------------- helpers
fn is_js_space(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
        || ('\u{2000}'..='\u{200a}').contains(&c)
}
/// `text`: 1..=max UTF-16 units, trimmed, no control characters.
pub fn text(value: &str, max: usize) -> bool {
    let units = value.encode_utf16().count();
    units > 0
        && units <= max
        && value == value.trim_matches(is_js_space)
        && value.chars().all(|c| {
            let mut buffer = [0u16; 2];
            let unit = c.encode_utf16(&mut buffer)[0];
            unit >= 32 && (unit < 127 || unit > 159)
        })
}
fn text_value(value: Option<&Value>, max: usize) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| text(s, max))
}
/// `id`: `text` made of `[A-Za-z0-9_-]`.
pub fn id(value: &str) -> bool {
    text(value, 128) && value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}
fn id_value(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| id(s))
}
fn obj(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(Value::as_object)
}
fn oauth_allowed(provider: &str) -> bool {
    provider == "openai" || provider == "github-copilot"
}
fn api_only(provider: &str) -> bool {
    provider == "anthropic"
        || ["google", "gemini", "antigravity"].iter().any(|p| provider == *p || provider.strip_prefix(p).is_some_and(|rest| rest.starts_with('-')))
}
fn is_safe_integer(value: i64) -> bool {
    value.abs() <= 9007199254740991
}
/// `String(value)` for the values an event can carry.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() < 1e21 => format!("{}", f as i64),
            _ => n.to_string(),
        },
        Some(Value::Array(items)) => items.iter().map(|v| if v.is_null() { String::new() } else { js_string(Some(v)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
    }
}
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        _ => true,
    }
}
/// `a === b` for the values an event can carry (objects are never identical).
fn strict_eq(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (None, None) => true,
        (Some(Value::Object(_) | Value::Array(_)), _) | (_, Some(Value::Object(_) | Value::Array(_))) => false,
        (Some(Value::Number(x)), Some(Value::Number(y))) => x.as_f64() == y.as_f64(),
        (Some(x), Some(y)) => x == y,
        _ => false,
    }
}
fn is_str(value: Option<&Value>, expected: &str) -> bool {
    value.and_then(Value::as_str) == Some(expected)
}
fn same_path(a: &str, b: &str) -> bool {
    let (a, b) = (crate::acp_connections::admission::lexical(a), crate::acp_connections::admission::lexical(b));
    if cfg!(windows) {
        a.to_string_lossy().to_lowercase() == b.to_string_lossy().to_lowercase()
    } else {
        a == b
    }
}
fn utf16(value: &str) -> Vec<u16> {
    value.encode_utf16().collect()
}

// ---------------------------------------------------------------- state
#[derive(Clone, Debug)]
enum OauthThen {
    Authorize { op: u64, method: i64, inputs: Option<Map<String, Value>> },
    Callback { op: u64, method: i64, code: Option<String> },
}
#[derive(Clone, Debug)]
enum After {
    Providers(u64),
    ListAuth(u64),
    RequireOauth { op: u64, method: i64, then: OauthThen },
    Create { op: u64, title: Option<String> },
    ApiKey { op: u64, key: String },
    Prompt { op: u64, request: PromptRequest },
}
#[derive(Clone, Debug)]
enum Cont {
    Health(u64),
    Policy(After),
    Providers(u64),
    MethodsForList(u64),
    MethodsForOauth { op: u64, method: i64, then: OauthThen },
    Authorize { op: u64, method: i64 },
    Callback { op: u64 },
    ApiKey { op: u64 },
    Create { op: u64 },
    Read { op: u64, requested: String },
    Messages { op: u64, requested: String },
    EventStream(u64),
    PromptAsync(u64),
    Interact(Box<Interaction>),
    Abort,
}
#[derive(Clone, Copy, Debug, PartialEq)]
enum Kind {
    Permission,
    Question,
}
#[derive(Clone, Debug)]
enum Stage {
    Check1,
    Check2 { permission_reply: Option<String>, answers: Option<Vec<Vec<String>>> },
    Post,
}
#[derive(Clone, Debug)]
struct Interaction {
    turn: u64,
    kind: Kind,
    request_id: String,
    token: u64,
    request: Value,
    stage: Stage,
}
struct Pending {
    cont: Cont,
    method: Method,
    lifetime: bool,
    turn: Option<u64>,
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Phase {
    Connecting,
    Sending,
    Waiting,
}
struct Turn {
    id: u64,
    op: u64,
    session_id: String,
    message_id: String,
    model_id: Option<String>,
    generation: u64,
    aborted: bool,
    attempted: bool,
    accepted: bool,
    settled: bool,
    assistants: Vec<(String, Value)>,
    parts: Vec<(String, Value)>,
    interactions: HashMap<String, u64>,
    seen: HashSet<String>,
    seen_order: VecDeque<String>,
    phase: Phase,
    connected: Option<Result<(), HttpError>>,
    completion: Option<Result<Value, HttpError>>,
    stream_req: Option<u64>,
    parser: Option<Parser>,
    reading_done: bool,
    request: PromptRequest,
}
enum Cancellation {
    Running(Vec<Waiter>),
    Done(Result<(), HttpError>),
}
#[derive(Clone, Copy)]
enum Waiter {
    Cancel(u64),
    Close(u64),
    External,
}

pub struct Client {
    root: String,
    password: String,
    provider: String,
    secrets: Vec<String>,
    closed: bool,
    session_id: Option<String>,
    uncertain: bool,
    generation: u64,
    pending_abort: Option<String>,
    oauth_pending: Option<i64>,
    cancellation: Option<Cancellation>,
    cancel_turn: Option<u64>,
    external_aborted: bool,
    active: Option<Turn>,
    next_op: u64,
    next_req: u64,
    next_turn: u64,
    next_token: u64,
    next_ticket: u64,
    pending: HashMap<u64, Pending>,
    tickets: HashMap<u64, Interaction>,
    micro: VecDeque<(u64, Reply)>,
    outs: Vec<Out>,
    pub usage: TurnTokens,
    /// The message id the next turn will carry (so a test can pin it).
    pub message_ids: VecDeque<String>,
}

pub const REQUEST_TIMEOUT_MS: u64 = 15_000;
pub const CALLBACK_TIMEOUT_MS: u64 = 180_000;
pub const CONNECT_TIMEOUT_MS: u64 = 10_000;

impl Client {
    pub fn new(config: Config) -> Result<Client, HttpError> {
        let invalid = || error("opencode_transport_invalid", false);
        let base = url::Url::parse(&config.base_url).map_err(|_| invalid())?;
        let host = base.host_str().unwrap_or("");
        if base.scheme() != "http"
            || !["127.0.0.1", "[::1]"].contains(&host)
            || !base.username().is_empty()
            || base.password().is_some()
            || base.path() != "/"
            || base.query().is_some_and(|q| !q.is_empty())
            || base.fragment().is_some_and(|f| !f.is_empty())
            || !text(&config.server_password, 256)
            || config.server_password.encode_utf16().count() < 32
            || !crate::acp_connections::node_is_absolute(&config.workspace_root)
            || !text(&config.provider_id, 128)
            || !regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]*$").unwrap().is_match(&config.provider_id)
        {
            return Err(invalid());
        }
        let mut client = Client {
            root: config.workspace_root,
            password: config.server_password,
            provider: config.provider_id,
            secrets: Vec::new(),
            closed: false,
            session_id: None,
            uncertain: false,
            generation: 0,
            pending_abort: None,
            oauth_pending: None,
            cancellation: None,
            cancel_turn: None,
            external_aborted: false,
            active: None,
            next_op: 1,
            next_req: 1,
            next_turn: 1,
            next_token: 1,
            next_ticket: 1,
            pending: HashMap::new(),
            tickets: HashMap::new(),
            micro: VecDeque::new(),
            outs: Vec::new(),
            usage: TurnTokens::default(),
            message_ids: VecDeque::new(),
        };
        let authorization = client.headers()[0].1.clone();
        client.secrets = vec![client.password.clone(), authorization];
        Ok(client)
    }

    /// `Authorization` and `x-opencode-directory`, sent with every request.
    pub fn headers(&self) -> Vec<(String, String)> {
        use base64::Engine;
        vec![
            ("Authorization".into(), format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("opencode:{}", self.password)))),
            ("x-opencode-directory".into(), self.root.clone()),
        ]
    }
    pub fn session_id(&self) -> Option<&str> {
        self.session_id.as_deref()
    }

    fn safe(&self, value: &Value) -> Value {
        redaction::api_structure(value, &self.secrets)
    }
    fn safe_text(&self, value: &str) -> String {
        redaction::api_text(value, &self.secrets)
    }
    fn settle(&mut self, op: u64, result: Result<Value, HttpError>) {
        self.outs.push(Out::Settled { op, result });
    }
    fn fail_op(&mut self, op: u64, failure: HttpError) {
        self.settle(op, Err(failure));
    }
    fn finish(&mut self) -> Vec<Out> {
        while let Some((req, reply)) = self.micro.pop_front() {
            self.reply(req, reply);
        }
        std::mem::take(&mut self.outs)
    }

    // ------------------------------------------------------------ requests
    fn request(&mut self, cont: Cont, endpoint: String, method: Method, body: Option<Value>, stream: bool, cleanup: bool, turn: Option<u64>, timeout_ms: u64) {
        let req = self.next_req;
        self.next_req += 1;
        self.pending.insert(req, Pending { cont, method, lifetime: !cleanup, turn });
        if self.closed && !cleanup {
            self.micro.push_back((req, Reply::Closed));
            return;
        }
        self.outs.push(Out::Http { req, method, path: endpoint, body, stream, timeout_ms });
    }
}

fn body_json(method: Method, reply: Reply) -> Result<Option<Value>, HttpError> {
    match reply {
        Reply::Response { status: 204, .. } => Ok(None),
        Reply::Response { body, .. } => match body {
            Body::None => Err(error("opencode_response_invalid", false)),
            Body::TooLarge => Err(error("opencode_response_too_large", false)),
            Body::ReadFailed => Err(error("opencode_response_unknown", method != Method::Get)),
            Body::Bytes(bytes) => serde_json::from_str(&String::from_utf8_lossy(&bytes)).map(Some).map_err(|_| error("opencode_response_invalid", false)),
        },
        _ => Err(error("opencode_response_invalid", false)),
    }
}

// ---------------------------------------------------------------- replies
impl Client {
    pub fn http_reply(&mut self, req: u64, reply: Reply) -> Vec<Out> {
        self.reply(req, reply);
        self.finish()
    }

    fn reply(&mut self, req: u64, reply: Reply) {
        let Some(p) = self.pending.remove(&req) else { return };
        let checked: Result<(), HttpError> = match &reply {
            Reply::Closed => Err(error("opencode_closed", false)),
            Reply::Failed => Err(error("opencode_transport_unknown", p.method == Method::Post)),
            Reply::Response { status, .. } | Reply::Stream { status, .. } => {
                if (300..400).contains(status) {
                    Err(error("opencode_redirect_forbidden", false))
                } else if !(200..300).contains(status) {
                    Err(error("opencode_http_refused", *status >= 500 && p.method == Method::Post))
                } else {
                    Ok(())
                }
            }
        };
        match p.cont {
            Cont::EventStream(turn) => self.event_stream_head(turn, req, checked, reply),
            Cont::PromptAsync(turn) => self.prompt_async_done(turn, checked),
            cont => {
                let result = checked.and_then(|_| body_json(p.method, reply));
                self.json_done(cont, result);
            }
        }
    }

    fn json_done(&mut self, cont: Cont, result: Result<Option<Value>, HttpError>) {
        match cont {
            Cont::Health(op) => match result {
                Err(e) => self.fail_op(op, e),
                Ok(value) => {
                    let value = value.unwrap_or(Value::Null);
                    let version = text_value(value.get("version"), 128);
                    match version {
                        Some(version) if value.get("healthy") == Some(&Value::Bool(true)) => self.settle(op, Ok(json!({"healthy": true, "version": version}))),
                        _ => self.fail_op(op, error("opencode_response_invalid", false)),
                    }
                }
            },
            Cont::Policy(after) => match result {
                Err(e) => self.after_failed(after, e),
                Ok(config) => {
                    if self.policy_allows(config.as_ref()) {
                        self.after_policy(after)
                    } else {
                        self.after_failed(after, error("opencode_provider_policy", false))
                    }
                }
            },
            Cont::Providers(op) => match result {
                Err(e) => self.fail_op(op, e),
                Ok(value) => {
                    let value = value.map(|v| self.safe(&v)).unwrap_or(Value::Null);
                    self.settle(op, Ok(value))
                }
            },
            Cont::MethodsForList(op) => match result {
                Err(e) => self.fail_op(op, e),
                Ok(value) => {
                    let mut listed = Vec::new();
                    for (index, value) in self.native_methods(value.as_ref()).into_iter().enumerate() {
                        let Some(method) = value.as_object() else { continue };
                        let Some(label) = text_value(method.get("label"), 256) else { continue };
                        let kind = method.get("type").and_then(Value::as_str);
                        if !(kind == Some("api") || kind == Some("oauth") && oauth_allowed(&self.provider)) {
                            continue;
                        }
                        let mut row = json!({"index": index, "type": kind.unwrap(), "label": label});
                        if let Some(prompts) = method.get("prompts").and_then(Value::as_array) {
                            row["prompts"] = Value::Array(prompts.iter().take(16).cloned().collect());
                        }
                        listed.push(self.safe(&row));
                    }
                    self.settle(op, Ok(Value::Array(listed)))
                }
            },
            Cont::MethodsForOauth { op, method, then } => match result {
                Err(e) => self.fail_op(op, e),
                Ok(value) => {
                    let methods = self.native_methods(value.as_ref());
                    let oauth = method >= 0 && is_safe_integer(method) && methods.get(method as usize).and_then(|m| m.get("type")).and_then(Value::as_str) == Some("oauth");
                    if !oauth {
                        return self.fail_op(op, error("opencode_auth_method_forbidden", false));
                    }
                    self.after_oauth(then)
                }
            },
            Cont::Authorize { op, method } => match result {
                Err(e) => self.fail_op(op, e),
                Ok(value) => {
                    let invalid = || error("opencode_auth_response_invalid", false);
                    let value = value.unwrap_or(Value::Null);
                    let response = value.as_object();
                    let Ok(url) = url::Url::parse(&js_string(response.and_then(|r| r.get("url")))) else {
                        return self.fail_op(op, invalid());
                    };
                    let kind = response.and_then(|r| r.get("method")).and_then(Value::as_str);
                    let host = if self.provider == "openai" { "auth.openai.com" } else { "github.com" };
                    let instructions = text_value(response.and_then(|r| r.get("instructions")), 8192);
                    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() || url.host_str() != Some(host) || !(kind == Some("auto") || kind == Some("code")) || instructions.is_none() {
                        return self.fail_op(op, invalid());
                    }
                    self.oauth_pending = Some(method);
                    let result = self.safe(&json!({"url": url.as_str(), "method": kind.unwrap(), "instructions": instructions.unwrap()}));
                    self.settle(op, Ok(result))
                }
            },
            Cont::Callback { op } => match result {
                Err(e) => self.fail_op(op, e),
                Ok(value) => {
                    if value != Some(Value::Bool(true)) {
                        return self.fail_op(op, error("opencode_auth_response_invalid", false));
                    }
                    self.oauth_pending = None;
                    self.settle(op, Ok(Value::Null))
                }
            },
            Cont::ApiKey { op } => match result {
                Err(e) => self.fail_op(op, e),
                Ok(value) => {
                    if value != Some(Value::Bool(true)) {
                        return self.fail_op(op, error("opencode_auth_response_invalid", false));
                    }
                    self.settle(op, Ok(Value::Null))
                }
            },
            Cont::Create { op } => match result.and_then(|v| self.checked_session(v.as_ref(), None)) {
                Err(e) => self.fail_op(op, e),
                Ok(row) => {
                    self.session_id = row.get("id").and_then(Value::as_str).map(str::to_owned);
                    self.generation += 1;
                    let row = self.safe(&Value::Object(row));
                    self.settle(op, Ok(row))
                }
            },
            Cont::Read { op, requested } => match result.and_then(|v| self.checked_session(v.as_ref(), Some(&requested))) {
                Err(e) => self.fail_op(op, e),
                Ok(row) => {
                    self.session_id = row.get("id").and_then(Value::as_str).map(str::to_owned);
                    self.generation += 1;
                    let row = self.safe(&Value::Object(row));
                    self.settle(op, Ok(row))
                }
            },
            Cont::Messages { op, requested } => match result {
                Err(e) => self.fail_op(op, e),
                Ok(value) => {
                    let ok = match &value {
                        Some(Value::Array(rows)) => rows.iter().all(|row| strict_eq(obj(row.get("info")).and_then(|i| i.get("sessionID")), Some(&Value::String(requested.clone())))),
                        _ => false,
                    };
                    if !ok {
                        return self.fail_op(op, error("opencode_session_mismatch", false));
                    }
                    let rows = self.safe(&value.unwrap());
                    self.settle(op, Ok(rows))
                }
            },
            Cont::Interact(it) => self.interaction_reply(*it, result),
            Cont::Abort => self.cancel_done(result),
            Cont::EventStream(_) | Cont::PromptAsync(_) => unreachable!(),
        }
    }

    fn policy_allows(&self, config: Option<&Value>) -> bool {
        let config = obj(config);
        let enabled = config.and_then(|c| c.get("enabled_providers")).and_then(Value::as_array);
        let provider = &self.provider;
        let selected = obj(config.and_then(|c| c.get("provider")).and_then(|p| p.get(provider.as_str())));
        let options = obj(selected.and_then(|s| s.get("options")));
        let Some(enabled) = enabled else { return false };
        if enabled.len() != 1 || enabled[0].as_str() != Some(provider.as_str()) {
            return false;
        }
        if let Some(disabled) = config.and_then(|c| c.get("disabled_providers")).and_then(Value::as_array) {
            if disabled.iter().any(|v| v.as_str() == Some(provider.as_str())) {
                return false;
            }
        }
        if let Some(plugins) = config.and_then(|c| c.get("plugin")).and_then(Value::as_array) {
            if !plugins.is_empty() {
                return false;
            }
        }
        if api_only(provider) {
            if let Some(options) = options {
                let oauth = ["oauth", "access", "refresh", "accesstoken", "refreshtoken", "authtoken", "credentials"];
                if options.keys().any(|k| oauth.contains(&k.to_lowercase().as_str())) {
                    return false;
                }
                if let Some(headers) = obj(options.get("headers")) {
                    if headers.keys().any(|k| ["authorization", "cookie"].contains(&k.to_lowercase().as_str())) {
                        return false;
                    }
                }
            }
        }
        true
    }

    fn native_methods(&self, value: Option<&Value>) -> Vec<Value> {
        match obj(value).and_then(|o| o.get(self.provider.as_str())) {
            Some(Value::Array(methods)) => methods.iter().take(32).cloned().collect(),
            _ => Vec::new(),
        }
    }

    fn checked_session(&self, value: Option<&Value>, expected: Option<&str>) -> Result<Map<String, Value>, HttpError> {
        let mismatch = || error("opencode_session_mismatch", false);
        let row = obj(value).ok_or_else(mismatch)?;
        let ident = id_value(row.get("id")).filter(|s| s.starts_with("ses")).ok_or_else(mismatch)?;
        if expected.is_some_and(|e| e != ident) {
            return Err(mismatch());
        }
        match row.get("directory").and_then(Value::as_str) {
            Some(directory) if same_path(directory, &self.root) => Ok(row.clone()),
            _ => Err(mismatch()),
        }
    }

    fn after_failed(&mut self, after: After, failure: HttpError) {
        let op = match after {
            After::Providers(op) | After::ListAuth(op) | After::RequireOauth { op, .. } | After::Create { op, .. } | After::ApiKey { op, .. } | After::Prompt { op, .. } => op,
        };
        self.fail_op(op, failure);
    }

    /// `providerPolicy()` then the rest of the call.
    fn policy(&mut self, after: After) {
        self.request(Cont::Policy(after), "/config".into(), Method::Get, None, false, false, None, REQUEST_TIMEOUT_MS);
    }

    fn after_policy(&mut self, after: After) {
        match after {
            After::Providers(op) => self.request(Cont::Providers(op), "/provider".into(), Method::Get, None, false, false, None, REQUEST_TIMEOUT_MS),
            After::ListAuth(op) => self.request(Cont::MethodsForList(op), "/provider/auth".into(), Method::Get, None, false, false, None, REQUEST_TIMEOUT_MS),
            After::RequireOauth { op, method, .. } if method < 0 => {
                let _ = method;
                self.fail_op(op, error("opencode_auth_method_forbidden", false))
            }
            After::RequireOauth { op, method, then } => self.request(Cont::MethodsForOauth { op, method, then }, "/provider/auth".into(), Method::Get, None, false, false, None, REQUEST_TIMEOUT_MS),
            After::Create { op, title } => {
                let body = match &title {
                    Some(title) if !text(title, 256) => return self.fail_op(op, error("opencode_request_invalid", false)),
                    Some(title) => json!({"title": title}),
                    None => json!({}),
                };
                self.request(Cont::Create { op }, "/session".into(), Method::Post, Some(body), false, false, None, REQUEST_TIMEOUT_MS)
            }
            After::ApiKey { op, key } => {
                if !text(&key, 16_384) {
                    return self.fail_op(op, error("opencode_api_key_invalid", false));
                }
                self.secrets.push(key.clone());
                let path = format!("/auth/{}", self.provider);
                self.request(Cont::ApiKey { op }, path, Method::Put, Some(json!({"type": "api", "key": key})), false, false, None, REQUEST_TIMEOUT_MS)
            }
            After::Prompt { op, request } => self.start_turn(op, request),
        }
    }

    fn after_oauth(&mut self, then: OauthThen) {
        match then {
            OauthThen::Authorize { op, method, inputs } => {
                if let Some(inputs) = &inputs {
                    if inputs.len() > 16 || inputs.iter().any(|(k, v)| !text(k, 128) || text_value(Some(v), 4096).is_none()) {
                        return self.fail_op(op, error("opencode_auth_input_invalid", false));
                    }
                }
                let mut body = json!({"method": method});
                if let Some(inputs) = inputs {
                    body["inputs"] = Value::Object(inputs);
                }
                let path = format!("/provider/{}/oauth/authorize", self.provider);
                self.request(Cont::Authorize { op, method }, path, Method::Post, Some(body), false, false, None, REQUEST_TIMEOUT_MS)
            }
            OauthThen::Callback { op, method, code } => {
                if self.oauth_pending != Some(method) {
                    return self.fail_op(op, error("opencode_auth_not_pending", false));
                }
                if code.as_ref().is_some_and(|c| !text(c, 8192)) {
                    return self.fail_op(op, error("opencode_auth_input_invalid", false));
                }
                let mut body = json!({"method": method});
                if let Some(code) = code {
                    if !code.is_empty() {
                        self.secrets.push(code.clone());
                    }
                    body["code"] = Value::String(code);
                }
                let path = format!("/provider/{}/oauth/callback", self.provider);
                self.request(Cont::Callback { op }, path, Method::Post, Some(body), false, false, None, CALLBACK_TIMEOUT_MS)
            }
        }
    }
}

// ---------------------------------------------------------------- calls
impl Client {
    /// Starts a call. The id comes back with the effects it caused; its outcome
    /// arrives as [`Out::Settled`].
    pub fn call(&mut self, call: Call) -> (u64, Vec<Out>) {
        let op = self.next_op;
        self.next_op += 1;
        match call {
            Call::Health => self.request(Cont::Health(op), "/global/health".into(), Method::Get, None, false, false, None, REQUEST_TIMEOUT_MS),
            Call::Providers => self.policy(After::Providers(op)),
            Call::ListAuthMethods => self.policy(After::ListAuth(op)),
            Call::Authorize { method, inputs } => {
                if !oauth_allowed(&self.provider) {
                    self.fail_op(op, error("opencode_auth_method_forbidden", false))
                } else {
                    self.policy(After::RequireOauth { op, method, then: OauthThen::Authorize { op, method, inputs } })
                }
            }
            Call::Callback { method, code } => {
                if !oauth_allowed(&self.provider) {
                    self.fail_op(op, error("opencode_auth_method_forbidden", false))
                } else {
                    self.policy(After::RequireOauth { op, method, then: OauthThen::Callback { op, method, code } })
                }
            }
            Call::SetApiKey(key) => self.policy(After::ApiKey { op, key }),
            Call::Create { title } => {
                if self.active.is_some() {
                    self.fail_op(op, error("opencode_prompt_active", false))
                } else {
                    self.policy(After::Create { op, title })
                }
            }
            Call::Read(requested) => {
                if !id(&requested) || !requested.starts_with("ses") || self.active.is_some() {
                    self.fail_op(op, error("opencode_session_mismatch", false))
                } else {
                    let path = format!("/session/{requested}");
                    self.request(Cont::Read { op, requested }, path, Method::Get, None, false, false, None, REQUEST_TIMEOUT_MS)
                }
            }
            Call::Messages(requested) => {
                if self.session_id.as_deref() != Some(requested.as_str()) {
                    self.fail_op(op, error("opencode_session_mismatch", false))
                } else {
                    let path = format!("/session/{requested}/message");
                    self.request(Cont::Messages { op, requested }, path, Method::Get, None, false, false, None, REQUEST_TIMEOUT_MS)
                }
            }
            Call::Prompt(request) => self.prompt(op, request),
            Call::Cancel => self.cancel_start(Waiter::Cancel(op)),
            Call::Close => self.cancel_start(Waiter::Close(op)),
        }
        (op, self.finish())
    }

    fn prompt(&mut self, op: u64, request: PromptRequest) {
        if self.uncertain {
            return self.fail_op(op, error("opencode_prompt_outcome_unknown", true));
        }
        if self.active.is_some() {
            return self.fail_op(op, error("opencode_prompt_active", false));
        }
        if self.session_id.as_deref() != Some(request.session_id.as_str()) || self.session_id.is_none() {
            return self.fail_op(op, error("opencode_session_mismatch", false));
        }
        if request.text.trim_matches(is_js_space).is_empty()
            || request.text.encode_utf16().count() > 1_048_576
            || request.model_id.as_ref().is_some_and(|m| !text(m, 256))
            || request.agent.as_ref().is_some_and(|a| !text(a, 128))
            || request.variant.as_ref().is_some_and(|v| !text(v, 128))
        {
            return self.fail_op(op, error("opencode_request_invalid", false));
        }
        self.policy(After::Prompt { op, request });
    }

    /// Moves the turn's own callbacks and state to the front of the line for tests.
    fn is_current(&self, id: u64) -> bool {
        self.active.as_ref().is_some_and(|t| t.id == id && t.generation == self.generation && !self.closed && !t.aborted)
    }
    fn turn(&mut self, id: u64) -> Option<&mut Turn> {
        self.active.as_mut().filter(|t| t.id == id)
    }

    fn start_turn(&mut self, op: u64, request: PromptRequest) {
        let id = self.next_turn;
        self.next_turn += 1;
        self.usage.forget();
        let message_id = self.message_ids.pop_front().unwrap_or_else(|| {
            let mut bytes: [u8; 16] = rand::random();
            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;
            format!("msg_{}", bytes.iter().map(|b| format!("{b:02x}")).collect::<String>())
        });
        self.generation += 1;
        self.active = Some(Turn {
            id,
            op,
            session_id: self.session_id.clone().unwrap_or_default(),
            message_id,
            model_id: request.model_id.clone(),
            generation: self.generation,
            aborted: false,
            attempted: false,
            accepted: false,
            settled: false,
            assistants: Vec::new(),
            parts: Vec::new(),
            interactions: HashMap::new(),
            seen: HashSet::new(),
            seen_order: VecDeque::new(),
            phase: Phase::Connecting,
            connected: None,
            completion: None,
            stream_req: None,
            parser: None,
            reading_done: false,
            request,
        });
        self.outs.push(Out::SetTimer { id, ms: CONNECT_TIMEOUT_MS });
        self.request(Cont::EventStream(id), "/event".into(), Method::Get, None, true, false, Some(id), REQUEST_TIMEOUT_MS);
    }

    // -------------------------------------------------------- turn plumbing
    fn fail(&mut self, id: u64, failure: HttpError) {
        let Some(turn) = self.turn(id) else { return };
        if turn.settled {
            return;
        }
        turn.settled = true;
        if failure.may_have_executed {
            self.uncertain = true;
        }
        self.set_completion(id, Err(failure));
    }

    fn set_completion(&mut self, id: u64, result: Result<Value, HttpError>) {
        let Some(turn) = self.turn(id) else { return };
        turn.completion = Some(result.clone());
        if turn.phase == Phase::Waiting {
            self.finish_prompt(id, result);
        }
    }

    /// The `finally` of `prompt`.
    fn finish_prompt(&mut self, id: u64, result: Result<Value, HttpError>) {
        let Some(op) = self.turn(id).map(|t| t.op) else { return };
        self.outs.push(Out::ClearTimer(id));
        self.abort_turn(id);
        self.active = None;
        self.generation += 1;
        self.settle(op, result);
    }

    /// `turn.controller.abort()`: the turn's requests fail, its feed closes.
    fn abort_turn(&mut self, id: u64) {
        let Some(turn) = self.turn(id) else { return };
        turn.aborted = true;
        let stream = turn.stream_req.take();
        turn.parser = None;
        turn.reading_done = true;
        if let Some(req) = stream {
            self.outs.push(Out::AbortHttp(req));
        }
        let mine: Vec<u64> = self.pending.iter().filter(|(_, p)| p.turn == Some(id)).map(|(r, _)| *r).collect();
        let mut mine = mine;
        mine.sort_unstable();
        for req in mine {
            self.outs.push(Out::AbortHttp(req));
            self.micro.push_back((req, Reply::Failed));
        }
    }

    fn connect_failed(&mut self, id: u64, failure: HttpError) {
        let Some(turn) = self.turn(id) else { return };
        let first = turn.connected.is_none();
        if first {
            turn.connected = Some(Err(failure.clone()));
        }
        self.fail(id, failure);
        let Some(turn) = self.turn(id) else { return };
        if first && turn.phase == Phase::Connecting {
            if let Some(completion) = turn.completion.clone() {
                self.finish_prompt(id, completion);
            }
        }
    }

    /// The feed ended or broke before the turn settled.
    fn reading_failed(&mut self, id: u64) {
        let Some(turn) = self.turn(id) else { return };
        let stream = turn.stream_req.take();
        turn.parser = None;
        turn.reading_done = true;
        if let Some(req) = stream {
            self.outs.push(Out::AbortHttp(req));
        }
        let Some(turn) = self.turn(id) else { return };
        if turn.settled {
            return;
        }
        let failure = error("opencode_event_stream_disconnected", turn.attempted);
        self.connect_failed(id, failure);
    }

    pub fn timer(&mut self, id: u64) -> Vec<Out> {
        if self.turn(id).is_some() {
            let failure = error("opencode_event_connect_timeout", false);
            self.connect_failed(id, failure);
            self.abort_turn(id);
        }
        self.finish()
    }

    fn event_stream_head(&mut self, id: u64, req: u64, checked: Result<(), HttpError>, reply: Reply) {
        if self.turn(id).is_none() {
            return;
        }
        let ok = checked.is_ok() && matches!(reply, Reply::Stream { has_body: true, event_stream: true, .. });
        if !ok {
            if checked.is_ok() {
                self.outs.push(Out::AbortHttp(req));
            }
            return self.reading_failed(id);
        }
        let turn = self.turn(id).unwrap();
        turn.stream_req = Some(req);
        turn.parser = Some(Parser::new(EVENT_CHARACTER_LIMIT));
    }

    pub fn stream_chunk(&mut self, req: u64, bytes: &[u8]) -> Vec<Out> {
        if let Some(id) = self.stream_turn(req) {
            let parsed = self.turn(id).and_then(|t| t.parser.as_mut()).map(|p| p.push(bytes));
            self.items(id, parsed);
        }
        self.finish()
    }
    pub fn stream_end(&mut self, req: u64) -> Vec<Out> {
        if let Some(id) = self.stream_turn(req) {
            let parsed = self.turn(id).and_then(|t| t.parser.as_mut()).map(|p| p.finish(true));
            // The feed ended: the rest of the pending items are read first.
            let ok = parsed.as_ref().is_some_and(|r| r.is_ok());
            self.items(id, parsed);
            if self.turn(id).is_some_and(|t| t.stream_req == Some(req)) && ok {
                self.reading_failed(id);
            }
        }
        self.finish()
    }
    pub fn stream_error(&mut self, req: u64) -> Vec<Out> {
        if let Some(id) = self.stream_turn(req) {
            self.reading_failed(id);
        }
        self.finish()
    }
    fn stream_turn(&mut self, req: u64) -> Option<u64> {
        self.active.as_ref().filter(|t| t.stream_req == Some(req) && t.parser.is_some()).map(|t| t.id)
    }

    fn items(&mut self, id: u64, parsed: Option<Result<Vec<Item>, super::sse::ParseError>>) {
        match parsed {
            None => {}
            Some(Err(_)) => self.reading_failed(id),
            Some(Ok(items)) => {
                for item in items {
                    // `throwIfSseStreamAborted`: the turn is over.
                    if self.turn(id).is_none_or(|t| t.aborted || t.parser.is_none()) {
                        return;
                    }
                    let Item::Event { data } = item else { continue };
                    if self.event(id, &data).is_err() {
                        return self.reading_failed(id);
                    }
                }
            }
        }
    }

    /// One feed event: parse, redact, and receive. `Err` is what Node throws.
    fn event(&mut self, id: u64, data: &str) -> Result<(), ()> {
        let value: Value = serde_json::from_str(data).map_err(|_| ())?;
        let event = value.as_object().ok_or(())?;
        let properties = event.get("properties").and_then(Value::as_object).ok_or(())?;
        let kind = text_value(event.get("type"), 128).ok_or(())?;
        if event.get("id").is_some() && text_value(event.get("id"), 256).is_none() {
            return Err(());
        }
        let mut shown = Map::new();
        if let Some(Value::String(event_id)) = event.get("id") {
            shown.insert("id".into(), Value::String(event_id.clone()));
        }
        shown.insert("type".into(), Value::String(kind.to_owned()));
        shown.insert("properties".into(), Value::Object(properties.clone()));
        let shown = self.safe(&Value::Object(shown));
        let mut first_connection = false;
        if is_str(shown.get("type"), "server.connected") {
            self.outs.push(Out::ClearTimer(id));
            if let Some(turn) = self.turn(id) {
                if turn.connected.is_none() {
                    turn.connected = Some(Ok(()));
                    first_connection = true;
                }
            }
        }
        let received = self.receive(id, &shown);
        if received.is_err() {
            self.reading_failed(id);
        }
        if first_connection {
            self.resume_after_connected(id);
        }
        received
    }

    fn resume_after_connected(&mut self, id: u64) {
        let Some(turn) = self.turn(id) else { return };
        if turn.phase != Phase::Connecting {
            return;
        }
        if !self.is_current(id) || self.turn(id).unwrap().settled {
            let turn = self.turn(id).unwrap();
            match turn.completion.clone() {
                Some(completion) => self.finish_prompt(id, completion),
                None => turn.phase = Phase::Waiting,
            }
            return;
        }
        let provider = self.provider.clone();
        let turn = self.turn(id).unwrap();
        turn.attempted = true;
        turn.phase = Phase::Sending;
        let session = turn.session_id.clone();
        let mut body = json!({"messageID": turn.message_id, "parts": [{"type": "text", "text": turn.request.text}]});
        if let Some(model) = &turn.request.model_id {
            body["model"] = json!({"providerID": provider, "modelID": model});
        }
        if let Some(agent) = turn.request.agent.as_ref().filter(|a| !a.is_empty()) {
            body["agent"] = json!(agent);
        }
        if let Some(variant) = turn.request.variant.as_ref().filter(|v| !v.is_empty()) {
            body["variant"] = json!(variant);
        }
        self.pending_abort = Some(session.clone());
        self.request(Cont::PromptAsync(id), format!("/session/{session}/prompt_async"), Method::Post, Some(body), false, false, Some(id), REQUEST_TIMEOUT_MS);
    }

    fn prompt_async_done(&mut self, id: u64, result: Result<(), HttpError>) {
        if self.turn(id).is_none() {
            return;
        }
        match result {
            Err(failure) => {
                let turn = self.turn(id).unwrap();
                if turn.settled {
                    if let Some(completion) = turn.completion.clone() {
                        self.finish_prompt(id, completion);
                    }
                } else {
                    self.fail(id, failure.clone());
                    self.finish_prompt(id, Err(failure));
                }
            }
            Ok(()) => {
                if self.is_current(id) && !self.turn(id).unwrap().settled && !self.external_aborted {
                    let session = self.turn(id).unwrap().session_id.clone();
                    self.outs.push(Out::Accepted(session));
                }
                self.turn(id).unwrap().accepted = true;
                self.maybe_complete(id);
                if let Some(turn) = self.turn(id) {
                    turn.phase = Phase::Waiting;
                    if let Some(completion) = turn.completion.clone() {
                        self.finish_prompt(id, completion);
                    }
                }
            }
        }
    }
}

// ---------------------------------------------------------------- events
impl Client {
    fn maybe_complete(&mut self, id: u64) {
        if !self.is_current(id) {
            return;
        }
        let Some(turn) = self.turn(id) else { return };
        if !turn.accepted || turn.settled || !turn.interactions.is_empty() {
            return;
        }
        let tool_running = turn.parts.iter().any(|(_, part)| {
            part.get("type").and_then(Value::as_str) == Some("tool")
                && ["running", "pending"].contains(&js_string(obj(part.get("state")).and_then(|s| s.get("status"))).as_str())
        });
        let mut chosen: Option<Value> = None;
        for (_, info) in &turn.assistants {
            let finish = text_value(info.get("finish"), 64);
            let completed = obj(info.get("time")).and_then(|t| t.get("completed")).is_some_and(Value::is_number);
            let Some(finish) = finish else { continue };
            if ["tool-calls", "unknown"].contains(&finish) || !completed || tool_running {
                continue;
            }
            chosen = Some(info.clone());
            break;
        }
        let Some(info) = chosen else { return };
        if truthy(info.get("error")) {
            return self.fail(id, HttpError { native: info.get("error").map(|said| self.safe(said)), ..error("opencode_native_error", true) });
        }
        let turn = self.turn(id).unwrap();
        turn.settled = true;
        let result = json!({"sessionId": turn.session_id, "messageId": turn.message_id, "assistantMessageId": js_string(info.get("id")), "finish": info["finish"]});
        self.pending_abort = None;
        self.set_completion(id, Ok(result));
    }

    fn belongs(&self, id: u64, request: &Value) -> bool {
        let Some(turn) = self.active.as_ref().filter(|t| t.id == id) else { return false };
        if !self.is_current(id) || !strict_eq(request.get("sessionID"), Some(&Value::String(turn.session_id.clone()))) || id_value(request.get("id")).is_none() {
            return false;
        }
        match obj(request.get("tool")) {
            None => true,
            Some(tool) => tool.get("messageID").and_then(Value::as_str).is_some_and(|m| find(&turn.assistants, m).is_some()),
        }
    }

    fn receive(&mut self, id: u64, event: &Value) -> Result<(), ()> {
        if !self.is_current(id) || self.turn(id).is_none_or(|t| t.settled) {
            return Ok(());
        }
        if let Some(event_id) = event.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
            let turn = self.turn(id).unwrap();
            if turn.seen.contains(event_id) {
                return Ok(());
            }
            turn.seen.insert(event_id.to_owned());
            turn.seen_order.push_back(event_id.to_owned());
            if turn.seen.len() > 2048 {
                if let Some(oldest) = turn.seen_order.pop_front() {
                    turn.seen.remove(&oldest);
                }
            }
        }
        let p = event.get("properties").cloned().unwrap_or(Value::Null);
        let session = self.turn(id).unwrap().session_id.clone();
        if !strict_eq(p.get("sessionID"), Some(&Value::String(session.clone()))) {
            return Ok(());
        }
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        let sid = Value::String(session.clone());
        match kind {
            "message.updated" => {
                let Some(info) = obj(p.get("info")) else { return Ok(()) };
                let turn = self.turn(id).unwrap();
                let message = Value::String(turn.message_id.clone());
                if !strict_eq(info.get("sessionID"), Some(&sid)) || !is_str(info.get("role"), "assistant") || !strict_eq(info.get("parentID"), Some(&message)) || id_value(info.get("id")).is_none() {
                    return Ok(());
                }
                if !is_str(info.get("providerID"), &self.provider) {
                    self.fail(id, error("opencode_provider_mismatch", true));
                    return Ok(());
                }
                let turn = self.turn(id).unwrap();
                if let Some(model) = &turn.model_id {
                    if !is_str(info.get("modelID"), model) {
                        self.fail(id, error("opencode_model_mismatch", true));
                        return Ok(());
                    }
                }
                let turn = self.turn(id).unwrap();
                put(&mut turn.assistants, info["id"].as_str().unwrap().to_owned(), Value::Object(info.clone()));
                self.usage.note(info);
            }
            "message.part.updated" => {
                let Some(part) = obj(p.get("part")) else { return Ok(()) };
                let turn = self.turn(id).unwrap();
                let Some(part_id) = id_value(part.get("id")) else { return Ok(()) };
                if !strict_eq(part.get("sessionID"), Some(&sid)) || find(&turn.assistants, &js_string(part.get("messageID"))).is_none() {
                    return Ok(());
                }
                let known = find(&turn.parts, part_id).is_some();
                if turn.parts.len() >= 1024 && !known {
                    return Err(());
                }
                let mut shown = None;
                if is_str(part.get("type"), "text") {
                    if let Some(now) = part.get("text").and_then(Value::as_str) {
                        let before = find(&turn.parts, part_id).and_then(|p| p.get("text")).and_then(Value::as_str).unwrap_or("");
                        let (now16, before16) = (utf16(now), utf16(before));
                        if !now16.starts_with(&before16) {
                            return Err(());
                        }
                        if now16.len() > before16.len() {
                            shown = Some(String::from_utf16_lossy(&now16[before16.len()..]));
                        }
                    }
                }
                put(&mut turn.parts, part_id.to_owned(), Value::Object(part.clone()));
                if let Some(delta) = shown {
                    let delta = self.safe_text(&delta);
                    self.outs.push(Out::Text(delta));
                }
                if is_str(part.get("type"), "tool") {
                    let shown = self.safe(&Value::Object(part.clone()));
                    self.outs.push(Out::Tool(shown));
                }
            }
            "message.part.delta" if is_str(p.get("field"), "text") && p.get("delta").is_some_and(Value::is_string) => {
                let turn = self.turn(id).unwrap();
                if find(&turn.assistants, &js_string(p.get("messageID"))).is_some() {
                    let key = js_string(p.get("partID"));
                    if let Some((_, part)) = turn.parts.iter_mut().find(|(k, _)| *k == key) {
                        if is_str(part.get("type"), "text") && strict_eq(part.get("messageID"), p.get("messageID")) {
                            let delta = p["delta"].as_str().unwrap().to_owned();
                            let joined = format!("{}{}", js_string(part.get("text")), delta);
                            part["text"] = Value::String(joined);
                            let delta = self.safe_text(&delta);
                            self.outs.push(Out::Text(delta));
                        }
                    }
                }
            }
            "permission.asked" => self.interact(id, Kind::Permission, p.clone()),
            "question.asked" => self.interact(id, Kind::Question, p.clone()),
            "permission.replied" | "question.replied" | "question.rejected" => {
                let key = js_string(p.get("requestID"));
                self.turn(id).unwrap().interactions.remove(&key);
            }
            "session.error" => {
                let attempted = self.turn(id).unwrap().attempted;
                self.fail(id, HttpError { native: p.get("error").map(|said| self.safe(said)), ..error("opencode_native_error", attempted) });
            }
            _ => {}
        }
        self.maybe_complete(id);
        Ok(())
    }
}

// ---------------------------------------------------------------- interactions
impl Client {
    fn interact(&mut self, id: u64, kind: Kind, request: Value) {
        if !self.belongs(id, &request) {
            return;
        }
        let request_id = js_string(request.get("id"));
        let token = self.next_token;
        let Some(turn) = self.turn(id) else { return };
        if turn.interactions.contains_key(&request_id) {
            return;
        }
        turn.interactions.insert(request_id.clone(), token);
        self.next_token += 1;
        self.still_pending(Interaction { turn: id, kind, request_id, token, request, stage: Stage::Check1 });
    }

    /// `stillPending()`: ask OpenCode whether the request is still open.
    fn still_pending(&mut self, it: Interaction) {
        let live = self.is_current(it.turn) && self.turn(it.turn).is_some_and(|t| t.interactions.get(&it.request_id) == Some(&it.token));
        if !live {
            return self.interaction_end(&it);
        }
        let path = if it.kind == Kind::Permission { "/permission" } else { "/question" };
        let turn = it.turn;
        self.request(Cont::Interact(Box::new(it)), path.into(), Method::Get, None, false, false, Some(turn), REQUEST_TIMEOUT_MS);
    }

    fn interaction_end(&mut self, it: &Interaction) {
        if let Some(turn) = self.turn(it.turn) {
            if turn.interactions.get(&it.request_id) == Some(&it.token) {
                turn.interactions.remove(&it.request_id);
            }
        }
        self.maybe_complete(it.turn);
    }

    fn interaction_failed(&mut self, it: &Interaction) {
        if self.is_current(it.turn) {
            let attempted = self.turn(it.turn).map(|t| t.attempted).unwrap_or(false);
            self.fail(it.turn, error("opencode_interaction_failed", attempted));
        }
        self.interaction_end(it);
    }

    fn interaction_reply(&mut self, mut it: Interaction, result: Result<Option<Value>, HttpError>) {
        let stage = it.stage.clone();
        let result = match result {
            Ok(value) => value,
            Err(_) => return self.interaction_failed(&it),
        };
        match stage {
            Stage::Check1 | Stage::Check2 { .. } => {
                let pending = match &result {
                    Some(Value::Array(list)) => list.iter().any(|row| {
                        strict_eq(row.get("id"), Some(&Value::String(it.request_id.clone()))) && row.is_object() && self.belongs(it.turn, row) && row.to_string() == it.request.to_string()
                    }),
                    _ => false,
                };
                if !pending {
                    return self.interaction_end(&it);
                }
                if let Stage::Check2 { permission_reply, answers } = stage {
                    it.stage = Stage::Post;
                    let (path, body) = match it.kind {
                        Kind::Permission => (format!("/permission/{}/reply", it.request_id), Some(json!({"reply": permission_reply.unwrap_or_else(|| "reject".into())}))),
                        Kind::Question => match answers {
                            Some(answers) => (format!("/question/{}/reply", it.request_id), Some(json!({"answers": answers}))),
                            None => (format!("/question/{}/reject", it.request_id), None),
                        },
                    };
                    let turn = it.turn;
                    return self.request(Cont::Interact(Box::new(it)), path, Method::Post, body, false, false, Some(turn), REQUEST_TIMEOUT_MS);
                }
                // First check passed: show the request to the owner.
                let valid = match it.kind {
                    Kind::Permission => {
                        text_value(it.request.get("permission"), 256).is_some()
                            && it.request.get("patterns").and_then(Value::as_array).is_some_and(|p| p.len() <= 128)
                            && it.request.get("always").is_some_and(Value::is_array)
                    }
                    Kind::Question => it.request.get("questions").and_then(Value::as_array).is_some_and(|q| (1..=16).contains(&q.len())),
                };
                if !valid {
                    return self.interaction_failed(&it);
                }
                let shown = self.safe(&it.request);
                let ticket = self.next_ticket;
                self.next_ticket += 1;
                self.outs.push(match it.kind {
                    Kind::Permission => Out::Permission { ticket, request: shown },
                    Kind::Question => Out::Question { ticket, request: shown },
                });
                self.tickets.insert(ticket, it);
            }
            Stage::Post => self.interaction_end(&it),
        }
    }

    /// The owner's answer to [`Out::Permission`]: `None` is a refusal, a callback
    /// that threw or an answer Node does not know, all of which reject.
    pub fn permission_answer(&mut self, ticket: u64, reply: Option<String>) -> Vec<Out> {
        if let Some(mut it) = self.tickets.remove(&ticket) {
            let reply = reply.filter(|r| ["once", "always", "reject"].contains(&r.as_str())).unwrap_or_else(|| "reject".into());
            it.stage = Stage::Check2 { permission_reply: Some(reply), answers: None };
            self.still_pending(it);
        }
        self.finish()
    }

    /// The owner's answer to [`Out::Question`]: `None` is a dismissed question.
    pub fn question_answer(&mut self, ticket: u64, answers: Option<Vec<Vec<String>>>) -> Vec<Out> {
        if let Some(mut it) = self.tickets.remove(&ticket) {
            let questions = it.request.get("questions").and_then(Value::as_array).cloned().unwrap_or_default();
            let valid = answers.as_ref().is_some_and(|answers| {
                answers.len() == questions.len()
                    && answers.iter().enumerate().all(|(index, answer)| {
                        let question = obj(questions.get(index));
                        let options = question.and_then(|q| q.get("options")).and_then(Value::as_array).cloned().unwrap_or_default();
                        let multiple = question.and_then(|q| q.get("multiple")) == Some(&Value::Bool(true));
                        let custom = question.and_then(|q| q.get("custom")) != Some(&Value::Bool(false));
                        answer.len() <= 128
                            && (multiple || answer.len() <= 1)
                            && answer.iter().all(|value| text(value, 4096) && (custom || options.iter().any(|o| is_str(o.get("label"), value))))
                    })
            });
            it.stage = Stage::Check2 { permission_reply: None, answers: if valid { answers } else { None } };
            self.still_pending(it);
        }
        self.finish()
    }
}

// ---------------------------------------------------------------- cancel and close
impl Client {
    fn cancel_start(&mut self, waiter: Waiter) {
        let target = self.active.as_ref().map(|t| t.session_id.clone()).or_else(|| self.pending_abort.clone());
        let Some(target) = target else {
            return self.complete_waiter(waiter, Ok(()));
        };
        match &mut self.cancellation {
            Some(Cancellation::Running(waiters)) => waiters.push(waiter),
            Some(Cancellation::Done(result)) => {
                let result = result.clone();
                self.complete_waiter(waiter, result)
            }
            None => {
                self.cancel_turn = self.active.as_ref().map(|t| t.id);
                self.generation += 1;
                self.uncertain = true;
                self.cancellation = Some(Cancellation::Running(vec![waiter]));
                self.request(Cont::Abort, format!("/session/{target}/abort"), Method::Post, None, false, true, None, REQUEST_TIMEOUT_MS);
            }
        }
    }

    fn cancel_done(&mut self, result: Result<Option<Value>, HttpError>) {
        let result: Result<(), HttpError> = match result {
            Ok(Some(Value::Bool(true))) => {
                self.pending_abort = None;
                Ok(())
            }
            Ok(_) => Err(error("opencode_cancel_unconfirmed", true)),
            Err(e) => Err(e),
        };
        // The turn's rejection travels a longer promise chain than the waiters' resolution in
        // Node, so the cancel and close callers settle first.
        let mark = self.outs.len();
        if let Some(turn) = self.cancel_turn.take() {
            let attempted = self.turn(turn).map(|t| t.attempted).unwrap_or(false);
            self.fail(turn, error("opencode_cancelled", attempted));
            self.abort_turn(turn);
        }
        let held: Vec<Out> = self.outs.drain(mark..).collect();
        let waiters = match self.cancellation.replace(Cancellation::Done(result.clone())) {
            Some(Cancellation::Running(waiters)) => waiters,
            _ => Vec::new(),
        };
        for waiter in waiters {
            self.complete_waiter(waiter, result.clone());
        }
        self.outs.extend(held);
    }

    fn complete_waiter(&mut self, waiter: Waiter, result: Result<(), HttpError>) {
        match waiter {
            Waiter::Cancel(op) => self.settle(op, result.map(|_| Value::Null)),
            Waiter::Close(op) => {
                self.closed = true;
                self.abort_lifetime();
                self.settle(op, result.map(|_| Value::Null));
            }
            Waiter::External => self.abort_lifetime(),
        }
    }

    /// `lifetime.abort()`: every request not made for cleanup fails, the feed breaks.
    fn abort_lifetime(&mut self) {
        let mut mine: Vec<u64> = self.pending.iter().filter(|(_, p)| p.lifetime).map(|(r, _)| *r).collect();
        mine.sort_unstable();
        for req in mine {
            self.outs.push(Out::AbortHttp(req));
            self.micro.push_back((req, Reply::Failed));
        }
        if let Some(id) = self.active.as_ref().filter(|t| t.stream_req.is_some()).map(|t| t.id) {
            self.reading_failed(id);
        }
    }

    /// The signal Node was given aborted (a stop): cancel, then close the lifetime.
    pub fn abort(&mut self) -> Vec<Out> {
        self.external_aborted = true;
        self.cancel_start(Waiter::External);
        self.finish()
    }
}
