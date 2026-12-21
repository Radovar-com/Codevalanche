//! Claude Code stream-json adapter. The caller owns admission and credentials.
//! No account files, stores, routes or desktop state are read by this library.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{cell::RefCell, collections::{BTreeMap,BTreeSet}, sync::Arc};
use std::time::{SystemTime, UNIX_EPOCH};

mod launch;
pub use launch::*;
mod runtime;
pub use runtime::*;
mod activities;
mod answer;
use answer::Answer;
use codevalanche_agent_process::redaction;
mod failure;
mod evidence_fit;
mod page_ids;
mod background;
mod transport;
pub use transport::is_permanent_transport_status;
mod steer;
mod replay;
pub use replay::{replay, replay_with_clock};
pub mod usage_rows;

/// Format name of the run-telemetry artifact. Readers compare against this one value.
pub const RUN_TELEMETRY_FORMAT: &str = "codevalanche.claude_cli.run_telemetry.v1";
pub use steer::{
    steer_delivered_envelope, steer_picked_up_envelope, user_message_line, StreamAction, StreamFlow,
    NATIVE_REPLAY_ACK_WAIT_MS,
};

#[derive(Clone, Debug)]
pub struct TurnResultState {
    pub pending_background_task_count: usize,
    pub queued_turn_count: u64,
    pub origin_kind: Option<String>,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TurnVerdict {
    Continue,
    Finish,
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

const CONTROL_REDACTION: &str = "[codevalanche-control-plane-redacted]";
const SESSION_REDACTION: &str = "[codevalanche-provider-session-redacted]";
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}
fn number(value: &Value) -> Value {
    if value.is_number() {
        value.clone()
    } else {
        Value::Null
    }
}
fn token(value: &Value) -> Value {
    match value.as_f64() {
        Some(v) if v.is_finite() && v >= 0.0 => {
            json!(v.round())
        }
        _ => Value::Null,
    }
}
fn positive(value: &Value) -> Option<u64> {
    safe_integer(value).filter(|v| *v > 0)
}
fn safe_integer(value: &Value) -> Option<u64> {
    value
        .as_f64()
        .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 9_007_199_254_740_991.0 && v.fract() == 0.0)
        .map(|v| v as u64)
}
fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}
fn redact_sessions(value: &str, known: &BTreeSet<String>) -> String {
    redact_sessions_shown(value, known, &BTreeSet::new())
}
/// `pages` holds page ids the host confirmed in this run (lowercase). They stay
/// readable where a bare UUID would be masked; a known session always wins,
/// whatever its letter case or position.
fn redact_sessions_shown(value: &str, known: &BTreeSet<String>, pages: &BTreeSet<String>) -> String {
    static UUID: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(||
        regex::Regex::new(r"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap());
    let re = &*UUID;
    let mut out = String::new();
    let mut cursor = 0;
    for m in re.find_iter(value) {
        let before = value[..m.start()].chars().next_back();
        let after = value[m.end()..].chars().next();
        let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
        let left = before.is_none_or(|c| !word(c) && !"./\\-".contains(c));
        let right = after.is_none_or(|c| !word(c) && !"/\\-".contains(c))
            && !(after == Some('.') && value[m.end() + 1..].chars().next().is_some_and(word));
        let key = m.as_str().to_ascii_lowercase();
        let session = known.contains(&key);
        if session || (left && right && !pages.contains(&key)) {
            out.push_str(&value[cursor..m.start()]);
            out.push_str(SESSION_REDACTION);
            cursor = m.end();
        }
    }
    out.push_str(&value[cursor..]);
    for session in known {
        out = out
            .replace(session, SESSION_REDACTION)
            .replace(&session.to_uppercase(), SESSION_REDACTION);
    }
    out
}
fn redact_structure(value: &Value, control: bool) -> Value {
    redact_fields(value, control, redaction::provider)
}
fn diagnostic_structure(value: &Value) -> Value {
    redact_fields(value, false, redaction::diagnostic)
}
fn redact_fields(value: &Value, control: bool, clean_text: fn(&str) -> String) -> Value {
    let nested = |v: &Value| redact_fields(v, control, clean_text);
    match value {
        Value::Array(items) => Value::Array(items.iter().map(nested).collect()),
        Value::Object(fields) => {
            let mut out = serde_json::Map::new();
            for (key, value) in fields {
                let field = if control
                    && matches!(
                        key.as_str(),
                        "session_id" | "sessionId" | "cwd" | "claude_code_version"
                    )
                {
                    json!(CONTROL_REDACTION)
                } else if value.is_string() && redaction::is_secret_key(key) {
                    json!("[REDACTED]")
                } else {
                    nested(value)
                };
                out.insert(key.clone(), field);
            }
            Value::Object(out)
        }
        Value::String(s) => Value::String(clean_text(s)),
        _ => value.clone(),
    }
}

/// Handles concatenated objects and arbitrary surrounding noise exactly as the TS reader.
pub fn parse_json_objects(line: &str) -> Vec<Value> {
    if let Ok(v) = serde_json::from_str::<Value>(line) {
        if v.is_object() {
            return vec![v];
        }
    }
    let (mut depth, mut start, mut quoted, mut escaped) = (0usize, 0usize, false, false);
    let mut out = Vec::new();
    for (i, c) in line.char_indices() {
        if quoted {
            if escaped {
                escaped = false
            } else if c == '\\' {
                escaped = true
            } else if c == '"' {
                quoted = false
            }
            continue;
        }
        if c == '"' && depth > 0 {
            quoted = true
        } else if c == '{' {
            if depth == 0 {
                start = i
            }
            depth += 1
        } else if c == '}' && depth > 0 {
            depth -= 1;
            if depth == 0 {
                if let Ok(v) = serde_json::from_str::<Value>(&line[start..i + 1]) {
                    if v.is_object() {
                        out.push(v)
                    }
                }
            }
        }
    }
    out
}

/// Pure stream projection. Events retain native frame order; callers drain them after each chunk.
pub struct Collector {
    page_ids: page_ids::PageIds,
    private_known: Arc<[String]>,
    private_deltas: RefCell<BTreeMap<String,codevalanche_agent_process::known_text::KnownTextStream>>,
    options: Value,
    pub events: Vec<Value>,
    buffer: String,
    answer: Answer,
    message_id: String,
    session: Option<String>,
    session_conflict: bool,
    version: Option<String>,
    version_conflict: bool,
    model: Option<String>,
    model_failure: Option<String>,
    failure: Option<String>,
    /// F3/F4 `failureInCliWords`: the failure text is the CLI's own report.
    failure_in_cli_words: bool,
    continuation: Option<String>,
    identity_failure: Value,
    bound: bool,
    terminal: bool,
    success: bool,
    malformed: bool,
    turns: u64,
    usage: Value,
    rate: Value,
    /// Subscription usage rows observed since the run owner last took them.
    usage_rows: Vec<Value>,
    /// The latest `rate_limit_event` row, filed again with the turn's tokens.
    last_rate_row: Value,
    retained: Option<u64>,
    window: Option<u64>,
    request: Value,
    request_context: Option<u64>,
    request_count: u64,
    compacted: bool,
    held: Option<(String, String)>,
    delta_window: bool,
    delta_deadline_ms: Option<u64>,
    emitted_done: bool,
    known: BTreeSet<String>,
    first_byte: Option<u64>,
    first_token: Option<u64>,
    clock: fn() -> u64,
    plan: Value,
    last_plan: Value,
    /// Plan in chat 1.2: the incremental task list (`TaskCreate`/`TaskUpdate`).
    task_plan: activities::TaskPlan,
    active_tool: Option<String>,
    children: serde_json::Map<String, Value>,
    child_sessions: serde_json::Map<String, Value>,
    background_children: BTreeSet<String>,
    settled_children: serde_json::Map<String, Value>,
    question_requests: Vec<Value>,
    question: Value,
    stderr_tail: redaction::DiagnosticTail,
    /// W4-F1 / F-7: the retry frames a local-engine caller judges from the
    /// endpoint (`onTransportRetryFrame`), drained by the actor.
    transport_frames: Vec<Value>,
    /// Sabotage probe 2 (27 Nov 2026): when (on `clock`) the current run of
    /// connection-loss retries began; any model output since clears it.
    connection_lost_since_ms: Option<u64>,
    native_background: serde_json::Map<String, Value>,
    inherited_background: serde_json::Map<String, Value>,
    task_descriptions: serde_json::Map<String, Value>,
    task_types: serde_json::Map<String, Value>,
    foreground_watch: Value,
    background_hold_pending: bool,
    background_release: Value,
    turn_result_policy: Option<Box<dyn FnMut(&TurnResultState) -> TurnVerdict>>,
    restricted_tool_failure: Option<String>,
    steer: steer::CollectorSteer,
}
/// A running command's row shows its last lines and the whole output arrives
/// with the tool result, so a journaled sample keeps only what a row can show.
const COMMAND_TAIL_LINES: usize = 10;
const COMMAND_TAIL_LINE_CHARS: usize = 300;
fn command_tail(text: &str) -> String {
    let (body, end) = match text.strip_suffix('\n') {
        Some(body) => (body, "\n"),
        None => (text, ""),
    };
    let lines: Vec<&str> = body.split('\n').collect();
    let kept = lines[lines.len().saturating_sub(COMMAND_TAIL_LINES)..]
        .iter()
        .map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            // A carriage return redraws its line (a progress bar): keep the last drawing.
            let line = line.rsplit('\r').next().unwrap_or(line);
            line.chars().take(COMMAND_TAIL_LINE_CHARS).collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n");
    kept + end
}

impl Collector {
    pub fn new(options: Value) -> Self {
        Self::with_clock(options, epoch_ms)
    }
    pub fn with_clock(options: Value, clock: fn() -> u64) -> Self {
        let bound = options.get("expectedIdentity").is_none();
        let mut known = BTreeSet::new();
        if let Some(a) = options["sensitiveSessionIds"].as_array() {
            for v in a {
                if !text(v).is_empty() {
                    known.insert(text(v).to_lowercase());
                }
            }
        }
        let private_known:Arc<[String]>=options["knownSecrets"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>().into();
        Self {
            page_ids: page_ids::PageIds::default(),
            private_known,
            private_deltas: RefCell::new(BTreeMap::new()),
            options,
            events: vec![],
            buffer: String::new(),
            answer: Answer::default(),
            message_id: "claude-message".into(),
            session: None,
            session_conflict: false,
            version: None,
            version_conflict: false,
            model: None,
            model_failure: None,
            failure: None,
            failure_in_cli_words: false,
            continuation: None,
            identity_failure: Value::Null,
            bound,
            terminal: false,
            success: false,
            malformed: false,
            turns: 0,
            usage: Value::Null,
            rate: Value::Null,
            usage_rows: vec![],
            last_rate_row: Value::Null,
            retained: None,
            window: None,
            request: Value::Null,
            request_context: None,
            request_count: 0,
            compacted: false,
            held: None,
            delta_window: false,
            delta_deadline_ms: None,
            emitted_done: false,
            known,
            first_byte: None,
            first_token: None,
            clock,
            plan: json!({"steps":[],"currentStepId":Value::Null,"activity":Value::Null}),
            last_plan: Value::Null,
            task_plan: Default::default(),
            active_tool: None,
            children: serde_json::Map::new(),
            child_sessions: serde_json::Map::new(),
            background_children: BTreeSet::new(),
            settled_children: serde_json::Map::new(),
            question_requests: Vec::new(),
            question: Value::Null,
            stderr_tail: redaction::DiagnosticTail::default(),
            transport_frames: Vec::new(),
            connection_lost_since_ms: None,
            native_background: serde_json::Map::new(),
            inherited_background: serde_json::Map::new(),
            task_descriptions: serde_json::Map::new(),
            task_types: serde_json::Map::new(),
            foreground_watch: Value::Null,
            background_hold_pending: false,
            background_release: Value::Null,
            turn_result_policy: None,
            restricted_tool_failure: None,
            steer: steer::CollectorSteer::default(),
        }
    }
    fn fail_identity(&mut self, code: &str, message: String) -> bool {
        if self.identity_failure.is_null() {
            self.identity_failure = json!({"code":code,"message":message});
        }
        false
    }
    fn verify(&mut self, e: &Value) -> bool {
        if self.options.get("expectedIdentity").is_none() {
            return true;
        }
        if !self.identity_failure.is_null() {
            return false;
        }
        let expected = &self.options["expectedIdentity"];
        let session = text(&expected["sessionId"]).to_owned();
        let model = text(&expected["modelId"]).to_owned();
        let ty = text(&e["type"]);
        let init = ty == "system" && e["subtype"] == "init";
        let session_bad = || e["session_id"] != session;
        // Before init only model output must wait for the binding. Any other
        // named frame is control-plane (system frames, rate limits, and frames
        // newer CLIs add, such as `command_lifecycle` in Nov 2026); its session
        // is still checked whenever it names one.
        let control_plane = ty == "system" && !init
            || ty == "rate_limit_event" && e["rate_limit_info"].is_object()
            || !ty.is_empty() && !matches!(ty, "system" | "rate_limit_event" | "assistant" | "user" | "result" | "stream_event");
        if !self.bound && control_plane {
            if ty != "rate_limit_event" && e.get("session_id").is_none() {
                return true;
            }
            if session_bad() {
                return self.fail_identity("claude_cli_session_id_mismatch","Claude returned a session that did not match the server-owned continuity record.".into());
            }
            return true;
        }
        if !self.bound && !init {
            let mut frame = if ty.is_empty() {
                "unknown".into()
            } else {
                ty.to_owned()
            };
            if !text(&e["subtype"]).is_empty() {
                frame.push('/');
                frame.push_str(text(&e["subtype"]))
            }
            return self.fail_identity(
                "claude_cli_stream_identity_required",
                format!(
                    "Claude emitted a {frame} frame before binding its native model and session."
                ),
            );
        }
        if init || ty == "assistant" {
            let actual = if init {
                text(&e["model"])
            } else {
                text(&e["message"]["model"])
            };
            if !init && actual == "<synthetic>" && !session_bad() {
                return false;
            }
            if !model_matches(&model, actual) {
                let actual = if actual.is_empty() {
                    "an unknown model"
                } else {
                    actual
                };
                return self.fail_identity(
                    "claude_cli_executed_model_mismatch",
                    format!("Claude executed {actual} instead of {model}."),
                );
            }
            if session_bad() {
                return self.fail_identity("claude_cli_session_id_mismatch","Claude returned a session that did not match the server-owned continuity record.".into());
            }
            if init {
                self.bound = true;
                return true;
            }
        }
        if (e.get("session_id").is_some() || ty == "result" || ty == "assistant") && session_bad() {
            return self.fail_identity(
                "claude_cli_session_id_mismatch",
                "Claude returned a session that did not match the server-owned continuity record."
                    .into(),
            );
        }
        true
    }
    fn observe_session(&mut self, v: &Value) {
        let s = text(v).trim();
        if s.is_empty() {
            return;
        }
        if !uuid(s) {
            self.session_conflict = true;
            self.continuation = Some("provider_session_id_invalid".into());
            return;
        }
        self.known.insert(s.to_lowercase());
        if self
            .session
            .as_ref()
            .is_some_and(|p| !p.eq_ignore_ascii_case(s))
        {
            self.session_conflict = true;
            self.continuation = Some("provider_session_id_conflict".into())
        }
        if !self.session_conflict {
            self.session = Some(s.into())
        }
    }
    fn observe_model(&mut self, v: &Value) {
        let s = text(v).trim();
        if s.is_empty() {
            return;
        }
        if let Some(m) = &self.model {
            let base = |s: &str| s.split('[').next().unwrap_or("").to_owned();
            if m != s && base(m) != base(s) {
                self.model_failure = Some(format!(
                    "Claude CLI reported inconsistent model identities: {m} then {s}."
                ));
                return;
            }
        }
        self.model = Some(s.into())
    }
    fn delta(&self, id: &str, s: &str, done: bool) -> Value {
        let safe = if self.private_known.is_empty() { s.to_owned() } else {
            let mut streams=self.private_deltas.borrow_mut();
            let stream=streams.entry(id.to_owned()).or_insert_with(||codevalanche_agent_process::known_text::KnownTextStream::shared(self.private_known.clone()));
            let safe=stream.push(s,done);
            if done {streams.remove(id);}
            safe
        };
        json!({"type":"stdout","content":{"format":"codevalanche.assistant_delta.v1","source":"claude_cli","itemId":id,"text":redaction::provider(&safe),"done":done}})
    }
    pub fn flush_held(&mut self) {
        if let Some((id, s)) = self.held.take() {
            self.events.push(self.delta(&id, &s, false));
            self.delta_window = true;
            self.delta_deadline_ms = Some((self.clock)().saturating_add(100));
        }
    }
    /// Call after a quiet 100ms window, matching the TypeScript collector's coalescer.
    pub fn tick_delta_window(&mut self) {
        self.delta_window = false;
        self.delta_deadline_ms = None;
        self.flush_held()
    }
    /// Fires only the currently armed window; writes re-arm it from their own time.
    pub fn poll_delta_window(&mut self) -> bool {
        let due = self
            .delta_deadline_ms
            .is_some_and(|deadline| (self.clock)() >= deadline);
        if due {
            self.tick_delta_window()
        }
        due
    }
    fn queue(&mut self, s: &str) {
        if self
            .held
            .as_ref()
            .is_some_and(|(id, _)| id != &self.message_id)
        {
            self.flush_held()
        }
        if let Some((_, held)) = &mut self.held {
            held.push_str(s)
        } else {
            self.held = Some((self.message_id.clone(), s.into()))
        }
        if !self.delta_window {
            self.flush_held()
        }
    }
    fn emit(&mut self, e: Value) {
        self.flush_held();
        self.events.push(e)
    }
    fn evidence(&mut self, kind: &str, v: Value) {
        let v = if kind == "summary" {
            json!(redaction::provider(text(&v)))
        } else if kind == "artifact" {
            redact_structure(&v, false)
        } else {
            v
        };
        // The state machine consumed the original frame. This is only its
        // public evidence clone; outer dispatch/authority fields stay intact.
        let v=if self.private_known.is_empty(){v}else{codevalanche_agent_process::redaction::api_structure(&v,&self.private_known)};
        self.emit(json!({"type":"evidence","kind":kind,"content":v}))
    }
    fn stdout(&mut self, v: Value) {
        self.emit(json!({"type":"stdout","content":v}))
    }
    fn request_usage(&mut self, v: &Value) {
        if !v.is_object() {
            return;
        }
        if !self.request.is_object() {
            self.request = v.clone()
        } else {
            for key in [
                "input_tokens",
                "cache_read_input_tokens",
                "cache_creation_input_tokens",
            ] {
                if positive(&v[key]).is_some() {
                    self.request[key] = v[key].clone()
                }
            }
        }
        let tokens = retained(&self.request);
        if tokens.is_none() || tokens == self.request_context {
            return;
        }
        self.request_context = tokens;
        self.stdout(json!({"format":"codevalanche.harness_context.v1","source":"claude_cli","activeContextTokens":tokens,"effectiveWindowTokens":self.window}));
    }
    /// The non-terminal transport frames since the last call: `attempt`,
    /// `status`, `code`, the redacted `reason`, and `permanent` (the first
    /// such frame that `onNonRetryableTransportError` would end a
    /// deterministic endpoint's run on).
    pub fn take_transport_frames(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.transport_frames)
    }
    /// How long the CLI has been retrying a connection that dropped, with no
    /// model output in between (`None`: it has not, or it recovered). The run
    /// owner ends the run past its limit (`actors/claude.rs`).
    pub fn connection_lost_for_ms(&self) -> Option<u64> {
        self.connection_lost_since_ms.map(|since| (self.clock)().saturating_sub(since))
    }
    /// The subscription usage rows (`usage_rows`) since the last call, oldest
    /// first. A local engine's run reports none.
    pub fn take_usage_rows(&mut self) -> Vec<Value> {
        std::mem::take(&mut self.usage_rows)
    }
    pub fn owns_session_frame(&self, frame: &Value) -> bool {
        !self.terminal && !self.has_fatal_projection() && !self.session_conflict && self.session.is_some()
            && self.session.as_deref() == frame["session_id"].as_str()
    }
    pub fn command_output_evidence(&self, tool_use_id: &str, output: &str) -> Value {
        // Each sample replaces the previous one. Withhold a trailing prefix of
        // a private value until a later sample contains the rest of the line.
        let mut private = codevalanche_agent_process::known_text::KnownTextStream::shared(self.private_known.clone());
        let output = redact_sessions(&redaction::provider(&private.push(output, false)), &self.known);
        // Trimmed only after the masking, so a cut never splits a private value.
        let output = command_tail(&output);
        let frame = json!({
            "format":"codevalanche.claude_command_tail.v1", "toolUseId":tool_use_id, "output":output
        });
        let content = codevalanche_agent_process::redaction::api_structure(&frame, &self.private_known);
        json!({"type":"evidence","kind":"stream_json","content":content})
    }
    pub fn ingest_stdout(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.first_byte.get_or_insert_with(self.clock);
        // The native actor already supplies whole lines. Only buffer partial
        // ones, without copying the unconsumed suffix of a multi-line chunk.
        for part in chunk.split_inclusive('\n') {
            if !part.ends_with('\n') {
                self.buffer.push_str(part);
            } else if self.buffer.is_empty() {
                self.line(part.trim());
            } else {
                let mut line = std::mem::take(&mut self.buffer);
                line.push_str(part);
                self.line(line.trim());
            }
        }
    }
    fn line(&mut self, line: &str) {
        if line.is_empty() {
            return;
        }
        let frames = parse_json_objects(line);
        if frames.is_empty() {
            self.malformed = true
        }
        for e in frames {
            self.frame(e)
        }
    }
    pub fn frame(&mut self, e: Value) {
        let own_control = e["type"] == "control_response"
            && e["response"]["request_id"].as_str().is_some_and(|id| {
                [
                    "codevalanche_initialize_",
                    "codevalanche_set_permission_mode_",
                    "codevalanche_apply_flag_settings_",
                    "codevalanche_generate_session_title_",
                ]
                .iter()
                .any(|prefix| id.starts_with(prefix))
            });
        if self.terminal || own_control {
            return;
        }
        let parent = e["parent_tool_use_id"].as_str().map(str::to_owned);
        if !e["parent_tool_use_id"].is_null() && parent.is_none() {
            return;
        }
        if let Some(id) = &parent {
            if !self.bound || !self.identity_failure.is_null() || !self.children.contains_key(id) {
                return;
            }
            let session = text(&e["session_id"]);
            if session.is_empty() {
                return;
            }
            if self.child_sessions.get(id).is_some_and(|s| s != session) {
                return;
            }
            self.child_sessions.insert(id.clone(), json!(session));
        } else if !self.verify(&e) {
            return;
        }
        let ty = text(&e["type"]);
        if self.options["requireEmptyToolInventory"] == true && !self.admit_restricted(&e) {
            return;
        }
        // Neither a per-token delta nor a `thinking_tokens` estimate tick is
        // evidence: no reader needs them (the Node collector's same rule).
        if !(ty == "stream_event" && e["event"]["type"] == "content_block_delta")
            && !(ty == "system" && e["subtype"] == "thinking_tokens")
        {
            let mut diagnostic = e.clone();
            if ty == "error"
                || (ty == "result" && e["is_error"] == true)
                || (ty == "system" && e["subtype"] == "api_retry")
            {
                for key in ["error", "errors", "message", "reason", "result", "code"] {
                    if let Some(value) = e.get(key) {
                        diagnostic[key] = diagnostic_structure(value)
                    }
                }
            }
            let mut redacted = redact_structure(&diagnostic, true);
            if ty == "system" && e["subtype"] == "init" {
                if let Some(o) = redacted.as_object_mut() {
                    o.remove("codevalanche_session_fingerprint");
                }
                let session = text(&e["session_id"]);
                if uuid(session) {
                    let mut h = Sha256::new();
                    h.update(b"codevalanche.conversation-handoff-session.v1\0");
                    h.update(session.as_bytes());
                    redacted["codevalanche_session_fingerprint"] =
                        json!(format!("{:x}", h.finalize()));
                }
            }
            // Session redaction is applied to the serialized frame just like the reference.
            // Page ids the host confirmed stay readable on the person's tool cards.
            let card = matches!(ty, "assistant" | "user") && e["is_error"] != true && e["error"].is_null();
            if card {
                self.page_ids.observe(&e);
            }
            let failed_tool = e["message"]["content"].as_array().is_some_and(|blocks| blocks.iter()
                .any(|b| b["type"] == "tool_result" && b.get("is_error").is_some_and(|v| v != false)));
            // Normal assistant frames may include stop_reason="tool_use".
            // Filter diagnostic fields independently of the visible content.
            for field in ["/message/stop_reason", "/stop_reason", "/message/error", "/error"] {
                if let Some(value) = redacted.pointer_mut(field) {
                    if !value.is_null() {
                        *value = serde_json::from_str(&redact_sessions(&value.to_string(), &self.known))
                            .unwrap_or(Value::Null);
                    }
                }
            }
            let wire = if card && !failed_tool {
                redact_sessions_shown(&redacted.to_string(), &self.known, self.page_ids.confirmed())
            } else {
                redact_sessions(&redacted.to_string(), &self.known)
            };
            let mut redacted = serde_json::from_str(&wire).unwrap_or(redacted);
            // An oversized record is refused by the journal and fails the run
            // (bug 7, 5 Dec 2026): inline pictures and huge texts are cut.
            evidence_fit::fit_evidence(&mut redacted);
            self.evidence("stream_json", redacted);
        }
        self.observe_native(&e, parent.as_deref());
        if parent.is_some() {
            return;
        }
        if ["assistant", "user", "stream_event"].contains(&ty)
            || (ty == "system" && e["subtype"] == "init")
        {
            self.background_hold_pending = false
        }
        // The model answered again (or the turn ended): the connection is back.
        if ["assistant", "stream_event", "result"].contains(&ty) {
            self.connection_lost_since_ms = None
        }
        if ty == "system" {
            self.observe_system(&e)
        }
        match ty {
            "system" if e["subtype"] == "init" => {
                self.observe_session(&e["session_id"]);
                let version = text(&e["claude_code_version"]).trim();
                if regex::Regex::new(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$")
                    .unwrap()
                    .is_match(version)
                    && version.len() <= 64
                {
                    if self.version.as_ref().is_some_and(|s| s != version) {
                        self.version_conflict = true
                    } else {
                        self.version = Some(version.into())
                    }
                }
                self.observe_model(&e["model"]);
                if self.options.get("launchPermissionMode").is_some()
                    && native_permission(&self.options["launchPermissionMode"]).is_none()
                {
                    let mode = text(&e["permissionMode"]);
                    if regex::Regex::new(r"^:?[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
                        .unwrap()
                        .is_match(mode)
                    {
                        self.stdout(json!({"format":"codevalanche.harness_permission_mode.v1","harnessId":"claude-code","modeId":mode}))
                    }
                }
            }
            "stream_event" => {
                let inner = &e["event"];
                match text(&inner["type"]) {
                    "message_start" => {
                        if let Some(id) = inner["message"]["id"].as_str() {
                            self.message_id = id.into()
                        }
                        self.request_count += 1;
                        self.request = Value::Null;
                        self.request_usage(&inner["message"]["usage"])
                    }
                    "message_delta" => self.request_usage(&inner["usage"]),
                    "content_block_delta" => {
                        if self.first_token.is_none() {
                            self.first_token = Some((self.clock)());
                        }
                        if inner["delta"]["type"] == "text_delta" {
                            if let Some(s) = inner["delta"]["text"].as_str() {
                                if !s.is_empty() {
                                    self.answer.streamed(&self.message_id, s);
                                    self.queue(s)
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            "assistant" if e["message"].is_object() => {
                if self.first_token.is_none() {
                    self.first_token = Some((self.clock)());
                }
                self.steer_observe_assistant(&e);
                let m = &e["message"];
                if let Some(id) = m["id"].as_str() {
                    self.message_id = id.into()
                }
                self.observe_model(&m["model"]);
                let content = m["content"].as_array().map(Vec::as_slice).unwrap_or_default();
                if m["model"] != "<synthetic>" {
                    let body = content
                        .iter()
                        .filter(|b| b["type"] == "text")
                        .map(|b| text(&b["text"]))
                        .collect::<String>();
                    if !body.is_empty() {
                        let new = self.answer.framed(&self.message_id, &body);
                        if !new.is_empty() {
                            self.queue(new)
                        }
                    }
                }
                for block in content {
                    if block["type"] == "tool_use" {
                        let name = if text(&block["name"]).is_empty() {
                            "tool"
                        } else {
                            text(&block["name"])
                        };
                        let target =
                            ["file_path", "path", "command", "pattern"]
                                .iter()
                                .find_map(|k| {
                                    block["input"][k].as_str().filter(|s| !s.trim().is_empty())
                                });
                        let summary = if let Some(t) = target {
                            format!(
                                "claude tool: {name} ({})",
                                t.trim().chars().take(160).collect::<String>()
                            )
                        } else {
                            format!("claude tool: {name}")
                        };
                        self.evidence("summary", json!(summary))
                    }
                }
                self.observe_tools(&content);
            }
            "user" => {
                if e["message"].is_object() {
                    self.steer_observe_user(&e);
                }
                self.observe_tool_results(&e)
            }
            "system" if e["subtype"] == "api_retry" => self.emit_transport(&e, false),
            "rate_limit_event" if e["rate_limit_info"].is_object() => {
                let info = &e["rate_limit_info"];
                let rate = usage_rows::rate_of(info);
                self.rate = rate.clone();
                if !self.options["localEngine"].is_object() {
                    let now = (self.clock)();
                    let row = usage_rows::rate_limit_patch(&rate, info, &self.options["planTier"], now);
                    // Filed by the run owner from the raw frame (`usage_rows::frame_row`),
                    // wherever it arrives; the turn's result files it again.
                    self.last_rate_row = row;
                }
                let mut artifact = json!({"format":"codevalanche.claude_cli.rate_limit.v1"});
                artifact
                    .as_object_mut()
                    .unwrap()
                    .extend(rate.as_object().unwrap().clone());
                self.evidence("artifact", artifact)
            }
            "result" => self.result(&e),
            _ => {}
        }
    }
    fn result(&mut self, e: &Value) {
        let state = TurnResultState {
            pending_background_task_count: self.native_background.len(),
            queued_turn_count: positive(&e["queued_turn_count"]).unwrap_or(0),
            origin_kind: e["origin"]["kind"].as_str().map(str::to_owned),
        };
        let verdict = if e["is_error"] == true {
            TurnVerdict::Finish
        } else {
            self.turn_result_policy
                .as_mut()
                .map(|policy| policy(&state))
                .unwrap_or(TurnVerdict::Finish)
        };
        if verdict == TurnVerdict::Finish {
            self.end_children(e["is_error"] == true)
        }
        let housekeeping = e["origin"]["kind"] == "task-notification" && e["num_turns"] == 0;
        if self.options["replayUserMessages"] != true || !housekeeping {
            self.turns += 1;
            // A zero-turn housekeeping result cannot advance a native user turn.
            self.steer_turn_ended();
        }
        self.background_hold_pending = verdict == TurnVerdict::Continue
            && e["is_error"] != true
            && !self.native_background.is_empty();
        self.terminal = verdict == TurnVerdict::Finish;
        self.success = e["is_error"] != true;
        let reported = if let Some(v) = e.get("structured_output") {
            Some(v.to_string())
        } else {
            e["result"].as_str().map(str::to_owned)
        };
        self.answer.close(if self.success && !housekeeping {
            reported.as_deref()
        } else {
            None
        });
        self.observe_session(&e["session_id"]);
        if !self.success && !self.session_conflict {
            let (detail, in_cli_words) = failure::failure_detail(e);
            self.failure = Some(redact_sessions(&redaction::diagnostic(&detail), &self.known));
            self.failure_in_cli_words = in_cli_words;
        }
        let usage = if e["usage"].is_object() {
            e["usage"].clone()
        } else {
            Value::Null
        };
        if let Some(measured) = transport::engine_usage(&usage) {
            let mut speed = measured;
            speed["format"] = json!("codevalanche.harness_generation_speed.v1");
            speed["source"] = json!("claude_cli");
            self.stdout(speed)
        }
        if !self.success {
            self.emit_transport(e, true)
        }
        self.retained = if usage["iterations"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
        {
            retained(&usage)
        } else {
            self.request_context.or_else(|| {
                if self.request_count <= 1 && !self.compacted {
                    retained(&usage)
                } else {
                    None
                }
            })
        };
        self.request_count = 0;
        self.compacted = false;
        let local = self.options["localEngine"].is_object();
        self.window = if local {
            self.options["localEngine"]["effectiveWindowTokens"]
                .as_u64()
                .or_else(|| self.options["localEngine"]["maxWindowTokens"].as_u64())
        } else {
            reported_window(&e["modelUsage"], self.model.as_deref())
        };
        let mut u = reported_usage(&usage);
        if !local {
            let row = usage_rows::turn_row(&u, &self.options["planTier"], &self.last_rate_row);
            self.usage_rows.push(row);
        }
        let engine = if local {
            transport::engine_usage(&usage)
        } else {
            None
        };
        if let Some(engine) = &engine {
            u = json!({"inputTokens":engine["promptTokens"],"outputTokens":engine["predictedTokens"],"totalTokens":engine["promptTokens"].as_u64().unwrap_or(0)+engine["predictedTokens"].as_u64().unwrap_or(0)})
        }
        let mut telemetry = json!({"provenance":"worker_reported","inputTokens":u["inputTokens"],"outputTokens":u["outputTokens"],"totalTokens":u["totalTokens"],"cacheCreationInputTokens":u["cacheCreationInputTokens"],"cacheReadInputTokens":u["cacheReadInputTokens"],"reasoningOutputTokens":u["reasoningOutputTokens"],"providerRequestId":Value::Null});
        if engine.is_some() {
            telemetry["provenance"] = json!("provider_reported")
        }
        for (dest, src) in [
            ("durationMs", "duration_ms"),
            ("durationApiMs", "duration_api_ms"),
            ("ttftMs", "ttft_ms"),
            ("ttftStreamMs", "ttft_stream_ms"),
            ("timeToRequestMs", "time_to_request_ms"),
            ("timeToRequestFromSpawnMs", "time_to_request_from_spawn_ms"),
            ("numTurns", "num_turns"),
        ] {
            telemetry[dest] = number(&e[src])
        }
        telemetry["stopReason"] = if e["stop_reason"].is_string() {
            json!(redact_sessions(text(&e["stop_reason"]), &self.known))
        } else {
            Value::Null
        };
        telemetry["warmSpareClaimed"] = if e["warm_spare_claimed"].is_boolean() {
            e["warm_spare_claimed"].clone()
        } else {
            Value::Null
        };
        self.usage = telemetry.clone();
        let timing = json!({"durationMs":telemetry["durationMs"],"durationApiMs":telemetry["durationApiMs"],"ttftMs":telemetry["ttftMs"],"ttftStreamMs":telemetry["ttftStreamMs"],"timeToRequestMs":telemetry["timeToRequestMs"],"timeToRequestFromSpawnMs":telemetry["timeToRequestFromSpawnMs"]});
        let own = if self.options["spawnedAtMs"].is_number() {
            let spawned = self.options["spawnedAtMs"].as_f64().unwrap_or(0.0);
            json!({"firstByteMs":self.first_byte.map(|at|at as f64-spawned),"firstTokenMs":self.first_token.map(|at|at as f64-spawned),"exitMs":(self.clock)() as f64-spawned})
        } else {
            json!({"firstByteMs":Value::Null,"firstTokenMs":Value::Null,"exitMs":Value::Null})
        };
        let mut artifact = json!({"format":RUN_TELEMETRY_FORMAT,"sessionPresent":self.session.is_some(),"planTier":self.options["planTier"],"rateLimit":self.rate,"usage":usage,"totalCostUsd":number(&e["total_cost_usd"]),"costBasis":"provider_billing","codevalancheTiming":own,"providerTiming":timing,"providerRun":{"numTurns":telemetry["numTurns"],"stopReason":telemetry["stopReason"],"warmSpareClaimed":telemetry["warmSpareClaimed"]}});
        if local {
            let external = self.options["externalLocalServer"] == true;
            artifact["totalCostUsd"] = if external { Value::Null } else { json!(0) };
            artifact["costBasis"] = json!(if external {
                "unavailable"
            } else {
                "local_engine"
            });
            artifact["harnessReportedCostUsd"] = number(&e["total_cost_usd"])
        }
        self.evidence("artifact", artifact);
    }
    pub fn ingest_stderr(&mut self, chunk: &str) {
        let chunk = self.stderr_tail.append(chunk);
        // A completed answer does not close the CLI's stderr. Its stop hook
        // can still fail; keep that native diagnostic without changing success.
        if self.bound
            && self.identity_failure.is_null()
            && !chunk.trim().is_empty()
        {
            self.emit(json!({"type":"stderr","content":redact_sessions(&chunk,&self.known)}))
        }
    }
    pub fn finalize(&mut self) {
        self.finalize_with_native_exit(None)
    }
    /// `finalize({ nativeExitCode })`: after input was drained for a missing
    /// native replay ACK, only a clean native exit makes the result terminal.
    pub fn finalize_with_native_exit(&mut self, native_exit_code: Option<i32>) {
        let stderr = self.stderr_tail.finish();
        if !stderr.is_empty() && self.bound && self.identity_failure.is_null() {
            self.emit(json!({"type":"stderr","content":redact_sessions(&stderr,&self.known)}))
        }
        let line = std::mem::take(&mut self.buffer);
        self.line(line.trim());
        self.flush_held();
        if self.options.get("expectedIdentity").is_some()
            && !self.bound
            && self.identity_failure.is_null()
        {
            self.fail_identity(
                "claude_cli_stream_identity_required",
                "Claude did not bind its native model and session before completing.".into(),
            );
        }
        if self.steer.drained_after_missing_replay()
            && native_exit_code == Some(0)
            && self.success
            && self.failure.is_none()
            && self.identity_failure.is_null()
            && self.bound
            && self.native_background.is_empty()
        {
            self.terminal = true;
        }
        if self.success && self.bound && self.identity_failure.is_null() && !self.emitted_done {
            self.emitted_done = true;
            self.events.push(self.delta(&self.message_id, "", true));
        }
    }
    /// `isFailureInCliWords()`: a failure whose text is the CLI's own report.
    pub fn is_failure_in_cli_words(&self) -> bool {
        self.failure_in_cli_words && self.failure.is_some()
    }
    /// `getStderrTail()`: the redacted last 8000 UTF-16 units of stderr.
    pub fn stderr_tail(&self) -> String {
        redact_sessions(&self.stderr_tail.text(), &self.known)
    }
    pub fn has_terminal_outcome(&self) -> bool {
        self.terminal
    }
    /// Identity refusal is fatal even when no native result or deadline arrives.
    pub fn has_fatal_identity(&self) -> bool {
        !self.identity_failure.is_null()
    }
    pub fn has_fatal_projection(&self) -> bool {
        self.has_fatal_identity() || self.restricted_tool_failure.is_some()
    }
    pub fn snapshot(&self) -> Value {
        json!({"events":self.events,"answer":self.answer.text(),"failure":self.failure.as_ref().or(self.model_failure.as_ref()).map(|s|redact_sessions(s,&self.known)),"sessionId":if self.session_conflict{None}else{self.session.as_ref()},"cliVersion":if self.version_conflict{None}else{self.version.as_ref()},"modelId":self.model,"usage":self.usage,"rateLimit":self.rate,"terminal":self.terminal,"success":self.terminal&&self.success,"malformed":self.malformed,"turnCount":self.turns,"identityFailure":self.identity_failure,"continuationFailure":self.continuation,"context":self.retained.map(|t|json!({"activeContextTokens":t,"effectiveWindowTokens":self.window})),"question":self.question,"pendingTasks":self.pending_background_tasks(),"liveTasks":self.live_background_tasks(),"backgroundHoldPending":self.background_hold_pending&&!self.native_background.is_empty(),"pendingSubagentTasks":self.has_pending_subagent_tasks(),"foregroundWatch":self.foreground_watch,"backgroundRelease":self.background_release})
    }
}
fn retained(usage: &Value) -> Option<u64> {
    let source = usage["iterations"]
        .as_array()
        .and_then(|a| a.last())
        .filter(|v| v.is_object())
        .unwrap_or(usage);
    let input = safe_integer(&source["input_tokens"])?;
    Some(
        (input as f64
            + safe_integer(&source["cache_read_input_tokens"]).unwrap_or(0) as f64
            + safe_integer(&source["cache_creation_input_tokens"]).unwrap_or(0) as f64)
            as u64,
    )
}
fn reported_window(rows: &Value, model: Option<&str>) -> Option<u64> {
    let mut entries = Vec::new();
    for (k, v) in rows.as_object()? {
        if let Some(window) = positive(&v["contextWindow"]) {
            let weight = [
                "inputTokens",
                "cacheReadInputTokens",
                "cacheCreationInputTokens",
            ]
            .iter()
            .map(|k| positive(&v[k]).unwrap_or(0))
            .sum::<u64>();
            entries.push((k, v, window, weight));
        }
    }
    let matched = model.and_then(|m| {
        entries.iter().find(|(k, v, _, _)| {
            k.as_str() == m || v["canonicalModel"] == m || k.starts_with(&format!("{m}["))
        })
    });
    matched
        .or_else(|| {
            entries
                .iter()
                .reduce(|best, v| if v.3 > best.3 { v } else { best })
        })
        .map(|v| v.2)
}
fn reported_usage(u: &Value) -> Value {
    if !u.is_object() {
        return Value::Null;
    }
    let fields = [
        ("inputTokens", "input_tokens"),
        ("outputTokens", "output_tokens"),
        ("totalTokens", "total_tokens"),
        ("cacheCreationInputTokens", "cache_creation_input_tokens"),
        ("cacheReadInputTokens", "cache_read_input_tokens"),
    ];
    if fields
        .iter()
        .any(|(_, k)| u[k].as_f64().is_some_and(|v| v < 0.0))
    {
        return Value::Null;
    }
    let mut out = json!({});
    for (dest, src) in fields {
        out[dest] = token(&u[src])
    }
    if let (Some(input), Some(output), Some(total)) = (
        out["inputTokens"].as_f64(),
        out["outputTokens"].as_f64(),
        out["totalTokens"].as_f64(),
    ) {
        if total != input + output {
            out["totalTokens"] = Value::Null
        }
    }
    let mut thinking = Value::Null;
    for k in [
        "reasoning_output_tokens",
        "reasoning_tokens",
        "thinking_tokens",
    ] {
        if u[k].as_f64().is_some_and(|v| v < 0.0) {
            return Value::Null;
        }
        let t = token(&u[k]);
        if !t.is_null() {
            thinking = t;
            break;
        }
    }
    if thinking.is_null() {
        for k in ["reasoning_tokens", "thinking_tokens"] {
            if u["output_tokens_details"][k]
                .as_f64()
                .is_some_and(|v| v < 0.0)
            {
                return Value::Null;
            }
            let t = token(&u["output_tokens_details"][k]);
            if !t.is_null() {
                thinking = t;
                break;
            }
        }
    }
    out["reasoningOutputTokens"] = thinking;
    out
}
fn model_matches(expected: &str, actual: &str) -> bool {
    let bare = expected
        .trim()
        .split_once(':')
        .map(|(_, bare)| bare)
        .unwrap_or(expected.trim());
    if bare.eq_ignore_ascii_case("codevalanche-harness-default")
        || regex::Regex::new(
            r"^(?:default|best|opus|sonnet|haiku|fable|opusplan)(?:\[[a-z0-9]{1,16}\])?$",
        )
        .unwrap()
        .is_match(expected)
    {
        !actual.trim().is_empty()
    } else {
        expected == actual
    }
}

#[cfg(test)]
#[path = "../../../../../tests/agents/fn3a-claude-window.rs"]
mod window_tests;

#[cfg(test)]
mod thinking_tokens_evidence_tests;

#[cfg(test)]
#[path = "n10_g3b_privacy_tests.rs"]
mod n10_g3b_privacy_tests;
#[cfg(test)]
mod page_ids_tests;
#[cfg(test)]
mod collector_work_tests;
