//! A command that holds the turn for long is named to the person, once, and
//! once more when it lets the turn go. It is described, never ended: the choice
//! is the person's.
use super::*;
use serde::Serialize;

/// Inside the 120 s after which Claude Code itself moves on from a command.
const NOTICE_AFTER_MS: u64 = 75_000;

#[derive(Default)]
pub(super) struct Notice {
    /// The command being timed, and since when.
    watched: Option<(String, u64)>,
    told: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum BackgroundWorkState {
    ForegroundCommand,
    ForegroundCommandEnded,
}
#[derive(Serialize)]
struct BackgroundWorkTask {
    id: String,
    description: Option<String>,
}
/// The line the Studio reads; its type there is generated from this one.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct BackgroundWorkLine {
    format: &'static str,
    source: &'static str,
    state: BackgroundWorkState,
    task_count: usize,
    tasks: Vec<BackgroundWorkTask>,
}

impl Collector {
    /// Called on every round of the turn: the command itself says nothing meanwhile.
    pub(super) fn poll_foreground_command(&mut self) {
        // What a finished turn left is no longer what holds it.
        if self.terminal {
            return;
        }
        let holding = self.foreground_watch["taskId"].as_str().map(str::to_owned);
        if let Some(ended) = self.foreground_notice.told.take_if(|told| Some(&*told) != holding.as_ref()) {
            self.background_work(BackgroundWorkState::ForegroundCommandEnded, 0, BackgroundWorkTask { id: ended, description: None });
        }
        let Some(id) = holding else {
            self.foreground_notice.watched = None;
            return;
        };
        let now = (self.clock)();
        let since = match &self.foreground_notice.watched {
            Some((watched, since)) if *watched == id => *since,
            _ => {
                self.foreground_notice.watched = Some((id, now));
                return;
            }
        };
        if self.foreground_notice.told.is_none() && now.saturating_sub(since) >= NOTICE_AFTER_MS {
            let description = self.foreground_watch["description"].as_str().map(redaction::provider);
            self.background_work(BackgroundWorkState::ForegroundCommand, 1, BackgroundWorkTask { id: id.clone(), description });
            self.foreground_notice.told = Some(id);
        }
    }
    fn background_work(&mut self, state: BackgroundWorkState, task_count: usize, task: BackgroundWorkTask) {
        let mut line = json!(BackgroundWorkLine {
            format: "codevalanche.harness_background_work.v1",
            source: "claude_cli",
            state,
            task_count,
            tasks: vec![task],
        });
        if !self.private_known.is_empty() {
            line["tasks"] = codevalanche_agent_process::redaction::api_structure(&line["tasks"], &self.private_known);
        }
        self.stdout(line);
    }
}
