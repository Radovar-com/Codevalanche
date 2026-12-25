//! What a cut turn may have sent out of this computer (a push, a pull request, a publish) without
//! the app knowing whether it took effect. Read from the run's journal, so an agent that starts
//! again is told the exact commands and checks them before anything else.
//!
//! Nothing is approved or blocked here: the owner removed the Git guard (`approvals.rs`).

use serde_json::Value;

use crate::engine::Missions;
use crate::model::Agent;
use crate::turns::TurnEnd;
use crate::MissionsResult;

pub(crate) mod command;
use command::{reach, tool_reach, Reach};

/// The commands named; the newest ones, and how many more there were is said.
const NAMED_MAX: usize = 8;
const COMMAND_CHARS: usize = 240;
/// As `observe_known`: a turn the owner's answer carried on is read there.
const HANDOFFS_MAX: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Running,
    Failed,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Call {
    id: String,
    /// The command, or the name of a tool that is not a shell.
    text: String,
    reach: Reach,
    /// Its first answer only says that it was started.
    background: bool,
    /// The harness's own id of a background command.
    task: Option<String>,
    state: State,
}

#[derive(Default)]
struct Calls(Vec<Call>);

impl Calls {
    fn began(&mut self, id: &str, text: &str, reach: Reach, background: bool) {
        let text = text.trim();
        if id.is_empty() || text.is_empty() {
            return;
        }
        match self.0.iter_mut().find(|c| c.id == id) {
            // A later line of the same call can carry its whole text.
            Some(call) => (call.text, call.reach) = (text.to_owned(), reach),
            None => self.0.push(Call { id: id.to_owned(), text: text.to_owned(), reach, background, task: None, state: State::Running }),
        }
    }

    fn shell(&mut self, id: &str, command: &str, background: bool) {
        self.began(id, command, reach(command), background);
    }

    fn tool(&mut self, id: &str, name: &str) {
        let ours = name.split("__").any(|part| part.starts_with("codevalanche"));
        // The app's own tools work inside it.
        self.began(id, name, if ours { tool_reach(name).min(Reach::Unknown) } else { tool_reach(name) }, false);
    }

    fn ended(&mut self, id: &str, state: State) {
        if let Some(call) = self.0.iter_mut().find(|c| c.id == id) {
            call.state = state;
        }
    }

    fn line(&mut self, v: &Value) {
        if v["schema"] == crate::context_use::SEMANTIC {
            let raw = &v["raw"];
            return match v["harnessId"].as_str() {
                Some("codex") => self.codex(raw),
                Some("pi") => self.pi(raw),
                Some("opencode") => self.opencode(&raw["part"]),
                Some("muse") => self.muse(raw),
                _ => self.acp(&raw["update"]),
            };
        }
        if v["harnessId"] == "zcode" {
            return self.zcode(&v["payload"]);
        }
        match v["type"].as_str() {
            Some("assistant" | "user") => v["message"]["content"].as_array().into_iter().flatten().for_each(|block| self.claude(block, &v["tool_use_result"])),
            Some("system") if v["subtype"] == "task_notification" => {
                let id = v["tool_use_id"].as_str().or_else(|| {
                    let task = v["task_id"].as_str()?;
                    self.0.iter().find(|c| c.task.as_deref() == Some(task)).map(|c| c.id.as_str())
                }).map(str::to_owned);
                match (id, v["status"].as_str()) {
                    (Some(id), Some("completed")) => self.ended(&id, State::Done),
                    (Some(id), Some("failed")) => self.ended(&id, State::Failed),
                    _ => {}
                }
            }
            Some("tool_use") => self.gemini_call(v),
            Some("tool_result") => self.ended(text(&v["tool_id"]), if v["status"] == "error" { failure(v["output"].as_str().unwrap_or(text(&v["error"]["message"]))) } else { State::Done }),
            _ => {}
        }
    }

    fn claude(&mut self, block: &Value, result: &Value) {
        match block["type"].as_str() {
            Some("tool_use") => {
                let (id, name, input) = (text(&block["id"]), text(&block["name"]), &block["input"]);
                if name.starts_with("mcp__") {
                    self.tool(id, name);
                } else if let Some(command) = input["command"].as_str() {
                    self.shell(id, command, input["run_in_background"] == true);
                }
            }
            Some("tool_result") => {
                let id = text(&block["tool_use_id"]);
                let words = match &block["content"] {
                    Value::String(words) => words.clone(),
                    parts => parts.as_array().into_iter().flatten().map(|p| text(&p["text"])).collect::<Vec<_>>().join("\n"),
                };
                let Some(call) = self.0.iter_mut().find(|c| c.id == id) else { return };
                if block["is_error"] == true {
                    call.state = failure(&words);
                } else if let Some(task) = result["backgroundTaskId"].as_str() {
                    call.task = Some(task.to_owned());
                } else if !call.background && result["interrupted"] != true {
                    call.state = State::Done;
                }
            }
            _ => {}
        }
    }

    fn codex(&mut self, raw: &Value) {
        let item = &raw["item"];
        let (id, kind) = (text(&item["id"]), text(&item["type"]).replace('_', "").to_lowercase());
        match kind.as_str() {
            "commandexecution" => self.shell(id, text(&item["command"]), false),
            "mcptoolcall" => self.tool(id, &format!("{}__{}", text(&item["server"]), text(&item["tool"]))),
            _ => return,
        }
        if raw["type"] != "item/completed" {
            return;
        }
        match item["status"].as_str() {
            // The owner or the app refused it: it never ran.
            Some("declined") => self.0.retain(|c| c.id != id),
            Some("completed") if item["exitCode"].is_null() || item["exitCode"] == 0 => self.ended(id, State::Done),
            // Without an exit code of its own the command was cut.
            Some("failed" | "completed") if kind == "mcptoolcall" || item["exitCode"].as_i64().is_some_and(|code| code >= 0) => self.ended(id, State::Failed),
            _ => {}
        }
    }

    fn pi(&mut self, raw: &Value) {
        let id = text(&raw["toolCallId"]);
        match raw["type"].as_str() {
            Some("tool_execution_start") => match raw["args"]["command"].as_str() {
                Some(command) => self.shell(id, command, false),
                None => {}
            },
            Some("tool_execution_end") => self.ended(id, if raw["isError"] == true { State::Failed } else { State::Done }),
            _ => {}
        }
    }

    fn opencode(&mut self, part: &Value) {
        let (id, state) = (text(&part["id"]), &part["state"]);
        if let Some(command) = state["input"]["command"].as_str() {
            self.shell(id, command, false);
        }
        self.settled(id, text(&state["status"]), text(&state["error"]));
    }

    fn muse(&mut self, raw: &Value) {
        let id = text(&raw["itemId"]);
        let parsed = raw["args"].as_str().and_then(|args| serde_json::from_str::<Value>(args).ok());
        let args = parsed.as_ref().unwrap_or(&raw["args"]);
        if raw["tool"] == "shell" {
            self.shell(id, args["cmd"].as_str().unwrap_or(text(&args["command"])), false);
        }
        self.settled(id, text(&raw["status"]), "");
    }

    fn acp(&mut self, update: &Value) {
        let (id, title) = (text(&update["toolCallId"]), text(&update["title"]));
        let command = update["rawInput"]["command"].as_str();
        if let Some(command) = command.or_else(|| (update["kind"] == "execute").then_some(title)) {
            self.shell(id, command, false);
        } else if update["sessionUpdate"] == "tool_call" && matches!(update["kind"].as_str(), None | Some("other")) {
            self.tool(id, title);
        }
        self.settled(id, text(&update["status"]), "");
    }

    fn zcode(&mut self, payload: &Value) {
        let id = text(&payload["toolCallId"]);
        match payload["kind"].as_str() {
            Some("tool_call" | "scheduled") => match payload["input"]["command"].as_str() {
                Some(command) => self.shell(id, command, false),
                None => {}
            },
            Some("result") => self.ended(id, if payload["result"]["success"] == false { State::Failed } else { State::Done }),
            Some("error") => self.ended(id, failure(&format!("{} {}", text(&payload["error"]["code"]), text(&payload["error"]["message"])))),
            _ => {}
        }
    }

    fn gemini_call(&mut self, v: &Value) {
        if let Some(command) = v["parameters"]["command"].as_str() {
            self.shell(text(&v["tool_id"]), command, v["parameters"]["is_background"] == true);
        }
    }

    fn settled(&mut self, id: &str, status: &str, error: &str) {
        match status {
            "completed" => self.ended(id, State::Done),
            "failed" | "error" => self.ended(id, failure(error)),
            _ => {}
        }
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

/// An error that only says the command was cut is no result: nobody saw how it ended.
fn failure(words: &str) -> State {
    let lower = words.to_lowercase();
    let cut = ["interrupted", "timed out", "timeout", "aborted", "cancelled", "canceled", "killed", "terminated"].iter().any(|w| lower.contains(w));
    if cut { State::Running } else { State::Failed }
}

fn calls_of(events: &[Value]) -> Vec<Call> {
    let mut calls = Calls::default();
    for event in events {
        match crate::context_use::journal_output(event) {
            Some(Value::String(lines)) => {
                for line in lines.lines().map(str::trim).filter(|l| l.starts_with('{')) {
                    if let Ok(v) = serde_json::from_str::<Value>(line) {
                        calls.line(&v);
                    }
                }
            }
            Some(v @ Value::Object(_)) => calls.line(v),
            _ => {}
        }
    }
    calls.0
}

/// The calls that may have reached outside this computer and are not recorded as done, oldest
/// first. One that ended in an error is kept only when it is surely of that kind (a push can
/// fail after the other side took it).
fn unconfirmed(calls: Vec<Call>) -> Vec<(String, State)> {
    let mut open: Vec<(String, State)> = Vec::new();
    for call in calls {
        // Done again later, or still open: said once, as it stands last.
        open.retain(|(text, _)| *text != call.text);
        let named = match call.state {
            State::Done => false,
            State::Running => call.reach != Reach::Local,
            State::Failed => call.reach == Reach::Outward,
        };
        if named {
            open.push((call.text, call.state));
        }
    }
    open
}

#[cfg(test)]
pub(crate) fn open_in(events: &[Value]) -> Vec<(String, bool)> {
    unconfirmed(calls_of(events)).into_iter().map(|(text, state)| (text, state == State::Failed)).collect()
}

/// Secrets as commands carry them, which the shared redaction does not know: in an address, as an
/// option, as `-u name:password`, in a header.
fn masked(text: &str) -> String {
    static SHAPES: std::sync::LazyLock<Option<Vec<regex::Regex>>> = std::sync::LazyLock::new(|| {
        const VALUE: &str = r#"(?:"[^"]*"|'[^']*'|[^\s;&'"]+)"#;
        const SECRET: &str = r"[\w-]*(?:token|key|secret|password|passwd|passphrase|authorization|cookie|otp)";
        [
            r#"(://)[^\s'"/]+@"#.to_owned(),
            format!(r"(?i)(--?{SECRET}\s+){VALUE}"),
            format!(r#"(?i)({SECRET}['"]?\s*=\s*){VALUE}"#),
            format!(r#"(?i)({SECRET}\s*:\s*)[^'"\r\n]+"#),
            r#"((?:^|\s)(?:-u|--user|--proxy-user|-U)[\s=]*)(?:"[^"]*:[^"]*"|'[^']*:[^']*'|[^\s'"]+:[^\s'"]+)"#.to_owned(),
            format!(r"(sshpass\s+-p\s*){VALUE}"),
        ].iter().map(|shape| regex::Regex::new(shape).ok()).collect()
    });
    let Some(shapes) = SHAPES.as_ref() else { return "[REDACTED]".to_owned() };
    shapes.iter().enumerate().fold(text.to_owned(), |text, (at, shape)| {
        shape.replace_all(&text, if at == 0 { "${1}[REDACTED]@" } else { "${1}[REDACTED]" }).into_owned()
    })
}

/// A command as it is named: its start is enough to know it by.
fn cut(text: &str) -> String {
    match text.char_indices().nth(COMMAND_CHARS) {
        Some((at, _)) => format!("{} [...]", &text[..at]),
        None => text.to_owned(),
    }
}

/// Secrets go before the text is cut: half of one is no longer recognised.
pub(crate) fn shown(redact: &dyn Fn(&str) -> String, text: &str) -> String {
    cut(&redact(&masked(text)))
}

impl Missions {
    /// What an agent reads before anything else when the last turn of `agent` did not finish and
    /// may have left an effect nobody knows. The same words for the same journal, so a start
    /// repeated after a crash is found as the same request. `None`: nothing of that kind.
    /// `taken_over`: it is another agent that reads it.
    pub(crate) fn unknown_effects(&self, agent: &Agent, taken_over: bool) -> MissionsResult<Option<String>> {
        // Back to the last turn that finished: one that was cut before it had checked leaves the
        // question open for the next, also when that one took the work over from another agent.
        let (mut runs, mut of, mut seen) = (Vec::new(), Some(agent.clone()), std::collections::HashSet::new());
        while let Some(agent) = of.take().filter(|a| seen.insert(a.agent_id.clone())) {
            let Some(last) = agent.run_id.as_deref().filter(|run| !run.is_empty()) else { break };
            let turns = self.store.agent_turns(&agent.workspace_id, &agent.agent_id)?;
            let until = turns.iter().position(|t| t.run_id == last);
            if until.is_some_and(|at| turns[at].end == Some(TurnEnd::Finished)) {
                break;
            }
            runs.push(last.to_owned());
            let before = &turns[..until.unwrap_or(0)];
            let cut = before.iter().rev().take_while(|t| t.end != Some(TurnEnd::Finished));
            runs.extend(cut.map(|t| t.run_id.clone()));
            if taken_over && !before.iter().any(|t| t.end == Some(TurnEnd::Finished)) {
                of = match self.taken_from(&agent.workspace_id, &agent.agent_id)? {
                    Some(id) => self.store.agent(&id)?,
                    None => None,
                };
            }
        }
        let (mut calls, mut unread) = (Vec::new(), false);
        for run in runs.into_iter().rev() {
            let mut next = Some(run);
            for _ in 0..=HANDOFFS_MAX {
                let Some(run) = next.take() else { break };
                let Some(events) = self.ports.run_events(&run) else {
                    unread = true;
                    break;
                };
                next = events.iter().rev().filter(|e| e["kind"] == "run.recovery.decision").find_map(|e| e["payload"]["handoffRunId"].as_str()).map(str::to_owned);
                calls.extend(calls_of(&events));
            }
        }
        let open: Vec<(String, bool)> = unconfirmed(calls).into_iter().map(|(text, state)| (shown(&|text| self.ports.redact(text), &text), state == State::Failed)).collect();
        let more = open.len().saturating_sub(NAMED_MAX);
        Ok(crate::text::unknown_effects(&open[more..], more, unread, taken_over))
    }
}
