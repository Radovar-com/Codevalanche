//! `codevalancheMuseMspClient.ts`: Muse's pinned JSON-RPC/JSONL (MSP) over stdio,
//! as pure state. The actor owns the process and feeds bytes in; every effect
//! the client wants (a line to write, text to show, an approval to ask) comes
//! back as an [`Out`]. Node's promise reactions run after the synchronous work
//! that scheduled them, so a continuation here is queued and drained at the end
//! of the call that produced it (`Micro`).
mod approvals;
mod stop;

use crate::pi::client::identifier;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    time::{Duration, Instant},
};

pub const SOURCE_PIN: &str = "22a8a56103c106009f7452c4ef5631e58cb8485c";
pub const FINGERPRINT: &str = "sha256:f282ad16e21520d0cda68cb190149b86e2b062eef1dd282749360c05aa3d1082";
pub const REQUEST_TIMEOUT: Duration = Duration::from_millis(30_000);
pub const FRAME_LIMIT: usize = 1024 * 1024;

/// `CodevalancheMuseMspError`.
#[derive(Clone, Debug, PartialEq)]
pub struct MspError {
    pub code: String,
    pub may_have_executed: bool,
    pub native_code: Option<Value>,
    /// Muse's own error object.
    pub native: Option<Value>,
}
pub fn error(code: &str, executed: bool) -> MspError {
    MspError { code: code.to_owned(), may_have_executed: executed, native_code: None, native: None }
}

#[derive(Clone, Debug)]
pub struct Context {
    pub run_id: String,
    pub connection_id: String,
}
#[derive(Clone, Debug, PartialEq)]
pub struct TurnResult {
    pub ack: Value,
    pub terminal: Value,
    pub items: Vec<Value>,
}
#[derive(Debug)]
pub enum Out {
    /// A line for Muse.
    Write(String),
    /// An external call answered: initialize, session/start, session/resume, model/list.
    Response { id: String, result: Result<Value, MspError> },
    /// `onAssistantText`.
    Text { delta: String, item_id: String, turn_id: String },
    /// `onPromptAccepted(sessionId)`.
    Accepted(String),
    /// `onItemCompleted(item)`.
    ItemCompleted(Value),
    /// `onToolCall(item)`.
    ToolCall(Value),
    /// `resolveApproval(request)`: the params with the run's context.
    Approval { key: u64, request: Value },
    /// The approval's signal aborted: the card is withdrawn.
    Withdraw(u64),
    Prompt(Result<TurnResult, MspError>),
    Selection(Result<Value, MspError>),
    Cancel(Result<(), MspError>),
}

fn is_safe_integer(value: &Value) -> Option<f64> {
    let n = value.as_f64()?;
    (n.fract() == 0.0 && n.abs() <= 9007199254740991.0).then_some(n)
}
fn object(value: &Value) -> bool {
    value.is_object()
}
fn command_id() -> String {
    let mut bytes: [u8; 16] = rand::random();
    let mut now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    for index in (0..6).rev() {
        bytes[index] = (now & 255) as u8;
        now >>= 8;
    }
    bytes[6] = (bytes[6] & 15) | 112;
    bytes[8] = (bytes[8] & 63) | 128;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

#[derive(Clone, Debug)]
enum Kind {
    Initialize,
    StartSession,
    ResumeSession,
    SetApprovalMode,
    ListModels,
    SetModel(u64),
    TurnStart(u64),
    TurnCancel(u64, String),
    Decide { run: u64, approval: String, seq: u64 },
}
struct Pending {
    method: String,
    command: Option<String>,
    kind: Kind,
    deadline: Instant,
    response: Option<Value>,
}
struct Approval {
    seq: u64,
    request: Value,
    index: f64,
    aborted: bool,
    deadline: Option<Instant>,
    deciding: bool,
    terminal: bool,
    pending_update: Option<Value>,
}
struct Run {
    seq: u64,
    session_id: String,
    turn_id: Option<String>,
    ack: Option<Value>,
    terminal: Option<Value>,
    order: Vec<String>,
    items: HashMap<String, Value>,
    approvals: HashMap<String, Approval>,
    revoked: HashSet<String>,
    queue: Vec<(String, Value)>,
    queued_bytes: usize,
    aborted: bool,
    deadline: Option<Instant>,
    cancel_requested: bool,
    cancel_issued: bool,
    /// `None`: no cancel promise; `Some(None)`: waiting; `Some(Some(r))`: settled.
    cancel: Option<Option<Result<(), MspError>>>,
}
struct Selection {
    seq: u64,
    session_id: String,
    provider_id: String,
    model_id: String,
    event: Option<Value>,
    ack: Option<Value>,
    deadline: Instant,
}
enum Micro {
    TurnAck { run: u64, result: Result<Value, MspError> },
    CancelAck { run: u64, turn: String, result: Result<Value, MspError> },
    DecideAck { run: u64, approval: String, seq: u64, result: Result<Value, MspError> },
    SetModelAck { seq: u64, result: Result<Value, MspError> },
    AskApproval { run: u64, approval: String, seq: u64 },
}

pub struct Client {
    context: Context,
    limit: usize,
    timeout: Duration,
    turn_timeout: Option<Duration>,
    pending: HashMap<String, Pending>,
    buffer: Vec<u8>,
    closed: bool,
    close_code: Option<String>,
    initialized: bool,
    initialize_sent: bool,
    changing: bool,
    uncertain: bool,
    session_confirmed: bool,
    selection_confirmed: bool,
    cancelled: bool,
    counter: u64,
    seq: u64,
    handshake: Option<Value>,
    session: Option<Value>,
    models: Vec<Value>,
    active: Option<Run>,
    selection: Option<Selection>,
    micro: VecDeque<Micro>,
    out: Vec<Out>,
}

impl Client {
    pub fn new(context: Context) -> Result<Self, MspError> {
        if identifier(&Value::from(context.run_id.as_str())).is_none() || identifier(&Value::from(context.connection_id.as_str())).is_none() {
            return Err(error("msp_invalid_context", false));
        }
        Ok(Self {
            context,
            limit: FRAME_LIMIT,
            timeout: REQUEST_TIMEOUT,
            turn_timeout: None,
            pending: HashMap::new(),
            buffer: Vec::new(),
            closed: false,
            close_code: None,
            initialized: false,
            initialize_sent: false,
            changing: false,
            uncertain: false,
            session_confirmed: true,
            selection_confirmed: true,
            cancelled: false,
            counter: 0,
            seq: 0,
            handshake: None,
            session: None,
            models: Vec::new(),
            active: None,
            selection: None,
            micro: VecDeque::new(),
            out: Vec::new(),
        })
    }
    pub fn with_limits(mut self, request_timeout: Duration, turn_timeout: Option<Duration>, frame_limit: usize) -> Result<Self, MspError> {
        if request_timeout.is_zero() || frame_limit < 128 || turn_timeout.is_some_and(|d| d.is_zero()) {
            return Err(error("msp_invalid_limits", false));
        }
        self.timeout = request_timeout;
        self.turn_timeout = turn_timeout;
        self.limit = frame_limit;
        Ok(self)
    }
    pub fn is_closed(&self) -> bool {
        self.closed
    }
    pub fn close_code(&self) -> Option<&str> {
        self.close_code.as_deref()
    }
    pub fn session(&self) -> Option<&Value> {
        self.session.as_ref()
    }
    pub fn handshake(&self) -> Option<&Value> {
        self.handshake.as_ref()
    }
    pub fn take_out(&mut self) -> Vec<Out> {
        std::mem::take(&mut self.out)
    }
    fn next_seq(&mut self) -> u64 {
        self.seq += 1;
        self.seq
    }

    // ---- effects ----------------------------------------------------------------

    fn revoke(&mut self, abort_run: bool) {
        let Some(run) = self.active.as_mut() else { return };
        let mut withdrawn = vec![];
        for (_, value) in run.approvals.drain() {
            if !value.aborted {
                withdrawn.push(value.seq);
            }
        }
        withdrawn.sort_unstable();
        if abort_run {
            run.aborted = true;
        }
        for seq in withdrawn {
            self.out.push(Out::Withdraw(seq));
        }
    }
    /// `close(code)`.
    pub fn close(&mut self, code: &str) {
        if self.closed {
            return;
        }
        self.closed = true;
        self.close_code = Some(code.to_owned());
        self.buffer.clear();
        self.initialized = false;
        let mut pending: Vec<(String, Pending)> = std::mem::take(&mut self.pending).into_iter().collect();
        pending.sort_by_key(|(id, _)| id.trim_start_matches("cvmsp-").parse::<u64>().unwrap_or(0));
        for (id, entry) in pending {
            let failure = error(code, entry.method == "turn/start");
            match entry.kind {
                Kind::Initialize | Kind::StartSession | Kind::ResumeSession | Kind::SetApprovalMode | Kind::ListModels => self.out.push(Out::Response { id, result: Err(failure) }),
                Kind::SetModel(seq) => self.micro.push_back(Micro::SetModelAck { seq, result: Err(failure) }),
                Kind::TurnStart(run) => self.micro.push_back(Micro::TurnAck { run, result: Err(failure) }),
                Kind::TurnCancel(run, turn) => self.micro.push_back(Micro::CancelAck { run, turn, result: Err(failure) }),
                Kind::Decide { run, approval, seq } => self.micro.push_back(Micro::DecideAck { run, approval, seq, result: Err(failure) }),
            }
        }
        if self.selection.take().is_some() {
            self.out.push(Out::Selection(Err(error(code, false))));
        }
        if self.active.is_some() {
            self.uncertain = true;
            self.revoke(true);
            let run = self.active.take().expect("active");
            if matches!(run.cancel, Some(None)) {
                self.out.push(Out::Cancel(Err(error(code, true))));
            }
            self.out.push(Out::Prompt(Err(error(code, true))));
        }
        self.drain();
    }
    fn encode(&self, frame: &Value) -> Result<String, MspError> {
        if self.closed {
            return Err(error("msp_transport_closed", false));
        }
        let line = format!("{frame}\n");
        if line.len() > self.limit {
            return Err(error("msp_frame_too_large", false));
        }
        Ok(line)
    }
    fn untracked(&mut self, frame: Value) {
        match self.encode(&frame) {
            Ok(line) => self.out.push(Out::Write(line)),
            Err(_) => self.close("msp_transport_write_failed"),
        }
    }
    /// The line could not be written (`msp_transport_write_failed`).
    pub fn write_failed(&mut self) {
        self.close("msp_transport_write_failed");
    }
    /// `call`: the line to write and the id that answers it.
    fn call(&mut self, method: &str, params: Value, command: Option<String>, kind: Kind, now: Instant) -> Result<(String, String), MspError> {
        if self.closed {
            return Err(error("msp_transport_closed", false));
        }
        self.counter += 1;
        let id = format!("cvmsp-{}", self.counter);
        let line = self.encode(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
        self.pending.insert(id.clone(), Pending { method: method.to_owned(), command, kind, deadline: now + self.timeout, response: None });
        Ok((id, line))
    }
    /// An internal call: the line goes out as an effect.
    fn call_out(&mut self, method: &str, params: Value, command: String, kind: Kind, now: Instant) -> Result<(), MspError> {
        let (_, line) = self.call(method, params, Some(command), kind, now)?;
        self.out.push(Out::Write(line));
        Ok(())
    }
    fn complete_response(&mut self, id: &str) {
        let Some(entry) = self.pending.get(id) else { return };
        let Some(response) = entry.response.clone() else { return };
        let entry = self.pending.remove(id).expect("pending");
        let executed = entry.method == "turn/start";
        let deliver = |this: &mut Self, result: Result<Value, MspError>| match entry.kind.clone() {
            Kind::Initialize | Kind::StartSession | Kind::ResumeSession | Kind::SetApprovalMode | Kind::ListModels => this.out.push(Out::Response { id: id.to_owned(), result }),
            Kind::SetModel(seq) => this.micro.push_back(Micro::SetModelAck { seq, result }),
            Kind::TurnStart(run) => this.micro.push_back(Micro::TurnAck { run, result }),
            Kind::TurnCancel(run, turn) => this.micro.push_back(Micro::CancelAck { run, turn, result }),
            Kind::Decide { run, approval, seq } => this.micro.push_back(Micro::DecideAck { run, approval, seq, result }),
        };
        if !response["error"].is_null() || response.get("error").is_some() {
            let mut failure = error("msp_rpc_error", executed);
            if let Some(code) = response["error"].get("code").filter(|c| c.is_number()) {
                failure.native_code = Some(code.clone());
            }
            failure.native = Some(response["error"].clone());
            deliver(self, Err(failure));
            return;
        }
        let result = response["result"].clone();
        if !object(&result) || entry.command.as_ref().is_some_and(|c| result["commandId"] != c.as_str()) {
            deliver(self, Err(error("msp_invalid_result", executed)));
            self.close("msp_invalid_result");
            return;
        }
        deliver(self, Ok(result));
    }

    // ---- guards -------------------------------------------------------------------

    fn ready(&self) -> Result<(), MspError> {
        if self.cancelled {
            return Err(error("msp_cancelled", false));
        }
        if self.closed {
            return Err(error("msp_transport_closed", false));
        }
        if !self.initialized {
            return Err(error("msp_not_initialized", false));
        }
        if self.active.is_some() || self.changing || self.selection.is_some() {
            return Err(error("msp_busy", false));
        }
        if self.uncertain {
            return Err(error("msp_turn_delivery_unknown", true));
        }
        if !self.session_confirmed {
            return Err(error("msp_session_unconfirmed", false));
        }
        if !self.selection_confirmed {
            return Err(error("msp_selection_unconfirmed", false));
        }
        Ok(())
    }

    // ---- calls --------------------------------------------------------------------

    pub fn initialize(&mut self, now: Instant) -> Result<(String, String), MspError> {
        if self.cancelled {
            return Err(error("msp_cancelled", false));
        }
        if self.initialize_sent {
            return Err(error("msp_already_initialized", false));
        }
        self.initialize_sent = true;
        self.call(
            "initialize",
            json!({"clientInfo": {"name": "codevalanche", "version": "1"}, "capabilities": {"experimentalApi": false, "requestedCapabilities": [], "userInputDialogs": false}}),
            None,
            Kind::Initialize,
            now,
        )
    }
    /// The answer to `initialize`: the schema is pinned.
    pub fn initialized(&mut self, result: Result<Value, MspError>) -> Result<Value, MspError> {
        let value = result?;
        let good = value["schema"]["version"].as_f64() == Some(1.0)
            && value["schema"]["fingerprint"] == FINGERPRINT
            && value["experimentalApi"] == false
            && value["grantedCapabilities"].is_array()
            && object(&value["serverInfo"])
            && identifier(&value["serverInfo"]["version"]).is_some();
        if !good {
            self.close("msp_schema_mismatch");
            return Err(error("msp_schema_mismatch", false));
        }
        self.untracked(json!({"jsonrpc": "2.0", "method": "initialized"}));
        if self.closed {
            return Err(error("msp_transport_closed", false));
        }
        self.initialized = true;
        self.handshake = Some(value.clone());
        Ok(value)
    }
    fn adopt(&mut self, value: &Value, expected: Option<&str>) -> Result<Value, MspError> {
        let session = &value["session"];
        let good = object(session)
            && identifier(&session["sessionId"]).is_some()
            && expected.is_none_or(|e| session["sessionId"] == e)
            && session["status"] == "idle"
            && session["activeTurnId"].is_null()
            && session.get("activeTurnId").is_some()
            && identifier(&value["viewCursor"]).is_some();
        if !good {
            return Err(error("msp_session_unconfirmed", false));
        }
        self.session = Some(session.clone());
        self.session_confirmed = true;
        self.models.clear();
        self.selection_confirmed = true;
        Ok(value.clone())
    }
    pub fn start_session(&mut self, workspace_root: &str, now: Instant) -> Result<(String, String), MspError> {
        self.start_with_access(workspace_root, false, now)
    }
    pub(crate) fn start_with_access(&mut self, workspace_root: &str, project: bool, now: Instant) -> Result<(String, String), MspError> {
        self.ready()?;
        if identifier(&Value::from(workspace_root)).is_none() {
            return Err(error("msp_invalid_request", false));
        }
        self.changing = true;
        self.session_confirmed = false;
        let mut params = json!({"commandId": command_id(), "workspaceRoot": workspace_root});
        if project {
            params["approvalMode"] = json!("allowAll");
        }
        let sent = self.call("session/start", params, None, Kind::StartSession, now);
        if sent.is_err() {
            self.changing = false;
        }
        sent
    }
    pub fn session_started(&mut self, result: Result<Value, MspError>) -> Result<Value, MspError> {
        self.changing = false;
        let value = result?;
        self.adopt(&value, None)
    }
    pub fn resume_session(&mut self, session_id: &str, now: Instant) -> Result<(String, String), MspError> {
        self.ready()?;
        if identifier(&Value::from(session_id)).is_none() || self.handshake.as_ref().is_some_and(|h| h["sessionDurability"] == "ephemeral") {
            return Err(error("msp_resume_unavailable", false));
        }
        self.changing = true;
        self.session_confirmed = false;
        let sent = self.call("session/resume", json!({"commandId": command_id(), "sessionId": session_id, "excludeItems": true}), None, Kind::ResumeSession, now);
        if sent.is_err() {
            self.changing = false;
        }
        sent
    }
    pub fn session_resumed(&mut self, session_id: &str, result: Result<Value, MspError>) -> Result<Value, MspError> {
        self.changing = false;
        let value = result?;
        if value["pendingRequests"].as_array().is_none_or(|p| !p.is_empty()) || !object(&value["history"]) {
            return Err(error("msp_session_unconfirmed", false));
        }
        self.adopt(&value, Some(session_id))
    }
    // MSP resume restores a session. Its approval mode is set separately.
    pub(crate) fn set_project_access(&mut self, now: Instant) -> Result<(String, String), MspError> {
        self.ready()?;
        let Some(session) = self.session.as_ref() else { return Err(error("msp_session_unavailable", false)) };
        let command = command_id();
        let params = json!({"sessionId":session["sessionId"], "commandId":command, "mode":"allowAll"});
        self.call("session/setApprovalMode", params, Some(command), Kind::SetApprovalMode, now)
    }
    pub fn list_models(&mut self, now: Instant) -> Result<(String, String), MspError> {
        self.ready()?;
        let Some(session) = self.session.as_ref() else { return Err(error("msp_session_unavailable", false)) };
        let session_id = session["sessionId"].clone();
        self.call("model/list", json!({"sessionId": session_id}), None, Kind::ListModels, now)
    }
    pub fn models_listed(&mut self, session_id: &str, result: Result<Value, MspError>) -> Result<Vec<Value>, MspError> {
        let value = result?;
        let bad = || error("msp_invalid_result", false);
        if self.session.as_ref().is_none_or(|s| s["sessionId"] != session_id) {
            return Err(bad());
        }
        let models = value["models"].as_array().filter(|m| m.len() <= 4096).ok_or_else(bad)?;
        if !models.iter().all(|m| object(m) && identifier(&m["modelId"]).is_some() && (m.get("providerId").is_some_and(Value::is_null) || identifier(&m["providerId"]).is_some())) {
            return Err(bad());
        }
        let mut seen = HashSet::new();
        for model in models {
            let profile = model.get("profileId").cloned().unwrap_or(Value::Null);
            if !seen.insert(json!([model["providerId"], model["modelId"], profile]).to_string()) {
                return Err(bad());
            }
        }
        self.models = models.clone();
        Ok(self.models.clone())
    }
    pub fn set_model(&mut self, provider_id: &str, model_id: &str, now: Instant) -> Result<(String, String), MspError> {
        self.ready()?;
        let known = self.session.is_some() && self.models.iter().any(|m| m["providerId"] == provider_id && m["modelId"] == model_id && m.get("profileId").is_none_or(Value::is_null));
        if !known {
            return Err(error("msp_model_unavailable", false));
        }
        self.selection_confirmed = false;
        let seq = self.next_seq();
        let session_id = self.session.as_ref().map(|s| s["sessionId"].as_str().unwrap_or_default().to_owned()).unwrap_or_default();
        let command = command_id();
        let params = json!({"commandId": command, "sessionId": session_id, "model": {"providerId": provider_id, "modelId": model_id}});
        let sent = self.call("session/setModel", params, Some(command), Kind::SetModel(seq), now)?;
        self.selection = Some(Selection { seq, session_id, provider_id: provider_id.to_owned(), model_id: model_id.to_owned(), event: None, ack: None, deadline: now + self.timeout });
        Ok(sent)
    }
    fn finish_selection(&mut self, seq: u64) {
        let Some(selection) = self.selection.as_ref().filter(|s| s.seq == seq) else { return };
        let (Some(_), Some(event)) = (selection.ack.as_ref(), selection.event.clone()) else { return };
        let selection = self.selection.take().expect("selection");
        self.selection_confirmed = true;
        if let Some(session) = self.session.as_mut() {
            session["modelId"] = json!(selection.model_id);
            session["providerId"] = json!(selection.provider_id);
        }
        self.out.push(Out::Selection(Ok(event)));
    }

    /// `prompt`: the line to write. The turn settles as [`Out::Prompt`].
    pub fn prompt(&mut self, text: &str, now: Instant) -> Result<(String, String), MspError> {
        self.ready()?;
        let session = self.session.clone().filter(|s| s["status"] == "idle" && s.get("activeTurnId").is_some_and(Value::is_null));
        let Some(session) = session else { return Err(error("msp_session_unavailable", false)) };
        if text.trim().is_empty() {
            return Err(error("msp_invalid_request", false));
        }
        let command = command_id();
        let session_id = session["sessionId"].as_str().unwrap_or_default().to_owned();
        let params = json!({"sessionId": session_id, "commandId": command, "input": [{"type": "text", "text": text}]});
        if params.to_string().len() + 128 > self.limit {
            return Err(error("msp_frame_too_large", false));
        }
        let seq = self.next_seq();
        self.active = Some(Run {
            seq,
            session_id,
            turn_id: None,
            ack: None,
            terminal: None,
            order: vec![],
            items: HashMap::new(),
            approvals: HashMap::new(),
            revoked: HashSet::new(),
            queue: vec![],
            queued_bytes: 0,
            aborted: false,
            deadline: self.turn_timeout.map(|d| now + d),
            cancel_requested: false,
            cancel_issued: false,
            cancel: None,
        });
        match self.call("turn/start", params, Some(command), Kind::TurnStart(seq), now) {
            Ok(sent) => Ok(sent),
            Err(failure) => {
                self.micro.push_back(Micro::TurnAck { run: seq, result: Err(failure) });
                self.drain();
                Ok((String::new(), String::new()))
            }
        }
    }
    fn start_cancel(&mut self, now: Instant) {
        let Some(run) = self.active.as_mut() else { return };
        let Some(turn) = run.turn_id.clone() else { return };
        if self.closed || run.cancel_issued {
            return;
        }
        run.cancel_issued = true;
        let (seq, session) = (run.seq, run.session_id.clone());
        let command = command_id();
        let params = json!({"sessionId": session, "turnId": turn, "commandId": command});
        if let Err(failure) = self.call_out("turn/cancel", params, command, Kind::TurnCancel(seq, turn.clone()), now) {
            self.micro.push_back(Micro::CancelAck { run: seq, turn, result: Err(failure) });
        }
    }
    /// `cancel()`: `Some` when it settles at once; otherwise the answer is [`Out::Cancel`].
    pub fn cancel(&mut self, now: Instant) -> Option<Result<(), MspError>> {
        let result = self.cancel_inner(now);
        self.drain();
        result
    }
    fn cancel_inner(&mut self, now: Instant) -> Option<Result<(), MspError>> {
        if self.active.is_none() || self.closed {
            return Some(Ok(()));
        }
        if let Some(state) = self.active.as_ref().and_then(|r| r.cancel.clone()) {
            return state;
        }
        self.revoke(true);
        let run = self.active.as_mut().expect("active");
        run.cancel_requested = true;
        run.cancel = Some(None);
        if run.turn_id.is_some() {
            self.start_cancel(now);
        }
        None
    }
    /// The owner's cancellation signal.
    pub fn context_abort(&mut self, now: Instant) {
        self.cancelled = true;
        if self.active.is_some() {
            let _ = self.cancel_inner(now);
            self.drain();
        }
    }
    fn settle_cancel(&mut self, result: Result<(), MspError>) {
        if let Some(run) = self.active.as_mut() {
            if matches!(run.cancel, Some(None)) {
                run.cancel = Some(Some(result.clone()));
                self.out.push(Out::Cancel(result));
            }
        }
    }
    fn finish_turn(&mut self) {
        let Some(run) = self.active.as_ref() else { return };
        if run.ack.is_none() || run.terminal.is_none() {
            return;
        }
        self.revoke(true);
        let run = self.active.take().expect("active");
        if run.cancel_requested && !run.cancel_issued && matches!(run.cancel, Some(None)) {
            self.out.push(Out::Cancel(Ok(())));
        }
        if let Some(session) = self.session.as_mut() {
            session["status"] = json!("idle");
            session["activeTurnId"] = Value::Null;
        }
        let items = run.order.iter().filter_map(|id| run.items.get(id)).filter(|i| i["status"] != "inProgress").cloned().collect();
        self.out.push(Out::Prompt(Ok(TurnResult { ack: run.ack.expect("ack"), terminal: run.terminal.expect("terminal"), items })));
    }

    // ---- continuations ------------------------------------------------------------

    fn drain(&mut self) {
        while let Some(step) = self.micro.pop_front() {
            self.continue_with(step);
        }
    }
    fn is_run(&self, seq: u64) -> bool {
        self.active.as_ref().is_some_and(|r| r.seq == seq)
    }
    fn continue_with(&mut self, step: Micro) {
        match step {
            Micro::TurnAck { run, result } => {
                if !self.is_run(run) {
                    return;
                }
                match result {
                    Err(failure) => {
                        self.uncertain = true;
                        self.revoke(true);
                        let run = self.active.take().expect("active");
                        if matches!(run.cancel, Some(None)) {
                            self.out.push(Out::Cancel(Err(failure.clone())));
                        }
                        self.out.push(Out::Prompt(Err(MspError { may_have_executed: true, ..failure })));
                    }
                    Ok(ack) => {
                        let disposition = ack["disposition"].as_str().unwrap_or_default().to_owned();
                        if ack["status"] != "accepted"
                            || identifier(&ack["turnId"]).is_none()
                            || !["started", "queued"].contains(&disposition.as_str())
                            || ack["startedNewTurn"].as_bool() != Some(disposition == "started")
                        {
                            self.close("msp_turn_unconfirmed");
                            return;
                        }
                        let now = Instant::now();
                        let run = self.active.as_mut().expect("active");
                        let turn = ack["turnId"].as_str().unwrap_or_default().to_owned();
                        run.turn_id = Some(turn.clone());
                        run.ack = Some(ack);
                        let failed = run.queue.iter().any(|(method, params)| method == "turn/completed" && params["turnId"] == turn.as_str() && params["terminal"] != "completed");
                        if !run.cancel_requested && !run.aborted && !self.cancelled && !failed {
                            self.out.push(Out::Accepted(run.session_id.clone()));
                        }
                        let queued = std::mem::take(&mut run.queue);
                        run.queued_bytes = 0;
                        let seq = run.seq;
                        for (method, params) in queued {
                            if !self.is_run(seq) {
                                break;
                            }
                            self.run_event(&method, &params, now);
                        }
                        if self.is_run(seq) && self.active.as_ref().is_some_and(|r| r.cancel_requested) {
                            self.start_cancel(now);
                        }
                        if self.is_run(seq) {
                            self.finish_turn();
                        }
                    }
                }
            }
            Micro::CancelAck { run, turn, result } => match result {
                Ok(value) => {
                    // Node's handler runs for the run it was issued for, active or not.
                    if value["status"] != "accepted" || value["turnId"] != turn.as_str() {
                        self.close("msp_cancel_unconfirmed");
                        return;
                    }
                    if self.is_run(run) {
                        self.settle_cancel(Ok(()));
                    }
                }
                Err(failure) => {
                    if self.is_run(run) {
                        self.settle_cancel(Err(failure));
                    }
                    self.close("msp_cancel_unconfirmed");
                }
            },
            Micro::SetModelAck { seq, result } => {
                if self.selection.as_ref().is_none_or(|s| s.seq != seq) {
                    return;
                }
                match result {
                    Err(failure) => {
                        self.selection = None;
                        self.out.push(Out::Selection(Err(failure)));
                    }
                    Ok(ack) => {
                        if ack["status"] != "accepted" {
                            self.selection = None;
                            self.out.push(Out::Selection(Err(error("msp_selection_unconfirmed", false))));
                            return;
                        }
                        if let Some(selection) = self.selection.as_mut() {
                            selection.ack = Some(ack);
                        }
                        self.finish_selection(seq);
                    }
                }
            }
            Micro::DecideAck { run, approval, seq, result } => {
                if !self.is_run(run) || self.active.as_ref().and_then(|r| r.approvals.get(&approval)).is_none_or(|a| a.seq != seq) {
                    return;
                }
                match result {
                    Err(_) => {
                        let _ = self.cancel_inner(Instant::now());
                    }
                    Ok(ack) => {
                        if ack["status"] != "accepted" || ack["approvalId"] != approval.as_str() || !ack["terminal"].is_boolean() {
                            self.close("msp_approval_unconfirmed");
                            return;
                        }
                        let run = self.active.as_mut().expect("active");
                        let value = run.approvals.get_mut(&approval).expect("approval");
                        value.deciding = false;
                        value.withdraw(&mut self.out);
                        let mut update = None;
                        if ack["terminal"] == true {
                            value.terminal = true;
                            run.revoked.insert(approval.clone());
                        } else {
                            update = value.pending_update.clone();
                        }
                        if let Some(update) = update {
                            self.update_approval(&update);
                        }
                    }
                }
            }
            Micro::AskApproval { run, approval, seq } => {
                let Some(active) = self.active.as_ref().filter(|r| r.seq == run && !r.aborted) else { return };
                let Some(value) = active.approvals.get(&approval).filter(|a| a.seq == seq && !a.aborted && !a.terminal) else { return };
                let mut request = value.request.clone();
                if let Some(map) = request.as_object_mut() {
                    map.insert("runId".into(), json!(self.context.run_id));
                    map.insert("connectionId".into(), json!(self.context.connection_id));
                }
                self.out.push(Out::Approval { key: seq, request });
            }
        }
    }

    // ---- events -------------------------------------------------------------------

    fn run_event(&mut self, method: &str, params: &Value, now: Instant) {
        let Some(run) = self.active.as_mut() else { return };
        if params["sessionId"] != run.session_id.as_str() {
            return;
        }
        if method == "turn/completed" {
            if run.turn_id.as_deref().is_none_or(|t| params["turnId"] != t) {
                return;
            }
            if !params["terminal"].as_str().is_some_and(|t| ["completed", "failed", "cancelled"].contains(&t)) {
                self.close("msp_unknown_terminal");
                return;
            }
            run.terminal = Some(params.clone());
            self.finish_turn();
            return;
        }
        if method == "approval/requested" || method == "approval/request" {
            self.approval_request(params);
            return;
        }
        if method == "approval/updated" {
            self.update_approval(params);
            return;
        }
        if method == "approval/resolved" && identifier(&params["approvalId"]).is_some() {
            let approval = params["approvalId"].as_str().unwrap_or_default().to_owned();
            run.revoked.insert(approval.clone());
            if let Some(value) = run.approvals.get_mut(&approval) {
                value.resolve(&mut self.out);
            }
            return;
        }
        if method == "item/delta" {
            let item = identifier(&params["itemId"]).and_then(|id| run.items.get(id));
            if !run.aborted && item.is_some_and(|i| i["kind"] == "agentMessage" && i["status"] == "inProgress") && params["field"] == "text" && params["delta"].is_string() {
                self.out.push(Out::Text {
                    delta: params["delta"].as_str().unwrap_or_default().to_owned(),
                    item_id: params["itemId"].as_str().unwrap_or_default().to_owned(),
                    turn_id: run.turn_id.clone().unwrap_or_default(),
                });
            }
            return;
        }
        if ["item/started", "item/updated", "item/completed"].contains(&method) {
            let item = &params["item"];
            let revision = is_safe_integer(&item["revision"]).filter(|r| *r >= 1.0);
            if !object(item) || run.turn_id.as_deref().is_none_or(|t| item["turnId"] != t) || identifier(&item["itemId"]).is_none() || identifier(&item["kind"]).is_none() || revision.is_none() || !item["status"].is_string() {
                return;
            }
            let id = item["itemId"].as_str().unwrap_or_default().to_owned();
            let previous = run.items.get(&id);
            if previous.is_some_and(|p| p["revision"].as_f64().unwrap_or(0.0) >= revision.unwrap_or(0.0)) {
                return;
            }
            if run.items.len() >= 4096 && previous.is_none() {
                self.close("msp_item_limit");
                return;
            }
            if !run.items.contains_key(&id) {
                run.order.push(id.clone());
            }
            run.items.insert(id, item.clone());
            if item["kind"] == "toolCall" {
                self.out.push(Out::ToolCall(item.clone()));
            }
            if method == "item/completed" {
                self.out.push(Out::ItemCompleted(item.clone()));
            }
        }
        let _ = now;
    }
    fn notify(&mut self, method: &str, params: &Value, now: Instant) {
        if let Some(selection) = self.selection.as_mut() {
            if method == "session/modelChanged" && params["sessionId"] == selection.session_id.as_str() && params["providerId"] == selection.provider_id.as_str() && params["modelId"] == selection.model_id.as_str() {
                selection.event = Some(params.clone());
                let seq = selection.seq;
                self.finish_selection(seq);
                return;
            }
        }
        if method == "session/closed" && self.session.as_ref().is_some_and(|s| s["sessionId"] == params["sessionId"]) {
            self.session_confirmed = false;
            if self.active.is_some() {
                self.close("msp_session_closed");
            }
            return;
        }
        let limit = self.limit;
        let Some(run) = self.active.as_mut() else { return };
        if params["sessionId"] != run.session_id.as_str() {
            return;
        }
        if run.ack.is_none() {
            const HELD: [&str; 9] = ["turn/completed", "item/started", "item/updated", "item/completed", "item/delta", "approval/request", "approval/requested", "approval/updated", "approval/resolved"];
            if !HELD.contains(&method) {
                return;
            }
            run.queued_bytes += params.to_string().len();
            if run.queue.len() >= 256 || run.queued_bytes > limit * 4 {
                self.close("msp_event_queue_limit");
                return;
            }
            run.queue.push((method.to_owned(), params.clone()));
            return;
        }
        self.run_event(method, params, now);
    }
    fn receive(&mut self, frame: Value, now: Instant) {
        if frame["jsonrpc"] != "2.0" {
            self.close("msp_invalid_frame");
            return;
        }
        if let Some(method) = frame["method"].as_str().map(str::to_owned) {
            if !object(&frame["params"]) {
                self.close("msp_invalid_frame");
                return;
            }
            if let Some(id) = frame.get("id") {
                let valid = id.is_string() && identifier(id).is_some() || id.is_number() && is_safe_integer(id).is_some();
                if !valid {
                    self.close("msp_invalid_frame");
                    return;
                }
                let session_ok = self.active.as_ref().is_some_and(|a| frame["params"]["sessionId"] == a.session_id.as_str());
                if method != "approval/request" || !session_ok {
                    self.untracked(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "Method not supported"}}));
                    return;
                }
                self.untracked(json!({"jsonrpc": "2.0", "id": id, "result": {}}));
            }
            self.notify(&method, &frame["params"], now);
            return;
        }
        let Some(id) = frame["id"].as_str().map(str::to_owned) else { return };
        let Some(entry) = self.pending.get_mut(&id) else { return };
        if frame.get("result").is_none() == frame.get("error").is_none() {
            self.close("msp_invalid_frame");
            return;
        }
        if entry.response.is_none() {
            entry.response = Some(frame);
        }
        self.complete_response(&id);
    }
    /// `acceptChunk`, on bytes. A chunk that is not UTF-8 closes the transport.
    pub fn accept(&mut self, bytes: &[u8], now: Instant) {
        if self.closed {
            return;
        }
        self.buffer.extend_from_slice(bytes);
        while let Some(end) = self.buffer.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=end).collect();
            let line = &line[..line.len() - 1];
            if line.len() > self.limit {
                self.close("msp_frame_too_large");
                return;
            }
            let Ok(text) = std::str::from_utf8(line) else {
                self.close("msp_invalid_utf8");
                return;
            };
            if text.chars().all(|c| matches!(c, '\r' | '\t' | ' ')) {
                continue;
            }
            let Ok(frame) = serde_json::from_str::<Value>(text) else {
                self.close("msp_invalid_frame");
                return;
            };
            if !frame.is_object() {
                self.close("msp_invalid_frame");
                return;
            }
            self.receive(frame, now);
            if self.closed {
                return;
            }
        }
        if self.buffer.len() > self.limit {
            self.close("msp_frame_too_large");
        }
        self.drain();
    }
    /// Timers: requests, the selection, approvals and the turn.
    pub fn expire(&mut self, now: Instant) {
        if self.selection.as_ref().is_some_and(|s| s.deadline <= now) {
            self.selection = None;
            self.out.push(Out::Selection(Err(error("msp_selection_unconfirmed", false))));
        }
        let mut late: Vec<(String, Instant)> = self.pending.iter().filter(|(_, p)| p.deadline <= now).map(|(id, p)| (id.clone(), p.deadline)).collect();
        late.sort_by_key(|(id, deadline)| (*deadline, id.trim_start_matches("cvmsp-").parse::<u64>().unwrap_or(0)));
        for (id, _) in late {
            let Some(entry) = self.pending.remove(&id) else { continue };
            let failure = error("msp_request_timeout", entry.method == "turn/start");
            match entry.kind.clone() {
                Kind::Initialize | Kind::StartSession | Kind::ResumeSession | Kind::SetApprovalMode | Kind::ListModels => self.out.push(Out::Response { id, result: Err(failure) }),
                Kind::SetModel(seq) => self.micro.push_back(Micro::SetModelAck { seq, result: Err(failure) }),
                Kind::TurnStart(run) => self.micro.push_back(Micro::TurnAck { run, result: Err(failure) }),
                Kind::TurnCancel(run, turn) => self.micro.push_back(Micro::CancelAck { run, turn, result: Err(failure) }),
                Kind::Decide { run, approval, seq } => self.micro.push_back(Micro::DecideAck { run, approval, seq, result: Err(failure) }),
            }
            if entry.command.is_some() {
                self.close("msp_request_timeout");
            }
        }
        let mut due: Vec<(String, u64)> = self.active.as_ref().map(|r| r.approvals.iter().filter(|(_, a)| a.deadline.is_some_and(|d| d <= now)).map(|(k, a)| (k.clone(), a.seq)).collect()).unwrap_or_default();
        due.sort_by_key(|(_, seq)| *seq);
        for (approval, _) in due {
            let Some(value) = self.active.as_mut().and_then(|r| r.approvals.get_mut(&approval)) else { continue };
            value.withdraw(&mut self.out);
            let _ = self.cancel_inner(now);
        }
        if self.active.as_ref().and_then(|r| r.deadline).is_some_and(|d| d <= now) {
            self.close("msp_turn_timeout");
        }
        self.drain();
    }
}


#[test]
fn mission_launch_applies_muse_approval_mode_on_start_and_resume() {
    for project in [false, true] {
        let mut client = Client::new(Context { run_id: "run".into(), connection_id: "muse".into() }).unwrap();
        client.initialized = true;
        let (_, wire) = client.start_with_access("/work", project, Instant::now()).unwrap();
        let request: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(request["params"].get("approvalMode"), project.then(|| json!("allowAll")).as_ref());
        client.session_started(Ok(json!({"session":{"sessionId":"saved","status":"idle","activeTurnId":null},"viewCursor":"1"}))).unwrap();
        let (_, wire) = client.set_project_access(Instant::now()).unwrap();
        let request: Value = serde_json::from_str(&wire).unwrap();
        assert_eq!(request["method"], "session/setApprovalMode");
        assert_eq!(request["params"]["sessionId"], "saved");
        assert_eq!(request["params"]["mode"], "allowAll");
    }
}

#[cfg(test)]
mod contract_tests;
