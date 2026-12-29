//! Muse and Pi as the removed TypeScript clients spoke with them: the recorded calls and answers go
//! through today's clients, and every line sent, everything shown and every call's end are compared.
#[path = "../../../../../tests/support/frozen.rs"]
mod frozen;
#[macro_use]
#[path = "support/recorded_calls.rs"]
mod recorded_calls;

use codevalanche_agent_runtime::{muse::client as muse, pi::client as pi};
use frozen::Frozen;
use recorded_calls::{by_call, list, ms, text, Seen};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    time::{Duration, Instant},
};

struct Muse {
    client: muse::Client,
    now: Instant,
    seen: Seen,
    /// The last request of each kind: its id and its own command id.
    sent: HashMap<String, (String, Option<Value>)>,
    commands: Vec<String>,
    waiting: HashMap<String, (String, usize, Value)>,
    prompt: usize,
    selection: usize,
    cancels: Vec<usize>,
    choices: VecDeque<Value>,
    cards: HashMap<u64, String>,
}
impl Muse {
    fn error(error: muse::MspError) -> (String, bool, Option<Value>) {
        (error.code, error.may_have_executed, error.native_code)
    }
    fn wrote(&mut self, line: &str) {
        let frame = self.seen.wrote(line);
        let Some(method) = frame["method"].as_str() else { return };
        let command = frame["params"].get("commandId").cloned();
        if let Some(command) = command.as_ref().and_then(Value::as_str) {
            self.commands.push(command.to_owned());
        }
        self.sent.insert(method.to_owned(), (frame["id"].as_str().unwrap_or_default().to_owned(), command));
    }
    fn reply(&self, method: &str, key: &str, value: &Value) -> String {
        let (id, command) = &self.sent[method];
        let mut value = value.clone();
        if let (Some(command), "result", true) = (command, key, value.is_object()) {
            let mut whole = json!({"commandId": command});
            whole.as_object_mut().unwrap().extend(value.as_object().unwrap().clone());
            value = whole;
        }
        let mut frame = json!({"jsonrpc": "2.0", "id": id});
        frame[key] = value;
        frame.to_string()
    }
    fn call(&mut self, step: &Value) {
        let (name, n, now) = (text(&step["call"]).to_owned(), self.seen.call(), self.now);
        let sent = match name.as_str() {
            "initialize" => self.client.initialize(now),
            "start" => self.client.start_session(text(&step["root"]), now),
            "resume" => self.client.resume_session(text(&step["id"]), now),
            "models" => self.client.list_models(now),
            "setModel" => {
                let sent = self.client.set_model(text(&step["provider"]), text(&step["id"]), now);
                self.selection = if sent.is_ok() { n } else { self.selection };
                sent
            }
            "prompt" => {
                let sent = self.client.prompt(text(&step["message"]), now);
                self.prompt = if sent.is_ok() { n } else { self.prompt };
                sent
            }
            "cancel" => {
                match self.client.cancel(now) {
                    Some(result) => self.seen.ended("cancel", n, result.map(|()| Value::Null).map_err(Self::error)),
                    None => self.cancels.push(n),
                }
                return;
            }
            other => panic!("{other}"),
        };
        match sent {
            Ok((id, line)) => {
                self.wrote(&line);
                self.waiting.insert(id, (name, n, step.clone()));
            }
            Err(error) => self.seen.ended(&name, n, Err(Self::error(error))),
        }
    }
    fn settle(&mut self) {
        loop {
            let outs = self.client.take_out();
            if outs.is_empty() {
                return;
            }
            let mut answers = vec![];
            for out in outs {
                match out {
                    muse::Out::Write(line) => self.wrote(&line),
                    muse::Out::Response { id, result } => {
                        let (name, n, step) = self.waiting.remove(&id).unwrap();
                        let result = match name.as_str() {
                            "initialize" => self.client.initialized(result),
                            "start" => self.client.session_started(result),
                            "resume" => self.client.session_resumed(text(&step["id"]), result),
                            "models" => {
                                let session = self.client.session().map(|s| text(&s["sessionId"]).to_owned()).unwrap_or_default();
                                self.client.models_listed(&session, result).map(Value::from)
                            }
                            other => panic!("{other}"),
                        };
                        self.seen.ended(&name, n, result.map_err(Self::error));
                    }
                    muse::Out::Text { delta, item_id, turn_id } => self.seen.sync.push(json!({"text": delta, "item": {"itemId": item_id, "turnId": turn_id}})),
                    muse::Out::Accepted(session) => self.seen.sync.push(json!({"accepted": session})),
                    muse::Out::ItemCompleted(item) => self.seen.sync.push(json!({"completed": item})),
                    muse::Out::ToolCall(item) => self.seen.sync.push(json!({"tool": item})),
                    muse::Out::Approval { key, request } => {
                        self.cards.insert(key, format!("{}/{}", text(&request["approvalId"]), request["currentRequirementId"]["sourceIndex"]));
                        self.seen.sync.push(json!({"asked": request}));
                        // A card nobody answers any more is answered with nothing.
                        let choice = self.choices.pop_front().unwrap_or_default();
                        if choice != "never" {
                            let chosen = if choice.is_object() { choice["choiceId"].as_str() } else { choice.as_str().filter(|c| *c != "throw") };
                            answers.push((key, chosen.map(|id| (id.to_owned(), choice["feedback"].as_str().map(str::to_owned)))));
                        }
                    }
                    muse::Out::Withdraw(key) => {
                        if let Some(card) = self.cards.remove(&key) {
                            self.seen.sync.push(json!({"withdrawn": card}));
                        }
                    }
                    muse::Out::Prompt(result) => {
                        let result = result.map(|r| json!({"ack": r.ack, "terminal": r.terminal, "items": r.items}));
                        self.seen.ended("prompt", self.prompt, result.map_err(Self::error));
                    }
                    muse::Out::Selection(result) => self.seen.ended("setModel", self.selection, result.map_err(Self::error)),
                    muse::Out::Cancel(result) => {
                        for n in std::mem::take(&mut self.cancels) {
                            self.seen.ended("cancel", n, result.clone().map(|()| Value::Null).map_err(Self::error));
                        }
                    }
                }
            }
            for (key, choice) in answers {
                // An answered card is closed by its answer, not taken back.
                self.cards.remove(&key);
                self.client.approval_decided(key, choice);
            }
        }
    }
}

#[test]
fn muse_is_spoken_with_as_recorded() {
    let fixture = recorded!("muse-client-node.json");
    let mut out = Frozen::default();
    out.row("source pin", &fixture["sourcePin"], &json!(muse::SOURCE_PIN));
    out.row("fingerprint", &fixture["fingerprint"], &json!(muse::FINGERPRINT));
    for case in list(&fixture["runs"]) {
        let options = &case["options"];
        let context = muse::Context { run_id: "run-muse-1".into(), connection_id: "cvconn_00000000-0000-4000-8000-000000000001".into() };
        let client = muse::Client::new(context).unwrap().with_limits(
            ms(&options["requestTimeoutMs"]).unwrap_or(muse::REQUEST_TIMEOUT), ms(&options["turnTimeoutMs"]),
            options["frameLimitBytes"].as_u64().map_or(muse::FRAME_LIMIT, |n| n as usize)).unwrap();
        let mut run = Muse { client, now: Instant::now(), seen: Seen::default(), sent: HashMap::new(), commands: vec![], waiting: HashMap::new(),
            prompt: 0, selection: 0, cancels: vec![], choices: list(&case["approvals"]).iter().cloned().collect(), cards: HashMap::new() };
        for step in list(&case["steps"]) {
            let now = run.now;
            if step["call"].is_string() {
                run.call(step);
            } else if let Some(method) = step["reply"].as_str() {
                let line = run.reply(method, "result", &step["result"]);
                run.client.accept(format!("{line}\n").as_bytes(), now);
            } else if let Some(method) = step["replyError"].as_str() {
                let line = run.reply(method, "error", &step["error"]);
                run.client.accept(format!("{line}\n").as_bytes(), now);
            } else if let Some(raw) = step["raw"].as_str() {
                let raw = if raw.contains("@ack@") {
                    let ack = run.reply("turn/start", "result", &json!({"status": "accepted", "turnId": "turn-1", "disposition": "started", "startedNewTurn": true}));
                    raw.replace("@ack@", &format!("{ack}\n"))
                } else {
                    raw.to_owned()
                };
                run.client.accept(raw.as_bytes(), now);
            } else if let Some(wait) = ms(&step["wait"]) {
                // Small steps, as real time passes: a limit that starts inside the wait may end inside it too.
                for _ in 0..wait.as_millis().div_ceil(10) {
                    run.now += Duration::from_millis(10);
                    run.client.expire(run.now);
                }
            } else if step["abort"] == true {
                run.client.context_abort(now);
            } else if let Some(code) = step["close"].as_str() {
                run.client.close(code);
            } else {
                run.client.accept(format!("{}\n", step["line"]).as_bytes(), now);
            }
            run.settle();
        }
        let mut native = json!([run.seen.sync, by_call(&run.seen.settled), run.client.is_closed()]).to_string();
        for (at, command) in run.commands.iter().enumerate() {
            native = native.replace(command, &format!("cmd-{}", at + 1));
        }
        let frozen = json!([case["sync"], by_call(list(&case["settled"])), case["closed"]]);
        out.row(text(&case["name"]), &frozen, &serde_json::from_str(&native).unwrap());
    }
    out.same();
}

struct Pi {
    client: pi::Client,
    now: Instant,
    seen: Seen,
    sent: HashMap<String, String>,
    waiting: HashMap<String, (String, usize, Value)>,
    prompt: usize,
    confirms: VecDeque<Value>,
    answers: VecDeque<Value>,
    cards: HashMap<String, Value>,
}
impl Pi {
    fn error(error: pi::PiError) -> (String, bool, Option<Value>) {
        (error.code, error.may_have_executed, None)
    }
    fn wrote(&mut self, line: &str) {
        let frame = self.seen.wrote(line);
        self.sent.insert(text(&frame["type"]).to_owned(), text(&frame["id"]).to_owned());
    }
    fn call(&mut self, step: &Value) {
        let (name, n, now) = (text(&step["call"]).to_owned(), self.seen.call(), self.now);
        let sent = match name.as_str() {
            "getState" => self.client.get_state(now),
            "models" => self.client.get_available_models(now),
            "setModel" => self.client.set_model(text(&step["provider"]), text(&step["id"]), now),
            "switch" => self.client.switch_session(text(&step["path"]), now),
            "prompt" => {
                let sent = self.client.prompt(text(&step["message"]), now);
                self.prompt = if sent.is_ok() { n } else { self.prompt };
                sent
            }
            "abort" => match self.client.abort(now) {
                Some(sent) => Ok(sent),
                None => return self.seen.ended("abort", n, Ok(Value::Null)),
            },
            // Waiting for the extension that asked before each tool: Pi is no longer given that extension.
            "bridge" => return,
            other => panic!("{other}"),
        };
        match sent {
            Ok((id, line)) => {
                self.wrote(&line);
                self.waiting.insert(id, (name, n, step.clone()));
            }
            Err(error) => self.seen.ended(&name, n, Err(Self::error(error))),
        }
    }
    fn answered(&mut self, id: String, result: Result<Value, pi::PiError>) {
        // The answer to a Stop nobody numbered (the owner's own) ends no call.
        let Some((name, n, step)) = self.waiting.remove(&id) else { return };
        let result = match name.as_str() {
            "getState" => result.and_then(|value| self.client.got_state(&value)).map(|state| state.value),
            "models" => result.and_then(|value| self.client.got_models(&value)).map(Value::from),
            "setModel" => self.client.model_set(text(&step["provider"]), text(&step["id"]), result),
            "abort" => result.map(|_| Value::Null),
            "switch" => match self.client.switch_answered(result).and_then(|()| self.client.get_state(self.now)) {
                Ok((id, line)) => {
                    self.wrote(&line);
                    self.waiting.insert(id, ("switched".into(), n, step));
                    return;
                }
                Err(error) => Err(error),
            },
            "switched" => {
                let next = result.and_then(|value| self.client.got_state(&value));
                let next = self.client.session_switched(text(&step["path"]), next).map(|state| state.value);
                return self.seen.ended("switch", n, next.map_err(Self::error));
            }
            other => panic!("{other}"),
        };
        self.seen.ended(&name, n, result.map_err(Self::error));
    }
    fn settle(&mut self) {
        loop {
            let outs = self.client.take_out();
            if outs.is_empty() {
                return;
            }
            for out in outs {
                match out {
                    pi::Out::Write(line) => {
                        self.seen.wrote(&line);
                    }
                    pi::Out::Response { id, result } => self.answered(id, result),
                    pi::Out::Text(delta) => self.seen.sync.push(json!({"text": delta})),
                    pi::Out::PromptAccepted(session) => self.seen.sync.push(json!({"accepted": session})),
                    pi::Out::ToolFrame(frame) => self.seen.sync.push(json!({"tool": frame})),
                    pi::Out::SteerPickedUp(id) => panic!("{id}"),
                    pi::Out::Withdraw(id) => {
                        if let Some(card) = self.cards.remove(&id) {
                            self.seen.sync.push(json!({"withdrawn": card}));
                        }
                    }
                    pi::Out::Confirm { dialog, title, message } => {
                        self.seen.sync.push(json!({"asked": {"title": title, "message": message}}));
                        match self.confirms.pop_front() {
                            Some(answer) if answer == "never" => {
                                self.cards.insert(dialog.clone(), json!(dialog));
                            }
                            answer => self.client.confirm_answered(&dialog, answer == Some(json!(true))),
                        }
                    }
                    pi::Out::Question { dialog, request } => {
                        self.seen.sync.push(json!({"question": {"method": request.method, "title": request.title, "options": request.options, "placeholder": request.placeholder, "prefill": request.prefill}}));
                        let answer = self.answers.pop_front().and_then(|answer| answer.as_str().filter(|answer| *answer != "throw").map(str::to_owned));
                        self.client.question_answered(&dialog, &request, answer);
                    }
                    pi::Out::Prompt(result) => {
                        let result = result.map(|result| match result {
                            pi::PromptResult::Handled(value) => json!({"disposition": "handled", "native": value}),
                            pi::PromptResult::Settled { disposition, aborted, outcome } => {
                                let mut value = json!({"disposition": disposition, "terminal": {"type": "agent_settled", "aborted": aborted}});
                                if let Some((reason, message)) = outcome {
                                    value["assistantOutcome"] = json!({"stopReason": reason});
                                    if let Some(message) = message {
                                        value["assistantOutcome"]["errorMessage"] = json!(message);
                                    }
                                }
                                value
                            }
                        });
                        self.seen.ended("prompt", self.prompt, result.map_err(Self::error));
                    }
                }
            }
        }
    }
}

#[test]
fn pi_is_spoken_with_as_recorded() {
    let fixture = recorded!("pi-client-node.json");
    let mut out = Frozen::default();
    for case in list(&fixture["runs"]) {
        let options = &case["options"];
        let context = pi::Context { run_id: "run-pi-1".into(), connection_id: "cvconn_00000000-0000-4000-8000-000000000001".into() };
        let client = pi::Client::new(context, options["toolsEnabled"] != false).unwrap().with_limits(
            ms(&options["requestTimeoutMs"]).unwrap_or(Duration::from_secs(30)), ms(&options["promptTimeoutMs"]),
            options["frameLimitBytes"].as_u64().map_or(1024 * 1024, |n| n as usize)).unwrap();
        let queue = |key: &str| list(&case[key]).iter().cloned().collect::<VecDeque<_>>();
        let mut run = Pi { client, now: Instant::now(), seen: Seen::default(), sent: HashMap::new(), waiting: HashMap::new(), prompt: 0,
            confirms: queue("approvals"), answers: queue("answers"), cards: HashMap::new() };
        for step in list(&case["steps"]) {
            let now = run.now;
            if step["call"].is_string() {
                run.call(step);
            } else if let Some(command) = step["reply"].as_str() {
                let frame = json!({"type": "response", "id": run.sent[command], "command": command, "success": true, "data": step["result"]});
                run.client.accept(format!("{frame}\n").as_bytes(), now);
            } else if let Some(raw) = step["raw"].as_str() {
                run.client.accept(raw.as_bytes(), now);
            } else if let Some(wait) = ms(&step["wait"]) {
                // Small steps, as real time passes: a limit that starts inside the wait may end inside it too.
                for _ in 0..wait.as_millis().div_ceil(10) {
                    run.now += Duration::from_millis(10);
                    run.client.expire(run.now);
                }
            } else if step["cancel"] == true {
                if let Some((_, line)) = run.client.context_abort(now) {
                    run.wrote(&line);
                }
            } else if let Some(code) = step["close"].as_str() {
                run.client.close(code);
            } else {
                run.client.accept(format!("{}\n", step["line"]).as_bytes(), now);
            }
            run.settle();
        }
        let settled: Vec<_> = list(&case["settled"]).iter().filter(|row| row["call"] != "bridge").cloned().collect();
        let frozen = json!([case["sync"], by_call(&settled), case["closed"]]);
        out.row(text(&case["name"]), &frozen, &json!([run.seen.sync, by_call(&run.seen.settled), run.client.is_closed()]));
    }
    // The approval extension the app used to install into Pi is removed (n10 NATIV, Pi V3 N1).
    const BRIDGE: &str = "the app's own approval extension is gone, so there is no readiness to wait for and the prompt is sent at once";
    const QUESTION: &str = "Pi's own yes or no is shown with its title and words, as in its terminal; it is no longer matched to a tool call";
    out.same_except(&[
        ("prompt_requires_bridge", BRIDGE),
        ("bridge_wrong_run_ignored", BRIDGE),
        ("bridge_wrong_session_not_ready", BRIDGE),
        ("approval_allowed", QUESTION),
        ("approval_denied", QUESTION),
        ("approval_callback_throws", QUESTION),
        ("approval_unknown_tool_call", QUESTION),
        ("approval_input_differs", QUESTION),
        ("approval_name_differs", QUESTION),
        ("approval_wrong_schema_or_scope", QUESTION),
        ("approval_key_order_does_not_matter", QUESTION),
        ("approval_twice_for_one_call", QUESTION),
        ("approval_pending_when_settled", QUESTION),
        ("approval_times_out", QUESTION),
        ("approval_timeout_from_pi_is_capped", QUESTION),
        ("abort_with_open_dialog", QUESTION),
    ]);
}
