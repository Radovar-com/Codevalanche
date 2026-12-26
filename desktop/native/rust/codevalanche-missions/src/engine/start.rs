//! Queued starts: scheduling, launching and recording a started run.
//! Moved out of `engine.rs` unchanged (28 Nov 2026); a private method is `pub(super)`, the same callers as before.

use super::*;

impl Missions {
    /// Starts every queued agent. n10 NATIV / B2-limita2 (Maintainer, decision
    /// 3A): no limit on agents, per project or per PC; only "Pause all".
    pub(super) fn schedule(&self, project: &Project) -> MissionsResult<()> {
        if project.lifecycle != Lifecycle::Active || project.settings.unreadable || self.paused(&project.workspace_id)? {
            return Ok(());
        }
        let agents = self.store.agents(&project.workspace_id)?;
        let mut failure = FirstFailure::default();
        for agent in agents.iter().filter(|a| a.state == AgentState::Queued) {
            failure.keep(self.schedule_one(project, agent));
        }
        failure.said()
    }

    fn schedule_one(&self, project: &Project, agent: &Agent) -> MissionsResult<()> {
        if agent.stopping() && !self.settle_stopping(project, agent)? { return Ok(()); }
        // n10 I1: an agent waiting for others stays queued, with the reason.
        if self.dependencies_release(project, agent)? && self.start_queued(project, agent)? {
            self.dependencies_started(project, &agent.agent_id)?;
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
        let next = match self.next_start(project, agent, &pending) {
            // Never without the owner's rules: refused with the reason, and "Try again".
            Err(error) if crate::start_memory::holds_start(&error) => {
                self.fail_start(project, agent, &error.message)?;
                return Ok(false);
            }
            next => next?,
        };
        let Some((key, prompt, display)) = next else {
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
            let mut prompt = text::agent_followup_prompt(&messages);
            if let Some(owed) = self.owed_answers(agent)? {
                prompt = format!("{owed}\n\n{prompt}");
            }
            // The turn before was stopped or cut, and this message is the first since.
            if let Some(first) = self.unknown_effects(agent, false)? {
                prompt = format!("{first}\n\n{prompt}");
            }
            (prompt, shown)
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
        // So does a start after the owner's pause of the project (F04).
        let again = match agent.waiting_reason.as_deref() {
            Some("quota") => Again::Limit,
            Some(crate::model::PAUSED_WITH_PROJECT) => Again::Pause,
            _ => Again::First,
        };
        match self.take_up_admitted(project, agent, again)? {
            Some(true) => {
                // As `schedule_one` does after its own start: it no longer waits for others.
                self.dependencies_started(project, &agent.agent_id)?;
                return Ok(true);
            }
            Some(false) => {}
            None => return Ok(false),
        }
        // Nothing admitted: back where the start began, a paused agent to its
        // pause (its next poll starts it again), any other to the queue.
        self.store.update_agent(&agent.agent_id, None, move |a| {
            a.state = if again != Again::First { AgentState::Waiting } else { AgentState::Queued };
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
                self.next_start(project, agent, &taken)
            } else {
                self.relaunch_start(project, agent, again, &taken).map(Some)
            };
            let next = match next {
                // What a start says is kept before it is asked for: none was.
                Err(error) if crate::start_memory::holds_start(&error) => return Ok(Some(false)),
                next => next?,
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
        self.forget_start_memory(agent)?;
        Ok(Some(false))
    }

    /// A start that did not go through: the next one says what holds then.
    /// One that may have been admitted keeps the words it was sent with, so it
    /// is found again. Known by the run's own id when the host derives it from
    /// the key (that needs no model or folder), else by the request.
    fn forget_unsent(&self, project: &Project, agent: &Agent, start: &RunStart) -> MissionsResult<()> {
        let never_admitted = match self.ports.expected_run_id(start) {
            Some(run) => matches!(self.ports.observe_known(&run), Ok(None)),
            None => matches!(self.ports.lookup_admission(project, start, &crate::wake_batches::SavedWakeRequest::of(start, project).hash()), Ok(None)),
        };
        if never_admitted { self.forget_start_memory(agent) } else { Ok(()) }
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
        // N14: `project` was read when the pass began; the owner may have changed the access since.
        let project = &self.project_of(&project.workspace_id)?;
        let start = RunStart {
            role: Role::Agent,
            key,
            conversation_id: agent.conversation_id.clone(),
            prompt,
            display_prompt: display,
            workspace_root: self.work_folder(project, agent),
            zone: self.agent_zone(project, agent),
        };
        // F3-V3 (RV2 T1): nothing new starts on settings that cannot be read,
        // a restart or follow-up neither; the agent's row and inbox stay as they are.
        // F04: nor while the owner keeps the project on pause.
        // Nor while the app holds every start (Safe Reset): the agent waits, it did not fail.
        if project.settings.unreadable || self.ports.starts_held() || self.paused(&project.workspace_id)? {
            self.forget_unsent(project, agent, &start)?;
            return Ok(false);
        }
        self.store.update_agent(&agent.agent_id, None, |a| {
            a.state = AgentState::Starting;
            Ok(())
        })?;
        let now = self.ports.now_ms();
        // Right before the process: a pause pressed meanwhile wins. One pressed
        // after this look stops the run (`pause_project` cancels what it finds).
        if project.settings.unreadable || self.paused(&project.workspace_id)? {
            let state = agent.state;
            self.store.update_agent(&agent.agent_id, None, move |a| {
                a.state = state;
                Ok(())
            })?;
            self.forget_unsent(project, agent, &start)?;
            return Ok(false);
        }
        // N17: what was chosen when it was asked for may be gone by now.
        if let Some(gone) = self.agent_target(project, &agent.conversation_id).and_then(|target| self.ports.target_gone(project, &target)) {
            self.fail_start(project, agent, &gone)?;
            return Ok(false);
        }
        match self.ports.start_run(project, &start) {
            Ok(run_id) => {
                self.record_started(agent, &run_id, inbox, again, now)?;
                Ok(true)
            }
            // The hold came between the look above and the start.
            Err(_) if self.ports.starts_held() => {
                let state = agent.state;
                self.store.update_agent(&agent.agent_id, None, move |a| {
                    a.state = state;
                    Ok(())
                })?;
                self.forget_unsent(project, agent, &start)?;
                Ok(false)
            }
            Err(error) => {
                self.forget_unsent(project, agent, &start)?;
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
        self.note_why_started(agent, &run_id, again, !inbox.is_empty())?;
        self.note_model_source(agent, &run_id)?;
        if again != Again::First {
            self.restart_heard(agent)?;
        }
        // The start's own journal events are not activity.
        let seq = self.ports.observe(&run_id).map(|o| o.seq).unwrap_or(0);
        // In one transaction: messages this run took and left in the queue would
        // be given to the agent's next turn again.
        let id = agent.agent_id.clone();
        self.store.transaction(move |conn, at| crate::store::change_agent_in(conn, &id, at, |a| {
            crate::store::mark_delivered_in(conn, &inbox, Some(&run), at)?;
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
                Again::Limit | Again::Pause => a.restarts,
            };
            Ok(())
        }))?;
        Ok(())
    }

    /// The agent could not be started (its run was refused, or its own copy of
    /// the project could not be made): it ends `failed` with the reason, the
    /// owner sees it red with "Try again", and the coordinator is told.
    pub(super) fn fail_start(&self, project: &Project, agent: &Agent, reason: &str) -> MissionsResult<Agent> {
        let failed = self.store.fail_start_of(agent, reason)?;
        // Only a first, definitely never-admitted launch may compensate its
        // new unchanged copy. Unknown runtime state or a reused copy stays.
        let failed = if agent.run_id.is_none()
            && self.ports.conversation_admitted(project, &agent.conversation_id) == Some(false)
        {
            if failed.worktree_path.as_deref().is_some_and(|path| self.ports.compensate_new_worktree(project, path)) {
                self.store.update_agent(&failed.agent_id, None, |a| { a.worktree_path = None; Ok(()) })?
            } else { failed }
        } else { failed };
        self.tell_owed_news(project)?;
        Ok(failed)
    }
}
