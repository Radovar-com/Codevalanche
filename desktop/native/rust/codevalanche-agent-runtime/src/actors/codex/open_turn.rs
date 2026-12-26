//! N10: a Stop of Codex is confirmed by the turn's end, not by the interrupt written.
use serde_json::Value;
use std::time::{Duration, Instant};

/// As long as Claude has: `claude_live_controls::INTERRUPT_IGNORED`.
const INTERRUPT_IGNORED: Duration = Duration::from_secs(30);

/// How one turn ended for the session that ran it.
pub(super) struct TurnEnd {
    pub(super) result: Result<(), String>,
    pub(super) thread: String,
    pub(super) retain: bool,
    /// S4: the turn was stopped, its processes ended and the CLI kept.
    pub(super) stopped_clean: bool,
    pub(super) open_turn: OpenTurn,
    pub(super) answer: Value,
    pub(super) plugin: Option<crate::runtime::plugin_launch::PluginRun>,
}

/// The turn that was interrupted and has not said that it ended.
pub(super) struct OpenTurn {
    turn: Option<String>,
    stopped_at: Instant,
}

impl OpenTurn {
    pub(super) fn new(stopped: bool, turn: &str) -> Self {
        Self { turn: (stopped && !turn.is_empty()).then(|| turn.to_owned()), stopped_at: Instant::now() }
    }
    pub(super) fn observe(&mut self, event: Option<&Value>) {
        if event.is_some_and(|e| e["method"] == "turn/completed" && e["params"]["turn"]["id"].as_str() == self.turn.as_deref()) {
            self.turn = None;
        }
    }
    /// A CLI that exited works on nothing any more.
    pub(super) fn is_open(&mut self, exited: bool) -> bool {
        if exited {
            self.turn = None;
        }
        self.turn.is_some()
    }
    /// It does not come back to the interrupt: closed, as Claude's is.
    pub(super) fn is_ignored(&self) -> bool {
        self.turn.is_some() && self.stopped_at.elapsed() >= INTERRUPT_IGNORED
    }
}
