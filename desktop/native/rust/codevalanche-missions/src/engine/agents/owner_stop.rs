//! Keep the owner's stop across direct turns, coordinator requests and agent closure.
use super::*;

impl Missions {
    /// SOL-24n 0036: the owner stopped this agent (Stop in its chat, or on its card) and has not
    /// put it to work since. F04, 23 Dec 2026: only what they do on this agent ends it, never
    /// their next message to the coordinator, which may be about something else.
    pub(crate) fn owner_stop_unanswered(&self, project: &Project, agent: &Agent) -> MissionsResult<bool> {
        Ok(self.owner_stopped_at(project, agent)?.is_some())
    }

    /// F04: whether a turn nobody asked for now (an agent's timer or monitor, another
    /// agent's message, a limit that reset) has to wait in this conversation: the owner
    /// paused the project or stopped this agent. What cannot be read counts as held.
    pub fn holds_automatic_turn(&self, workspace_id: &str, conversation_id: &str) -> bool {
        self.automatic_turn_hold(workspace_id, conversation_id).unwrap_or(true)
    }

    /// As [`Self::holds_automatic_turn`]; an error is "cannot be read now", not the owner's hold.
    pub fn automatic_turn_hold(&self, workspace_id: &str, conversation_id: &str) -> MissionsResult<bool> {
        let Some(project) = self.store.project(workspace_id)? else { return Ok(false) };
        if self.paused(workspace_id)? {
            return Ok(true);
        }
        match self.store.agent_by_conversation(workspace_id, conversation_id)? {
            // A late background result cannot reopen the owner's settled decision.
            Some(agent) if agent.state == AgentState::Done
                && agent.waiting_reason.as_deref() == Some(crate::model::ACCEPTED_BY_OWNER)
                && crate::views::corrections_ended(&project, &agent) => Ok(true),
            Some(agent) => Ok(self.owner_stop_unanswered(&project, &agent)? || self.taken_over(workspace_id, &agent)?),
            None => Ok(false),
        }
    }

    /// The time kept for an agent with no turn to keep it on: stopped before its
    /// first turn, or closed after a stop its state no longer shows.
    pub(super) fn kept_owner_stop(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Option<i64>> {
        Ok(self.store.watch_value(workspace_id, &format!("{OWNER_STOPPED_AT_FACT}:{agent_id}"))?.and_then(|at| at.parse().ok()))
    }

    pub(crate) fn owner_stopped_at(&self, project: &Project, agent: &Agent) -> MissionsResult<Option<i64>> {
        let turn = match agent.run_id.as_deref() {
            Some(run) => self.store.turn_of_run(run)?,
            None => None,
        };
        Ok(if agent.state == AgentState::Idle && agent.waiting_reason.as_deref() == Some(crate::model::STOPPED_IN_TURN) {
            Some(turn.as_ref().and_then(|t| t.ended_at_ms).unwrap_or(agent.updated_at_ms))
        } else if (agent.state == AgentState::Cancelled && agent.run_id.is_none())
            || (agent.state == AgentState::Done && agent.waiting_reason.as_deref() == Some(crate::model::CLOSED_BY_COORDINATOR))
        {
            self.kept_owner_stop(&project.workspace_id, &agent.agent_id)?
        } else if let Some(at) = turn.as_ref().filter(|_| matches!(agent.state, AgentState::Cancelled | AgentState::Idle))
            // Idle: it had ended by itself right before the Stop.
            .and_then(|t| t.facts.get(OWNER_STOPPED_AT_FACT)?.as_array()?.iter().filter_map(serde_json::Value::as_i64).max())
        {
            Some(at)
        } else if agent.state == AgentState::Idle && agent.waiting_reason.is_none() {
            // 1.1.76.2 (D20 "stopped", 27 Nov 2026): the stopped turn was one the owner started by
            // writing in the agent's chat. The engine does not follow such a turn (the agent stays
            // Idle on it), so its end never marked the agent `stopped_in_turn`, and four seconds
            // after the owner's Stop the coordinator's "Proceed with the next step" started the agent
            // again. The ledger, or the runtime when the ledger has not caught up, says it was stopped.
            self.direct_turn_stopped_at(agent)?
        } else {
            None
        })
    }

    /// A Stop in the agent's chat that no pass has seen yet: the run the agent
    /// still shows was cancelled, and not by the engine (its restarts and
    /// stops say so on the agent).
    pub(super) fn unseen_stop_at(&self, agent: &Agent) -> MissionsResult<Option<i64>> {
        if agent.waiting_reason.as_deref() == Some(crate::model::BEHIND_OWNER_TURN) {
            return self.direct_turn_stopped_at(agent);
        }
        if !matches!(agent.state, AgentState::Starting | AgentState::Working | AgentState::Waiting)
            || matches!(agent.waiting_reason.as_deref(), Some(RESTARTING | EXTERNAL_ACTION | STOPPING | "watchdog"))
        {
            return Ok(None);
        }
        let cancelled = agent.run_id.as_deref().and_then(|run| self.ports.observe(run)).is_some_and(|seen| seen.phase == Phase::Cancelled);
        Ok(cancelled.then(|| self.ports.now_ms()))
    }

    /// The agent's current run, when it is a turn the engine did not start and the agent's own CLI
    /// did not start either: the owner (or a peer) wrote in the agent's chat (`direct_turn`).
    pub(in crate::engine) fn direct_turn_of(&self, agent: &Agent) -> MissionsResult<Option<crate::turns::TurnRecord>> {
        let Some(run) = agent.run_id.as_deref() else { return Ok(None) };
        Ok(self.store.turn_of_run(run)?.filter(|turn| !turn.origin.engine_owned() && turn.origin != crate::turns::TurnOrigin::Harness))
    }

    /// Whether such a turn is running now.
    pub(crate) fn direct_turn_running(&self, agent: &Agent) -> MissionsResult<bool> {
        Ok(self.direct_turn_of(agent)?.is_some_and(|turn| turn.ended_at_ms.is_none() && self.run_is_active(&turn.run_id)))
    }

    /// When such a turn was stopped (Stop in the agent's chat: nobody else stops a turn the engine
    /// does not follow without marking the agent). The ledger's end when it has one; otherwise the
    /// runtime's word, as of now: the ledger writes the end on a later poll.
    pub(crate) fn direct_turn_stopped_at(&self, agent: &Agent) -> MissionsResult<Option<i64>> {
        let Some(turn) = self.direct_turn_of(agent)? else { return Ok(None) };
        Ok(match turn.end {
            Some(crate::turns::TurnEnd::Stopped) => Some(turn.ended_at_ms.unwrap_or(agent.updated_at_ms)),
            Some(_) => None,
            None => self.ports.observe(&turn.run_id).is_some_and(|seen| seen.phase == Phase::Cancelled).then(|| self.ports.now_ms()),
        })
    }

    /// F04: the agent's run had ended by itself before this Stop and no pass had seen it: its
    /// result stays a result, and only what waited for its next turn is dropped.
    pub(super) fn settle_ended_before_stop(&self, project: &Project, agent: &Agent) -> MissionsResult<Option<Agent>> {
        if !matches!(agent.state, AgentState::Starting | AgentState::Working | AgentState::Waiting) || agent.waiting_reason.is_some() {
            return Ok(None);
        }
        let Some(run) = agent.run_id.as_deref() else { return Ok(None) };
        let Some(seen) = self.ports.observe(run).filter(|seen| seen.phase == Phase::Finished) else { return Ok(None) };
        self.store.discard_pending(&agent.workspace_id, &agent.agent_id)?;
        self.settle_observed_turn(project, agent, run, &seen.answer, false, true)?;
        self.store.agent(&agent.agent_id)
    }

    /// The end of a run somebody stopped, with what it had said; one that got to its own end
    /// before the stop reached it is written as finished. Returns the words for the agent's row.
    pub(crate) fn record_stopped_run(&self, run: &str) -> MissionsResult<Option<String>> {
        let seen = self.ports.observe(run);
        let end = if seen.as_ref().is_some_and(|seen| seen.phase == Phase::Finished) { crate::turns::TurnEnd::Finished } else { crate::turns::TurnEnd::Stopped };
        let answer = seen.map(|seen| seen.answer).filter(|answer| !answer.trim().is_empty());
        self.record_turn_end(run, end, crate::turns::TurnOutcome { answer: answer.clone(), ..Default::default() })?;
        Ok(answer.map(|answer| text::bound(&answer, text::ANSWER_MAX_CHARS)))
    }

    pub(crate) fn stop_locked(&self, agent: &Agent, cancel: impl FnOnce(&str), why: Option<&'static str>) -> MissionsResult<Agent> {
        let mut ending = false;
        let mut said = None;
        // 1.1.70 review #5: an Idle agent may be running a turn the owner
        // started in its chat (`direct_turn` keeps it Idle with that run):
        // Stop stops that run too, not only the agent's row.
        let direct = agent.run_id.as_deref().is_some_and(|run| self.run_may_be_active(run));
        if agent.state.is_running() || agent.state == AgentState::Waiting || direct {
            if let Some(run) = agent.run_id.as_deref() {
                cancel(run);
                ending = self.run_may_be_active(run);
                if !ending {
                    said = self.record_stopped_run(run)?;
                }
            }
        }
        for run in self.other_runs_of(agent)? {
            self.ports.cancel(&run);
            if self.run_may_be_active(&run) {
                ending = true;
            } else {
                self.record_stopped_run(&run)?;
            }
        }
        self.store.discard_pending(&agent.workspace_id, &agent.agent_id)?;
        let now = self.ports.now_ms();
        self.store.update_agent(&agent.agent_id, None, move |a| {
            a.state = AgentState::Cancelled;
            if said.is_some() {
                a.last_answer = said;
            }
            // Deletion already retired the conversation. Its durable mark must
            // keep refusing messages even while the runtime winds down.
            a.waiting_reason = if ending && why != Some(crate::model::DELETED_BY_OWNER) {
                Some(STOPPING.to_owned())
            } else {
                why.map(str::to_owned)
            };
            if ending {
                a.last_activity_at_ms = Some(now);
            }
            Ok(())
        })
    }
}
