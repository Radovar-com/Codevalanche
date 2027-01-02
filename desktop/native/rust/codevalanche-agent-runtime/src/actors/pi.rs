//! L5g: a run over the person's own Pi (`piExternalAgentProvider.ts` plus
//! `codevalanchePiRpcClient.ts`). Pi is the stored launch on the person's
//! `node`; this actor is the client Node ran: read the state, resume or record
//! the conversation's Pi session, pick the model, send the prompt, and relay
//! Pi's questions. n10 NATIV (Pi V3): Pi runs its tools as its CLI does; the
//! app adds no approval hook and no card in front of them.
use super::{controls::*, *};
use crate::pi::{
    admission::Admitted,
    client::{Client, Context, Out, PiError, PromptResult, QuestionRequest},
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

pub struct PiRun {
    pub helper: PathBuf,
    pub admitted: Admitted,
    /// The words sent to Pi (the handoff prompt).
    pub prompt: String,
    pub run_id: String,
    pub request_timeout: Duration,
    /// The app's reaction tool (`pi::reactions`), and the run's side of it.
    pub reactions: Option<super::mcp::McpOwner>,
}

impl PiRun {
    /// B2-stop4: what must match for a later turn of the conversation to go
    /// into the held Pi (the stored launch of the same connection revision).
    pub fn reuse_key(&self) -> Vec<String> {
        let a = &self.admitted;
        let mut key = vec!["pi".into(), self.helper.display().to_string(), a.connection_id.clone(), a.revision.to_string(),
            a.command.display().to_string(), a.cwd.display().to_string(), a.native_provider_id.clone(), format!("{:?}", a.model_id)];
        key.extend(a.args.iter().cloned());
        key
    }
    pub fn resumed_session(&self) -> Option<&str> {
        self.admitted.stored_session.as_ref().map(|(id, _)| id.as_str())
    }
}

type Fail = PiError;
fn fail(code: impl AsRef<str>) -> PiError {
    crate::pi::client::error(code.as_ref(), false)
}

/// `askUserQuestion`'s limits and the one-question card Node built.
pub fn question_card(request: &QuestionRequest, request_id: &str) -> Option<Value> {
    let options = request.options.clone().unwrap_or_default();
    use codevalanche_agent_control::questions as card;
    if request.title.encode_utf16().count() > card::MAX_PROMPT_UTF16
        || options.len() > card::MAX_OPTIONS
        || options.iter().any(|o| o.encode_utf16().count() > card::MAX_LABEL_UTF16)
        || request.prefill.as_ref().is_some_and(|p| p.encode_utf16().count() > card::MAX_PROMPT_UTF16)
        || request.placeholder.as_ref().is_some_and(|p| p.encode_utf16().count() > card::MAX_PROMPT_UTF16)
    {
        return None;
    }
    let prompt = [Some(request.title.clone()), request.placeholder.clone(), request.prefill.clone()].into_iter().flatten().collect::<Vec<_>>().join("\n");
    Some(json!({"requestId": request_id, "questions": [{
        "id": "q1", "prompt": prompt, "multiSelect": false, "allowOther": request.method != "select",
        "options": options.iter().enumerate().map(|(i, label)| json!({"id": format!("o{}", i + 1), "label": label})).collect::<Vec<_>>(),
    }]}))
}
/// What the person's answer is to Pi: the option's label (select) or the free text.
pub fn question_answer(method: &str, options: &[String], answers: &Value) -> Option<String> {
    let value = &answers["q1"];
    if method != "select" {
        return value["freeText"].as_str().map(str::to_owned);
    }
    let chosen = value["selectedOptionIds"].as_array().filter(|a| a.len() == 1)?;
    let wanted = chosen[0].as_str()?;
    options.iter().enumerate().find(|(i, _)| format!("o{}", i + 1) == wanted).map(|(_, o)| o.clone())
}
/// The `Respond` result the run owner builds from the person's answers.
pub fn question_response(params: &Value, answers: &Value) -> Value {
    let options: Vec<String> = params["options"].as_array().into_iter().flatten().filter_map(|o| o.as_str().map(str::to_owned)).collect();
    match question_answer(params["method"].as_str().unwrap_or_default(), &options, answers) {
        Some(value) => json!({"value": value}),
        None => json!({"cancelled": true}),
    }
}

/// A message typed while Pi works, sent with Pi's own `steer` and awaiting its answer.
struct PendingSteer {
    message_id: String,
    reply: Option<mpsc::SyncSender<ControlReply>>,
    deadline: Instant,
}
/// How long Pi has to answer a steer before its delivery reads as unknown (Codex: 5 s).
const STEER_ANSWER: Duration = Duration::from_secs(5);

/// Only Pi's own answer is a refusal. When the line to it closed first, it may have read the words.
fn steer_verdict(result: &Result<Value, PiError>) -> ControlReply {
    match result {
        Ok(data) if matches!(data["disposition"].as_str(), Some("queued" | "handled")) => ControlReply::Accepted,
        Err(e) if e.code == "pi_rpc_error" => ControlReply::Refused("pi_steer_refused".into()),
        _ => ControlReply::Indeterminate,
    }
}

enum Dialog {
    Confirm,
    Question(QuestionRequest),
}

struct Live<'a> {
    run: &'a PiRun,
    /// B2-stop4: the run whose turn this is (a later run takes the held CLI).
    resources: ActorResources,
    checks: super::idle_check::IdleCheck,
    turn: Option<(String, String)>,
    inbox: &'a ActorInbox,
    process: AgentProcess,
    client: Client,
    secrets: Vec<String>,
    responses: HashMap<String, Result<Value, PiError>>,
    prompt: Option<Result<PromptResult, PiError>>,
    answer: String,
    pending_text: super::assistant_delta::Pending,
    dialogs: HashMap<String, Dialog>,
    /// The card's native request id -> the Pi dialog id.
    cards: HashMap<String, String>,
    stderr: VecDeque<String>,
    stopped: bool,
    abort_id: Option<String>,
    abort_trace: Option<(String, super::stop_id::Trace)>,
    exited: bool,
    /// Pi's request id -> the steer it carries.
    steers: HashMap<String, PendingSteer>,
    /// The adopting run's reaction server, once a later turn took this CLI.
    reactions: Option<super::mcp::McpOwner>,
}

type Step = Result<(), Fail>;

impl<'a> Live<'a> {
    fn run_id(&self) -> String {
        self.turn.as_ref().map_or_else(|| self.run.run_id.clone(), |turn| turn.1.clone())
    }
    fn send_prompt(&mut self) -> Step {
        let prompt = self.turn.as_ref().map_or_else(|| self.run.prompt.clone(), |turn| turn.0.clone());
        let sent = self.client.prompt(&prompt, Instant::now())?;
        self.write(&sent.1);
        Ok(())
    }
    /// n10 NATIV / B2-stop4: the next turn of the conversation in this held
    /// CLI, as Pi takes the next message: sent under the adopting run's
    /// authority and prompt fence, then awaited as the first one.
    fn take_turn(&mut self, turn: super::TurnHandoff) -> Step {
        if self.exited || self.client.is_closed() {
            return Err(fail("pi_held_session_gone"));
        }
        let (Some(prompt), Some(run_id)) = (turn.prompt["prompt"].as_str(), turn.prompt["runId"].as_str()) else {
            return Err(fail("pi_handoff_invalid"));
        };
        if self.stopped && (!matches!(&self.prompt, Some(Ok(PromptResult::Settled { .. })))
            || !self.abort_id.as_ref().is_some_and(|id| self.responses.get(id).is_some_and(Result::is_ok))
            || !self.client.resume_after_stop())
        {
            return Err(fail("pi_cancelled"));
        }
        turn.resources.assert_current().map_err(|e| fail(e.code))?;
        let _guard = turn.authority.transfer().map_err(|e| fail(e.code))?;
        turn.resources.model.assert_current().map_err(|e| fail(e.code))?;
        let _sending = turn.resources.model.hold_prompt().map_err(|e| fail(e.code))?;
        self.turn = Some((prompt.to_owned(), run_id.to_owned()));
        self.client.forget_usage();
        self.prompt = None;
        self.answer.clear();
        self.pending_text = Default::default();
        self.stopped = false;
        if let Some(id) = self.abort_id.take() {
            self.responses.remove(&id);
        }
        self.abort_trace = None;
        super::mcp::McpOwner::hand_over(self.run.reactions.as_ref(), &mut self.reactions, turn.mcp);
        self.send_prompt()?;
        if self.exited || self.client.is_closed() {
            return Err(fail("pi_held_session_gone"));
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
            "pi",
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
        let content = self.cleanse(&codevalanche_deepseek_launcher::DeepseekProjection::semantic_event_content("pi", frame));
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
            if heard && !matches!(out, Out::Text(_) | Out::PromptAccepted(_) | Out::ToolFrame(_) | Out::SteerPickedUp(_) | Out::Withdraw(_)) {
                self.checks.now(&self.resources).map_err(fail)?;
            }
            match out {
                Out::Response { id, result } => {
                    if self.abort_trace.as_ref().is_some_and(|(key, _)| key == &id) {
                        if let Some((_, trace)) = self.abort_trace.take() {
                            match &result {
                                Ok(_) => trace.reply("pi", "abort", "accepted"),
                                Err(e) if e.code == "pi_rpc_error" => trace.reply("pi", "abort", "refused"),
                                Err(e) if e.code == "pi_request_timeout" => trace.reply("pi", "abort", "expired"),
                                _ => {} // A closed transport is not a reply.
                            }
                        }
                    }
                    self.responses.insert(id, result);
                }
                Out::Prompt(result) => self.prompt = Some(result),
                Out::Write(line) => { self.write(&line); }
                Out::Text(text) => {
                    self.answer.push_str(&text);
                    self.emit_text(&text, false)?;
                }
                Out::ToolFrame(frame) => {
                    // What was written before the tool is shown before it.
                    self.emit_text("", true)?;
                    self.evidence(&frame)?
                }
                Out::PromptAccepted(session) => self.resources.sink.turn_input_accepted(&[&session, &self.run_id()]).map_err(|e| fail(e.code))?,
                // Pi put the steered message into the running turn: "Read by the agent".
                Out::SteerPickedUp(message_id) => self.commit(json!({"kind":"steer_picked_up","pickup":{
                    "source":"pi_cli","messageId":message_id,"deliveredTurnId":null,"turnId":null,"sameTurn":true,
                    "evidenceKind":"native_user_message_replay"}}))?,
                Out::Withdraw(dialog) => {
                    if let Some((card, _)) = self.cards.iter().find(|(_, d)| **d == dialog).map(|(c, d)| (c.clone(), d.clone())) {
                        self.cards.remove(&card);
                        self.dialogs.remove(&dialog);
                        self.commit(json!({"kind":"native_request_withdrawn","id":card}))?;
                    }
                }
                Out::Confirm { dialog, title, message } => {
                    // n10 NATIV (Pi V3 N1): Pi's own question, as it asks it; the
                    // owner's yes or no goes back as Pi's `confirmed`.
                    let card_id = format!("native_pi_{}", uuid_like());
                    let method = format!("confirm/{dialog}");
                    let mut card = json!({"harnessId":"pi","method":method,"title":self.cleanse(&title),"cwd":self.run.admitted.cwd});
                    if !message.is_empty() {
                        card["commandPreview"] = json!(self.cleanse(&message));
                    }
                    self.commit(json!({"kind":"native_request","id":card_id,"method":method,"params":{},
                        "card":{"scope":"plugin.execute","nativeRequest":card}}))?;
                    self.cards.insert(card_id, dialog.clone());
                    self.dialogs.insert(dialog, Dialog::Confirm);
                }
                Out::Question { dialog, request } => match question_card(&request, &format!("pi_question_{}", uuid_like())) {
                    None => self.client.question_answered(&dialog, &request, None),
                    Some(card) => {
                        let card_id = card["requestId"].as_str().unwrap_or_default().to_owned();
                        let params = json!({"method": request.method, "options": request.options.clone().unwrap_or_default(), "card": card});
                        self.commit(json!({"kind":"native_request","id":card_id,"method":"extension_ui_request","params":params}))?;
                        self.cards.insert(card_id, dialog.clone());
                        self.dialogs.insert(dialog, Dialog::Question(request));
                    }
                },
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
                    let key = id.as_str().unwrap_or_default().to_owned();
                    let reply = match self.cards.get(&key).cloned().and_then(|d| self.dialogs.remove(&d).map(|kind| (d, kind))) {
                        Some((dialog, Dialog::Confirm)) => {
                            let confirmed = matches!(result["decision"].as_str(), Some("allow_once" | "allow_session"));
                            self.cards.remove(&key);
                            self.client.confirm_answered(&dialog, confirmed);
                            ControlReply::Accepted
                        }
                        Some((dialog, Dialog::Question(request))) => {
                            self.cards.remove(&key);
                            let answer = result["value"].as_str().map(str::to_owned);
                            self.client.question_answered(&dialog, &request, answer);
                            ControlReply::Accepted
                        }
                        None => ControlReply::Refused("native_request_not_pending".into()),
                    };
                    let _ = message.reply.try_send(reply);
                }
                ControlCommand::Steer { text, client_message_id, .. } => {
                    let Some(message_id) = client_message_id.filter(|id| !id.trim().is_empty()) else {
                        let _ = message.reply.try_send(ControlReply::Refused("run_not_live_or_identity_missing".into()));
                        continue;
                    };
                    // Stopped, closing or between turns: the message waits for the next turn.
                    if self.stopped || self.exited || self.inbox.stop_requested() || self.inbox.retire_requested() || self.prompt.is_some() {
                        let _ = message.reply.try_send(ControlReply::NextTurn);
                        continue;
                    }
                    // `managedGuard.send`: a source that no longer takes new prompts leaves it for a next turn.
                    let Ok(_sending) = self.resources.model.hold_prompt() else {
                        let _ = message.reply.try_send(ControlReply::NextTurn);
                        continue;
                    };
                    match self.client.steer(&message_id, &text, Instant::now()) {
                        Ok((id, line)) => {
                            self.write(&line);
                            self.steers.insert(id, PendingSteer { message_id, reply: Some(message.reply), deadline: Instant::now() + STEER_ANSWER });
                        }
                        Err(_) => {
                            let _ = message.reply.try_send(ControlReply::NextTurn);
                        }
                    }
                }
                _ => {
                    let _ = message.reply.try_send(ControlReply::NextTurn);
                }
            }
        }
        self.apply()?;
        self.settle_steers()
    }

    /// Pi's answers to the steers: taken (it reads them at its next step), refused, or unknown in time.
    fn settle_steers(&mut self) -> Step {
        let ids: Vec<String> = self.steers.keys().cloned().collect();
        for id in ids {
            if let Some(result) = self.responses.remove(&id) {
                let Some(mut pending) = self.steers.remove(&id) else { continue };
                let verdict = steer_verdict(&result);
                if matches!(verdict, ControlReply::Refused(_)) {
                    self.client.steer_withdrawn(&pending.message_id);
                }
                let accepted = matches!(verdict, ControlReply::Accepted);
                let status = match verdict {
                    ControlReply::Accepted => "accepted",
                    ControlReply::Refused(_) => "refused",
                    _ => "indeterminate",
                };
                if let Some(reply) = pending.reply.take() {
                    let _ = reply.try_send(verdict);
                }
                self.commit(json!({"kind":"steer_ack","source":"pi_cli","clientMessageId":pending.message_id,"status":status,"accepted":accepted,"turnId":null}))?;
            } else if let Some(pending) = self.steers.get_mut(&id) {
                if Instant::now() >= pending.deadline {
                    if let Some(reply) = pending.reply.take() {
                        let _ = reply.try_send(ControlReply::Indeterminate);
                    }
                }
            }
        }
        Ok(())
    }

    /// One pass: bytes in, effects applied, timers checked, the person's Stop honoured.
    fn pump(&mut self) -> Step {
        self.checks.open_turn(&self.resources).map_err(fail)?;
        self.serve_commands()?;
        if self.inbox.stop_requested() && !self.stopped {
            self.stopped = true;
            // The open dialogs are cancelled (and written) before the abort itself.
            let sent = self.client.context_abort(Instant::now());
            self.apply()?;
            if let Some((id, line)) = sent {
                let written = self.write(&line);
                self.abort_id = written.then(|| id.clone());
                if let Some(trace) = self.inbox.stop_trace() {
                    trace.written("pi", "abort", written);
                    self.abort_trace = written.then_some((id, trace));
                }
            }
            self.apply()?;
        }
        self.client.expire(Instant::now());
        match dedicated_io::receive(&mut self.process, &mut self.stderr) {
            dedicated_io::Read::Output(bytes) => self.client.accept(&bytes, Instant::now()),
            dedicated_io::Read::Pending => {}
            dedicated_io::Read::Closed => {
                self.exited = true;
                self.client.close("pi_process_closed");
            }
        }
        self.apply_out(true)
    }

    /// One call: the line out, the answer in.
    fn call(&mut self, sent: Result<(String, String), PiError>) -> Result<Value, Fail> {
        let (id, line) = sent?;
        self.write(&line);
        loop {
            self.apply()?;
            if let Some(result) = self.responses.remove(&id) {
                return result;
            }
            if self.client.is_closed() && self.client.close_code().is_some() {
                return Err(fail(self.client.close_code().unwrap_or("pi_transport_closed")));
            }
            if self.stopped && self.inbox.stop_requested() {
                return Err(fail("pi_cancelled"));
            }
            self.pump()?;
        }
    }
    fn state(&mut self) -> Result<crate::pi::client::State, Fail> {
        let sent = self.client.get_state(Instant::now());
        let value = self.call(sent)?;
        self.client.got_state(&value)
    }

    fn session_file_exists(&self, file: &str) -> Result<bool, Fail> {
        session_file_exists(file)
    }

    /// `prepareSession` of the existing session authority.
    fn prepare_session(&mut self) -> Result<bool, Fail> {
        let admitted = &self.run.admitted;
        let unavailable = || fail("pi_provider_unavailable");
        if let Some((session_id, session_file)) = admitted.stored_session.clone() {
            if self.session_file_exists(&session_file)? {
                let sent = self.client.switch_session(&session_file, Instant::now());
                let answered = self.call(sent);
                self.client.switch_answered(answered)?;
                let next = self.state();
                let next = self.client.session_switched(&session_file, next)?;
                if next.session_id() != session_id || next.session_file() != Some(session_file.as_str()) || next.value["isStreaming"] != false {
                    return Err(unavailable());
                }
                return Ok(false);
            }
        }
        let state = self.state()?;
        if state.value["isStreaming"] != false {
            return Err(unavailable());
        }
        let file = state.session_file().map(|f| (f, admitted.home.as_path()));
        crate::acp_connections::session::write_session_for(&admitted.session_home, &admitted.session_binding, "pi", state.session_id(), file).map_err(|_| unavailable())?;
        Ok(true)
    }

    fn drive(&mut self) -> Result<Option<String>, Fail> {
        let admitted = &self.run.admitted;
        let native_provider = admitted.native_provider_id.clone();
        let model = admitted.model_id.clone();
        let mut native = self.state()?;
        self.prepare_session()?;
        native = self.state().or(Ok::<_, Fail>(native))?;
        let good = native.model().is_some_and(|m| m["provider"] == native_provider.as_str() && m["id"].as_str().is_some_and(|id| !id.is_empty() && id != "unknown"));
        if !good {
            return Err(fail("pi_model_binding_changed"));
        }
        let sent = self.client.get_available_models(Instant::now());
        let value = self.call(sent)?;
        self.client.got_models(&value)?;
        if let Some(model_id) = model {
            let sent = self.client.set_model(&native_provider, &model_id, Instant::now());
            let answered = self.call(sent);
            self.client.model_set(&native_provider, &model_id, answered)?;
        }
        if self.inbox.retire_requested() || self.inbox.stop_requested() {
            return Ok(None);
        }
        self.send_prompt()?;
        let answered = self.await_turn()?;
        if answered.is_some() {
            let session_id = native.session_id().to_owned();
            self.inbox.set_identity(NativeIdentity::Acp { session_id });
        }
        Ok(answered)
    }

    /// The prompt sent, until its turn settles (the person's Stop included).
    fn await_turn(&mut self) -> Result<Option<String>, Fail> {
        while self.prompt.is_none() || self.stopped {
            if self.inbox.retire_requested() {
                return Ok(None);
            }
            if self.stopped {
                return self.finish_stop();
            }
            self.pump()?;
        }
        let completed = self.prompt.take().expect("prompt outcome")?;
        let (aborted, outcome) = match completed {
            PromptResult::Handled(_) => return Err(fail("pi_prompt_handled")),
            PromptResult::Settled { aborted, outcome, .. } => (aborted, outcome),
        };
        let reason = outcome.as_ref().map(|o| o.0.as_str());
        if aborted || reason == Some("aborted") {
            return Err(fail("pi_cancelled"));
        }
        if reason == Some("error") {
            let said = outcome.and_then(|o| o.1).map_or(Value::Null, Value::String);
            crate::runtime::agent_failure::tell(&*self.resources.sink, &said);
            return Err(fail("pi_turn_failed"));
        }
        if reason != Some("stop") {
            return Err(fail("pi_turn_incomplete"));
        }
        self.emit_text("", true)?;
        self.commit(json!({"kind":"stdout","text":format!("{}\n", json!({"format":"codevalanche.assistant_delta.v1","source":"pi","itemId":self.run_id(),"text":"","done":true}))}))?;
        Ok(Some(self.cleanse(&self.answer.clone())))
    }

    /// The abort reply and agent_settled can arrive in either order.
    fn finish_stop(&mut self) -> Result<Option<String>, Fail> {
        let end = Instant::now() + self.run.request_timeout.min(Duration::from_secs(5));
        while Instant::now() < end && !self.client.is_closed() && self.client.stop_pending() {
            self.pump()?;
        }
        Ok(None)
    }
}

pub fn spawn(resources: ActorResources, config: PiRun, capacity: usize) -> RunningActor {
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
            // n10 NATIV / B2-stop3 (native rule, no-kill rule): Stop is the
            // CLI's own abort, never the end of its Job; closing the agent is.
            let args = config.reactions.as_ref().and_then(crate::pi::reactions::extension_args).unwrap_or_default();
            let cli = start::prepare(&resources, &inbox, start::CliStart { args: &args, overlay: None, helper: config.helper.clone(), stop: start::StopRule::OfTheCli })
                .map_err(|e| fail(e.code))?;
            let process = cli.start(&resources, "pi", &mut closure).map_err(|e| fail(start::failure(&e, "pi_process_failed")))?;
            let client = Client::new(Context { run_id: config.run_id.clone(), connection_id: admitted.connection_id.clone() }, true)
                .and_then(|c| c.with_limits(config.request_timeout, None, crate::pi::client::FRAME_LIMIT))?;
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
                steers: HashMap::new(),
                reactions: None,
                prompt: None,
                answer: String::new(),
                pending_text: Default::default(),
                dialogs: HashMap::new(),
                cards: HashMap::new(),
                stderr: VecDeque::new(),
                stopped: false,
                abort_id: None,
                abort_trace: None,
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
                        Some((live.answer.clone(), ActorOutcome::Stopped)),
                    _ => None,
                };
                let Some((answer, outcome)) = outcome else { break };
                let mut held = super::owned_idle::hold_for_next_turn(&live.resources, &inbox, &mut live.process, ActorResult {
                    identity: inbox.identity(), answer, outcome, usage: live.client.usage(), context: None,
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
                                if refused.code != "pi_held_session_gone" && !live.exited {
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
            usage = live.client.usage();
            live.client.close("pi_cancelled");
            let _ = live.process.close_stdin();
            let ended = live.process.stop_and_drain();
            closure = live.process.closure_confirmed();
            if ended.is_err() {
                closure = false;
            }
            driven
        })();
        let failure = super::process_result::report(
            latest.as_ref().unwrap_or(&resources).sink.as_ref(),
            inbox.identity(),
            turn.map_err(|error| error.code),
            usage,
            closure,
            "pi_process_cleanup_unconfirmed",
        );
        inbox.closed();
        inbox.refuse_pending();
        let _ = done.send(ActorCompletion { closure_confirmed: closure, answered_at_stop: inbox.answered_at_stop(), failure });
    });
    RunningActor { handle, completion }
}

/// `native session exists`: a regular file with one link, inside the profile.
/// Only a file that is not there starts a new session. A saved session that
/// cannot be read now (access refused, held by another program) keeps the
/// conversation tied to it: the run fails and Retry finds it again, instead
/// of the binding being overwritten by a fresh session.
fn session_file_exists(file: &str) -> Result<bool, Fail> {
    let path = std::path::Path::new(file);
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(fail("pi_provider_unavailable")),
    };
    #[cfg(unix)]
    let single = {
        use std::os::unix::fs::MetadataExt;
        meta.nlink() == 1
    };
    #[cfg(not(unix))]
    let single = true;
    if !meta.is_file() || meta.file_type().is_symlink() || !single || std::fs::canonicalize(path).ok().as_deref() != Some(path) {
        return Err(fail("pi_provider_unavailable"));
    }
    Ok(true)
}

#[cfg(test)]
mod session_file_tests {
    use super::session_file_exists;

    #[test]
    fn pi_an_absent_session_file_starts_a_new_session() {
        let dir = tempfile::tempdir().unwrap();
        let absent = dir.path().join("gone.jsonl");
        assert_eq!(session_file_exists(absent.to_str().unwrap()).ok(), Some(false));
    }

    #[test]
    fn pi_a_session_file_that_cannot_be_read_keeps_the_conversation_tied_to_it() {
        // A name the system refuses to look up (not "absent"): it must fail
        // the run, never count as "no session" and be replaced.
        assert!(session_file_exists("C:/sessions/bad\0name.jsonl").is_err());
    }
}

#[cfg(test)]
mod steer_verdict_tests {
    use super::*;
    use crate::pi::client::error;

    #[test]
    fn a_message_left_without_an_answer_when_pi_dies_is_unknown_not_refused() {
        for code in ["pi_transport_closed", "pi_transport_write_failed"] {
            assert_eq!(steer_verdict(&Err(error(code, false))), ControlReply::Indeterminate, "{code}");
        }
        assert_eq!(steer_verdict(&Err(error("pi_rpc_error", false))), ControlReply::Refused("pi_steer_refused".into()));
        assert_eq!(steer_verdict(&Ok(json!({"disposition":"queued"}))), ControlReply::Accepted);
    }
}
