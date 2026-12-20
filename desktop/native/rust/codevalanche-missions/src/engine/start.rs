//! Queued starts: scheduling, launching and recording a started run.
//! Moved out of `engine.rs` unchanged (28 Nov 2026); a private method is `pub(super)`, the same callers as before.

use super::*;

impl Missions {
    /// Starts every queued agent. n10 NATIV / B2-limita2 (Maintainer, decision
    /// 3A): no limit on agents, per project or per PC; only "Pause all".
    pub(super) fn schedule(&self, project: &Project) -> MissionsResult<()> {
        if project.lifecycle != Lifecycle::Active || project.settings.unreadable {
            return Ok(());
        }
        let agents = self.store.agents(&project.workspace_id)?;
        for agent in agents.iter().filter(|a| a.state == AgentState::Queued) {
            if agent.stopping() && !self.settle_stopping(project, agent)? { continue; }
            // n10 I1: an agent waiting for others stays queued, with the reason.
            if !self.dependencies_release(project, agent)? {
                continue;
            }
            if self.start_queued(project, agent)? {
                self.dependencies_started(project, &agent.agent_id)?;
            }
        }
        Ok(())
    }

    /// Messages waiting for an agent: corrections first, then the rest, oldest first.
    pub(super) fn pending_for(&self, agent: &Agent) -> MissionsResult<Vec<crate::model::InboxItem>> {
        let mut pending = self.store.pending_inbox(&agent.workspace_id, &agent.agent_id)?;
        pending.sort_by_key(|item| (item.kind != "correction", item.id));
        Ok(pending)
    }

    pub(super) fn start_queued(&self, project: &Project, agent: &Agent) -> MissionsResult<bool> {
        // A stopped run may still be winding down when the owner reopens it.
        // R2-F3: the agent says so, and the stop is sent again until it ended.
        // 1.1.70 review #6: a message queued behind a turn still running (one
        // the owner started in the agent's chat) waits for it to end; the
        // stop is sent again only for a run that was stopped.
        if agent.run_id.as_deref().is_some_and(|run| self.run_may_be_active(run)) {
            return Ok(false);
        }
        // The coordinator's words waited behind a turn the owner had started in the agent's chat. That
        // turn is over now. If the owner stopped it, the agent stays stopped and the words keep waiting,
        // exactly as after a stopped turn of the engine's own (STOP-TINE); otherwise they start it.
        if agent.waiting_reason.as_deref() == Some(crate::model::BEHIND_OWNER_TURN) {
            let stopped = self.direct_turn_stopped_at(agent)?.is_some();
            self.store.update_agent(&agent.agent_id, None, move |a| {
                if stopped {
                    a.state = AgentState::Idle;
                    a.waiting_reason = Some(crate::model::STOPPED_IN_TURN.to_owned());
                } else {
                    a.waiting_reason = None;
                }
                Ok(())
            })?;
            if stopped {
                self.ports.changed(project);
                return Ok(false);
            }
        }
        // A poll is making this agent's copy now: it starts on a later poll, in it.
        if agent.worktree_path.is_none() && self.preparing.lock().unwrap_or_else(|p| p.into_inner()).contains(&agent.agent_id) {
            return Ok(false);
        }
        // An agent whose checkout was refused when it was made gets it now (its "Try again").
        let fetched;
        let agent = if agent.worktree_path.is_none() {
            match self.worktree_for(project, &agent.agent_id, &agent.conversation_id) {
                Ok(None) => agent,
                Ok(Some(path)) => {
                    fetched = self.store.update_agent(&agent.agent_id, None, move |a| {
                        a.worktree_path = Some(path);
                        Ok(())
                    })?;
                    &fetched
                }
                Err(reason) => {
                    self.fail_start(project, agent, &reason)?;
                    return Ok(false);
                }
            }
        } else {
            agent
        };
        // G4 status is informational. A chat-write failure never blocks a start.
        if let Ok(current) = self.project_of(&project.workspace_id) {
            let _ = self.remote_notice(&current, agent);
        }
        let pending = self.pending_for(agent)?;
        let Some((key, prompt, display)) = self.next_start(project, agent, &pending)? else {
            self.store.update_agent(&agent.agent_id, None, |a| {
                a.state = AgentState::Idle;
                Ok(())
            })?;
            return Ok(false);
        };
        self.launch(project, agent, key, prompt, display, pending.iter().map(|i| i.id).collect(), Again::First)
    }

    /// The agent's next turn as `start_queued` sends it: its admission key,
    /// prompt and the words shown, for these messages. `None`: an agent that
    /// already ran and has no message has nothing to start.
    pub(super) fn next_start(&self, project: &Project, agent: &Agent, pending: &[crate::model::InboxItem]) -> MissionsResult<Option<(String, String, String)>> {
        let messages: Vec<(String, String)> = pending.iter().map(|i| (i.kind.clone(), i.body.clone())).collect();
        let (prompt, display) = if agent.run_id.is_none() {
            let mut prompt = self.agent_prompt(project, agent)?;
            if !messages.is_empty() {
                prompt.push_str("\n\n");
                prompt.push_str(&text::agent_followup_prompt(&messages));
            }
            (prompt, agent.instructions.clone())
        } else if !messages.is_empty() {
            let shown = messages.iter().map(|(_, b)| b.as_str()).collect::<Vec<_>>().join("\n\n");
            (text::agent_followup_prompt(&messages), shown)
        } else {
            return Ok(None);
        };
        let key = format!(
            "missions:{}:{}",
            agent.agent_id,
            pending.first().map(|i| i.id.to_string()).unwrap_or_else(|| "first".into())
        );
        Ok(Some((key, prompt, display)))
    }

    /// SOL-F-01 (Z9): an agent still `starting` at a poll is a start the
    /// engine did not see end (the app stopped after the runtime admitted the
    /// run and before the engine wrote it down). The run the runtime admitted
    /// for exactly that start, found by its admission key and request, becomes
    /// the agent's run: no second admission, one turn, and the messages that
    /// start carried are delivered by it. Nothing admitted: the agent goes
    /// back to the queue and starts as it would have. The runtime could not be
    /// asked now: it stays as it is and the next poll asks again.
    pub(super) fn resume_interrupted_start(&self, project: &Project, agent: &Agent) -> MissionsResult<bool> {
        if project.settings.unreadable {
            return Ok(false);
        }
        // n10 A2 (K9.1): a start after a usage-limit pause keeps the agent's
        // "quota" reason until it is written down; it is found by its own key.
        let after_limit = agent.waiting_reason.as_deref() == Some("quota");
        let again = if after_limit { Again::Limit } else { Again::First };
        match self.take_up_admitted(project, agent, again)? {
            Some(true) => return Ok(true),
            Some(false) => {}
            None => return Ok(false),
        }
        // Nothing admitted: back where the start began, a paused agent to its
        // pause (its next poll starts it again), any other to the queue.
        self.store.update_agent(&agent.agent_id, None, move |a| {
            a.state = if after_limit { AgentState::Waiting } else { AgentState::Queued };
            Ok(())
        })?;
        Ok(true)
    }

    /// SOL-F-01 / n10 Z9: the run the runtime already admitted for this
    /// agent's start of kind `again` (the app closed after the admission and
    /// before writing it down) becomes the agent's run. The lost start took
    /// the messages pending then: the oldest of those pending now (ids grow;
    /// none was delivered since, the agent had no run), the longest such
    /// run of them first. `Some(true)`: taken up; `Some(false)`: nothing
    /// admitted; `None`: the runtime could not be asked now.
    pub(super) fn take_up_admitted(&self, project: &Project, agent: &Agent, again: Again) -> MissionsResult<Option<bool>> {
        let pending = self.pending_for(agent)?;
        let mut ids: Vec<i64> = pending.iter().map(|i| i.id).collect();
        ids.sort_unstable();
        for cut in (0..=ids.len()).rev() {
            let taken: Vec<crate::model::InboxItem> =
                pending.iter().filter(|i| cut > 0 && i.id <= ids[cut - 1]).cloned().collect();
            let next = if again == Again::First {
                self.next_start(project, agent, &taken)?
            } else {
                Some(self.relaunch_start(project, agent, again, &taken)?)
            };
            let Some((key, prompt, display)) = next else { continue };
            let start = RunStart {
                role: Role::Agent,
                key,
                conversation_id: agent.conversation_id.clone(),
                prompt,
                display_prompt: display,
                workspace_root: self.work_folder(project, agent),
                // n10-G2b: as `launch` gives it, so the saved request's hash matches.
                zone: self.agent_zone(project, agent),
            };
            let hash = crate::wake_batches::SavedWakeRequest::of(&start, project).hash();
            match self.ports.lookup_admission(project, &start, &hash) {
                Ok(Some(run_id)) => {
                    self.lookup_misses.lock().unwrap_or_else(|p| p.into_inner()).remove(&agent.agent_id);
                    let now = self.ports.now_ms();
                    self.record_started(agent, &run_id, taken.iter().map(|i| i.id).collect(), again, now)?;
                    return Ok(Some(true));
                }
                Ok(None) => {}
                Err(_) => return self.lookup_missed(project, agent),
            }
        }
        self.lookup_misses.lock().unwrap_or_else(|p| p.into_inner()).remove(&agent.agent_id);
        Ok(Some(false))
    }

    /// n10 Z9 (RV5 N1): the runtime could not be asked about the agent's
    /// lost start. The next poll asks again, up to `LOOKUP_TRIES` polls;
    /// then the start is sent again (the runtime's admission key keeps it
    /// one run when it went through) and the coordinator is told, once.
    pub(super) fn lookup_missed(&self, project: &Project, agent: &Agent) -> MissionsResult<Option<bool>> {
        let misses = {
            let mut all = self.lookup_misses.lock().unwrap_or_else(|p| p.into_inner());
            let n = all.entry(agent.agent_id.clone()).or_insert(0);
            *n += 1;
            *n
        };
        if misses < LOOKUP_TRIES {
            return Ok(None);
        }
        self.lookup_misses.lock().unwrap_or_else(|p| p.into_inner()).remove(&agent.agent_id);
        let lost = agent.run_id.as_deref().unwrap_or("first");
        self.say_once(project, &agent.agent_id, format!("lookup:{}:{lost}", agent.agent_id), text::lookup_failed_note(&agent.title))?;
        Ok(Some(false))
    }

    /// Starts one of the agent's runs and records it. A refused start ends the
    /// agent `failed` and is reported.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn launch(
        &self,
        project: &Project,
        agent: &Agent,
        key: String,
        prompt: String,
        display: String,
        inbox: Vec<i64>,
        again: Again,
    ) -> MissionsResult<bool> {
        // F3-V3 (RV2 T1): nothing new starts on settings that cannot be read,
        // a restart or follow-up neither; the agent's row and inbox stay as they are.
        if project.settings.unreadable {
            return Ok(false);
        }
        self.store.update_agent(&agent.agent_id, None, |a| {
            a.state = AgentState::Starting;
            Ok(())
        })?;
        let start = RunStart {
            role: Role::Agent,
            key,
            conversation_id: agent.conversation_id.clone(),
            prompt,
            display_prompt: display,
            workspace_root: self.work_folder(project, agent),
            zone: self.agent_zone(project, agent),
        };
        let now = self.ports.now_ms();
        match self.ports.start_run(project, &start) {
            Ok(run_id) => {
                self.record_started(agent, &run_id, inbox, again, now)?;
                Ok(true)
            }
            Err(error) => {
                self.fail_start(project, agent, &error.message)?;
                Ok(false)
            }
        }
    }

    /// The engine writes down a run the runtime admitted for the agent: its
    /// turn in the ledger, the agent working on it, the messages it took.
    pub(super) fn record_started(&self, agent: &Agent, run_id: &str, inbox: Vec<i64>, again: Again, now: i64) -> MissionsResult<()> {
        let (run_id, run) = (run_id.to_owned(), run_id.to_owned());
        // n10 A1: a delivered message is a new requirement (K4.2); the
        // engine's run is in the ledger as the coordinator's, or as a
        // restart of the run it retries (K1.3). SOL-F-01: a run written down
        // again after a stop already raised it.
        if !inbox.is_empty() && self.store.turn_of_run(&run_id)?.is_none() {
            let (ws, id) = (agent.workspace_id.clone(), agent.agent_id.clone());
            self.store.transaction(move |conn, now| crate::turns::bump_requirement(conn, &ws, &id, now).map(|_| ()))?;
        }
        let (origin, retry_of) = if again == Again::First {
            (crate::turns::TurnOrigin::Coordinator, None)
        } else {
            (crate::turns::TurnOrigin::Restart, agent.run_id.as_deref())
        };
        self.record_turn_start(&agent.workspace_id, &agent.conversation_id, &run_id, origin, retry_of)?;
        // The start's own journal events are not activity.
        let seq = self.ports.observe(&run_id).map(|o| o.seq).unwrap_or(0);
        self.store.update_agent(&agent.agent_id, None, move |a| {
            a.state = AgentState::Working;
            a.run_id = Some(run);
            a.waiting_reason = None;
            a.nudged_at_ms = None;
            a.observed_seq = seq;
            a.last_activity_at_ms = Some(now);
            // The one restart is per turn: a new turn gets it back. A
            // start after a usage-limit pause is not a restart (K9.1).
            a.restarts = match again {
                Again::First => 0,
                Again::CutOff => a.restarts + 1,
                Again::Limit => a.restarts,
            };
            Ok(())
        })?;
        if !inbox.is_empty() {
            self.store.mark_delivered(inbox, Some(run_id))?;
        }
        Ok(())
    }

    /// The agent could not be started (its run was refused, or its own copy of
    /// the project could not be made): it ends `failed` with the reason, the
    /// owner sees it red with "Try again", and the coordinator is told.
    pub(super) fn fail_start(&self, project: &Project, agent: &Agent, reason: &str) -> MissionsResult<Agent> {
        let sentence = reason.to_owned();
        let failed = self.store.update_agent(&agent.agent_id, None, move |a| {
            a.state = AgentState::Failed;
            a.waiting_reason = None;
            a.last_answer = Some(sentence);
            Ok(())
        })?;
        // Only a first, definitely never-admitted launch may compensate its
        // new unchanged copy. Unknown runtime state or a reused copy stays.
        let failed = if agent.run_id.is_none()
            && self.ports.conversation_admitted(project, &agent.conversation_id) == Some(false)
        {
            if failed.worktree_path.as_deref().is_some_and(|path| self.ports.compensate_new_worktree(project, path)) {
                self.store.update_agent(&failed.agent_id, None, |a| { a.worktree_path = None; Ok(()) })?
            } else { failed }
        } else { failed };
        let detail = format!("The app could not start it: {reason}");
        self.report(project, &failed, None, Some(Code::AgentFailed), Some(&detail), true)?;
        Ok(failed)
    }
}
