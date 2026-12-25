//! F04, 23 Dec 2026: the owner's pause of a whole project. It is not Stop (one
//! agent, for good), nor Archive, nor a usage limit: nothing of the project
//! starts by itself until the owner resumes it, through a restart of the app, a
//! limit that resets, a scheduled task or a late event.
//!
//! The intent is written first, outside the project's lock, and read again right
//! before every start. What was already running is asked to stop once the lock is
//! held, so a start that was past the check is stopped too.
//!
//! What a person started or answers goes on: a turn the owner writes in a chat,
//! and a turn that was waiting for the owner when the pause began.
use super::*;
use crate::model::{Pause, PAUSED_WITH_PROJECT, STOPPED_IN_TURN};
use serde_json::{json, Value};

/// `missions_watch_state` key; older builds ignore it.
const KEY: &str = "project-paused";
/// The coordinator's turn a pause stopped, when the owner resumed before it ended.
const LET_GO: &str = "project-paused-turn";

impl MissionsStore {
    /// The project's pause, or `None`. A value that cannot be read is a pause:
    /// nothing starts on an intent nobody can tell.
    pub fn pause_of(&self, workspace_id: &str) -> MissionsResult<Option<Pause>> {
        Ok(self.watch_value(workspace_id, KEY)?.map(|value| serde_json::from_str(&value).unwrap_or_default()))
    }

    fn save_pause(&self, workspace_id: &str, pause: &Pause) -> MissionsResult<()> {
        let (ws, value) = (workspace_id.to_owned(), serde_json::to_string(pause).unwrap_or_default());
        self.transaction(move |conn, now| {
            conn.execute("INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![ws, KEY, value, now])?;
            crate::store::mark_view_changed(conn, &ws, now)
        })
    }

    /// The pause is over. A coordinator's turn still stopping stays known: its updates come back when it ends.
    fn end_pause(&self, workspace_id: &str) -> MissionsResult<bool> {
        let ws = workspace_id.to_owned();
        let stopping = self.pause_of(workspace_id)?.and_then(|pause| pause.coordinator_run);
        self.transaction(move |conn, now| {
            if let Some(run) = stopping {
                conn.execute("INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                    rusqlite::params![ws, LET_GO, run, now])?;
            }
            let ended = conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", rusqlite::params![ws, KEY])? == 1;
            if ended {
                crate::store::mark_view_changed(conn, &ws, now)?;
            }
            Ok(ended)
        })
    }
}

impl Missions {
    /// The owner's pause of the project; unknown counts as on pause, so nothing starts by itself.
    pub fn starts_nothing(&self, workspace_id: &str) -> bool {
        self.paused(workspace_id).unwrap_or(true)
    }

    pub(super) fn paused(&self, workspace_id: &str) -> MissionsResult<bool> {
        Ok(self.store.pause_of(workspace_id)?.is_some())
    }

    /// The owner's "Pause project". Pausing twice is the same pause.
    pub fn pause_project(&self, workspace_id: &str) -> MissionsResult<Project> {
        let project = self.project_of(workspace_id)?;
        if project.lifecycle == Lifecycle::Archived {
            return Err(MissionsError::refused(409, "projects_archived"));
        }
        if self.paused(workspace_id)? {
            return Ok(project);
        }
        // First the intent: a start under way on another thread reads it.
        let mut pause = Pause { at_ms: self.ports.now_ms(), ..Pause::default() };
        self.store.save_pause(workspace_id, &pause)?;
        let _guard = self.serial(workspace_id);
        let project = self.project_of(workspace_id)?;
        pause.kept = self.store.agents(workspace_id)?.into_iter()
            .filter(|a| a.waits_for_owner())
            .filter_map(|a| a.run_id.filter(|run| self.run_may_be_active(run)))
            .collect();
        if let Some(run) = project.coordinator_run_id.as_deref().filter(|run| self.run_may_be_active(run)) {
            pause.coordinator_run = Some(run.to_owned());
        }
        self.store.save_pause(workspace_id, &pause)?;
        if let Some(run) = pause.coordinator_run.as_deref() {
            self.ports.cancel(run);
        }
        self.hold_for_pause(&project)?;
        self.ports.changed(&project);
        Ok(project)
    }

    /// The owner's "Resume project". The agents the pause stopped start again,
    /// each with a new turn in its own conversation; those named in `leave` stay
    /// stopped until the owner writes to them. An agent stopped on its own, a
    /// refusal or an action nobody knows the outcome of is never started here.
    pub fn resume_project(&self, workspace_id: &str, leave: &[String]) -> MissionsResult<Project> {
        let _guard = self.serial(workspace_id);
        let project = self.project_of(workspace_id)?;
        if project.lifecycle == Lifecycle::Archived {
            return Err(MissionsError::refused(409, "projects_archived"));
        }
        if !self.paused(workspace_id)? {
            return Ok(project);
        }
        let agents = self.store.agents(workspace_id)?;
        let left = leave.iter()
            .map(|id| agents.iter().find(|a| &a.agent_id == id).ok_or_else(|| MissionsError::refused(400, "missions_tool_invalid")))
            .collect::<MissionsResult<Vec<_>>>()?;
        for agent in left {
            self.leave_stopped(agent)?;
        }
        self.let_go_of_coordinator_turn(&project)?;
        self.store.end_pause(workspace_id)?;
        self.schedule_soon(&project)?;
        self.ports.changed(&project);
        Ok(project)
    }

    fn leave_stopped(&self, agent: &Agent) -> MissionsResult<()> {
        let running = agent.run_id.as_deref().is_some_and(|run| self.run_may_be_active(run));
        if agent.run_id.is_none() || running || agent.quota_paused() {
            if !agent.state.is_closed() {
                self.stop_locked(agent, |run| self.ports.cancel(run), None)?;
            }
            return Ok(());
        }
        if agent.paused_with_project() || agent.state == AgentState::Queued {
            // As after a Stop in its chat: the messages it had wait for its next turn.
            self.store.update_agent(&agent.agent_id, None, |a| {
                a.state = AgentState::Idle;
                a.waiting_reason = Some(STOPPED_IN_TURN.to_owned());
                Ok(())
            })?;
        }
        Ok(())
    }

    /// While the project is on pause: what of it still runs is asked to stop,
    /// also what appeared since (a turn an agent's own CLI began, a start the app
    /// did not see end). Returns whether an agent changed.
    pub(super) fn hold_for_pause(&self, project: &Project) -> MissionsResult<bool> {
        let Some(pause) = self.store.pause_of(&project.workspace_id)? else { return Ok(false) };
        let mut failure = FirstFailure::default();
        let mut changed = false;
        for agent in self.store.agents(&project.workspace_id)? {
            changed |= failure.keep(self.hold_agent(&agent, &pause)).unwrap_or(false);
        }
        failure.keep(self.let_go_of_coordinator_turn(project));
        failure.said()?;
        Ok(changed)
    }

    fn hold_agent(&self, agent: &Agent, pause: &Pause) -> MissionsResult<bool> {
        let Some(run) = agent.run_id.as_deref() else { return Ok(false) };
        let restarting = agent.state == AgentState::Starting && agent.waiting_reason.as_deref() == Some(RESTARTING);
        // A turn the owner started that waits for its limit to reset would go on by itself.
        let direct_at_limit = agent.state == AgentState::Idle && self.ports.observe(run).is_some_and(|o| o.phase == Phase::QuotaPaused);
        if !restarting && !direct_at_limit && agent.state != AgentState::Working && !agent.quota_paused() {
            return Ok(false);
        }
        let active = self.run_may_be_active(run);
        // A run that ended by itself says how it ended first (`observe_agent`).
        if (!active && !restarting) || pause.kept.iter().any(|kept| kept == run) {
            return Ok(false);
        }
        if active {
            self.ports.cancel(run);
        }
        self.hold(agent)?;
        Ok(true)
    }

    /// The agent waits for the pause to end; its run, if any, is stopping.
    pub(super) fn hold(&self, agent: &Agent) -> MissionsResult<Agent> {
        let now = self.ports.now_ms();
        self.store.update_agent(&agent.agent_id, None, move |a| {
            a.state = AgentState::Waiting;
            a.waiting_reason = Some(PAUSED_WITH_PROJECT.to_owned());
            a.nudged_at_ms = None;
            a.last_activity_at_ms = Some(now);
            Ok(())
        })
    }

    /// One look at an agent the pause stopped: its run ends, with what it had
    /// written; once the pause is over it starts again.
    pub(super) fn settle_held(&self, project: &Project, agent: &Agent) -> MissionsResult<bool> {
        let run = agent.run_id.clone().unwrap_or_default();
        if self.run_may_be_active(&run) {
            let now = self.ports.now_ms();
            if now - agent.last_activity_at_ms.unwrap_or(agent.updated_at_ms) >= RESTART_STOP_MS {
                self.ports.cancel(&run);
                self.store.update_agent(&agent.agent_id, None, move |a| {
                    a.last_activity_at_ms = Some(now);
                    Ok(())
                })?;
            }
            return Ok(false);
        }
        let mut changed = match self.end_held_turn(project, agent, &run)? {
            None => return Ok(true),
            Some(changed) => changed,
        };
        // The owner wrote to it meanwhile: that turn is the one that goes on.
        if !self.open_turns_of(&project.workspace_id, agent)?.is_empty() {
            return Ok(changed);
        }
        if self.paused(&project.workspace_id)? || project.settings.unreadable {
            return Ok(changed);
        }
        if self.hold_for_open_action(project, agent, &run, text::PROJECT_PAUSED)? {
            return Ok(true);
        }
        // A start the runtime admitted right before the app closed is taken up, never sent twice.
        if self.take_up_admitted(project, agent, Again::Pause)? == Some(false) {
            self.relaunch(project, agent, Again::Pause)?;
        }
        changed = true;
        Ok(changed)
    }

    /// The end of the turn `run` the pause stopped, written once, with what it
    /// had said. `None`: it had finished before the stop, an ordinary result;
    /// else whether something was written now.
    fn end_held_turn(&self, project: &Project, agent: &Agent, run: &str) -> MissionsResult<Option<bool>> {
        let seen = self.ports.observe(run);
        if let Some(done) = seen.as_ref().filter(|seen| seen.phase == Phase::Finished) {
            // It finished before the stop reached it: an ordinary result.
            let agent = self.store.update_agent(&agent.agent_id, None, |a| {
                a.waiting_reason = None;
                Ok(())
            })?;
            self.settle_observed_turn(project, &agent, run, &done.answer, false, false)?;
            return Ok(None);
        }
        let answer = seen.map(|seen| seen.answer).filter(|answer| !answer.trim().is_empty());
        let mut changed = false;
        if self.store.turn_of_run(run)?.is_some_and(|turn| turn.end.is_none()) {
            self.record_turn_end(run, crate::turns::TurnEnd::Stopped, crate::turns::TurnOutcome { answer: answer.clone(), ..Default::default() })?;
            if let Some(answer) = answer {
                let kept = text::bound(&answer, text::ANSWER_MAX_CHARS);
                self.store.update_agent(&agent.agent_id, None, move |a| {
                    a.last_answer = Some(kept);
                    Ok(())
                })?;
            }
            changed = true;
        }
        Ok(Some(changed))
    }

    /// The owner writes in the chat of an agent the pause holds: its stopped
    /// turn is closed as the pause would, and the owner's turn becomes its own
    /// (`direct_turn`), so a resume does not start it over them.
    pub(crate) fn close_held_turn(&self, project: &Project, agent: &Agent) -> MissionsResult<()> {
        match agent.run_id.as_deref() {
            Some(run) if agent.paused_with_project() && !self.run_may_be_active(run) => self.end_held_turn(project, agent, run).map(|_| ()),
            _ => Ok(()),
        }
    }

    /// The coordinator's turn the pause stopped: the updates it carried come
    /// back, as when the owner's message takes a wake's place. Also after a
    /// Resume that came before the turn had ended.
    pub(super) fn let_go_of_coordinator_turn(&self, project: &Project) -> MissionsResult<()> {
        let ws = &project.workspace_id;
        let mut pause = self.store.pause_of(ws)?;
        let held = pause.as_mut().and_then(|pause| pause.coordinator_run.take());
        let Some(run) = held.clone().map_or_else(|| self.store.watch_value(ws, LET_GO), |run| Ok(Some(run)))? else { return Ok(()) };
        let Some(seen) = self.ports.observe(&run) else { return Ok(()) };
        if self.run_may_be_active(&run) {
            return Ok(());
        }
        if !self.store.delivered_by(&run)?.is_empty() && !self.settle_wake(project, &run, &seen, Some(&WakeStop::Pause), self.ports.now_ms())? {
            return Ok(());
        }
        {
            // Not a later wake's row.
            let mut wakes = self.wakes.lock().unwrap_or_else(|p| p.into_inner());
            if wakes.get(ws).is_some_and(|watch| watch.run == run) {
                wakes.remove(ws);
            }
        }
        if let Some(pause) = pause.filter(|_| held.is_some()) {
            self.store.save_pause(ws, &pause)?;
        }
        let ws = ws.clone();
        self.store.transaction(move |conn, _| {
            conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2 AND value = ?3", rusqlite::params![ws, LET_GO, run])?;
            Ok(())
        })
    }

    /// What the owner reads about the pause: since when, what still runs and
    /// why, and what starts again on Resume. `None`: the project is not on pause.
    pub fn pause_view(&self, workspace_id: &str) -> MissionsResult<Option<Value>> {
        let Some(pause) = self.store.pause_of(workspace_id)? else { return Ok(None) };
        let project = self.project_of(workspace_id)?;
        let (mut running, mut resumes) = (vec![], vec![]);
        for agent in self.store.agents(workspace_id)? {
            let active = agent.run_id.as_deref().is_some_and(|run| self.run_may_be_active(run)) || !self.other_runs_of(&agent)?.is_empty();
            let why = if !active {
                None
            } else if agent.paused_with_project() || agent.stopping() || agent.state == AgentState::Working && !pause.kept.contains(agent.run_id.as_ref().unwrap_or(&String::new())) {
                // Not a promise: past this long the owner is told the stop is not confirmed.
                Some(if self.ports.now_ms() - pause.at_ms > RESTART_STOP_MS { "stop_unconfirmed" } else { "stopping" })
            } else if agent.waits_for_owner() {
                Some("waits_for_you")
            } else {
                Some("started_by_you")
            };
            if let Some(why) = why {
                running.push(json!({"agentId": agent.agent_id, "why": why}));
            }
            if agent.paused_with_project() || agent.quota_paused() || matches!(agent.state, AgentState::Queued | AgentState::Starting) {
                resumes.push(json!(agent.agent_id));
            }
        }
        Ok(Some(json!({
            "atMs": pause.at_ms,
            "running": running,
            "coordinatorStopping": pause.coordinator_run.is_some() && self.coordinator_busy(&project),
            "resumes": resumes,
        })))
    }
}
