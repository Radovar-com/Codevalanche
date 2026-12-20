//! L5g: a run over the person's own ZCode (`zcodeCliExternalAgentProvider.ts`
//! plus `zcodeSubscriptionProtocolClient.ts`). The app-server is the person's
//! `zcode.cjs`, started on ZCode's own Electron (else the person's `node`);
//! this actor is the client Node ran: create or resume a session, verify the
//! model, mode and reasoning it reports, remember the session, subscribe, send
//! the prompt, wait for the turn's terminal event, read the answer.
mod interactions;
use interactions::{allow_always_rules, approval_scope, permission_response};
pub use interactions::{question_card, question_response};

use super::{controls::*, *};
use crate::zcode::{
    admission::Admitted,
    contract,
    protocol::{Client, Inbound},
    session,
};
use codevalanche_agent_process::{redaction, AgentProcess, ProcessEvent};
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

/// `DEFAULT_ADMISSION_TIMEOUT_MS`: bounds the handshake after `session/send`,
/// never the turn.
pub const ADMISSION_TIMEOUT: Duration = Duration::from_millis(120_000);
/// `session/stop` is raced against this before the child is ended.
const STOP_GRACE: Duration = Duration::from_millis(1_000);
/// ZCode's documented normal exit is stdin EOF; the kill follows this wait.
const EXIT_GRACE: Duration = Duration::from_millis(1_500);
const STREAM_LIMIT: usize = 4 * 1024 * 1024;
const STDERR_TAIL_LINES: usize = 64;
const STDERR_TAIL_BYTES: usize = 16 * 1024;

pub struct ZCodeRun {
    pub helper: PathBuf,
    pub admitted: Admitted,
    /// The words sent to ZCode: the handoff prompt, or the person's answer to a question.
    pub prompt: String,
    pub run_id: String,
    pub admission_timeout: Duration,
    /// `executeStreaming(request, emit, canAsk)`: `false` is a run no one can answer
    /// (ZCode's own Deny and decline answer every interaction; no card is shown).
    pub can_ask: bool,
    /// The peer and wake tools' server (`codevalanche_peer`), when the run is offered them.
    pub mcp: Option<super::mcp::McpOwner>,
}

impl ZCodeRun {
    /// B2-stop4: what must match for a later turn of the conversation to go
    /// into the held ZCode (the same task launch; the held session is compared
    /// with the one to resume).
    pub fn reuse_key(&self) -> Vec<String> {
        let a = &self.admitted;
        vec!["zcode".into(), self.helper.display().to_string(), a.connection_id.clone(), a.cwd.display().to_string(), a.model_id.into(),
            format!("{:?}", a.mode), format!("{:?}", a.reasoning_level), a.home.display().to_string(), a.binding.clone(),
            self.can_ask.to_string(), self.mcp.is_some().to_string()]
    }
    pub fn resumed_session(&self) -> Option<&str> {
        self.admitted.session_id.as_deref()
    }
}

/// Node's `fail(code, message)`.
struct Fail {
    code: String,
    message: String,
}
impl Fail {
    /// A thrown `Error(message)`: the run fails as `zcode_native_failed`.
    fn thrown(message: impl Into<String>) -> Self {
        Self { code: "zcode_native_failed".into(), message: message.into() }
    }
    fn with(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self { code: code.into(), message: message.into() }
    }
}

enum Terminal {
    Completed { result_type: String },
    Failed(Value),
    AdmissionFailed,
    AdmissionTimeout(Option<String>),
    Steered,
    SessionClosed(Option<String>),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Step {
    Open,
    SetModel,
    SetThought,
    SetMode,
    Read,
    Subscribe,
    Send,
    Live,
    FinalRead,
}
enum Purpose {
    Main(Step),
    Stop,
    Probe,
}

enum Kind {
    Permission { options: Vec<Value>, allow_always: bool },
    Plan,
    Question,
}
/// One card per ZCode requestId, however many protocol ids announce it.
struct Interaction {
    kind: Kind,
    /// Only this id can receive a new answer. The first id still identifies
    /// the displayed card in Live::by_event.
    latest_id: Value,
    response: Option<Value>,
    /// ZCode settled the question itself (`userInput.resolved`): its card is gone.
    withdrawn: bool,
}

impl Interaction {
    fn reannounce(&mut self, id: &Value) -> Option<Value> {
        self.latest_id = id.clone();
        self.response.clone()
    }
}

fn text(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}
fn utf16_prefix(value: &str, limit: usize) -> String {
    let mut count = 0;
    value
        .chars()
        .take_while(|c| {
            count += c.len_utf16();
            count <= limit
        })
        .collect()
}

/// `assistantText`: the current turn's answer in a session snapshot.
fn assistant_text(snapshot: &Value, baseline: &HashSet<String>, user_message_id: Option<&str>) -> String {
    let Some(messages) = snapshot["messages"].as_array() else { return String::new() };
    for message in messages.iter().rev() {
        if message["role"] != "assistant" && message["info"]["role"] != "assistant" {
            continue;
        }
        let info = &message["info"];
        let Some(id) = info["messageId"].as_str() else { continue };
        if baseline.contains(id) || user_message_id.is_some_and(|u| info["parentMessageId"] != u) {
            continue;
        }
        if let Some(content) = message["content"].as_str() {
            return content.to_owned();
        }
        let parts = message["parts"].as_array().or_else(|| message["content"].as_array());
        let joined: String = parts
            .into_iter()
            .flatten()
            .map(|p| if p["type"] == "text" { p["text"].as_str().unwrap_or("") } else { "" })
            .collect();
        if !joined.is_empty() {
            return joined;
        }
    }
    String::new()
}

/// `describeTurnFailure`: ZCode's own words for why a turn ended.
fn describe_turn_failure(payload: &Value) -> (String, String) {
    let error = &payload["error"];
    let attribution = &error["attribution"];
    let code = text(&error["code"]).or_else(|| text(&error["type"])).unwrap_or("unknown");
    let mut parts = vec![text(&error["message"]).unwrap_or("ZCode ended this turn with an error it did not describe.").to_owned()];
    let facts: Vec<String> = [
        text(&attribution["source"]).map(str::to_owned),
        text(&attribution["errorPhase"]).map(str::to_owned),
        attribution["statusCode"].as_f64().map(|n| format!("HTTP {}", Value::from(n).to_string().trim_end_matches(".0"))),
        text(&attribution["providerId"]).map(str::to_owned),
        match attribution["retryable"] {
            Value::Bool(false) => Some("not retryable".into()),
            Value::Bool(true) => Some("retryable".into()),
            _ => None,
        },
        text(&payload["turnPhase"]).map(str::to_owned),
    ]
    .into_iter()
    .flatten()
    .collect();
    if !facts.is_empty() {
        parts.push(format!("({})", facts.join(" · ")));
    }
    if let Some(underlying) = text(&error["underlyingErrorMessage"]) {
        if Some(underlying) != text(&error["message"]) {
            parts.push(underlying.to_owned());
        }
    }
    (format!("zcode_native_turn_failed:{code}"), parts.join(" "))
}

/// `TURN_RESULT_REFUSALS`.
fn turn_result_refusal(result_type: &str) -> Option<&'static str> {
    Some(match result_type {
        "error_max_turns" => "ZCode stopped this turn at its maximum number of steps before finishing the work.",
        "error_max_tool_calls" => "ZCode stopped this turn at its maximum number of tool calls before finishing the work.",
        "error_max_budget" => "ZCode stopped this turn at its budget limit before finishing the work.",
        "error_during_execution" => "ZCode ended this turn during execution without completing it.",
        _ => return None,
    })
}

struct Live<'a> {
    run: &'a ZCodeRun,
    /// B2-stop4: the run whose turn this is (a later run takes the held CLI).
    resources: ActorResources,
    turn: Option<(String, String)>,
    inbox: &'a ActorInbox,
    process: AgentProcess,
    client: Client,
    key: String,
    reasoning: &'static str,
    step: Step,
    purposes: HashMap<u64, Purpose>,
    session_id: Option<String>,
    snapshot: Value,
    baseline: HashSet<String>,
    admitted: bool,
    admission_deadline: Option<Instant>,
    probing: bool,
    terminal: Option<Terminal>,
    streamed: String,
    pending_text: String,
    active_turn: Option<String>,
    user_message: Option<String>,
    fatal: Option<String>,
    approvals: HashMap<String, Interaction>,
    questions: HashMap<String, Interaction>,
    /// The first protocol id of an interaction (as the card's native request id) -> (is question, requestId).
    by_event: HashMap<String, (bool, String)>,
    stderr: VecDeque<String>,
    final_read: Option<Value>,
    /// `pendingQuestion`: the first question a run without a live card was refused.
    pending_question: Option<Value>,
}

type Step_ = Result<(), Fail>;

impl<'a> Live<'a> {
    fn cleanse(&self, value: &str) -> String {
        redaction::owner(value, std::slice::from_ref(&self.key))
    }
    fn cleanse_failure(&self, value: &str) -> String {
        redaction::diagnostic(&value.replace(&self.key, "[REDACTED]"))
    }
    fn commit(&self, event: Value) -> Step_ {
        self.resources.sink.commit(event).map_err(|e| Fail::thrown(e.code))
    }
    fn send(&mut self, method: &str, params: Value, purpose: Purpose) -> Step_ {
        let (id, line) = self.client.request(method, params).map_err(Fail::thrown)?;
        self.purposes.insert(id, purpose);
        self.process.write(&line).map_err(|_| Fail::thrown("zcode_protocol_write_failed"))
    }
    fn main(&mut self, step: Step, method: &str, params: Value) -> Step_ {
        self.step = step;
        self.send(method, params, Purpose::Main(step))
    }
    fn tail(&self) -> String {
        let mut lines: Vec<String> = self.stderr.iter().cloned().collect();
        while lines.join("\n").len() > STDERR_TAIL_BYTES && lines.len() > 1 {
            lines.remove(0);
        }
        lines.join("\n").trim().to_owned()
    }
    fn process_closed(&self) -> Fail {
        let tail = redaction::diagnostic(&self.tail());
        let code = "zcode_protocol_process_closed";
        Fail::thrown(if tail.trim().is_empty() { code.to_owned() } else { format!("{code}\n\nstderr tail:\n{}", tail.trim()) })
    }
    fn session(&self) -> &str {
        self.session_id.as_deref().unwrap_or_default()
    }
    fn settle(&mut self, outcome: Terminal) {
        if self.terminal.is_some() {
            return;
        }
        if matches!(&outcome, Terminal::Completed { result_type } if result_type == "success") {
            self.inbox.completed_answer.store(true, std::sync::atomic::Ordering::Release);
        }
        self.terminal = Some(outcome);
    }

    fn emit_text(&mut self, value: &str, flush: bool) -> Step_ {
        if let Some(event) = super::assistant_delta::event(
            "zcode",
            self.active_turn.as_deref(),
            &mut self.pending_text,
            std::slice::from_ref(&self.key),
            value,
            flush,
        ) {
            self.commit(event)?;
        }
        Ok(())
    }

    fn open(&mut self) -> Step_ {
        let admitted = &self.run.admitted;
        let binding = &admitted.binding;
        let workspace = json!({"workspacePath": admitted.cwd, "workspaceIdentity": binding, "workspaceKey": binding});
        let model = json!({"providerId": contract::NATIVE_PROVIDER_ID, "modelId": admitted.model_id, "options": {"reasoningLevel": self.reasoning}});
        let servers = self.run.mcp.as_ref().map(|owner| {
            let server = owner.server();
            let env: Vec<Value> = server["env"].as_object().into_iter().flatten().map(|(name, value)| json!({"name": name, "value": value})).collect();
            json!([{"name": "codevalanche_peer", "command": server["command"], "args": server["args"], "env": env, "isolation": "session"}])
        });
        let (method, mut params) = match &admitted.session_id {
            Some(id) => ("session/resume", json!({"sessionId": id, "workspace": workspace, "thoughtLevel": self.reasoning})),
            None => {
                let mut params = json!({"workspace": workspace, "model": model, "thoughtLevel": self.reasoning});
                if let Some(mode) = &admitted.mode {
                    params["mode"] = json!(mode);
                }
                params["persistence"] = json!("immediate");
                ("session/create", params)
            }
        };
        if let Some(servers) = servers {
            params["mcpServers"] = servers;
        }
        self.main(Step::Open, method, params)
    }
    fn model(&self) -> Value {
        json!({"providerId": contract::NATIVE_PROVIDER_ID, "modelId": self.run.admitted.model_id, "options": {"reasoningLevel": self.reasoning}})
    }

    /// The model, mode and reasoning the session reports are the ones asked for.
    fn verify(&mut self) -> Step_ {
        let admitted = &self.run.admitted;
        let session = &self.snapshot["session"];
        if session["model"]["modelId"] != admitted.model_id
            || session["model"]["providerId"] != contract::NATIVE_PROVIDER_ID
            || admitted.mode.as_ref().is_some_and(|mode| session["mode"] != mode.as_str())
        {
            return Err(Fail::thrown("zcode_native_selection_mismatch"));
        }
        let thought = &self.snapshot["settings"]["thoughtLevel"];
        let current = if thought["current"].is_null() { &thought["defaultLevel"] } else { &thought["current"] };
        if current != self.reasoning {
            return Err(Fail::thrown("zcode_native_reasoning_mismatch"));
        }
        for message in self.snapshot["messages"].as_array().into_iter().flatten() {
            if let Some(id) = message["info"]["messageId"].as_str() {
                self.baseline.insert(id.to_owned());
            }
        }
        session::write_session(&admitted.home, &admitted.binding, self.session()).map_err(|m| Fail::thrown(m))?;
        let params = json!({"sessionId": self.session(), "deliveryKind": "desktop-continuous", "includeSnapshot": false});
        self.main(Step::Subscribe, "session/subscribe", params)
    }

    fn on_response(&mut self, id: u64, result: Result<Value, crate::zcode::protocol::RpcError>) -> Step_ {
        let purpose = self.purposes.remove(&id);
        match purpose {
            Some(Purpose::Stop) | None => Ok(()),
            Some(Purpose::Probe) => {
                self.probing = false;
                match result {
                    Ok(probe) => {
                        let projection = &probe["projection"];
                        if text(&projection["currentTurnId"]).is_some() || text(&probe["runtime"]["activeTurnId"]).is_some() {
                            self.admitted = true;
                        } else {
                            self.settle(Terminal::AdmissionTimeout(text(&projection["lastError"]["message"]).map(str::to_owned)));
                        }
                    }
                    // The read is diagnostics; its failure does not change the verdict.
                    Err(_) => self.settle(Terminal::AdmissionTimeout(None)),
                }
                Ok(())
            }
            Some(Purpose::Main(step)) => {
                let result = result.map_err(|_| Fail::thrown("zcode_protocol_request_failed"))?;
                self.on_main(step, result)
            }
        }
    }

    fn on_main(&mut self, step: Step, result: Value) -> Step_ {
        let sid = self.session().to_owned();
        match step {
            Step::Open => {
                self.snapshot = result;
                let id = self.snapshot["session"]["sessionId"].as_str().unwrap_or_default().to_owned();
                if !session::session_id_valid(&id) || self.run.admitted.session_id.as_ref().is_some_and(|stored| *stored != id) {
                    return Err(Fail::thrown("zcode_native_resume_identity_mismatch"));
                }
                self.inbox.set_identity(NativeIdentity::Acp { session_id: id.clone() });
                self.session_id = Some(id.clone());
                if self.run.admitted.session_id.is_some() {
                    let model = self.model();
                    self.main(Step::SetModel, "session/setModel", json!({"sessionId": id, "model": model}))
                } else {
                    self.verify()
                }
            }
            Step::SetModel => self.main(Step::SetThought, "session/setThoughtLevel", json!({"sessionId": sid, "thoughtLevel": self.reasoning})),
            Step::SetThought => match self.run.admitted.mode.clone() {
                Some(mode) => self.main(Step::SetMode, "session/setMode", json!({"sessionId": sid, "mode": mode})),
                None => self.main(Step::Read, "session/read", json!({"sessionId": sid})),
            },
            Step::SetMode => self.main(Step::Read, "session/read", json!({"sessionId": sid})),
            Step::Read => {
                self.snapshot = result;
                self.verify()
            }
            Step::Subscribe => {
                if self.inbox.stop_requested() {
                    return Err(Fail::with("zcode_native_cancelled", "ZCode was cancelled."));
                }
                // Launched with no mode, the mode ZCode's session reports is the person's own.
                if self.run.admitted.mode.is_none() {
                    if let Some(mode) = text(&self.snapshot["session"]["mode"]) {
                        if regex::Regex::new(r"^:?[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$").is_ok_and(|re| re.is_match(mode)) {
                            let line = json!({"format":"codevalanche.harness_permission_mode.v1","harnessId":"zcode","modeId":mode});
                            self.commit(json!({"kind":"stdout","text":format!("{line}\n")}))?;
                        }
                    }
                }
                let (content, input) = (self.prompt_text(), self.run_id());
                self.main(Step::Send, "session/send", json!({"sessionId": sid, "inputId": input, "content": content}))
            }
            Step::Send => {
                self.step = Step::Live;
                if !self.admitted && self.terminal.is_none() {
                    self.admission_deadline = Some(Instant::now() + self.run.admission_timeout);
                }
                Ok(())
            }
            Step::FinalRead => {
                self.final_read = Some(result);
                Ok(())
            }
            Step::Live => Ok(()),
        }
    }

    fn on_notification(&mut self, method: &str, params: &Value) -> Step_ {
        if self.session_id.is_none() || params["sessionId"] != self.session() {
            return Ok(());
        }
        let run_id = self.run_id();
        if method == "state.updated" {
            if self.admitted || self.terminal.is_some() {
                return Ok(());
            }
            // A prompt that was rejected is only ever reported here.
            if params["reason"] == "prompt_failed" {
                self.settle(Terminal::AdmissionFailed);
            }
            return Ok(());
        }
        if method != "session/event" {
            return Ok(());
        }
        let payload = &params["payload"];
        let kind = params["type"].as_str().unwrap_or_default();
        // #104: ZCode settled a question itself (or another client answered it): the card is withdrawn.
        if kind == "userInput.resolved" {
            if let Some(request_id) = text(&payload["requestId"]).map(str::to_owned) {
                let open = self.questions.get(&request_id).is_some_and(|q| q.response.is_none() && !q.withdrawn);
                if open {
                    if let Some(question) = self.questions.get_mut(&request_id) {
                        question.withdrawn = true;
                    }
                    let card = self.by_event.iter().find(|(_, (question, id))| *question && *id == request_id).map(|(event, _)| event.clone());
                    if let Some(card) = card {
                        let card: Value = serde_json::from_str(&card).unwrap_or(Value::Null);
                        self.commit(json!({"kind":"native_request_withdrawn","id":card}))?;
                    }
                }
            }
        }
        let ours = payload["inputId"] == run_id.as_str() || (self.active_turn.is_some() && params["turnId"].as_str() == self.active_turn.as_deref());
        if kind == "turn.started" && payload["inputId"] == run_id.as_str() {
            self.resources.sink.turn_input_accepted(&[&run_id, params["turnId"].as_str().unwrap_or("")]).map_err(|e| Fail::thrown(e.code))?;
            self.active_turn = params["turnId"].as_str().map(str::to_owned);
            self.user_message = payload["messageId"].as_str().map(str::to_owned);
            self.admitted = true;
            self.admission_deadline = None;
        }
        // Raw deltas could split a credential across separate evidence records.
        if kind != "model.streaming" || payload["kind"] == "tool_call" {
            let mut event = Map::new();
            event.insert("harnessId".into(), json!("zcode"));
            if let Some(object) = params.as_object() {
                for (key, value) in object {
                    event.insert(key.clone(), value.clone());
                }
            }
            let content = self.cleanse(&Value::Object(event).to_string());
            self.commit(json!({"kind":"evidence","entry":{"kind":"stream_json","content":content}}))?;
        }
        if kind == "turn.steerQueued" && payload["inputId"] == run_id.as_str() {
            self.admitted = true;
            self.admission_deadline = None;
            self.settle(Terminal::Steered);
            return Ok(());
        }
        if kind == "session.closed" {
            self.settle(Terminal::SessionClosed(text(&payload["reason"]).map(str::to_owned)));
            return Ok(());
        }
        if ours && kind == "turn.completed" {
            self.admitted = true;
            let result_type = match &payload["resultType"] {
                Value::Null => String::new(),
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            self.settle(Terminal::Completed { result_type });
            return Ok(());
        }
        if ours && kind == "turn.failed" {
            self.admitted = true;
            self.settle(Terminal::Failed(payload.clone()));
            return Ok(());
        }
        if ours && kind == "model.streaming" && payload["kind"] == "text_delta" {
            if let Some(delta) = payload["delta"].as_str() {
                if self.streamed.len() + delta.len() > STREAM_LIMIT {
                    self.fatal = Some("zcode_native_output_limit_exceeded".into());
                    return Ok(());
                }
                self.streamed.push_str(delta);
                self.emit_text(delta, false)?;
            }
        }
        Ok(())
    }

    fn respond(&mut self, id: &Value, result: Option<Value>, error: Option<Value>) -> Step_ {
        let line = Client::respond(id, result, error);
        self.process.write(&line).map_err(|_| Fail::thrown("zcode_protocol_write_failed"))
    }

    /// Repeated protocol ids belong to one card. Replay a settled answer, or
    /// let the open card answer the latest id when the person decides.
    fn replay_interaction(&mut self, id: &Value, request_id: &str, question: bool) -> Result<bool, Fail> {
        let map = if question { &mut self.questions } else { &mut self.approvals };
        let Some(existing) = map.get_mut(request_id) else { return Ok(false) };
        if let Some(response) = existing.reannounce(id) {
            self.respond(id, Some(response), None)?;
        }
        Ok(true)
    }

    fn on_server_request(&mut self, id: Value, method: &str, params: Value) -> Step_ {
        if method == "session/requestRuntimePreferences" {
            return self.respond(&id, None, Some(json!({"code": -32601, "message": "Use the native runtime compatibility defaults"})));
        }
        let ours = self.session_id.is_some() && params["sessionId"] == self.session();
        if method == "interaction/requestPermission" && ours {
            // #109: no card can show it: ZCode's own Deny answer, never words of ours.
            if !self.run.can_ask {
                let answer = params["options"].as_array().and_then(|o| o.iter().find(|o| o["kind"] == "deny")).and_then(|o| o.get("response")).filter(|r| !r.is_null()).cloned().unwrap_or_else(|| json!({"decision": "deny"}));
                return self.respond(&id, Some(answer), None);
            }
            let request_id = text(&params["requestId"]).or_else(|| text(&params["toolCallId"])).map(str::to_owned).unwrap_or_else(|| format!("native_zcode_{}", uuid_like()));
            if self.replay_interaction(&id, &request_id, false)? {
                return Ok(());
            }
            let tool = text(&params["toolName"]).unwrap_or("ZCode tool permission").to_owned();
            let scope = approval_scope(&tool);
            let options: Vec<Value> = params["options"].as_array().cloned().unwrap_or_default();
            let offer = allow_always_rules(&options);
            let risk = text(&params["riskLevel"]).map(|r| format!("risk: {r}"));
            let reason = self.cleanse(&[text(&params["reason"]).map(str::to_owned), risk].into_iter().flatten().collect::<Vec<_>>().join(" · "));
            let input = if params["input"].is_null() || params["input"] == json!(false) { json!({}) } else { params["input"].clone() };
            let mut card = json!({
                "harnessId": "zcode",
                "method": method,
                "title": self.cleanse(&tool),
                "cwd": self.run.admitted.cwd,
                "commandPreview": utf16_prefix(&self.cleanse(&input.to_string()), 2000),
            });
            if let Some(rules) = &offer {
                card["allowAlways"] = json!({"scope": "persistent", "rules": rules.iter().map(|r| self.cleanse(r)).collect::<Vec<_>>()});
            }
            let mut shown = params.clone();
            match reason.is_empty() {
                true => {
                    if let Some(object) = shown.as_object_mut() {
                        object.remove("reason");
                    }
                }
                false => shown["reason"] = json!(reason),
            }
            self.commit(json!({"kind":"native_request","id":id,"method":method,"params":shown,"card":{"scope":scope,"nativeRequest":card}}))?;
            self.by_event.insert(id.to_string(), (false, request_id.clone()));
            self.approvals.insert(request_id, Interaction { kind: Kind::Permission { options, allow_always: offer.is_some() }, latest_id: id, response: None, withdrawn: false });
            return Ok(());
        }
        if method == "interaction/requestUserInput" && ours {
            let mut params = params;
            let request_id = match text(&params["requestId"]) {
                Some(r) => r.to_owned(),
                None => {
                    let made = format!("native_zcode_{}", uuid_like());
                    params["requestId"] = json!(made);
                    made
                }
            };
            if params["schema"]["interaction"] == "plan_approval" {
                if !self.run.can_ask {
                    return self.respond(&id, Some(json!({"action": "decline"})), None);
                }
                if self.replay_interaction(&id, &request_id, false)? {
                    return Ok(());
                }
                // A plan approval authorises the edits that follow it.
                let input = if params["input"].is_null() || params["input"] == json!(false) { json!({}) } else { params["input"].clone() };
                let card = json!({
                    "harnessId": "zcode",
                    "method": method,
                    "title": self.cleanse(text(&params["toolName"]).unwrap_or("ZCode plan approval")),
                    "cwd": self.run.admitted.cwd,
                    "commandPreview": utf16_prefix(&self.cleanse(&input.to_string()), 2000),
                });
                let mut shown = params.clone();
                shown["reason"] = json!(self.cleanse(text(&params["prompt"]).unwrap_or("ZCode asked to leave plan mode and start making changes.")));
                self.commit(json!({"kind":"native_request","id":id,"method":method,"params":shown,"card":{"scope":"fs.write","nativeRequest":card}}))?;
                self.by_event.insert(id.to_string(), (false, request_id.clone()));
                self.approvals.insert(request_id, Interaction { kind: Kind::Plan, latest_id: id, response: None, withdrawn: false });
                return Ok(());
            }
            // AskUserQuestion: ZCode holds its turn for the answer.
            if self.replay_interaction(&id, &request_id, true)? {
                return Ok(());
            }
            if !self.run.can_ask {
                // No live card: ZCode's own "declined" ends the call; the card shows when
                // the turn ends and the answer is the next message.
                if self.pending_question.is_none() {
                    self.pending_question = question_card(&params);
                }
                let declined = json!({"action": "decline"});
                self.questions.insert(request_id, Interaction { kind: Kind::Question, latest_id: id.clone(), response: Some(declined.clone()), withdrawn: false });
                return self.respond(&id, Some(declined), None);
            }
            self.commit(json!({"kind":"native_request","id":id,"method":method,"params":params}))?;
            self.by_event.insert(id.to_string(), (true, request_id.clone()));
            self.questions.insert(request_id, Interaction { kind: Kind::Question, latest_id: id, response: None, withdrawn: false });
            return Ok(());
        }
        let tool = text(&params["toolName"]).map(|t| format!(" ({t})")).unwrap_or_default();
        self.fatal = Some(format!("zcode_native_client_request_unsupported:{method}{tool}"));
        // -32601 is only safe for the runtime-preferences probe; every other request fails its caller.
        if method.starts_with("interaction/") {
            self.respond(&id, Some(json!({"decision": "deny", "action": "decline"})), None)
        } else {
            self.respond(&id, None, Some(json!({"code": -32601, "message": "Codevalanche cannot relay this native request"})))
        }
    }

    /// The person's answer to a card.
    fn answer_card(&mut self, id: &Value, result: &Value) -> Result<bool, Fail> {
        let Some((question, request_id)) = self.by_event.get(&id.to_string()).cloned() else { return Ok(false) };
        let map = if question { &mut self.questions } else { &mut self.approvals };
        let Some(entry) = map.get_mut(&request_id) else { return Ok(false) };
        if entry.response.is_some() || entry.withdrawn {
            return Ok(false);
        }
        let response = match &entry.kind {
            Kind::Permission { options, allow_always } => permission_response(options, *allow_always, result["decision"].as_str().unwrap_or("deny")),
            Kind::Plan => {
                if result["decision"] == "deny" {
                    json!({"action": "decline"})
                } else {
                    json!({"action": "accept", "content": {"answers": {"Review this implementation plan.": "approve"}}})
                }
            }
            // The run owner builds the question's response with `question_response`.
            Kind::Question => result.clone(),
        };
        entry.response = Some(response.clone());
        let latest = entry.latest_id.clone();
        self.respond(&latest, Some(response), None)?;
        Ok(true)
    }

    fn serve_commands(&mut self) -> Step_ {
        while let Ok(message) = self.inbox.commands.try_recv() {
            match message.command {
                ControlCommand::Respond { id, result, .. } => {
                    self.commit(json!({"kind":"decision","id":id,"result":result}))?;
                    let reply = if self.answer_card(&id, &result)? { ControlReply::Accepted } else { ControlReply::Refused("native_request_not_pending".into()) };
                    let _ = message.reply.try_send(reply);
                }
                _ => {
                    let _ = message.reply.try_send(ControlReply::NextTurn);
                }
            }
        }
        Ok(())
    }

    /// One pass: bytes in, notifications and requests served, timers checked.
    fn pump(&mut self) -> Step_ {
        self.resources.assert_current().map_err(|e| Fail::thrown(e.code))?;
        self.serve_commands()?;
        let mut inbound = Vec::new();
        for (id, method) in self.client.expire(Instant::now()) {
            match self.purposes.remove(&id) {
                Some(Purpose::Main(_)) => return Err(Fail::thrown(format!("zcode_protocol_request_timeout:{method}"))),
                Some(Purpose::Probe) => {
                    self.probing = false;
                    self.settle(Terminal::AdmissionTimeout(None));
                }
                _ => {}
            }
        }
        let direct_exit = self.process.child_exit_code().is_some();
        match self.process.recv_timeout(Duration::from_millis(if direct_exit { 100 } else { 10 })) {
            Ok(ProcessEvent::Stdout(bytes)) => inbound = self.client.feed(&bytes).map_err(Fail::thrown)?,
            Ok(ProcessEvent::Stderr(bytes)) => {
                for line in redaction::diagnostic(&String::from_utf8_lossy(&bytes)).lines().filter(|l| !l.trim().is_empty()) {
                    let line: String = if line.chars().count() > 2000 { format!("{}…", line.chars().take(2000).collect::<String>()) } else { line.to_owned() };
                    self.stderr.push_back(line);
                    if self.stderr.len() > STDERR_TAIL_LINES {
                        self.stderr.pop_front();
                    }
                }
            }
            Ok(ProcessEvent::Exit(_)) => return Err(self.process_closed()),
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => { if direct_exit { return Err(self.process_closed()); } }
            Err(_) => return Err(self.process_closed()),
        }
        for message in inbound {
            match message {
                Inbound::Response { id, result, .. } => self.on_response(id, result)?,
                Inbound::Notification { method, params } => self.on_notification(&method, &params)?,
                Inbound::ServerRequest { id, method, params } => self.on_server_request(id, &method, params)?,
            }
        }
        if let Some(deadline) = self.admission_deadline {
            if Instant::now() >= deadline && !self.admitted && self.terminal.is_none() && !self.probing {
                self.admission_deadline = None;
                self.probing = true;
                let sid = self.session().to_owned();
                self.send("session/read", json!({"sessionId": sid}), Purpose::Probe)?;
            }
        }
        if let Some(fatal) = self.fatal.clone() {
            // Node aborts the run here, and an abort asks ZCode to stop the session first.
            if !self.inbox.completed_answer.load(std::sync::atomic::Ordering::Acquire) {
                self.stop_dance();
            }
            return Err(Fail::thrown(fatal));
        }
        Ok(())
    }

    /// The person's Stop: ZCode's `session/stop` raced against a second, then the child ends.
    fn stop_dance(&mut self) {
        if self.session_id.is_none() || self.inbox.retire_requested() {
            return;
        }
        let sid = self.session().to_owned();
        let Ok((id, line)) = self.client.request("session/stop", json!({"sessionId": sid})) else {
            if let Some(trace) = self.inbox.stop_trace() {
                trace.written("zcode", "session/stop", false);
            }
            return;
        };
        self.purposes.insert(id, Purpose::Stop);
        let sent = self.process.write(&line);
        let stop = self.inbox.stop_trace();
        if let Some(trace) = &stop {
            trace.written("zcode", "session/stop", sent.is_ok());
        }
        if sent.is_err() {
            return;
        }
        let end = Instant::now() + STOP_GRACE;
        while Instant::now() < end {
            match self.process.recv_timeout(Duration::from_millis(20)) {
                Ok(ProcessEvent::Exit(_)) => return,
                Ok(ProcessEvent::Stdout(bytes)) => {
                    if let Ok(inbound) = self.client.feed(&bytes) {
                        if let Some(accepted) = inbound.iter().find_map(|m| match m {
                            Inbound::Response { id: answered, result, .. } if *answered == id => Some(result.is_ok()),
                            _ => None,
                        }) {
                            if let Some(trace) = &stop {
                                let outcome = if Instant::now() >= end { "late" } else if accepted { "accepted" } else { "refused" };
                                trace.reply("zcode", "session/stop", outcome);
                            }
                            return;
                        }
                    }
                }
                _ => {}
            }
        }
        if let Some(trace) = stop {
            trace.reply("zcode", "session/stop", "expired");
        }
    }

    fn run_id(&self) -> String {
        self.turn.as_ref().map_or_else(|| self.run.run_id.clone(), |turn| turn.1.clone())
    }
    fn prompt_text(&self) -> String {
        self.turn.as_ref().map_or_else(|| self.run.prompt.clone(), |turn| turn.0.clone())
    }
    /// n10 NATIV / B2-stop4: the next turn of the conversation in this held
    /// ZCode (`session/send` in the same session), under the adopting run's
    /// authority, model check and prompt fence; then awaited as the first.
    fn take_turn(&mut self, turn: super::TurnHandoff) -> Step_ {
        if self.session_id.is_none() || self.fatal.is_some() || self.process.child_exit_code().is_some() {
            return Err(Fail::thrown("zcode_held_session_gone"));
        }
        let (Some(prompt), Some(run_id)) = (turn.prompt["prompt"].as_str(), turn.prompt["runId"].as_str()) else {
            return Err(Fail::thrown("zcode_handoff_invalid"));
        };
        turn.resources.assert_current().map_err(|e| Fail::thrown(e.code))?;
        let _guard = turn.authority.transfer().map_err(|e| Fail::thrown(e.code))?;
        turn.resources.model.assert_current().map_err(|e| Fail::thrown(e.code))?;
        let _sending = turn.resources.model.hold_prompt().map_err(|e| Fail::thrown(e.code))?;
        // What the session already holds is the next turn's baseline.
        for message in self.snapshot["messages"].as_array().into_iter().flatten() {
            if let Some(id) = message["info"]["messageId"].as_str() {
                self.baseline.insert(id.to_owned());
            }
        }
        self.turn = Some((prompt.to_owned(), run_id.to_owned()));
        self.admitted = false;
        self.admission_deadline = None;
        self.terminal = None;
        self.streamed.clear();
        self.pending_text.clear();
        self.active_turn = None;
        self.user_message = None;
        self.final_read = None;
        self.pending_question = None;
        let sid = self.session().to_owned();
        let (content, input) = (self.prompt_text(), self.run_id());
        self.main(Step::Send, "session/send", json!({"sessionId": sid, "inputId": input, "content": content}))?;
        self.resources = turn.resources;
        self.inbox.adopted();
        Ok(())
    }
    fn drive(&mut self) -> Result<Option<String>, Fail> {
        self.open()?;
        self.await_turn()
    }
    /// The prompt sent, until its turn settles (the person's Stop included).
    fn await_turn(&mut self) -> Result<Option<String>, Fail> {
        loop {
            if self.inbox.retire_requested() {
                return Ok(None);
            }
            // A Stop after ZCode's successful `turn.completed` keeps the answer.
            if self.inbox.stop_requested() && !self.inbox.completed_answer.load(std::sync::atomic::Ordering::Acquire) {
                self.stop_dance();
                return Ok(None);
            }
            self.pump()?;
            if self.step == Step::Live && self.terminal.is_some() {
                break;
            }
        }
        let terminal = self.terminal.take().ok_or_else(|| Fail::thrown("zcode_native_failed"))?;
        match terminal {
            Terminal::Failed(payload) => {
                let (code, message) = describe_turn_failure(&payload);
                return Err(Fail::with(code, self.cleanse_failure(&message)));
            }
            Terminal::AdmissionFailed => return Err(Fail::with("zcode_native_admission_failed", "ZCode accepted this prompt and then refused to start a turn for it.")),
            Terminal::AdmissionTimeout(detail) => {
                let message = detail.unwrap_or_else(|| "ZCode accepted this prompt but never started a turn for it.".into());
                return Err(Fail::with("zcode_native_admission_timeout", self.cleanse_failure(&message)));
            }
            Terminal::Steered => return Err(Fail::with("zcode_native_session_busy", "ZCode queued this prompt into a turn that was already running in the same session.")),
            Terminal::SessionClosed(reason) => {
                let message = match reason {
                    Some(r) => format!("ZCode closed this session: {r}."),
                    None => "ZCode closed this session before the turn finished.".into(),
                };
                return Err(Fail::with("zcode_native_session_closed", self.cleanse_failure(&message)));
            }
            Terminal::Completed { result_type } => {
                if result_type == "cancelled" {
                    return Err(Fail::with("zcode_native_cancelled", "ZCode was cancelled."));
                }
                if result_type != "success" {
                    let message = match turn_result_refusal(&result_type) {
                        Some(detail) => detail.to_owned(),
                        None => format!("ZCode ended this turn as \"{}\".", if result_type.is_empty() { "an outcome it did not name" } else { &result_type }),
                    };
                    let code = format!("zcode_native_turn_{}", if result_type.is_empty() { "result_missing" } else { &result_type });
                    return Err(Fail::with(code, message));
                }
            }
        }
        let sid = self.session().to_owned();
        self.main(Step::FinalRead, "session/read", json!({"sessionId": sid}))?;
        while self.final_read.is_none() {
            if self.inbox.retire_requested() {
                return Ok(None);
            }
            self.pump()?;
        }
        self.snapshot = self.final_read.take().unwrap_or(Value::Null);
        self.emit_text("", true)?;
        // The run ended on a question no one could answer: it is handed on as the interruption.
        if let Some(card) = self.pending_question.take().filter(|c| c["questions"].as_array().is_some_and(|q| !q.is_empty())) {
            self.commit(json!({"kind":"interruption","request":{"requestId":card["requestId"],"questions":card["questions"]}}))?;
        }
        let streamed = self.streamed.clone();
        let assembled = assistant_text(&self.snapshot, &self.baseline, self.user_message.as_deref());
        Ok(Some(self.cleanse(if assembled.is_empty() { &streamed } else { &assembled })))
    }
}

fn uuid_like() -> String {
    let bytes: [u8; 16] = rand::random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn spawn(resources: ActorResources, config: ZCodeRun, capacity: usize) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let admitted = &config.admitted;
        let key = admitted.key.clone();
        let config_path = contract::personal_provider_config_path(&admitted.home);
        let cleanse_failure = |value: &str| redaction::diagnostic(&value.replace(&key, "[REDACTED]"));
        let mut closure = true;
        let mut failure: Option<Fail> = None;
        let mut answer = String::new();
        let mut stopped = false;
        // B2-stop4: the run whose turn ends last gets the actor's result.
        let mut latest: Option<ActorResources> = None;
        let outcome = (|| -> Result<(), Fail> {
            resources.assert_current().map_err(|e| Fail::thrown(e.code))?;
            // 0.16.x reads providers from files at startup. Written into this task's own home.
            session::write_owned_file(&admitted.home, &config_path, &contract::personal_provider_config(&key)).map_err(|m| Fail::thrown(m))?;
            let reasoning = admitted.reasoning_level.clone().map_err(Fail::thrown)?;
            let launch = resources.model.launch_material(&[]).map_err(|e| Fail::thrown(e.code))?.into_launch(config.helper.clone());
            // n10 NATIV / B2-stop2: Stop is the session's own stop; the
            // runner ends the Job only on close, owned or not.
            let runner = inbox.runner_deferring_stop(resources.runner.clone());
            let process = super::started(&mut closure, if resources.sink.retain_idle_process() {
                AgentProcess::spawn_with_helper_runner_retaining_children(launch, runner, resources.setup_gate())
            } else { AgentProcess::spawn_with_helper_runner(launch, runner, resources.setup_gate()) })
                .map_err(|e| { super::spawn_failure_diagnostic(resources.sink.as_ref(), "zcode", &e); Fail::thrown("zcode_protocol_process_spawn_failed") })?;
            // n10 H3.1: the CLI process started.
            resources.sink.process_started();
            let mut live = Live {
                run: &config,
                resources: resources.share(),
                turn: None,
                inbox: &inbox,
                process,
                client: Client::new(),
                key: key.clone(),
                reasoning,
                step: Step::Open,
                purposes: HashMap::new(),
                session_id: None,
                snapshot: json!({}),
                baseline: HashSet::new(),
                admitted: false,
                admission_deadline: None,
                probing: false,
                terminal: None,
                streamed: String::new(),
                pending_text: String::new(),
                active_turn: None,
                user_message: None,
                fatal: None,
                approvals: HashMap::new(),
                questions: HashMap::new(),
                by_event: HashMap::new(),
                stderr: VecDeque::new(),
                final_read: None,
                pending_question: None,
            };
            let mut driven = live.drive();
            'turns: loop {
                // n10 NATIV / B2-stop2: after ZCode's own `session/stop` the CLI
                // and what the agent started are held, as after an answer.
                let held_answer = match &driven {
                    Ok(Some(value)) => Some((value.clone(), ActorOutcome::Completed)),
                    Ok(None) if inbox.stop_requested() && !inbox.retire_requested() => Some((live.streamed.clone(), ActorOutcome::Stopped)),
                    _ => None,
                };
                let Some((value, outcome)) = held_answer else { break };
                let mut held = super::owned_idle::hold_for_next_turn(&live.resources, &inbox, &mut live.process, ActorResult {
                    identity: inbox.identity(), answer: value, outcome,
                    usage: None, context: None,
                });
                loop {
                    match held {
                        // B2-stop4: the next turn of the conversation in this held CLI.
                        Ok(Some((turn, reply))) => match live.take_turn(*turn) {
                            Ok(()) => {
                                let _ = reply.try_send(ControlReply::Accepted);
                                driven = live.await_turn();
                                continue 'turns;
                            }
                            Err(refused) => {
                                let _ = reply.try_send(ControlReply::Refused(refused.code.clone()));
                                // RV1 F1 (no-kill rule): a refused hand-off with a
                                // live CLI keeps it held for its run.
                                if refused.code != "zcode_held_session_gone" && live.process.child_exit_code().is_none() {
                                    held = super::owned_idle::keep_holding(&live.resources, &inbox, &mut live.process);
                                    continue;
                                }
                                driven = Err(refused);
                            }
                        },
                        Ok(None) => {}
                        Err(code) => driven = Err(Fail::with(code.clone(), code)),
                    }
                    break;
                }
                break;
            }
            latest = Some(live.resources.share());
            let graceful = driven.is_ok() && !inbox.stop_requested() && !inbox.retire_requested();
            if graceful {
                // ZCode's documented normal exit is stdin EOF; the kill is the fallback.
                let _ = live.process.close_stdin();
                let end = Instant::now() + EXIT_GRACE;
                while Instant::now() < end {
                    match live.process.recv_timeout(Duration::from_millis(20)) {
                        Ok(ProcessEvent::Exit(_)) => break,
                        Err(e) if e.kind() != std::io::ErrorKind::TimedOut => break,
                        _ => {}
                    }
                }
            }
            let ended = live.process.stop_and_drain();
            closure = live.process.closure_confirmed();
            if ended.is_err() {
                closure = false;
            }
            match driven {
                Ok(Some(value)) => {
                    answer = value;
                    Ok(())
                }
                Ok(None) => {
                    stopped = true;
                    Ok(())
                }
                Err(fail) => Err(fail),
            }
        })();
        // The credential only lives on disk for the length of the run.
        let removed = match std::fs::remove_file(&config_path) {
            Ok(()) => true,
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        };
        let mut result = outcome;
        if !removed && closure {
            result = Err(Fail::with("zcode_native_cleanup_unverified", "ZCode could not confirm cleanup of this task's owned process tree."));
        }
        if let Err(fail) = result {
            failure = Some(fail);
        }
        let actor_outcome = match &failure {
            Some(fail) => ActorOutcome::Failed(fail.code.clone()),
            None if stopped => ActorOutcome::Stopped,
            None => ActorOutcome::Completed,
        };
        if let Some(fail) = &failure {
            let _ = latest.as_ref().unwrap_or(&resources).sink.commit(json!({"kind":"failure_message","message":cleanse_failure(&fail.message)}));
        }
        let _ = latest.as_ref().unwrap_or(&resources).sink.result(ActorResult {
            identity: inbox.identity(),
            answer: if failure.is_some() || stopped { String::new() } else { answer },
            outcome: actor_outcome,
            usage: None,
            context: None,
        });
        inbox.closed();
        inbox.refuse_pending();
        let _ = done.send(ActorCompletion {
            closure_confirmed: closure,
            answered_at_stop: inbox.answered_at_stop(),
            failure: failure.map(|f| f.code),
        });
    });
    RunningActor { handle, completion }
}

#[cfg(test)]
mod contract_tests;
