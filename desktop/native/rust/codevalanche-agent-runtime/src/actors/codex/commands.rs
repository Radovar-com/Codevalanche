//! The commands a stopped turn was still on. Codex's interrupt ends the turn and leaves them
//! running (0.179.0): the owner read "stopped" while a command went on writing files.
use super::{helpers::Helpers, Session};
use serde_json::{json, Value};
use std::collections::{BTreeMap, VecDeque};
use std::time::{Duration, Instant};

/// Codex 0.179.0 says within milliseconds that a command it ended is over.
const ENDED_WAIT: Duration = Duration::from_secs(1);

/// By process id: which answer of the model started it or waited for it last, and whether it waited.
#[derive(Default)]
pub(super) struct TurnCommands {
    running: BTreeMap<String, (u64, bool)>,
    answer: u64,
}

impl TurnCommands {
    pub(super) fn observe(&mut self, method: &str, params: &Value, thread: &str) {
        if params["threadId"] != thread {
            return;
        }
        let item = &params["item"];
        let process = item["processId"].as_str().filter(|_| item["type"] == "commandExecution");
        match method {
            // Codex says this once the model has back what its last answer asked for.
            "thread/tokenUsage/updated" => self.answer += 1,
            // The model waited for this command: it is on it, whatever it says between two waits
            // ("still building"), until it starts something else.
            "item/commandExecution/terminalInteraction" => {
                if let Some(process) = params["processId"].as_str() {
                    self.running.insert(process.to_owned(), (self.answer, true));
                }
            }
            "item/started" if !matches!(item["type"].as_str(), Some("userMessage" | "reasoning")) => {
                // The agent went on to something else: what earlier answers started was left in
                // the background on purpose (a server), and a Stop keeps it.
                let answer = self.answer;
                let speaks = item["type"] == "agentMessage";
                self.running.retain(|_, (started, waited)| *started == answer || (speaks && *waited));
                if let Some(process) = process {
                    self.running.insert(process.to_owned(), (answer, false));
                }
            }
            "item/completed" => {
                if let Some(process) = process {
                    self.running.remove(process);
                }
            }
            _ => {}
        }
    }

    /// Ends what the stopped turn was on. A Codex without this request refuses it, and its command
    /// goes on as before, held by the agent's Job.
    pub(super) fn end(&mut self, session: &mut Session, thread: &str) -> Ending {
        let open = std::mem::take(&mut self.running).into_keys().filter_map(|process| {
            let sent = session.send_request("thread/backgroundTerminals/terminate", json!({"threadId": thread, "processId": process}));
            sent.ok().map(|request| (process, request))
        });
        Ending { open: open.collect(), until: Instant::now() + ENDED_WAIT }
    }
}

/// What is left to write of a turn that is over: what Codex has said and, after a Stop, what it says of the
/// commands the turn was on, which are ended once the rest was read.
pub(super) struct Said {
    events: VecDeque<Value>,
    stopped: bool,
    ending: Option<Ending>,
}

impl Said {
    pub(super) fn new(events: impl Iterator<Item = Value>, stopped: bool) -> Self {
        Self { events: events.collect(), stopped, ending: None }
    }

    pub(super) fn next(&mut self, session: &mut Session, commands: &mut TurnCommands, helpers: &mut Helpers, thread: &str) -> Option<Value> {
        if let Some(event) = self.events.pop_front() {
            return Some(event);
        }
        if !self.stopped {
            return None;
        }
        let event = self.ending.get_or_insert_with(|| commands.end(session, thread)).next(session)?;
        helpers.observe(session, &event, thread);
        Some(event)
    }
}

/// The commands a Stop is ending, by process id, with the request that ends each. Their own last word
/// belongs to the stopped turn: without it the conversation says that they may still be running.
pub(super) struct Ending {
    open: BTreeMap<String, u64>,
    until: Instant,
}

impl Ending {
    /// What Codex says meanwhile; `None` once every command is over, was refused, or has had its time.
    fn next(&mut self, session: &mut Session) -> Option<Value> {
        while !self.open.is_empty() && Instant::now() < self.until {
            match session.poll_parked(Duration::from_millis(25)) {
                Ok(Some(mut event)) => {
                    self.close(&mut event);
                    return Some(event);
                }
                Ok(None) => {}
                Err(error) if error.code == "timeout" => {}
                Err(_) => return None,
            }
            self.open.retain(|_, request| session.take_response(*request).is_none_or(|answer| answer.is_ok_and(|a| a["terminated"] == true)));
        }
        None
    }

    /// Codex calls a command it was told to end failed. It was stopped.
    fn close(&mut self, event: &mut Value) {
        if event["method"] != "item/completed" || event["params"]["item"]["type"] != "commandExecution" {
            return;
        }
        let item = &mut event["params"]["item"];
        if item["processId"].as_str().is_some_and(|process| self.open.remove(process).is_some()) {
            item["status"] = json!("stopped");
            if item["exitCode"].is_null() {
                item["exitCode"] = json!(-1);
            }
        }
    }
}

/// A command that began just as the interrupt was written, seen while its turn is still open.
pub(super) fn end_late(session: &mut Session, event: &Value, thread: &str) {
    let mut late = TurnCommands::default();
    late.observe(event["method"].as_str().unwrap_or(""), &event["params"], thread);
    late.end(session, thread);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stop_ends_what_the_turn_was_on_and_keeps_what_it_left_in_the_background() {
        let mut commands = TurnCommands::default();
        let mut see = |method: &str, thread: &str, item: Value| {
            commands.observe(method, &json!({"threadId": thread, "item": item}), "t");
            commands.running.keys().cloned().collect::<Vec<_>>()
        };
        let command = |id: &str| json!({"type":"commandExecution","processId":id});
        see("item/started", "t", command("server"));
        assert_eq!(see("item/started", "t", command("beside")), ["beside", "server"], "two of one answer");
        see("item/completed", "t", command("beside"));
        // The model polls a long command, or thinks: it is still on it.
        see("thread/tokenUsage/updated", "t", Value::Null);
        assert_eq!(see("item/started", "t", json!({"type":"reasoning"})), ["server"]);
        assert_eq!(see("item/started", "t", command("build")), ["build"], "the server was left behind");
        assert_eq!(see("item/started", "another", command("theirs")), ["build"]);
        see("thread/tokenUsage/updated", "t", Value::Null);
        assert!(see("item/started", "t", json!({"type":"agentMessage"})).is_empty());
    }

    /// Real Codex 0.179.0: the model says "still building" and waits again for the same command.
    #[test]
    fn a_command_the_model_keeps_waiting_for_is_still_the_turns_whatever_it_says_meanwhile() {
        let mut commands = TurnCommands::default();
        let mut see = |method: &str, params: Value| {
            commands.observe(method, &params, "t");
            commands.running.keys().cloned().collect::<Vec<_>>()
        };
        let item = |item: Value| json!({"threadId": "t", "item": item});
        let says = || item(json!({"type":"agentMessage"}));
        let waited = || json!({"threadId":"t","processId":"build","stdin":""});
        see("item/started", item(json!({"type":"commandExecution","processId":"build"})));
        for _ in 0..2 {
            see("thread/tokenUsage/updated", json!({"threadId":"t"}));
            see("item/started", says());
            see("item/commandExecution/terminalInteraction", waited());
        }
        see("thread/tokenUsage/updated", json!({"threadId":"t"}));
        assert_eq!(see("item/started", says()), ["build"], "it went on writing after the Stop");
        assert!(see("item/started", item(json!({"type":"fileChange"}))).is_empty(), "it went on to something else");
    }
}
