//! L5i: a run over the person's own OpenCode (`opencodeExternalAgentProvider.ts`
//! plus `codevalancheOpenCodeHttpClient.ts`). OpenCode is the stored publisher
//! binary started as `serve` on a loopback port; this actor reads the startup
//! line, drives the HTTP/SSE client against that one address, relays OpenCode's
//! permission and question requests to the person, and stops the server.
use super::{controls::*, *};
use crate::opencode::{
    admission::Admitted,
    client::{Call, Client, Config, HttpError, Out, PromptRequest},
    endpoint::{Outcome, Watcher, TIMEOUT_MS as ENDPOINT_TIMEOUT_MS},
    http::{self, Msg, Sockets},
};
use codevalanche_agent_process::{redaction, AgentProcess, ProcessEvent};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

pub struct OpenCodeRun {
    pub helper: PathBuf,
    pub admitted: Admitted,
    /// The words sent to OpenCode (the handoff prompt).
    pub prompt: String,
    pub run_id: String,
    /// `executeStreaming(request, owner, canAsk)`: a run the person cannot answer.
    pub can_ask: bool,
    /// The app's reaction tool (`dedicated::reactions`), and the run's side of it.
    pub reactions: Option<super::mcp::McpOwner>,
}

impl OpenCodeRun {
    /// B2-stop4: what must match for a later turn of the conversation to go
    /// into the held OpenCode (the stored launch of the same connection
    /// revision; the held server keeps its own password).
    pub fn reuse_key(&self) -> Vec<String> {
        let a = &self.admitted;
        let mut key = vec!["opencode".into(), self.helper.display().to_string(), a.connection_id.clone(), a.revision.to_string(),
            a.command.display().to_string(), a.cwd.display().to_string(), a.native_provider_id.clone(), a.installation_version.clone(),
            format!("{:?}", a.model_id), format!("{:?}", a.effort), self.can_ask.to_string()];
        key.push(self.project_full_access().to_string());
        key.extend(a.args.iter().cloned());
        key
    }
    pub(crate) fn project_full_access(&self) -> bool {
        self.admitted.environment.get("OPENCODE_PERMISSION")
            .is_some_and(|permission| permission == crate::opencode::admission::PROJECT_PERMISSION)
    }
    pub fn resumed_session(&self) -> Option<&str> {
        self.admitted.stored_session.as_deref()
    }
}

type Fail = HttpError;
fn fail(code: impl AsRef<str>) -> HttpError {
    crate::opencode::client::error(code.as_ref(), false)
}
fn uuid_dashed() -> String {
    let mut bytes: [u8; 16] = rand::random();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

/// `scope` of an OpenCode permission: a shell runs commands, the web is the network.
fn approval_scope(method: &str) -> &'static str {
    match method {
        "bash" => "terminal.exec",
        "webfetch" | "websearch" => "network",
        _ => "fs.write",
    }
}

/// What OpenCode would stop asking about, for this session: the permission and
/// its patterns. It offers nothing to remember when `always` is empty.
fn always_offer(request: &Value) -> Option<Vec<String>> {
    let permission = request["permission"].as_str()?;
    let rules: Vec<String> = request["always"].as_array()?.iter().filter_map(Value::as_str).filter(|pattern| !pattern.is_empty())
        .map(|pattern| if pattern == "*" { permission.to_owned() } else { format!("{permission}({pattern})") }).collect();
    (!rules.is_empty()).then_some(rules)
}

/// `askUserQuestion`: OpenCode's questions as the question card, or `None` where
/// Node refuses the request (`opencode_question_invalid`).
pub fn question_card(request: &Value, request_id: &str) -> Option<(Value, Value)> {
    use codevalanche_agent_control::questions as card;
    let rows = request["questions"].as_array()?;
    let mut questions = Vec::new();
    let mut shown = Vec::new();
    for (index, row) in rows.iter().enumerate() {
        let item = row.as_object()?;
        let options = item.get("options").and_then(Value::as_array).cloned().unwrap_or_default();
        let prompt = item.get("question").and_then(Value::as_str).filter(|q| q.encode_utf16().count() <= card::MAX_PROMPT_UTF16)?;
        if options.len() > card::MAX_OPTIONS {
            return None;
        }
        let mut cards = Vec::new();
        for (at, option) in options.iter().enumerate() {
            let label = option.get("label").and_then(Value::as_str).filter(|l| l.encode_utf16().count() <= card::MAX_LABEL_UTF16)?;
            cards.push(json!({"id": format!("o{}", at + 1), "label": label}));
        }
        let multi = item.get("multiple") == Some(&Value::Bool(true));
        let other = item.get("custom") != Some(&Value::Bool(false));
        questions.push(json!({"id": format!("q{}", index + 1), "prompt": prompt, "multiSelect": multi, "allowOther": other, "options": cards}));
        shown.push(json!({"id": format!("q{}", index + 1), "multiSelect": multi, "allowOther": other, "options": cards}));
    }
    Some((json!({"requestId": request_id, "questions": questions}), Value::Array(shown)))
}

/// The `Respond` result the run owner builds from the person's answers: one list
/// of labels per question, or a dismissed question (`null` in Node).
pub fn question_response(params: &Value, answers: &Value) -> Value {
    let mut out = Vec::new();
    for question in params["questions"].as_array().into_iter().flatten() {
        let answer = &answers[question["id"].as_str().unwrap_or_default()];
        let mut labels: Vec<Value> = Vec::new();
        for chosen in answer["selectedOptionIds"].as_array().into_iter().flatten() {
            match question["options"].as_array().and_then(|o| o.iter().find(|o| o["id"] == *chosen)) {
                Some(option) => labels.push(option["label"].clone()),
                None => return json!({"cancelled": true}),
            }
        }
        if let Some(own) = answer["freeText"].as_str().filter(|s| !s.is_empty()) {
            if question["allowOther"] != true {
                return json!({"cancelled": true});
            }
            labels.push(json!(own));
        }
        if labels.is_empty() || (question["multiSelect"] != true && labels.len() > 1) {
            return json!({"cancelled": true});
        }
        out.push(Value::Array(labels));
    }
    json!({"answers": out})
}

enum Card {
    Permission { ticket: u64, always: bool },
    Question { ticket: u64 },
}

struct Live<'a> {
    run: &'a OpenCodeRun,
    /// The reaction tool of the turn that runs now, when it is not the first.
    reactions: Option<super::mcp::McpOwner>,
    /// B2-stop4: the run whose turn this is (a later run takes the held CLI).
    resources: ActorResources,
    checks: super::idle_check::IdleCheck,
    turn: Option<(String, String)>,
    session_id: Option<String>,
    inbox: &'a ActorInbox,
    process: AgentProcess,
    client: Option<Client>,
    secrets: Vec<String>,
    tx: http::ReplySender,
    rx: http::ReplyReceiver,
    sockets: Sockets,
    addr: Option<SocketAddr>,
    headers: Vec<(String, String)>,
    timers: HashMap<u64, Instant>,
    settled: HashMap<u64, Result<Value, HttpError>>,
    pending_text: super::assistant_delta::Pending,
    answer: String,
    cards: HashMap<String, Card>,
    stderr: Vec<String>,
    stopped: bool,
    exited: bool,
}

type Step = Result<(), Fail>;

impl<'a> Live<'a> {
    fn cleanse(&self, value: &str) -> String {
        redaction::owner(value, &self.secrets)
    }
    fn commit(&self, event: Value) -> Step {
        self.resources.sink.commit(event).map_err(|e| fail(e.code))
    }
    fn client(&mut self) -> &mut Client {
        self.client.as_mut().expect("client")
    }
    fn emit_text(&mut self, value: &str, flush: bool) -> Step {
        if let Some(event) = super::assistant_delta::event(
            "opencode",
            Some(&self.run_id()),
            &mut self.pending_text,
            &self.secrets,
            value,
            flush,
        ) {
            self.commit(event)?;
        }
        Ok(())
    }
    fn evidence(&self, frame: &Value) -> Step {
        let content = self.cleanse(&codevalanche_deepseek_launcher::DeepseekProjection::semantic_event_content("opencode", frame));
        self.commit(json!({"kind":"evidence","entry":{"kind":"stream_json","content":content}}))
    }

    /// The effects of what OpenCode just said, or did not say in time. Only the
    /// words of its answer go by the last check: what it asks for, what it is sent,
    /// and what the next request follows from take a full check first.
    fn heard(&mut self, outs: Vec<Out>) -> Step {
        for out in outs {
            if matches!(out, Out::Http { .. } | Out::Settled { .. } | Out::Permission { .. } | Out::Question { .. }) {
                self.checks.now(&self.resources).map_err(fail)?;
            }
            self.apply(vec![out])?;
        }
        Ok(())
    }

    /// The client's effects, applied.
    fn apply(&mut self, outs: Vec<Out>) -> Step {
        for out in outs {
            match out {
                Out::Http { req, method, path, body, stream, timeout_ms } => {
                    let Some(addr) = self.addr else { continue };
                    let stop = if method == crate::opencode::client::Method::Post
                        && path.starts_with("/session/") && path.ends_with("/abort") {
                        self.inbox.stop_trace()
                    } else { None };
                    http::spawn_traced(
                        addr,
                        http::Call { req, method, path, body: body.map(|b| b.to_string().into_bytes()), stream, timeout: Duration::from_millis(timeout_ms), headers: self.headers.clone() },
                        &self.sockets,
                        self.tx.clone(),
                        stop,
                    );
                }
                Out::AbortHttp(req) => self.sockets.abort(req),
                Out::SetTimer { id, ms } => {
                    self.timers.insert(id, Instant::now() + Duration::from_millis(ms));
                }
                Out::ClearTimer(id) => {
                    self.timers.remove(&id);
                }
                Out::Text(delta) => {
                    self.answer.push_str(&delta);
                    self.emit_text(&delta, false)?
                }
                Out::Tool(part) => {
                    // What was written before the tool is shown before it.
                    self.emit_text("", true)?;
                    self.evidence(&json!({"type": "opencode.tool", "part": part}))?
                }
                Out::Accepted(_) => {}
                Out::Settled { op, result } => {
                    self.settled.insert(op, result);
                }
                Out::Permission { ticket, request } => {
                    let method = request["permission"].as_str().unwrap_or_default().to_owned();
                    if !self.run.can_ask || self.run_id().is_empty() || self.stopped || request["id"].as_str().is_none() {
                        let more = self.client().permission_answer(ticket, None);
                        self.apply(more)?;
                        continue;
                    }
                    let card_id = format!("native_opencode_{}_{}", request["id"].as_str().unwrap_or_default(), uuid_dashed());
                    let preview = json!({"patterns": request["patterns"], "metadata": request["metadata"]}).to_string();
                    let mut card = json!({"harnessId":"opencode","method":method,"title":self.cleanse(&method),"cwd":self.run.admitted.cwd,"commandPreview":self.cleanse(&preview)});
                    let offer = always_offer(&request);
                    if let Some(rules) = &offer {
                        card["allowAlways"] = json!({"scope":"session","rules":rules.iter().map(|rule| self.cleanse(rule)).collect::<Vec<_>>()});
                    }
                    self.commit(json!({"kind":"native_request","id":card_id,"method":method,"params":{"permission":method},"card":{"scope":approval_scope(&method),"nativeRequest":card}}))?;
                    self.cards.insert(card_id, Card::Permission { ticket, always: offer.is_some() });
                }
                Out::Question { ticket, request } => {
                    let native = request["id"].as_str().unwrap_or_default().to_owned();
                    let request_id = format!("opencode_question_{native}_{}", uuid_dashed());
                    let card = if !self.run.can_ask || self.run_id().is_empty() || self.stopped { None } else { question_card(&request, &request_id) };
                    match card {
                        None => {
                            let more = self.client().question_answer(ticket, None);
                            self.apply(more)?;
                        }
                        Some((card, shown)) => {
                            let params = json!({"card": card, "questions": shown});
                            self.commit(json!({"kind":"native_request","id":request_id,"method":"question.asked","params":params}))?;
                            self.cards.insert(request_id, Card::Question { ticket });
                        }
                    }
                }
            }
        }
        Ok(())
    }

    fn serve_commands(&mut self) -> Step {
        while let Ok(message) = self.inbox.commands.try_recv() {
            self.checks.command(&self.resources, &message).map_err(fail)?;
            match message.command {
                ControlCommand::Respond { id, result, .. } => {
                    self.commit(json!({"kind":"decision","id":id,"result":result}))?;
                    let card = id.as_str().unwrap_or_default().to_owned();
                    let reply = match self.cards.remove(&card) {
                        Some(Card::Permission { ticket, always }) => {
                            let reply = match result["decision"].as_str() {
                                Some("allow_session") if always => "always",
                                Some("allow_once" | "allow_session") => "once",
                                _ => "reject",
                            };
                            let outs = self.client().permission_answer(ticket, Some(reply.into()));
                            self.apply(outs)?;
                            ControlReply::Accepted
                        }
                        Some(Card::Question { ticket }) => {
                            let answers = if result["cancelled"] == true {
                                None
                            } else {
                                result["answers"].as_array().map(|rows| rows.iter().map(|r| r.as_array().into_iter().flatten().filter_map(|v| v.as_str().map(str::to_owned)).collect()).collect())
                            };
                            let outs = self.client().question_answer(ticket, answers);
                            self.apply(outs)?;
                            ControlReply::Accepted
                        }
                        None => ControlReply::Refused("native_request_not_pending".into()),
                    };
                    let _ = message.reply.try_send(reply);
                }
                _ => {
                    let _ = message.reply.try_send(ControlReply::NextTurn);
                }
            }
        }
        Ok(())
    }

    /// The cards still open are withdrawn when the run is stopped.
    fn withdraw_cards(&mut self) -> Step {
        let open: Vec<String> = self.cards.keys().cloned().collect();
        for card in open {
            self.cards.remove(&card);
            self.commit(json!({"kind":"native_request_withdrawn","id":card}))?;
        }
        Ok(())
    }

    /// One pass: messages in, effects applied, timers checked, the person's Stop honoured.
    fn pump(&mut self) -> Step {
        self.checks.open_turn(&self.resources).map_err(fail)?;
        self.serve_commands()?;
        if self.inbox.stop_requested() && !self.stopped {
            self.stopped = true;
            self.withdraw_cards()?;
            if self.client.is_some() {
                let outs = self.client().abort();
                self.apply(outs)?;
            }
        }
        if self.client.is_some() {
            for _ in 0..http::REPLY_CAPACITY {
                if self.inbox.stop_requested() && !self.stopped {
                    return Ok(());
                }
                let Ok(message) = self.rx.try_recv() else { break };
                let outs = match message {
                    Msg::Reply(req, reply) => self.client().http_reply(req, reply),
                    Msg::Chunk(req, bytes) => self.client().stream_chunk(req, &bytes),
                    Msg::End(req) => self.client().stream_end(req),
                    Msg::Error(req) => self.client().stream_error(req),
                };
                self.heard(outs)?;
            }
            let now = Instant::now();
            let due: Vec<u64> = self.timers.iter().filter(|(_, at)| **at <= now).map(|(id, _)| *id).collect();
            for id in due {
                self.timers.remove(&id);
                let outs = self.client().timer(id);
                self.heard(outs)?;
            }
        }
        let direct_exit = self.process.child_exit_code().is_some();
        match self.process.recv_timeout(Duration::from_millis(if direct_exit { 100 } else { 10 })) {
            Ok(ProcessEvent::Stdout(_)) => {}
            Ok(ProcessEvent::Stderr(bytes)) => {
                let text = redaction::diagnostic(&self.cleanse(&String::from_utf8_lossy(&bytes)));
                self.commit(json!({"kind":"stderr","text":text}))?;
                self.stderr.push(text);
                if self.stderr.len() > 64 {
                    self.stderr.remove(0);
                }
            }
            Ok(ProcessEvent::Exit(_)) => self.exited = true,
            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => { if direct_exit { self.exited = true; } }
            Err(_) => self.exited = true,
        }
        Ok(())
    }

    /// `assertCurrent()`: the run was stopped or its server closed under it.
    fn run_id(&self) -> String {
        self.turn.as_ref().map_or_else(|| self.run.run_id.clone(), |turn| turn.1.clone())
    }
    /// n10 NATIV / B2-stop4: the next turn of the conversation in this held
    /// OpenCode (a prompt in the same session), taken under the adopting
    /// run's authority, model check and prompt fence.
    fn take_turn(&mut self, turn: super::TurnHandoff) -> Step {
        if self.exited || self.session_id.is_none() {
            return Err(fail("opencode_held_session_gone"));
        }
        let (Some(prompt), Some(run_id)) = (turn.prompt["prompt"].as_str(), turn.prompt["runId"].as_str()) else {
            return Err(fail("opencode_handoff_invalid"));
        };
        turn.resources.assert_current().map_err(|e| fail(e.code))?;
        // Never transfer custody to a run we already know we must refuse.
        if self.stopped && !self.client().can_resume_after_stop() {
            return Err(fail("opencode_cancel_unconfirmed"));
        }
        let _guard = turn.authority.transfer().map_err(|e| fail(e.code))?;
        turn.resources.model.assert_current().map_err(|e| fail(e.code))?;
        drop(turn.resources.model.hold_prompt().map_err(|e| fail(e.code))?);
        if self.stopped {
            self.client().resume_after_stop();
        }
        super::mcp::McpOwner::hand_over(self.run.reactions.as_ref(), &mut self.reactions, turn.mcp);
        self.turn = Some((prompt.to_owned(), run_id.to_owned()));
        if let Some(client) = self.client.as_mut() {
            client.usage.forget();
        }
        self.resources = turn.resources;
        self.checks = Default::default();
        self.answer.clear();
        self.pending_text = Default::default();
        self.stopped = false;
        self.inbox.adopted();
        Ok(())
    }
    fn current(&self) -> Step {
        if self.stopped || self.exited || self.inbox.stop_requested() {
            return Err(fail("opencode_cancelled"));
        }
        Ok(())
    }

    /// `waitForCodevalancheOpenCodeEndpoint`.
    fn endpoint(&mut self) -> Result<String, Fail> {
        let mut watcher = Watcher::new();
        let end = Instant::now() + Duration::from_millis(ENDPOINT_TIMEOUT_MS);
        loop {
            self.checks.open_turn(&self.resources).map_err(fail)?;
            if self.inbox.stop_requested() {
                return Err(fail("opencode_cancelled"));
            }
            if Instant::now() >= end {
                if let Some(Outcome::Failed(code)) = watcher.timeout() {
                    return Err(fail(code));
                }
            }
            let direct_exit = self.process.child_exit_code().is_some();
            let settled = match self.process.recv_timeout(Duration::from_millis(if direct_exit { 100 } else { 10 })) {
                Ok(ProcessEvent::Stdout(bytes)) => watcher.data(&bytes),
                Ok(ProcessEvent::Stderr(bytes)) => {
                    let text = redaction::diagnostic(&self.cleanse(&String::from_utf8_lossy(&bytes)));
                    self.commit(json!({"kind":"stderr","text":text}))?;
                    None
                }
                Ok(ProcessEvent::Exit(_)) => watcher.close(),
                Err(e) if e.kind() == std::io::ErrorKind::TimedOut => if direct_exit { watcher.close() } else { None },
                Err(_) => watcher.close(),
            };
            match settled {
                Some(Outcome::Endpoint(url)) => {
                    // Its first request follows.
                    self.checks.now(&self.resources).map_err(fail)?;
                    return Ok(url);
                }
                Some(Outcome::Failed(code)) => return Err(fail(code)),
                None => {}
            }
        }
    }

    /// One call: the effects out, the answer in.
    fn call(&mut self, call: Call) -> Result<Value, Fail> {
        let (op, outs) = self.client().call(call);
        self.apply(outs)?;
        loop {
            if let Some(result) = self.settled.remove(&op) {
                return result;
            }
            self.pump()?;
            if self.exited && !self.stopped {
                // `child.on("close", processFailed)`: the whole run is aborted.
                self.stopped = true;
                let outs = self.client().abort();
                self.apply(outs)?;
            }
        }
    }

    fn drive(&mut self) -> Result<Option<String>, Fail> {
        let admitted = &self.run.admitted;
        let (password, root, provider, version) = (admitted.server_password.clone(), admitted.cwd.to_string_lossy().into_owned(), admitted.native_provider_id.clone(), admitted.installation_version.clone());
        let stored = admitted.stored_session.clone();
        self.current()?;
        let endpoint = self.endpoint()?;
        let addr = http::address(&endpoint).ok_or_else(|| fail("opencode_endpoint_invalid"))?;
        let client = Client::new(Config { base_url: endpoint, server_password: password, workspace_root: root, provider_id: provider.clone() })?;
        self.headers = client.headers();
        self.client = Some(client);
        self.addr = Some(addr);
        self.current()?;
        let health = self.call(Call::Health)?;
        if health["version"].as_str() != Some(version.as_str()) {
            return Err(fail("opencode_version_changed"));
        }
        let providers = self.call(Call::Providers)?;
        if !providers["connected"].as_array().is_some_and(|c| c.iter().any(|p| p.as_str() == Some(provider.as_str()))) {
            return Err(fail("opencode_authentication_required"));
        }
        // `prepareSession` of the existing session authority: resume the conversation's
        // session or start one and record it; the provider then reads it back.
        let prepared = match &stored {
            Some(id) => id.clone(),
            None => {
                let created = self.call(Call::Create { title: None })?;
                self.current()?;
                let id = created["id"].as_str().unwrap_or_default().to_owned();
                let admitted = &self.run.admitted;
                crate::acp_connections::session::write_session_for(&admitted.session_home, &admitted.session_binding, "opencode", &id, None).map_err(|_| fail("opencode_provider_unavailable"))?;
                id
            }
        };
        let session = self.call(Call::Read(prepared))?;
        self.current()?;
        let session_id = session["id"].as_str().unwrap_or_default().to_owned();
        self.session_id = Some(session_id);
        self.prompt_turn()
    }

    /// One prompt in the session, until its turn settles.
    fn prompt_turn(&mut self) -> Result<Option<String>, Fail> {
        let session_id = self.session_id.clone().ok_or_else(|| fail("opencode_held_session_gone"))?;
        let text = self.turn.as_ref().map_or_else(|| self.run.prompt.clone(), |turn| turn.0.clone());
        let model = self.run.admitted.model_id.clone();
        let completed = self.call(Call::Prompt(PromptRequest { session_id: session_id.clone(), text, model_id: model, agent: None, variant: self.run.admitted.effort.clone() }))?;
        self.current()?;
        if completed["finish"] != "stop" {
            return Err(fail("opencode_turn_incomplete"));
        }
        self.resources.sink.turn_input_accepted(&[&session_id, completed["messageId"].as_str().unwrap_or("")]).map_err(|e| fail(e.code))?;
        self.evidence(&json!({"type": "opencode.turn.completed", "sessionId": completed["sessionId"], "messageId": completed["messageId"], "assistantMessageId": completed["assistantMessageId"], "finish": completed["finish"]}))?;
        self.emit_text("", true)?;
        self.commit(json!({"kind":"stdout","text":format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","source":"opencode","itemId":self.run_id(),"text":"","done":true}))}))?;
        self.inbox.set_identity(NativeIdentity::Acp { session_id: completed["sessionId"].as_str().unwrap_or_default().to_owned() });
        Ok(Some(self.cleanse(&self.answer.clone())))
    }

    /// `await client?.close()`: cancel what is running and wait for OpenCode to say so.
    fn close(&mut self) -> Result<(), Fail> {
        if self.client.is_none() {
            return Ok(());
        }
        let (op, outs) = self.client().call(Call::Close);
        self.apply(outs)?;
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(result) = self.settled.remove(&op) {
                return result.map(|_| ());
            }
            if Instant::now() >= end {
                return Err(fail("opencode_cancel_unconfirmed"));
            }
            self.pump()?;
        }
    }
}

pub fn spawn(resources: ActorResources, config: OpenCodeRun, capacity: usize) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let admitted = &config.admitted;
        let mut closure = true;
        // B2-stop4: the run whose turn ends last gets the actor's result.
        let mut latest: Option<ActorResources> = None;
        let mut usage = None;
        let turn = (|| -> Result<Option<String>, Fail> {
            resources.assert_current().map_err(|e| fail(e.code))?;
            // n10 NATIV / B2-stop2: Stop is the session's own stop; the
            // runner ends the Job only on close, owned or not.
            let overlay = config.reactions.as_ref().and_then(|tool| crate::dedicated::reactions::opencode(&admitted.environment, tool.server()));
            let cli = start::prepare(&resources, &inbox, start::CliStart { args: &[], overlay: overlay.as_ref(), helper: config.helper.clone(), stop: start::StopRule::OfTheCli })
                .map_err(|e| fail(e.code))?;
            let process = cli.start(&resources, "opencode", &mut closure).map_err(|e| fail(start::failure(&e, "opencode_process_failed")))?;
            let (tx, rx) = http::reply_channel();
            let mut live = Live {
                run: &config,
                reactions: None,
                resources: resources.share(),
                checks: Default::default(),
                turn: None,
                session_id: None,
                inbox: &inbox,
                process,
                client: None,
                secrets: admitted.secrets.clone(),
                tx,
                rx,
                sockets: Sockets::default(),
                addr: None,
                headers: Vec::new(),
                timers: HashMap::new(),
                settled: HashMap::new(),
                pending_text: Default::default(),
                answer: String::new(),
                cards: HashMap::new(),
                stderr: Vec::new(),
                stopped: false,
                exited: false,
            };
            let mut driven = live.drive();
            'turns: loop {
                // However the turn ended, what waited is shown.
                let _ = live.emit_text("", true);
                // n10 NATIV / B2-stop2: after OpenCode's own abort the server and
                // what the agent started are held, as after an answer.
                let held_answer = match &driven {
                    Ok(Some(value)) => Some((value.clone(), ActorOutcome::Completed)),
                    Err(e) if live.stopped && e.code == "opencode_cancelled" && !live.exited && !inbox.retire_requested() => Some((live.answer.clone(), ActorOutcome::Stopped)),
                    _ => None,
                };
                let Some((value, outcome)) = held_answer else { break };
                let stopped_hold = matches!(outcome, ActorOutcome::Stopped);
                let mut held = super::owned_idle::hold_for_next_turn(&live.resources, &inbox, &mut live.process, ActorResult {
                    identity: inbox.identity(), answer: value, outcome,
                    usage: live.client.as_ref().and_then(|client| client.usage.total()), context: None,
                });
                loop {
                    match held {
                        // B2-stop4: the next turn of the conversation in this held CLI.
                        Ok(Some((turn, reply))) => match live.take_turn(*turn) {
                            Ok(()) => {
                                let _ = reply.try_send(ControlReply::Accepted);
                                driven = live.prompt_turn();
                                continue 'turns;
                            }
                            Err(refused) => {
                                let _ = reply.try_send(ControlReply::Refused(refused.code.clone()));
                                // RV1 F1 (no-kill rule): a refused hand-off with a
                                // live CLI keeps it held for its run.
                                if refused.code != "opencode_held_session_gone" && !live.exited {
                                    held = super::owned_idle::keep_holding(&live.resources, &inbox, &mut live.process);
                                    continue;
                                }
                                driven = Err(refused);
                            }
                        },
                        Ok(None) => if stopped_hold { driven = Ok(None); },
                        Err(code) => driven = Err(fail(code)),
                    }
                    break;
                }
                break;
            }
            latest = Some(live.resources.share());
            usage = live.client.as_ref().and_then(|client| client.usage.total());
            let closed = live.close();
            live.sockets.abort_all();
            let _ = live.process.close_stdin();
            let ended = live.process.stop_and_drain();
            closure = live.process.closure_confirmed();
            if ended.is_err() {
                closure = false;
            }
            match driven {
                Ok(Some(_)) if closed.is_err() && !inbox.stop_requested() && !inbox.retire_requested() => {
                    Err(fail("opencode_cancel_unconfirmed"))
                }
                Err(e) if live.stopped && e.code == "opencode_cancelled" => Ok(None),
                other => other,
            }
        })();
        let sink = latest.as_ref().unwrap_or(&resources).sink.as_ref();
        if let Err(HttpError { native: Some(native), .. }) = &turn {
            crate::runtime::agent_failure::tell(sink, native);
        }
        let failure = super::process_result::report(
            sink,
            inbox.identity(),
            turn.map_err(|error| error.code),
            usage,
            closure,
            "opencode_process_cleanup_unconfirmed",
        );
        inbox.closed();
        inbox.refuse_pending();
        let _ = done.send(ActorCompletion { closure_confirmed: closure, answered_at_stop: inbox.answered_at_stop(), failure });
    });
    RunningActor { handle, completion }
}
