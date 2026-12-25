//! 22 Dec 2026: a finished agent the Coordinator never checked. The app says
//! so once, ten minutes after its turn (`remind_unverified`); a Coordinator
//! that let it pass left the agent "being checked" for weeks. The owner's next
//! message brings it up again, inside the turn that message starts: no wake of
//! its own, no row in the chat, no card, at most once a day per agent. A turn
//! that takes no message leaves the note (quiet) for the next wake.

use crate::engine::Missions;
use crate::error::MissionsResult;
use crate::model::{Agent, AgentState, EventKind, Project, COORDINATOR};
use crate::text;
use crate::turns::{TurnEnd, TurnRecord};

/// Younger work is still the Coordinator's current business.
const AGAIN_AFTER_TURN_MS: i64 = 60 * 60_000;
const AGAIN_EVERY_MS: i64 = 24 * 60 * 60_000;
/// Agents one note names; the rest come with a later one.
const NAMED_MAX: usize = 10;
const TOLD_PREFIX: &str = "unchecked-told:";

impl Missions {
    /// The finished turn of an idle agent that still waits for its check. A
    /// verifier is never checked itself (n10 D2).
    pub(crate) fn unverified_turn(&self, project: &Project, agent: &Agent) -> MissionsResult<Option<TurnRecord>> {
        if agent.state != AgentState::Idle || crate::cross::verifier_of(project, &agent.agent_id).is_some() {
            return Ok(None);
        }
        let turns = self.store.agent_turns(&project.workspace_id, &agent.agent_id)?;
        let Some(last) = turns.into_iter().last().filter(|t| t.end == Some(TurnEnd::Finished)) else { return Ok(None) };
        let checks = self.store.agent_checks(&project.workspace_id, &agent.agent_id)?;
        let verification = crate::dimensions::verification_of(&checks, agent.requirement_rev);
        let checked = !matches!(verification.as_str(), "unverified" | "stale")
            || checks.last().is_some_and(|c| c.turn_no == Some(last.turn_no) && c.outcome != "passed");
        Ok((!checked).then_some(last))
    }

    /// The owner wrote to the Coordinator: the agents it left unchecked go into that turn.
    pub(crate) fn recall_unverified(&self, project: &Project) -> MissionsResult<()> {
        let ws = project.workspace_id.as_str();
        let now = self.ports.now_ms();
        let mut due = vec![];
        for agent in self.store.agents(ws)? {
            let Some(turn) = self.unverified_turn(project, &agent)? else { continue };
            if now - turn.ended_at_ms.unwrap_or(now) < AGAIN_AFTER_TURN_MS {
                continue;
            }
            let told = self.store.watch_value(ws, &format!("{TOLD_PREFIX}{}", agent.agent_id))?.and_then(|at| at.parse::<i64>().ok());
            if told.is_none_or(|at| now - at >= AGAIN_EVERY_MS) {
                due.push(agent);
            }
            if due.len() == NAMED_MAX {
                break;
            }
        }
        let Some(first) = due.first() else { return Ok(()) };
        let named: Vec<String> = due.iter().map(|a| format!("\"{}\" (id {})", text::row_title(&a.title), a.agent_id)).collect();
        let note = format!(
            "Finished earlier and not checked when the owner wrote: {}. Answer the owner first; then read and check each one \
             (missions_verify_agent), or close it if its work is no longer needed.",
            named.join(", ")
        );
        self.store.push_event(ws, &format!("{}{}", crate::verify::CHECK_KIND_PREFIX, first.agent_id), &note, EventKind::PeerNote)?;
        for agent in &due {
            self.store.set_watch_value(ws, &format!("{TOLD_PREFIX}{}", agent.agent_id), &now.to_string())?;
        }
        Ok(())
    }
}

/// Goes into a turn that already runs, though it never starts one.
pub(crate) fn is_recall(item: &crate::model::InboxItem) -> bool {
    item.recipient == COORDINATOR && item.event == Some(EventKind::PeerNote) && item.kind.starts_with(crate::verify::CHECK_KIND_PREFIX)
}
