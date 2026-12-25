//! `codevalanchePiRpcClient.ts`: Pi 1.3's JSONL over stdio, as pure state. The
//! actor owns the process and feeds bytes in; every effect the client wants
//! (a line to write, text to show, a question to ask) comes back as an [`Out`].
//! Node's promises are explicit here: a call is a line and an id, and the
//! answer is an [`Out::Response`] (a prompt is judged inside the client and
//! comes back as [`Out::Prompt`]).
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, Instant},
};

pub const REQUEST_TIMEOUT: Duration = Duration::from_millis(30_000);
pub const FRAME_LIMIT: usize = 1024 * 1024;

/// `CodevalanchePiRpcError`: a code, and whether the work may have run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PiError {
    pub code: String,
    pub may_have_executed: bool,
}
pub fn error(code: &str, executed: bool) -> PiError {
    PiError { code: code.to_owned(), may_have_executed: executed }
}

/// `identifier`: 1..=512 UTF-16 units, no control characters.
pub fn identifier(value: &Value) -> Option<&str> {
    let text = value.as_str()?;
    let units = text.encode_utf16().count();
    (units > 0 && units <= 512 && text.chars().all(|c| c as u32 >= 32 && c != '\u{7f}')).then_some(text)
}
fn is_model(value: &Value) -> bool {
    value.is_object() && identifier(&value["provider"]).is_some() && identifier(&value["id"]).is_some()
}
/// At most `limit` UTF-16 units, ending in "…" when cut.
fn trim_units(text: &str, limit: usize) -> String {
    if text.encode_utf16().count() <= limit {
        return text.to_owned();
    }
    let mut used = 0;
    let mut out: String = text.chars().take_while(|c| { used += c.len_utf16(); used < limit }).collect();
    out.push('…');
    out
}
/// `sameJson`: structural equality, numbers compared by value.
fn same_json(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same_json(p, q)),
        (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same_json(v, w))),
        _ => a == b,
    }
}

#[derive(Clone, Debug)]
pub struct Context {
    pub run_id: String,
    pub connection_id: String,
}
#[derive(Clone, Debug)]
pub struct QuestionRequest {
    pub session_id: String,
    pub method: String,
    pub title: String,
    pub options: Option<Vec<String>>,
    pub placeholder: Option<String>,
    pub prefill: Option<String>,
}
#[derive(Clone, Debug, PartialEq)]
pub enum PromptResult {
    Handled(Value),
    Settled { disposition: String, aborted: bool, outcome: Option<(String, Option<String>)> },
}
#[derive(Debug)]
pub enum Out {
    /// A non-prompt call answered (or refused).
    Response { id: String, result: Result<Value, PiError> },
    /// `onAssistantText`.
    Text(String),
    /// `onToolCall(frame)`: a `tool_execution_*` frame.
    ToolFrame(Value),
    /// `askUserQuestion(request)`.
    Question { dialog: String, request: QuestionRequest },
    /// n10 NATIV (Pi V3 N1): Pi's own yes/no (`ctx.ui.confirm`), its title and words.
    Confirm { dialog: String, title: String, message: String },
    /// The dialog's signal aborted: the card is withdrawn.
    Withdraw(String),
    /// A line for Pi (an `extension_ui_response`).
    Write(String),
    /// `onPromptAccepted(sessionId)`.
    PromptAccepted(String),
    /// Pi put a steered message into the running turn: its own `message_end`
    /// for that user message (the caller's message id).
    SteerPickedUp(String),
    Prompt(Result<PromptResult, PiError>),
}

#[derive(Clone, Debug)]
pub struct State {
    pub value: Value,
}
impl State {
    pub fn session_id(&self) -> &str {
        self.value["sessionId"].as_str().unwrap_or_default()
    }
    pub fn model(&self) -> Option<&Value> {
        self.value.get("model").filter(|m| !m.is_null())
    }
    pub fn session_file(&self) -> Option<&str> {
        self.value["sessionFile"].as_str()
    }
    fn busy(&self) -> bool {
        self.value["isStreaming"] == true || self.value["isCompacting"] == true || self.value["pendingMessageCount"].as_f64() != Some(0.0)
    }
}

struct Pending {
    command: String,
    deadline: Instant,
    response: Option<Value>,
}
struct Run {
    aborted: bool,
    session_id: String,
    tools: HashMap<String, (String, Value)>,
    ack: Option<String>,
    terminal: Option<bool>,
    outcome: Option<(String, Option<String>)>,
    deadline: Option<Instant>,
}
struct Dialog {
    /// Always the active run: Node compares it to `active` when completing.
    timer: Instant,
}

pub struct Client {
    context: Context,
    frame_limit: usize,
    request_timeout: Duration,
    prompt_timeout: Option<Duration>,
    tools_enabled: bool,
    pending: HashMap<String, Pending>,
    dialogs: HashMap<String, Dialog>,
    seen_dialog_ids: HashSet<String>,
    next_id: u64,
    buffer: Vec<u8>,
    closed: bool,
    close_code: Option<String>,
    uncertain: bool,
    selection_confirmed: bool,
    session_confirmed: bool,
    state: Option<State>,
    models: Vec<Value>,
    active: Option<Run>,
    changing: bool,
    aborting: bool,
    /// The context signal (the owner's cancellation) fired.
    cancelled: bool,
    /// Steered messages Pi took and has not yet put into the turn: (message id, words).
    steers: Vec<(String, String)>,
    out: Vec<Out>,
    /// The tokens of the last prompt's model requests.
    usage: Option<Value>,
}

impl Client {
    pub fn new(context: Context, tools_enabled: bool) -> Result<Self, PiError> {
        if identifier(&Value::from(context.run_id.as_str())).is_none() || identifier(&Value::from(context.connection_id.as_str())).is_none() {
            return Err(error("pi_invalid_context", false));
        }
        Ok(Self {
            context,
            frame_limit: FRAME_LIMIT,
            request_timeout: REQUEST_TIMEOUT,
            prompt_timeout: None,
            tools_enabled,
            pending: HashMap::new(),
            dialogs: HashMap::new(),
            seen_dialog_ids: HashSet::new(),
            next_id: 0,
            buffer: Vec::new(),
            closed: false,
            close_code: None,
            uncertain: false,
            selection_confirmed: true,
            session_confirmed: true,
            state: None,
            models: Vec::new(),
            active: None,
            changing: false,
            aborting: false,
            cancelled: false,
            steers: Vec::new(),
            out: Vec::new(),
            usage: None,
        })
    }
    /// Limits for tests and for an owner that wants a shorter clock.
    pub fn with_limits(mut self, request_timeout: Duration, prompt_timeout: Option<Duration>, frame_limit: usize) -> Result<Self, PiError> {
        if frame_limit < 128 || request_timeout.is_zero() || prompt_timeout.is_some_and(|d| d.is_zero()) {
            return Err(error("pi_invalid_limits", false));
        }
        self.request_timeout = request_timeout;
        self.prompt_timeout = prompt_timeout;
        self.frame_limit = frame_limit;
        Ok(self)
    }
    pub fn is_closed(&self) -> bool {
        self.closed
    }
    pub fn close_code(&self) -> Option<&str> {
        self.close_code.as_deref()
    }
    pub fn state(&self) -> Option<&State> {
        self.state.as_ref()
    }
    pub fn take_out(&mut self) -> Vec<Out> {
        std::mem::take(&mut self.out)
    }
    /// What the last prompt used, as Pi counted each of its model requests;
    /// `None` when none said it. A new turn forgets it.
    pub fn usage(&self) -> Option<Value> {
        self.usage.clone()
    }
    pub fn forget_usage(&mut self) {
        self.usage = None;
    }
    pub fn has_active_run(&self) -> bool {
        self.active.is_some()
    }

    pub(crate) fn stop_pending(&self) -> bool {
        self.has_active_run() || self.aborting
    }

    /// The actor has observed a settled prompt and is adopting another owner.
    pub(crate) fn resume_after_stop(&mut self) -> bool {
        if self.closed || self.uncertain || self.stop_pending() {
            return false;
        }
        self.cancelled = false;
        true
    }

    fn finish_run(&mut self) {
        let Some(run) = self.active.as_ref() else { return };
        let (Some(ack), Some(aborted)) = (run.ack.clone(), run.terminal) else { return };
        let outcome = run.outcome.clone();
        self.cancel_dialogs();
        self.active = None;
        self.steers.clear();
        if let Some(state) = self.state.as_mut() {
            state.value["isStreaming"] = json!(false);
            state.value["isCompacting"] = json!(false);
            state.value["pendingMessageCount"] = json!(0);
        }
        self.out.push(Out::Prompt(Ok(PromptResult::Settled { disposition: ack, aborted, outcome })));
    }

    /// `close(code)`.
    pub fn close(&mut self, code: &str) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.close_code = Some(code.to_owned());
        self.buffer.clear();
        for (id, entry) in std::mem::take(&mut self.pending) {
            if entry.command != "prompt" {
                self.out.push(Out::Response { id, result: Err(error(code, false)) });
            }
        }
        self.steers.clear();
        if self.active.take().is_some() {
            self.uncertain = true;
            self.out.push(Out::Prompt(Err(error(code, true))));
        }
        let dialogs: Vec<String> = self.dialogs.drain().map(|(id, _)| id).collect();
        for id in dialogs {
            self.out.push(Out::Withdraw(id));
        }
    }
    fn encoded(&self, frame: &Value) -> Result<String, PiError> {
        let line = format!("{frame}\n");
        if line.len() > self.frame_limit {
            return Err(error("pi_frame_too_large", false));
        }
        Ok(line)
    }
    /// `call`: the line to write and the id that answers it.
    fn call(&mut self, command: &str, args: Value, now: Instant) -> Result<(String, String), PiError> {
        if self.closed {
            return Err(error("pi_transport_closed", false));
        }
        self.next_id += 1;
        let id = format!("cvpi-{}", self.next_id);
        let mut frame = Map::new();
        frame.insert("id".into(), json!(id));
        frame.insert("type".into(), json!(command));
        if let Some(extra) = args.as_object() {
            frame.extend(extra.clone());
        }
        let line = self.encoded(&Value::Object(frame))?;
        self.pending.insert(id.clone(), Pending { command: command.to_owned(), deadline: now + self.request_timeout, response: None });
        Ok((id, line))
    }
    /// The line could not be written (`pi_transport_write_failed`).
    pub fn write_failed(&mut self) {
        self.close("pi_transport_write_failed");
    }
    /// Pending requests and dialogs whose time is up.
    pub fn expire(&mut self, now: Instant) {
        let late: Vec<String> = self.pending.iter().filter(|(_, p)| p.deadline <= now).map(|(id, _)| id.clone()).collect();
        for id in late {
            let Some(entry) = self.pending.remove(&id) else { continue };
            if entry.command == "prompt" {
                // The prompt promise rejects `(pi_request_timeout, executed)`.
                self.uncertain = true;
                if self.active.take().is_some() {
                    self.cancel_dialogs_all();
                    self.out.push(Out::Prompt(Err(error("pi_request_timeout", true))));
                }
            } else {
                self.out.push(Out::Response { id, result: Err(error("pi_request_timeout", false)) });
            }
            // A mutating request may still arrive later. This transport cannot safely be reused.
            if entry.command != "get_state" && entry.command != "get_available_models" {
                self.close("pi_request_timeout");
            }
        }
        let due: Vec<String> = self.dialogs.iter().filter(|(_, d)| d.timer <= now).map(|(id, _)| id.clone()).collect();
        for id in due {
            if self.dialogs.remove(&id).is_some() {
                self.out.push(Out::Withdraw(id.clone()));
                self.dialog_response(&id, json!({"cancelled": true}));
            }
        }
        if let Some(deadline) = self.active.as_ref().and_then(|r| r.deadline) {
            if deadline <= now {
                self.close("pi_prompt_timeout");
            }
        }
    }
    fn cancel_dialogs_all(&mut self) {
        let ids: Vec<String> = self.dialogs.drain().map(|(id, _)| id).collect();
        for id in ids {
            self.out.push(Out::Withdraw(id.clone()));
            self.dialog_response(&id, json!({"cancelled": true}));
        }
    }
    fn cancel_dialogs(&mut self) {
        self.cancel_dialogs_all();
    }
    fn dialog_response(&mut self, id: &str, response: Value) {
        if self.closed {
            return;
        }
        let mut frame = Map::new();
        frame.insert("type".into(), json!("extension_ui_response"));
        frame.insert("id".into(), json!(id));
        if let Some(extra) = response.as_object() {
            frame.extend(extra.clone());
        }
        match self.encoded(&Value::Object(frame)) {
            Ok(line) => self.out.push(Out::Write(line)),
            Err(_) => self.close("pi_transport_write_failed"),
        }
    }

    // ---- calls ----------------------------------------------------------------

    fn ready(&self) -> Result<(), PiError> {
        if self.cancelled {
            return Err(error("pi_cancelled", false));
        }
        if self.closed {
            return Err(error("pi_transport_closed", false));
        }
        if self.active.is_some() || self.changing || self.aborting {
            return Err(error("pi_busy", false));
        }
        if self.uncertain {
            return Err(error("pi_prompt_delivery_unknown", true));
        }
        if !self.session_confirmed {
            return Err(error("pi_session_unconfirmed", false));
        }
        if !self.selection_confirmed {
            return Err(error("pi_selection_unconfirmed", false));
        }
        Ok(())
    }
    pub fn get_state(&mut self, now: Instant) -> Result<(String, String), PiError> {
        self.call("get_state", json!({}), now)
    }
    pub fn got_state(&mut self, value: &Value) -> Result<State, PiError> {
        let bad = || error("pi_invalid_result", false);
        let object = value.as_object().ok_or_else(bad)?;
        if identifier(&value["sessionId"]).is_none()
            || !value["isStreaming"].is_boolean()
            || object.get("model").is_some_and(|m| !is_model(m))
            || object.get("sessionFile").is_some_and(|f| identifier(f).is_none())
        {
            return Err(bad());
        }
        if self.active.as_ref().is_some_and(|run| Some(run.session_id.as_str()) != value["sessionId"].as_str()) {
            self.close("pi_session_changed");
            return Err(error("pi_session_changed", true));
        }
        self.state = Some(State { value: value.clone() });
        Ok(State { value: value.clone() })
    }
    pub fn get_available_models(&mut self, now: Instant) -> Result<(String, String), PiError> {
        self.call("get_available_models", json!({}), now)
    }
    pub fn got_models(&mut self, value: &Value) -> Result<Vec<Value>, PiError> {
        let bad = || error("pi_invalid_result", false);
        let models = value["models"].as_array().filter(|m| m.len() <= 4096 && m.iter().all(is_model)).ok_or_else(bad)?;
        let mut seen = HashSet::new();
        for model in models {
            if !seen.insert(json!([model["provider"], model["id"]]).to_string()) {
                return Err(bad());
            }
        }
        self.models = models.clone();
        Ok(self.models.clone())
    }
    pub fn set_model(&mut self, provider: &str, model_id: &str, now: Instant) -> Result<(String, String), PiError> {
        self.ready()?;
        if !self.models.iter().any(|m| m["provider"] == provider && m["id"] == model_id) {
            return Err(error("pi_model_unavailable", false));
        }
        self.changing = true;
        self.selection_confirmed = false;
        let result = self.call("set_model", json!({"provider": provider, "modelId": model_id}), now);
        if result.is_err() {
            self.changing = false;
        }
        result
    }
    pub fn model_set(&mut self, provider: &str, model_id: &str, result: Result<Value, PiError>) -> Result<Value, PiError> {
        self.changing = false;
        let value = result?;
        if !is_model(&value) || value["provider"] != provider || value["id"] != model_id {
            return Err(error("pi_selection_unconfirmed", false));
        }
        self.selection_confirmed = true;
        if let Some(state) = self.state.as_mut() {
            state.value["model"] = value.clone();
        }
        Ok(value)
    }
    pub fn switch_session(&mut self, path: &str, now: Instant) -> Result<(String, String), PiError> {
        self.ready()?;
        if identifier(&Value::from(path)).is_none() {
            return Err(error("pi_invalid_request", false));
        }
        self.changing = true;
        self.session_confirmed = false;
        let result = self.call("switch_session", json!({"sessionPath": path}), now);
        if result.is_err() {
            self.changing = false;
        }
        result
    }
    /// The answer to `switch_session` is checked here; the state read that follows is [`Self::session_switched`].
    pub fn switch_answered(&mut self, result: Result<Value, PiError>) -> Result<(), PiError> {
        match result {
            Err(e) => {
                self.changing = false;
                Err(e)
            }
            Ok(value) => {
                if !value.is_object() || value["cancelled"] != false {
                    self.changing = false;
                    return Err(error("pi_session_unconfirmed", false));
                }
                Ok(())
            }
        }
    }
    /// The state read after a switch; `Err` leaves the session unconfirmed.
    pub fn session_switched(&mut self, path: &str, next: Result<State, PiError>) -> Result<State, PiError> {
        self.changing = false;
        let next = next?;
        if next.session_file() != Some(path) || next.busy() {
            return Err(error("pi_session_unconfirmed", false));
        }
        self.session_confirmed = true;
        self.models.clear();
        self.seen_dialog_ids.clear();
        Ok(next)
    }
    /// `prompt`: the line to write. The outcome arrives as [`Out::Prompt`].
    pub fn prompt(&mut self, message: &str, now: Instant) -> Result<(String, String), PiError> {
        self.ready()?;
        if message.trim().is_empty() {
            return Err(error("pi_invalid_request", false));
        }
        let Some(state) = self.state.as_ref().filter(|s| s.model().is_some()) else {
            return Err(error("pi_state_unavailable", false));
        };
        if state.busy() {
            return Err(error("pi_busy", false));
        }
        // Reject oversized input before assigning run ownership or crossing the transport boundary.
        if format!("{}\n", json!({"id": "cvpi-000000000000", "type": "prompt", "message": message})).len() > self.frame_limit {
            return Err(error("pi_frame_too_large", false));
        }
        let session_id = state.session_id().to_owned();
        let sent = self.call("prompt", json!({"message": message}), now)?;
        self.usage = None;
        self.active = Some(Run {
            aborted: false,
            session_id,
            tools: HashMap::new(),
            ack: None,
            terminal: None,
            outcome: None,
            deadline: self.prompt_timeout.map(|d| now + d),
        });
        Ok(sent)
    }
    fn prompt_answered(&mut self, result: Result<Value, PiError>) {
        if self.active.is_none() {
            return;
        }
        match result {
            Err(failure) => {
                self.uncertain = true;
                self.cancel_dialogs();
                self.active = None;
                self.out.push(Out::Prompt(Err(error(&failure.code, true))));
            }
            Ok(value) => {
                let disposition = value["disposition"].as_str().unwrap_or_default().to_owned();
                if !value.is_object() || !["started", "queued", "handled"].contains(&disposition.as_str()) {
                    self.close("pi_invalid_result");
                    return;
                }
                if disposition == "handled" {
                    self.cancel_dialogs();
                    self.active = None;
                    self.out.push(Out::Prompt(Ok(PromptResult::Handled(value))));
                    return;
                }
                let run = self.active.as_mut().expect("active");
                run.ack = Some(disposition);
                let failed = matches!(run.outcome.as_ref().map(|o| o.0.as_str()), Some("aborted" | "error"));
                if !run.aborted && !self.cancelled && run.terminal != Some(true) && !failed {
                    let id = run.session_id.clone();
                    self.out.push(Out::PromptAccepted(id));
                }
                self.finish_run();
            }
        }
    }
    /// `steer`: Pi's own operation for a message typed while it works. Pi
    /// puts it into the running turn after the tools in flight finish, before
    /// its next model call (`docs/rpc-commands.md`, `steer`). Only while a run
    /// of ours is in flight and nobody stopped it; otherwise the message waits
    /// for the next turn like any other. The answer arrives as [`Out::Response`];
    /// the moment Pi reads it, as [`Out::SteerPickedUp`].
    pub fn steer(&mut self, message_id: &str, message: &str, now: Instant) -> Result<(String, String), PiError> {
        if self.cancelled || self.closed || self.aborting {
            return Err(error("pi_run_not_live", false));
        }
        if !self.active.as_ref().is_some_and(|run| !run.aborted && run.terminal.is_none()) {
            return Err(error("pi_run_not_live", false));
        }
        if message.trim().is_empty() || message_id.trim().is_empty() {
            return Err(error("pi_invalid_request", false));
        }
        if format!("{}\n", json!({"id": "cvpi-000000000000", "type": "steer", "message": message})).len() > self.frame_limit {
            return Err(error("pi_frame_too_large", false));
        }
        let sent = self.call("steer", json!({"message": message}), now)?;
        self.steers.push((message_id.to_owned(), message.to_owned()));
        Ok(sent)
    }
    /// Pi refused (or never answered) the steer: it will not be read in this turn.
    pub fn steer_withdrawn(&mut self, message_id: &str) {
        self.steers.retain(|(id, _)| id != message_id);
    }

    /// `abort()`: the line to write, if a run is in flight.
    pub fn abort(&mut self, now: Instant) -> Option<(String, String)> {
        if self.aborting {
            return None;
        }
        if self.active.is_none() || self.closed {
            return None;
        }
        if let Some(run) = self.active.as_mut() {
            run.aborted = true;
        }
        self.cancel_dialogs();
        match self.call("abort", json!({}), now) {
            Ok(sent) => {
                self.aborting = true;
                Some(sent)
            }
            Err(_) => None,
        }
    }
    pub fn abort_answered(&mut self) {
        self.aborting = false;
    }
    /// The owner's cancellation (`contextAbort`).
    pub fn context_abort(&mut self, now: Instant) -> Option<(String, String)> {
        self.cancelled = true;
        if self.active.is_some() {
            return self.abort(now);
        }
        None
    }

    // ---- inbound --------------------------------------------------------------

    /// `acceptChunk`, on bytes. A chunk that is not UTF-8 closes the transport.
    pub fn accept(&mut self, bytes: &[u8], now: Instant) {
        if self.closed {
            return;
        }
        let mut partial = std::mem::take(&mut self.buffer);
        let result = crate::actors::cli_lines::feed(
            &mut partial,
            bytes,
            self.frame_limit,
            || "pi_frame_too_large",
            |line| {
                let text = std::str::from_utf8(line).map_err(|_| "pi_invalid_utf8")?;
                if text.chars().all(|c| matches!(c, '\r' | '\t' | ' ')) {
                    return Ok(());
                }
                let frame: Value = serde_json::from_str(text).map_err(|_| "pi_invalid_frame")?;
                if !frame.is_object() || !frame["type"].is_string() {
                    return Err("pi_invalid_frame");
                }
                self.receive(frame, now);
                if self.closed {
                    // Stop visiting this read. close() preserves the original reason.
                    return Err("pi_invalid_frame");
                }
                Ok(())
            },
        );
        match result {
            Ok(()) => self.buffer = partial,
            Err(reason) => self.close(reason),
        }
    }

    fn receive(&mut self, frame: Value, now: Instant) {
        let kind = frame["type"].as_str().unwrap_or_default().to_owned();
        if kind == "response" {
            let Some(id) = identifier(&frame["id"]).map(str::to_owned) else {
                self.close("pi_invalid_frame");
                return;
            };
            // Late/duplicate replies cannot resolve a different request.
            let Some(entry) = self.pending.get_mut(&id) else { return };
            if frame["command"] != entry.command.as_str() || !frame["success"].is_boolean() {
                self.close("pi_response_mismatch");
                return;
            }
            entry.response = Some(frame);
            self.complete_response(&id);
            return;
        }
        if kind == "extension_ui_request" {
            self.receive_dialog(&frame, now);
            return;
        }
        let Some(run) = self.active.as_ref() else { return };
        let message = &frame["message"];
        // An aborted request used its tokens too.
        if kind == "message_end" && message["role"] == "assistant" {
            crate::actors::process_result::add_usage(&mut self.usage, &message["usage"], |usage| {
                ["input", "output", "cacheRead", "cacheWrite", "reasoning"].map(|field| usage[field].as_u64())
            });
        }
        if run.aborted && kind != "agent_settled" {
            return;
        }
        if kind == "agent_settled" {
            let Some(aborted) = frame["aborted"].as_bool() else {
                self.close("pi_invalid_frame");
                return;
            };
            if let Some(run) = self.active.as_mut() {
                run.terminal = Some(aborted);
            }
            self.finish_run();
        } else if kind == "message_update" && frame["assistantMessageEvent"]["type"] == "text_delta" && frame["assistantMessageEvent"]["delta"].is_string() {
            self.out.push(Out::Text(frame["assistantMessageEvent"]["delta"].as_str().unwrap_or_default().to_owned()));
        } else if kind == "message_end" && message.is_object() && message["role"] == "assistant" && message["content"].is_array() {
            let outcome = identifier(&message["stopReason"]).map(|reason| (reason.to_owned(), message["errorMessage"].as_str().map(str::to_owned)));
            if let Some(run) = self.active.as_mut() {
                run.outcome = outcome;
            }
            for part in message["content"].as_array().into_iter().flatten() {
                if !part.is_object() || part["type"] != "toolCall" || identifier(&part["id"]).is_none() || identifier(&part["name"]).is_none() || !part["arguments"].is_object() {
                    continue;
                }
                if !self.tools_enabled {
                    self.close("pi_tools_disabled");
                    return;
                }
                let id = part["id"].as_str().unwrap_or_default().to_owned();
                let name = part["name"].as_str().unwrap_or_default().to_owned();
                let run = self.active.as_mut().expect("active");
                if run.tools.len() >= 4096 {
                    self.close("pi_tool_call_limit");
                    return;
                }
                if let Some((previous_name, previous_input)) = run.tools.get(&id) {
                    if *previous_name != name || !same_json(previous_input, &part["arguments"]) {
                        self.close("pi_tool_call_changed");
                        return;
                    }
                }
                run.tools.insert(id, (name, part["arguments"].clone()));
            }
        } else if kind == "message_end" && message.is_object() && message["role"] == "user" && !self.steers.is_empty() {
            let words = user_words(&message["content"]);
            if let Some(at) = self.steers.iter().position(|(_, text)| Some(text.as_str()) == words.as_deref()) {
                let (id, _) = self.steers.remove(at);
                self.out.push(Out::SteerPickedUp(id));
            }
        } else if ["tool_execution_start", "tool_execution_update", "tool_execution_end"].contains(&kind.as_str()) && identifier(&frame["toolCallId"]).is_some() {
            self.out.push(Out::ToolFrame(frame));
        }
    }

    fn complete_response(&mut self, id: &str) {
        let Some(entry) = self.pending.get(id) else { return };
        let Some(response) = entry.response.clone() else { return };
        let command = entry.command.clone();
        self.pending.remove(id);
        let result = if response["success"] == true { Ok(response["data"].clone()) } else { Err(error("pi_rpc_error", command == "prompt")) };
        if command == "prompt" {
            self.prompt_answered(result);
        } else {
            if command == "abort" {
                self.aborting = false;
            }
            self.out.push(Out::Response { id: id.to_owned(), result });
        }
    }

    fn receive_dialog(&mut self, frame: &Value, now: Instant) {
        let (Some(id), Some(method)) = (identifier(&frame["id"]).map(str::to_owned), frame["method"].as_str().map(str::to_owned)) else {
            self.close("pi_invalid_frame");
            return;
        };
        if ["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"].contains(&method.as_str()) {
            return;
        }
        if self.seen_dialog_ids.contains(&id) {
            self.close("pi_duplicate_ui_request");
            return;
        }
        if self.seen_dialog_ids.len() >= 4096 {
            self.close("pi_ui_request_limit");
            return;
        }
        self.seen_dialog_ids.insert(id.clone());
        let run_ok = self.active.as_ref().is_some_and(|r| !r.aborted);
        if !run_ok || self.cancelled || !frame["title"].is_string() {
            self.dialog_response(&id, json!({"cancelled": true}));
            return;
        }
        let timeout = frame["timeout"].as_f64().filter(|t| t.is_finite() && *t > 0.0).map(|t| Duration::from_secs_f64(t / 1000.0).min(self.request_timeout)).unwrap_or(self.request_timeout);
        self.dialogs.insert(id.clone(), Dialog { timer: now + timeout });
        if method == "confirm" {
            // Pi asks this itself, as in its terminal: the owner answers it.
            // RV1 N4: a long question is still asked, never cancelled unseen. The
            // title is one line (trimmed with "…"); the words go whole (Pi's frame
            // limit bounds them), the card clamps them and keeps the full text.
            let message = frame["message"].as_str().unwrap_or_default().to_owned();
            let title = trim_units(frame["title"].as_str().unwrap_or_default(), 4000);
            self.out.push(Out::Confirm { dialog: id, title, message });
            return;
        }
        if !["select", "input", "editor"].contains(&method.as_str()) {
            self.complete(&id, json!({"cancelled": true}));
            return;
        }
        if method == "select" {
            let options = frame["options"].as_array().filter(|o| o.len() <= 128 && o.iter().all(Value::is_string));
            if options.is_none() {
                self.complete(&id, json!({"cancelled": true}));
                return;
            }
        }
        let run = self.active.as_ref().expect("active");
        let request = QuestionRequest {
            session_id: run.session_id.clone(),
            method: method.clone(),
            title: frame["title"].as_str().unwrap_or_default().to_owned(),
            options: (method == "select").then(|| frame["options"].as_array().into_iter().flatten().filter_map(|o| o.as_str().map(str::to_owned)).collect()),
            placeholder: frame["placeholder"].as_str().map(str::to_owned),
            prefill: frame["prefill"].as_str().map(str::to_owned),
        };
        self.out.push(Out::Question { dialog: id, request });
    }

    /// `complete(response)` of a dialog: only while it, its run and the session are still current.
    pub fn complete(&mut self, id: &str, response: Value) {
        let current = self.dialogs.contains_key(id)
            && self.active.as_ref().is_some_and(|r| !r.aborted && self.state.as_ref().is_some_and(|s| s.session_id() == r.session_id));
        if !current {
            return;
        }
        self.dialogs.remove(id);
        self.out.push(Out::Withdraw(id.to_owned()));
        self.dialog_response(id, response);
    }
    /// The owner's yes or no to Pi's own confirm.
    pub fn confirm_answered(&mut self, id: &str, confirmed: bool) {
        self.complete(id, json!({"confirmed": confirmed}));
    }
    /// The owner's answer to a question: `None` cancels it.
    pub fn question_answered(&mut self, id: &str, request: &QuestionRequest, value: Option<String>) {
        match value {
            Some(v) if v.encode_utf16().count() <= 65536 && request.options.as_ref().is_none_or(|o| o.contains(&v)) => self.complete(id, json!({"value": v})),
            _ => self.complete(id, json!({"cancelled": true})),
        }
    }
}

/// The words of a user message as Pi records it: a string, or its text parts.
fn user_words(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return Some(text.to_owned());
    }
    let parts: Vec<&str> = content.as_array()?.iter().filter(|p| p["type"] == "text").filter_map(|p| p["text"].as_str()).collect();
    (!parts.is_empty()).then(|| parts.concat())
}

#[cfg(test)]
mod steer_tests {
    use super::*;
    use serde_json::json;

    fn client() -> Client {
        let mut client = Client::new(Context { run_id: "run-1".into(), connection_id: "conn-1".into() }, true).unwrap();
        client.state = Some(State { value: json!({"sessionId":"s1","isStreaming":false,"isCompacting":false,"pendingMessageCount":0,"model":{"provider":"p","id":"m"}}) });
        client
    }
    fn feed(client: &mut Client, frame: Value) {
        client.accept(format!("{frame}\n").as_bytes(), Instant::now());
    }

    #[test]
    fn pi_a_message_typed_while_it_works_goes_in_as_its_own_steer_command() {
        let mut client = client();
        assert!(client.steer("m1", "also check the PDF", Instant::now()).is_err(), "no run in flight: the message waits for the next turn");
        client.prompt("do the task", Instant::now()).unwrap();
        let (id, line) = client.steer("m1", "also check the PDF", Instant::now()).unwrap();
        let frame: Value = serde_json::from_str(line.trim()).unwrap();
        assert_eq!(frame, json!({"id": id, "type": "steer", "message": "also check the PDF"}));
        feed(&mut client, json!({"type":"response","id":id,"command":"steer","success":true,"data":{"disposition":"queued"}}));
        let out = client.take_out();
        assert!(out.iter().any(|o| matches!(o, Out::Response { id: got, result: Ok(_) } if *got == id)));
    }

    #[test]
    fn pi_reading_the_steered_message_is_reported_once_with_its_id() {
        let mut client = client();
        client.prompt("do the task", Instant::now()).unwrap();
        client.steer("m1", "also check the PDF", Instant::now()).unwrap();
        // The turn's own first message is not the steer.
        feed(&mut client, json!({"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"do the task"}]}}));
        assert!(!client.take_out().iter().any(|o| matches!(o, Out::SteerPickedUp(_))));
        feed(&mut client, json!({"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"also check the PDF"}]}}));
        feed(&mut client, json!({"type":"message_end","message":{"role":"user","content":"also check the PDF"}}));
        let picked: Vec<String> = client.take_out().into_iter().filter_map(|o| match o { Out::SteerPickedUp(id) => Some(id), _ => None }).collect();
        assert_eq!(picked, vec!["m1".to_owned()]);
    }

    #[test]
    fn pi_a_stopped_or_withdrawn_steer_is_never_reported_read() {
        let mut client = client();
        client.prompt("do the task", Instant::now()).unwrap();
        client.steer("m1", "words", Instant::now()).unwrap();
        client.steer_withdrawn("m1");
        feed(&mut client, json!({"type":"message_end","message":{"role":"user","content":"words"}}));
        assert!(!client.take_out().iter().any(|o| matches!(o, Out::SteerPickedUp(_))));
        client.context_abort(Instant::now());
        assert!(client.steer("m2", "more", Instant::now()).is_err(), "after Stop nothing goes into the turn");
    }
}

#[cfg(test)]
mod n10_pi_confirm_title_tests {
    /// RV1 N4: an over-long title is cut to one line ending in "…", never dropped.
    #[test]
    fn a_long_title_is_trimmed_with_an_ellipsis() {
        assert_eq!(super::trim_units("short", 4000), "short");
        let long = "é".repeat(5000);
        let cut = super::trim_units(&long, 4000);
        assert!(cut.ends_with('…'));
        assert_eq!(cut.encode_utf16().count(), 4000);
    }
}

#[cfg(test)]
#[path = "cli_pressure_tests.rs"]
mod cli_pressure_tests;
