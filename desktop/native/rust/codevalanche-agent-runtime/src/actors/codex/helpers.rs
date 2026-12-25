//! The conversation's own agents at a Stop. Codex interrupts one thread (0.179.0): the agents the
//! stopped turn had started worked on to their end and wrote files under a chat that said "stopped".
use super::{commands::TurnCommands, Session};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

/// Codex ends an interrupted agent in a few milliseconds. One that has not ended by now is ended
/// with the conversation's CLI; the next message resumes the thread in a fresh one.
const END_WAIT: Duration = Duration::from_millis(3_000);

struct Working {
    turn: String,
    commands: TurnCommands,
    interrupted: Option<Instant>,
}

/// Every agent of the conversation that is working, whoever started it and in whichever turn.
#[derive(Default)]
pub(super) struct Helpers {
    working: BTreeMap<String, Working>,
    stopped: bool,
}

impl Helpers {
    /// `root` is the conversation's own thread; every other thread of its CLI is an agent of it.
    /// One that starts after the Stop (its start was under way) is interrupted at once.
    pub(super) fn observe(&mut self, session: &mut Session, event: &Value, root: &str) {
        let (method, params) = (event["method"].as_str().unwrap_or(""), &event["params"]);
        let Some(thread) = params["threadId"].as_str().filter(|id| !root.is_empty() && !id.is_empty() && *id != root) else {
            return;
        };
        match method {
            "turn/started" => {
                let Some(turn) = params["turn"]["id"].as_str().filter(|id| !id.is_empty()) else { return };
                self.working.insert(thread.into(), Working { turn: turn.into(), commands: TurnCommands::default(), interrupted: None });
            }
            "turn/completed" | "turn/failed" => {
                if self.working.get(thread).is_some_and(|w| params["turn"]["id"] == w.turn.as_str()) {
                    self.working.remove(thread);
                }
            }
            "thread/closed" => {
                self.working.remove(thread);
            }
            _ => {
                if let Some(working) = self.working.get_mut(thread) {
                    working.commands.observe(method, params, thread);
                }
            }
        }
        if self.stopped {
            self.interrupt(session);
        }
    }

    pub(super) fn stop(&mut self, session: &mut Session) {
        self.stopped = true;
        self.interrupt(session);
    }

    /// The conversation goes on: what its agents do from here on is wanted.
    pub(super) fn turn_starts(&mut self) {
        self.stopped = false;
    }

    fn interrupt(&mut self, session: &mut Session) {
        for (thread, working) in &mut self.working {
            if working.interrupted.is_none() {
                working.interrupted = Some(Instant::now());
                let _ = session.send_request("turn/interrupt", json!({"threadId": thread, "turnId": working.turn}));
            }
            // Also a command that began just as the interrupt was written.
            working.commands.end(session, thread);
        }
    }

    /// A stopped agent has not said that it ended.
    pub(super) fn is_open(&self) -> bool {
        self.stopped && !self.working.is_empty()
    }

    pub(super) fn is_ignored(&self) -> bool {
        self.stopped && self.working.values().any(|w| w.interrupted.is_some_and(|at| at.elapsed() >= END_WAIT))
    }

    /// Reads on until every stopped agent has ended, so that the chat says "stopped" only then.
    /// False: one did not. What it reads goes to `early`, for the ordinary end of the run.
    pub(super) fn read_to_the_end(&mut self, session: &mut Session, root: &str, early: &mut Vec<Value>, given_up: impl Fn() -> bool) -> bool {
        for event in early.iter() {
            self.observe(session, event, root);
        }
        while self.is_open() && !given_up() {
            if self.is_ignored() {
                return false;
            }
            match session.next_event(Some(Duration::from_millis(10))) {
                Ok(event) => {
                    self.observe(session, &event, root);
                    early.push(event);
                }
                Err(error) if error.code == "timeout" => {}
                // Its CLI is gone, and they with it.
                Err(_) => return true,
            }
        }
        true
    }
}
