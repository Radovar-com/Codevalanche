//! What the owner reads about a turn the app's closing cut: that it was cut,
//! and why it was not started again by itself (K9.3: once, and only a short
//! turn). Written down when it is seen; a turn whose journal is gone, or one
//! from before this was written, is never said to be the app's closing.

use serde_json::{json, Value};

use crate::engine::Missions;
use crate::model::{Agent, AgentState};
use crate::turns::TurnRecord;
use crate::MissionsResult;

/// On the turn: the app closed while it ran.
const APP_CLOSED_FACT: &str = "appClosed";
/// On the turn: why it was not started again (`code`), with the error the agent ended with.
const NOT_AGAIN_FACT: &str = "notAgain";
/// The longest chain of restarts read back; a turn restarts once, pauses can add to it.
const CHAIN_MAX: usize = 16;

/// Where an agent stands after the app closed on its turn, for the summary of what changed.
#[derive(Clone, Copy)]
pub(crate) enum AfterClosing { StartedAgain, NotStartedAgain, StepUnconfirmed }

impl AfterClosing {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AfterClosing::StartedAgain => "started_again",
            AfterClosing::NotStartedAgain => "not_started_again",
            AfterClosing::StepUnconfirmed => "step_unconfirmed",
        }
    }
}

fn app_closed(turn: &TurnRecord) -> bool {
    turn.facts.get(APP_CLOSED_FACT).is_some()
}

/// The code, while the agent's failure is still that turn's: a later start that was refused is another one.
fn not_again<'a>(agent: &Agent, turn: &'a TurnRecord) -> Option<&'a str> {
    let fact = &turn.facts[NOT_AGAIN_FACT][0];
    (agent.state == AgentState::Failed && agent.last_answer.as_deref() == fact["error"].as_str()).then(|| fact["code"].as_str()).flatten()
}

impl Missions {
    pub(crate) fn note_app_closed(&self, run_id: &str) -> MissionsResult<()> {
        if self.store.turn_of_run(run_id)?.is_some_and(|turn| !app_closed(&turn)) {
            self.store.add_turn_fact(run_id, APP_CLOSED_FACT, json!(true))?;
        }
        Ok(())
    }

    /// The turn `run_id` ends its agent as failed. Nothing is written when the app did not close on it.
    pub(crate) fn note_not_again(&self, run_id: &str, error: &str, long: bool) -> MissionsResult<()> {
        let Some(turn) = self.store.turn_of_run(run_id)?.filter(app_closed) else { return Ok(()) };
        if turn.facts.get(NOT_AGAIN_FACT).is_some() {
            return Ok(());
        }
        let code = if self.closed_before(&turn)? { "app_closed_twice" } else if long { "app_closed_long_turn" } else { "app_closed" };
        self.store.add_turn_fact(run_id, NOT_AGAIN_FACT, json!({"code": code, "error": error}))
    }

    /// Whether the app also closed on a turn this one is the restart of.
    fn closed_before(&self, turn: &TurnRecord) -> MissionsResult<bool> {
        let mut earlier = turn.retry_of_run_id.clone();
        for _ in 0..CHAIN_MAX {
            let Some(before) = earlier.as_deref().map(|run| self.store.turn_of_run(run)).transpose()?.flatten() else { break };
            if app_closed(&before) {
                return Ok(true);
            }
            earlier = before.retry_of_run_id;
        }
        Ok(false)
    }

    pub(crate) fn after_closing(&self, agent: &Agent, turn: &TurnRecord) -> MissionsResult<Option<AfterClosing>> {
        Ok(match agent.state {
            AgentState::Failed => not_again(agent, turn).map(|_| AfterClosing::NotStartedAgain),
            AgentState::Waiting if agent.waiting_reason.as_deref() == Some(crate::engine::EXTERNAL_ACTION) && app_closed(turn) => Some(AfterClosing::StepUnconfirmed),
            AgentState::Working if crate::usage_scope::why_of(turn).as_deref() == Some("cut_off") => match turn.retry_of_run_id.as_deref() {
                Some(before) => self.store.turn_of_run(before)?.filter(app_closed).map(|_| AfterClosing::StartedAgain),
                None => None,
            },
            _ => None,
        })
    }
}

/// Adds to a failed task's `nativeError` why it was not started again, when that is known.
pub(crate) fn explain_failure(task: &mut Value, agent: &Agent, turn: &TurnRecord) {
    if let (Some(code), true) = (not_again(agent, turn), task["nativeError"].is_object()) {
        task["nativeError"]["code"] = json!(code);
        task["nativeError"]["atMs"] = json!(turn.ended_at_ms);
        // Looked at now: its own copy, not what is in it.
        task["nativeError"]["copyThere"] = json!(agent.worktree_path.as_deref().is_some_and(|path| std::path::Path::new(path).is_dir()));
    }
}
