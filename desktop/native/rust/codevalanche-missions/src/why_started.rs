//! F04: what the owner reads, when they ask, about why an agent works and
//! what a stop did. Everything here was written down when it happened; what
//! nobody recorded is left out, never guessed.

use serde_json::{json, Value};

use crate::engine::{Again, Missions};
use crate::model::{Agent, AgentState, STOPPED_WITH_COORDINATOR};
use crate::turns::TurnEnd;
use crate::MissionsResult;

/// On the turn: why the engine started it (`first`, `message`, `cut_off`, `limit_back`, `pause_ended`).
pub(crate) const WHY_FACT: &str = "startWhy";
/// On the turn: when the first request to stop it had gone unanswered too long.
pub(crate) const STOP_UNCONFIRMED_FACT: &str = "stopUnconfirmedAtMs";

impl Missions {
    /// Written with the start itself. `message`: the turn took words left for the agent.
    pub(crate) fn note_why_started(&self, agent: &Agent, run_id: &str, again: Again, message: bool) -> MissionsResult<()> {
        let why = match again {
            Again::CutOff => "cut_off",
            Again::Limit => "limit_back",
            Again::Pause => "pause_ended",
            Again::First if agent.run_id.is_some() || message => "message",
            Again::First => "first",
        };
        // A start written down again after an interruption keeps its first reason.
        if self.store.turn_of_run(run_id)?.is_some_and(|turn| turn.facts.get(WHY_FACT).is_none()) {
            self.store.add_turn_fact(run_id, WHY_FACT, json!(why))?;
        }
        Ok(())
    }

    /// Adds to the overview's tasks `started` ({why, atMs}), `lastRunId` and
    /// `stopUnconfirmed`, and to the overview `coordinatorStop`: what the
    /// owner's stop of the Coordinator's answer did to the agents.
    pub fn explain_starts_and_stops(&self, workspace_id: &str, view: &mut Value) -> MissionsResult<()> {
        self.show_takeovers(workspace_id, view)?;
        let project = self.project_of(workspace_id)?;
        let agents = self.store.agents(workspace_id)?;
        let owners = self.store.owner_messages(workspace_id)?;
        for task in view["tasks"].as_array_mut().into_iter().flatten() {
            let Some(agent) = task["assignmentId"].as_str().and_then(|id| agents.iter().find(|a| a.agent_id == id)) else { continue };
            // F03: which rows of its chat hold the owner's words left on its task, not the Coordinator's.
            let words: Vec<Value> = owners.iter().filter(|(to, ..)| *to == agent.agent_id)
                .map(|(_, id, run, mixed)| json!({"row": format!("{}{id}", crate::engine::MISSIONS_QUEUED), "run": run, "mixed": mixed})).collect();
            if !words.is_empty() {
                task["ownerWords"] = json!(words);
            }
            // F02: what its own copy was made from; nothing when it works in the shared folder.
            let base = &project.settings.agent_merges.get(&agent.agent_id).map(|m| m["base"].clone()).unwrap_or_default();
            if agent.worktree_path.is_some() && base["sha"].is_string() {
                task["copyBase"] = json!({"branch": base["branch"], "commit": base["sha"]});
            }
            // F10: a separate check was asked for and nobody could make it.
            if agent.run_id.is_some() && self.store.watch_value(workspace_id, &format!("{}{}", crate::cross::NO_VERIFIER, agent.agent_id))? == agent.run_id {
                task["noVerifier"] = json!(true);
            }
            let Some(turn) = agent.run_id.as_deref().map(|run| self.store.turn_of_run(run)).transpose()?.flatten() else { continue };
            crate::cut_off::explain_failure(task, agent, &turn);
            if agent.stopping() && turn.facts.get(STOP_UNCONFIRMED_FACT).is_some() {
                task["stopUnconfirmed"] = json!(true);
            }
            // F01-10: the attempt its state speaks of, for opening its chat there. A start refused after that
            // attempt left nothing in the chat: the failure is not the attempt's, so none is named.
            let refused = agent.state == AgentState::Failed && !matches!(turn.end, Some(TurnEnd::Failed | TurnEnd::Interrupted) if turn.error == agent.last_answer);
            if turn.end.is_some() && !agent.shown_state().is_running() && !refused {
                task["lastRunId"] = json!(turn.run_id);
            }
            if let Some(why) = crate::usage_scope::why_of(&turn) {
                let owner = why == "message" && owners.iter().any(|(_, _, run, mixed)| !mixed && run.as_deref() == agent.run_id.as_deref());
                task["started"] = json!({"why": if owner { "owner".to_owned() } else { why }, "atMs": turn.started_at_ms});
            }
        }
        let stopped = self.store.watch_value(workspace_id, "team-stop")?;
        if stopped.is_some() && stopped == project.coordinator_run_id {
            let with = agents.iter().filter(|a| a.waiting_reason.as_deref() == Some(STOPPED_WITH_COORDINATOR)).count();
            let working = agents.iter().filter(|a| matches!(a.state, AgentState::Starting | AgentState::Working)).count();
            view["coordinatorStop"] = json!({"stopped": with, "working": working});
        }
        Ok(())
    }
}
