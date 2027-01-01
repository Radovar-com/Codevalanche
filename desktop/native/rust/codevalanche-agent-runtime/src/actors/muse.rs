//! L5i: a run over the person's own Muse (`museExternalAgentProvider.ts` plus
//! `codevalancheMuseMspClient.ts`). Muse is the stored publisher binary; this
//! actor is the client Node ran: initialize, check the profile and sandbox,
//! resume or start the conversation's Muse session, pick the model, send the
//! prompt, and relay Muse's tool approvals.
use super::{controls::*, *};
use crate::muse::{
    admission::Admitted,
    client::{Client, Context, MspError, Out, TurnResult},
};
use super::dedicated_io::{self, uuid_like};
use codevalanche_agent_process::{redaction, AgentProcess};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

pub struct MuseRun {
    pub project_full_access: bool,
    pub helper: PathBuf,
    pub admitted: Admitted,
    /// The words sent to Muse (the handoff prompt).
    pub prompt: String,
    pub run_id: String,
    pub request_timeout: Duration,
}

impl MuseRun {
    /// B2-stop4: what must match for a later turn of the conversation to go
    /// into the held Muse (the stored launch of the same connection revision).
    pub fn reuse_key(&self) -> Vec<String> {
        let a = &self.admitted;
        let mut key = vec!["muse".into(), self.helper.display().to_string(), a.connection_id.clone(), a.revision.to_string(),
            a.command.display().to_string(), a.cwd.display().to_string(), format!("{:?}", a.model)];
        key.push(self.project_full_access.to_string());
        key.extend(a.args.iter().cloned());
        key
    }
    pub fn resumed_session(&self) -> Option<&str> {
        self.admitted.stored_session.as_deref()
    }
}

type Fail = MspError;
fn fail(code: impl AsRef<str>) -> MspError {
    crate::muse::client::error(code.as_ref(), false)
}

/// `ownsHome`: the path is absolute and lies inside the connection's profile.
fn owns_home(home: &std::path::Path, value: &Value) -> bool {
    let Some(path) = value.as_str().filter(|p| crate::acp_connections::node_is_absolute(p)) else { return false };
    crate::acp_connections::admission::lexical(path).starts_with(crate::acp_connections::admission::lexical(&home.to_string_lossy()))
}
/// `defaultModel`: the session's own model, when the list names it exactly once.
fn default_model<'a>(session: &Value, models: &'a [Value]) -> Option<&'a Value> {
    let known = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty() && s != "unknown");
    if !known(&session["modelId"]) || !known(&session["providerId"]) {
        return None;
    }
    let mut matches = models.iter().filter(|m| m["modelId"] == session["modelId"] && m["providerId"] == session["providerId"] && m.get("profileId").is_none_or(Value::is_null));
    let first = matches.next()?;
    matches.next().is_none().then_some(first)
}
/// `approval scope`: a shell command runs commands, file access changes files.
fn approval_scope(request: &Value) -> &'static str {
    let subject = &request["subject"];
    if subject["kind"] == "shellCommand" || request["toolName"] == "shell" {
        "terminal.exec"
    } else if subject["kind"] == "fileAccess" {
        "fs.write"
    } else {
        "plugin.execute"
    }
}
/// The choice Node picks for the person's answer (`resolveApproval`).
fn choice_for(offered: &[Value], decision: &str) -> Option<String> {
    let find = |d: &str, s: &str| offered.iter().find(|c| c["decision"] == d && c["scope"] == s).and_then(|c| c["choiceId"].as_str()).map(str::to_owned);
    let reject = || find("denied", "once").or_else(|| find("abort", "once"));
    match decision {
        "allow_once" => find("approved", "once"),
        "allow_session" => find("approvedForSession", "session").or_else(|| find("approved", "once")),
        _ => None,
    }
    .or_else(reject)
}

/// Muse's own "for this session" answer, offered for this request.
fn session_offered(request: &Value) -> bool {
    request["availableChoices"].as_array().into_iter().flatten().any(|c| c["decision"] == "approvedForSession" && c["scope"] == "session")
}

struct Live<'a> {
    run: &'a MuseRun,
    /// B2-stop4: the run whose turn this is (a later run takes the held CLI).
    resources: ActorResources,
    checks: super::idle_check::IdleCheck,
    turn: Option<(String, String)>,
    inbox: &'a ActorInbox,
    process: AgentProcess,
    client: Client,
    secrets: Vec<String>,
    responses: HashMap<String, Result<Value, MspError>>,
    prompt: Option<Result<TurnResult, MspError>>,
    selection: Option<Result<Value, MspError>>,
    pending_text: super::assistant_delta::Pending,
    /// The client's approval key -> the request it asked about.
    asked: HashMap<u64, Value>,
    /// The card's native request id -> the client's approval key.
    cards: HashMap<String, u64>,
    stderr: VecDeque<String>,
    stopped: bool,
    cancel_trace: Option<super::stop_id::Trace>,
    exited: bool,
}

type Step = Result<(), Fail>;

impl<'a> Live<'a> {
    fn run_id(&self) -> String {
        self.turn.as_ref().map_or_else(|| self.run.run_id.clone(), |turn| turn.1.clone())
    }
    fn send_prompt(&mut self) -> Step {
        let prompt = self.turn.as_ref().map_or_else(|| self.run.prompt.clone(), |turn| turn.0.clone());
        let sent = self.client.prompt(&prompt, Instant::now())?;
        if !sent.0.is_empty() {
            self.apply()?;
            self.write(&sent.1);
        }
        Ok(())
    }
    /// n10 NATIV / B2-stop4: the next turn of the conversation in this held
    /// CLI (`turn/start` in the same session), under the adopting run's
    /// authority and prompt fence, then awaited as the first one.
    fn take_turn(&mut self, turn: super::TurnHandoff) -> Step {
        if self.exited {
            return Err(fail("muse_held_session_gone"));
        }
        let (Some(prompt), Some(run_id)) = (turn.prompt["prompt"].as_str(), turn.prompt["runId"].as_str()) else {
            return Err(fail("muse_handoff_invalid"));
        };
        if self.stopped && (!matches!(&self.prompt, Some(Ok(turn))
            if matches!(turn.terminal["terminal"].as_str(), Some("cancelled" | "completed")))
            || !self.client.resume_after_stop())
        {
            return Err(fail("msp_cancelled"));
        }
        turn.resources.assert_current().map_err(|e| fail(e.code))?;
        let _guard = turn.authority.transfer().map_err(|e| fail(e.code))?;
        turn.resources.model.assert_current().map_err(|e| fail(e.code))?;
        let _sending = turn.resources.model.hold_prompt().map_err(|e| fail(e.code))?;
        self.turn = Some((prompt.to_owned(), run_id.to_owned()));
        self.prompt = None;
        self.pending_text = Default::default();
        self.stopped = false;
        self.cancel_trace = None;
        self.send_prompt()?;
        if self.exited || self.client.is_closed() {
            return Err(fail("muse_held_session_gone"));
        }
        // Sent: the turn and its Stop are the adopting run's.
        self.resources = turn.resources;
        self.checks = Default::default();
        self.inbox.adopted();
        Ok(())
    }
    fn cleanse(&self, value: &str) -> String {
        redaction::owner(value, &self.secrets)
    }
    fn commit(&self, event: Value) -> Step {
        self.resources.sink.commit(event).map_err(|e| fail(e.code))
    }
    fn write(&mut self, line: &str) -> bool {
        let written = self.process.write(line.as_bytes()).is_ok();
        if !written {
            self.client.write_failed();
        }
        written
    }
    fn emit_text(&mut self, value: &str, flush: bool) -> Step {
        if let Some(event) = super::assistant_delta::event(
            "muse",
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
        let content = self.cleanse(&codevalanche_deepseek_launcher::DeepseekProjection::semantic_event_content("muse", frame));
        self.commit(json!({"kind":"evidence","entry":{"kind":"stream_json","content":content}}))
    }

    /// The client's effects, applied.
    fn apply(&mut self) -> Step {
        self.apply_out(false)
    }
    /// `heard`: they come from what the CLI just said. Then only the words of its
    /// answer go by the last check; what it asks for, what it is sent, and what the
    /// next request follows from take a full check first.
    fn apply_out(&mut self, heard: bool) -> Step {
        for out in self.client.take_out() {
            if heard && !matches!(out, Out::Text { .. } | Out::Accepted(_) | Out::ItemCompleted(_) | Out::ToolCall(_) | Out::Withdraw(_) | Out::Cancel(_)) {
                self.checks.now(&self.resources).map_err(fail)?;
            }
            match out {
                Out::Response { id, result } => {
                    self.responses.insert(id, result);
                }
                Out::Prompt(result) => self.prompt = Some(result),
                Out::Selection(result) => self.selection = Some(result),
                Out::Cancel(result) => {
                    // The client has already correlated the response and checked
                    // its turn id. A locally settled turn without a write has no trace.
                    if let Some(trace) = self.cancel_trace.take() {
                        match result {
                            Ok(()) => trace.reply("muse", "turn/cancel", "accepted"),
                            Err(e) if e.code == "msp_rpc_error" => trace.reply("muse", "turn/cancel", "refused"),
                            Err(e) if e.code == "msp_request_timeout" => trace.reply("muse", "turn/cancel", "expired"),
                            _ => {}
                        }
                    }
                    // A retained Muse must still deliver turn/completed after acceptance.
                    if self.stopped && !self.resources.sink.retain_idle_process() {
                        self.client.close("msp_cancelled");
                    }
                }
                Out::Write(line) => {
                    let written = self.write(&line);
                    if self.stopped && line.contains("turn/cancel") {
                        if let Some(trace) = self.inbox.stop_trace() {
                            if serde_json::from_str::<Value>(&line).is_ok_and(|v| v["method"] == "turn/cancel") {
                                trace.written("muse", "turn/cancel", written);
                                self.cancel_trace = written.then_some(trace);
                            }
                        }
                    }
                }
                Out::Text { delta, .. } => self.emit_text(&delta, false)?,
                Out::Accepted(session) => self.resources.sink.turn_input_accepted(&[&session, &self.run_id()]).map_err(|e| fail(e.code))?,
                Out::ItemCompleted(item) => self.evidence(&json!({"type": "item/completed", "item": item}))?,
                Out::ToolCall(item) => {
                    // What was written before the tool is shown before it.
                    self.emit_text("", true)?;
                    self.evidence(&item)?
                }
                Out::Withdraw(key) => {
                    if let Some(card) = self.cards.iter().find(|(_, k)| **k == key).map(|(c, _)| c.clone()) {
                        self.cards.remove(&card);
                        self.asked.remove(&key);
                        self.commit(json!({"kind":"native_request_withdrawn","id":card}))?;
                    }
                }
                Out::Approval { key, request } => {
                    let card_id = format!("native_muse_{}", uuid_like());
                    let requirement = request["currentRequirementId"].clone();
                    let method = format!("approval/decide/{}/{}", request["approvalId"].as_str().unwrap_or_default(), requirement["sourceIndex"]);
                    let tool = request["toolName"].as_str().unwrap_or_default().to_owned();
                    let preview = json!({"sessionId": request["sessionId"], "turnId": request["turnId"], "toolCallId": request["toolCallId"], "requirementId": requirement, "rawArgs": request["rawArgs"], "subject": request["subject"]}).to_string();
                    let mut card = json!({"harnessId":"muse","method":method,"title":self.cleanse(&tool),"cwd":self.run.admitted.cwd,"commandPreview":self.cleanse(&preview)});
                    if session_offered(&request) {
                        card["allowAlways"] = json!({"scope":"session"});
                    }
                    self.commit(json!({"kind":"native_request","id":card_id,"method":method,"params":{"toolName":tool},
                        "card":{"scope":approval_scope(&request),"nativeRequest":card}}))?;
                    self.cards.insert(card_id, key);
                    self.asked.insert(key, request);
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
                    let reply = match self.cards.remove(&card).and_then(|key| self.asked.remove(&key).map(|request| (key, request))) {
                        Some((key, request)) => {
                            let offered = request["availableChoices"].as_array().cloned().unwrap_or_default();
                            let chosen = choice_for(&offered, result["decision"].as_str().unwrap_or("deny"));
                            self.client.approval_decided(key, chosen.map(|c| (c, None)));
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
        self.apply()
    }

    /// One pass: bytes in, effects applied, timers checked, the person's Stop honoured.
    fn pump(&mut self) -> Step {
        self.checks.open_turn(&self.resources).map_err(fail)?;
        self.serve_commands()?;
        if self.inbox.stop_requested() && !self.stopped {
            self.stopped = true;
            self.client.context_abort(Instant::now());
            self.apply()?;
        }
        self.client.expire(Instant::now());
        match dedicated_io::receive(&mut self.process, &mut self.stderr) {
            dedicated_io::Read::Output(bytes) => self.client.accept(&bytes, Instant::now()),
            dedicated_io::Read::Pending => {}
            dedicated_io::Read::Closed => {
                self.exited = true;
                self.client.close("msp_process_closed");
            }
        }
        self.apply_out(true)
    }

    /// One call: the line out, the answer in.
    fn call(&mut self, sent: Result<(String, String), MspError>) -> Result<Value, Fail> {
        let (id, line) = sent?;
        // What the client queued before this call (the `initialized` notice) goes first.
        self.apply()?;
        self.write(&line);
        loop {
            self.apply()?;
            if let Some(result) = self.responses.remove(&id) {
                return result;
            }
            if self.client.is_closed() {
                return Err(fail(self.client.close_code().unwrap_or("msp_transport_closed")));
            }
            if self.stopped && self.inbox.stop_requested() {
                return Err(fail("muse_cancelled"));
            }
            self.pump()?;
        }
    }

    /// `prepareSession` of the existing session authority: resume the conversation's
    /// Muse session or start one, and record a new one.
    fn open_session(&mut self) -> Result<(Value, bool), Fail> {
        let admitted = &self.run.admitted;
        let unavailable = || fail("muse_provider_unavailable");
        let stored = admitted.stored_session.clone();
        let (session, fresh) = match &stored {
            Some(id) => {
                let sent = self.client.resume_session(id, Instant::now());
                let answered = self.call(sent);
                (self.client.session_resumed(id, answered)?["session"].clone(), false)
            }
            None => {
                let root = admitted.cwd.to_string_lossy().into_owned();
                let sent = self.client.start_with_access(&root, self.run.project_full_access, Instant::now());
                let answered = self.call(sent);
                (self.client.session_started(answered)?["session"].clone(), true)
            }
        };
        let lexical = |p: &str| crate::acp_connections::admission::lexical(p);
        let mismatch = session["sessionId"].as_str().is_none()
            || session["status"] != "idle"
            || !session["activeTurnId"].is_null()
            || stored.as_deref().is_some_and(|id| session["sessionId"] != id)
            || session["workspaceRoot"].as_str().is_some_and(|root| lexical(root) != lexical(&admitted.cwd.to_string_lossy()));
        if mismatch {
            return Err(unavailable());
        }
        if fresh {
            let id = session["sessionId"].as_str().unwrap_or_default();
            crate::acp_connections::session::write_session_for(&admitted.session_home, &admitted.session_binding, "muse", id, None).map_err(|_| unavailable())?;
        }
        Ok((session, fresh))
    }

    fn drive(&mut self) -> Result<Option<String>, Fail> {
        let admitted = &self.run.admitted;
        let home = admitted.home.clone();
        let model = admitted.model.clone();
        let sent = self.client.initialize(Instant::now());
        let answered = self.call(sent);
        let handshake = self.client.initialized(answered)?;
        if !owns_home(&home, &handshake["museHome"]) {
            return Err(fail("muse_profile_binding_changed"));
        }
        if handshake["sandboxAvailability"] != "available" {
            return Err(fail("muse_sandbox_unavailable"));
        }
        if self.inbox.stop_requested() {
            return Ok(None);
        }
        let (session, fresh) = self.open_session()?;
        if self.run.project_full_access && !fresh {
            let sent = self.client.set_project_access(Instant::now());
            let response = self.call(sent)?;
            if response["status"] != "accepted" {
                return Err(fail("msp_session_unconfirmed"));
            }
        }
        let session_id = session["sessionId"].as_str().unwrap_or_default().to_owned();
        let sent = self.client.list_models(Instant::now());
        let answered = self.call(sent);
        let models = self.client.models_listed(&session_id, answered)?;
        match model {
            None => {
                if default_model(&session, &models).is_none() {
                    return Err(fail("muse_model_unavailable"));
                }
            }
            Some(model_id) => {
                let selected: Vec<&Value> = models.iter().filter(|m| m["modelId"] == model_id.as_str() && m["providerId"].is_string() && m.get("profileId").is_none_or(Value::is_null)).collect();
                if selected.len() != 1 {
                    return Err(fail("muse_model_unavailable"));
                }
                let provider = selected[0]["providerId"].as_str().unwrap_or_default().to_owned();
                let sent = self.client.set_model(&provider, &model_id, Instant::now())?;
                self.apply()?;
                self.write(&sent.1);
                while self.selection.is_none() {
                    self.apply()?;
                    if self.selection.is_some() {
                        break;
                    }
                    if self.stopped && self.inbox.stop_requested() {
                        return Err(fail("muse_cancelled"));
                    }
                    self.pump()?;
                }
                self.selection.take().expect("selection")?;
            }
        }
        if self.inbox.retire_requested() || self.inbox.stop_requested() {
            return Ok(None);
        }
        self.send_prompt()?;
        let answered = self.await_turn()?;
        if answered.is_some() {
            self.inbox.set_identity(NativeIdentity::Acp { session_id });
        }
        Ok(answered)
    }

    /// The prompt sent, until its turn settles (the person's Stop included).
    fn await_turn(&mut self) -> Result<Option<String>, Fail> {
        loop {
            self.apply()?;
            if self.inbox.retire_requested() {
                return Ok(None);
            }
            if self.stopped {
                return self.finish_stop();
            }
            if self.prompt.is_some() {
                break;
            }
            self.pump()?;
        }
        let completed = self.prompt.take().expect("turn outcome")?;
        let terminal = completed.terminal["terminal"].as_str().unwrap_or_default();
        if terminal != "completed" {
            if terminal == "cancelled" {
                return Err(fail("muse_cancelled"));
            }
            return Err(MspError { native: Some(completed.terminal["error"].clone()), ..fail("muse_turn_failed") });
        }
        if completed.items.iter().any(|i| i["kind"] == "agentMessage" && i["cutOff"] == true) {
            return Err(fail("muse_turn_incomplete"));
        }
        let answer = completed.items.iter().filter(|i| i["kind"] == "agentMessage" && i["status"] == "completed").filter_map(|i| i["text"].as_str()).collect::<Vec<_>>().join("\n\n");
        self.emit_text("", true)?;
        self.commit(json!({"kind":"stdout","text":format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","source":"muse","itemId":self.run_id(),"text":"","done":true}))}))?;
        Ok(Some(self.cleanse(&answer)))
    }

    /// Wait for both turn/completed and any outstanding turn/cancel reply.
    fn finish_stop(&mut self) -> Result<Option<String>, Fail> {
        let end = Instant::now() + self.run.request_timeout.min(Duration::from_secs(5));
        while Instant::now() < end && !self.client.is_closed() && self.client.stop_pending() {
            self.pump()?;
        }
        Ok(None)
    }
}

pub fn spawn(resources: ActorResources, config: MuseRun, capacity: usize) -> RunningActor {
    let (handle, inbox) = control_channel(capacity);
    let (done, completion) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let admitted = &config.admitted;
        let mut closure = true;
        // B2-stop4: the run whose turn ends last gets the actor's result.
        let mut latest: Option<ActorResources> = None;
        let turn = (|| -> Result<Option<String>, Fail> {
            resources.assert_current().map_err(|e| fail(e.code))?;
            // n10 NATIV / B2-stop3 (native rule, no-kill rule): Stop is the
            // CLI's own abort, never the end of its Job; closing the agent is.
            let cli = start::prepare(&resources, &inbox, start::CliStart { args: &[], overlay: None, helper: config.helper.clone(), stop: start::StopRule::OfTheCli })
                .map_err(|e| fail(e.code))?;
            let process = cli.start(&resources, "muse", &mut closure).map_err(|e| fail(start::failure(&e, "muse_process_failed")))?;
            let client = Client::new(Context { run_id: config.run_id.clone(), connection_id: admitted.connection_id.clone() })
                .and_then(|c| c.with_limits(config.request_timeout, None, crate::muse::client::FRAME_LIMIT))?;
            let mut live = Live {
                run: &config,
                resources: resources.share(),
                checks: Default::default(),
                turn: None,
                inbox: &inbox,
                process,
                client,
                secrets: admitted.secrets.clone(),
                responses: HashMap::new(),
                prompt: None,
                selection: None,
                pending_text: Default::default(),
                asked: HashMap::new(),
                cards: HashMap::new(),
                stderr: VecDeque::new(),
                stopped: false,
                cancel_trace: None,
                exited: false,
            };
            let mut driven = live.drive();
            'turns: loop {
                // However the turn ended, what waited is shown.
                let _ = live.emit_text("", true);
                let outcome = match &driven {
                    Ok(Some(value)) => Some((value.clone(), ActorOutcome::Completed)),
                    // The aborted turn ends as stopped; the CLI and what it
                    // started are held until the agent is closed.
                    Ok(None) if live.resources.sink.retain_idle_process()
                        && inbox.stop_requested() && !inbox.retire_requested() && !live.exited =>
                        Some((String::new(), ActorOutcome::Stopped)),
                    _ => None,
                };
                let Some((answer, outcome)) = outcome else { break };
                let mut held = super::owned_idle::hold_for_next_turn(&live.resources, &inbox, &mut live.process, ActorResult {
                    identity: inbox.identity(), answer, outcome, usage: None, context: None,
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
                                if refused.code != "muse_held_session_gone" && !live.exited {
                                    held = super::owned_idle::keep_holding(&live.resources, &inbox, &mut live.process);
                                    continue;
                                }
                                driven = Err(refused);
                            }
                        },
                        Ok(None) => {}
                        Err(code) => driven = Err(fail(code)),
                    }
                    break;
                }
                break;
            }
            latest = Some(live.resources.share());
            live.client.close("msp_cancelled");
            let _ = live.process.close_stdin();
            let ended = live.process.stop_and_drain();
            closure = live.process.closure_confirmed();
            if ended.is_err() {
                closure = false;
            }
            driven
        })();
        let sink = latest.as_ref().unwrap_or(&resources).sink.as_ref();
        if let Err(MspError { native: Some(native), .. }) = &turn {
            crate::runtime::agent_failure::tell(sink, native);
        }
        let failure = super::process_result::report(
            sink,
            inbox.identity(),
            turn.map_err(|error| error.code),
            // Muse tells no token counts.
            None,
            closure,
            "muse_process_cleanup_unconfirmed",
        );
        inbox.closed();
        inbox.refuse_pending();
        let _ = done.send(ActorCompletion { closure_confirmed: closure, answered_at_stop: inbox.answered_at_stop(), failure });
    });
    RunningActor { handle, completion }
}
