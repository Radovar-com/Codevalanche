//! Observing an agent run: cut-offs, liveness, failed turns and the limit pause.
//! Moved out of `engine.rs` unchanged (28 Nov 2026); a private method is `pub(super)`, the same callers as before.

use super::*;

impl Missions {
    /// Returns whether the agent changed.
    pub(super) fn observe_agent(&self, project: &Project, agent: &Agent) -> MissionsResult<bool> {
        if agent.state == AgentState::Starting && agent.waiting_reason.as_deref() != Some(RESTARTING) {
            return self.resume_interrupted_start(project, agent);
        }
        let Some(run_id) = agent.run_id.clone() else {
            return Ok(false);
        };
        if agent.paused_with_project() {
            return self.settle_held(project, agent);
        }
        // The watchdog stopped this run and handed the agent to the owner: what
        // the stopping run does next is not news. The owner's message or
        // reopen starts a new turn.
        // n10 A2 (K7.10): so is the end of a run interrupted during an action
        // that may have left the computer; the owner's answer on the
        // action's card, or a message, goes on.
        if agent.state == AgentState::Waiting && matches!(agent.waiting_reason.as_deref(), Some("watchdog") | Some(EXTERNAL_ACTION)) {
            return Ok(false);
        }
        if agent.state == AgentState::Starting && agent.waiting_reason.as_deref() == Some(RESTARTING) {
            let before = agent.clone();
            self.continue_restart(project, agent)?;
            return Ok(self.store.agent(&agent.agent_id)?.is_some_and(|now| now != before));
        }
        let now = self.ports.now_ms();
        let known = self.ports.observe_known(&run_id);
        let journal_gone = matches!(known, Ok(None));
        let observation = match known {
            Ok(Some(o)) => o,
            // A journal that cannot be read now is no proof that the run ended.
            Err(()) => return Ok(false),
            Ok(None) if now - agent.updated_at_ms < START_GRACE_MS => return Ok(false),
            Ok(None) => Observation {
                phase: Phase::Interrupted,
                answer: String::new(),
                error: None,
                seq: 0,
            },
        };
        let before = agent.clone();
        // n10 A1 (K1.4): a turn the engine did not start (the harness's, the
        // owner's, a peer's, an unmarked one) is observed and written, never
        // nudged, restarted or given up on. n10 A1 0005 (R34-02): nor is a run
        // the ledger does not know (an older build's, or none of ours): a
        // restart needs the proof that the engine started it.
        let foreign = self.store.turn_of_run(&run_id)?.map_or(true, |t| !t.origin.engine_owned());
        let ended = |end: crate::turns::TurnEnd, error: Option<String>, error_class: Option<&str>| {
            let outcome = crate::turns::TurnOutcome {
                answer: (!observation.answer.trim().is_empty()).then(|| observation.answer.clone()),
                error,
                error_class: error_class.map(str::to_owned),
                ..Default::default()
            };
            self.record_turn_end(&run_id, end, outcome)
        };
        if matches!(observation.phase, Phase::Running | Phase::Waiting) {
            self.stamp_alive(&run_id, now)?;
        }
        match observation.phase {
            Phase::Running => {
                self.tell_if_answered(project, agent, &run_id)?;
                let seq = observation.seq;
                let current = self.store.update_agent(&agent.agent_id, None, move |a| {
                    // After a nudge, the nudge's own events are not activity.
                    let echo = if a.nudged_at_ms.is_some() { NUDGE_ECHO_EVENTS } else { 0 };
                    if seq < a.observed_seq || seq - a.observed_seq > echo {
                        a.observed_seq = seq;
                        a.last_activity_at_ms = Some(now);
                        a.nudged_at_ms = None;
                    }
                    if a.state != AgentState::Working {
                        a.state = AgentState::Working;
                        a.waiting_reason = None;
                    }
                    Ok(())
                })?;
                if !foreign {
                    self.watch_working(project, &current, &run_id, now)?;
                }
            }
            // Each result is posted before the agent's row changes: a post that
            // fails leaves the row as it was, and the next poll posts it again
            // (a post is written once by its id).
            Phase::Waiting => {
                // A turn paused at its usage limit waited too, for nobody: its request is new.
                if agent.state != AgentState::Waiting || agent.quota_paused() {
                    let change = move |a: &mut Agent| {
                        a.state = AgentState::Waiting;
                        a.waiting_reason = Some("approval".into());
                        a.last_activity_at_ms = Some(now);
                        a.unread = true;
                    };
                    // The app's own row says it; the coordinator is woken only for a request left unanswered.
                    self.report(project, &projected(agent, change), Some(&run_id), Some(Code::AgentWaiting), None, false)?;
                    self.store.update_agent(&agent.agent_id, None, move |a| Ok(change(a)))?;
                } else {
                    self.wake_if_unanswered(project, agent, &run_id, now)?;
                }
            }
            // F3-V3 (RV2 H1): locked means only "nothing new starts". While the
            // settings cannot be read, an agent at its limit waits; it is never stopped.
            Phase::QuotaPaused if !project.settings.resume_after_limit && !project.settings.unreadable => self.stop_at_limit(project, agent, &run_id)?,
            // A paused run is neither silent nor finished: the watchdog leaves it alone and the run
            // resumes itself. Nothing is posted, so its one result post stays free for its answer.
            Phase::QuotaPaused => {
                if agent.state != AgentState::Waiting || agent.waiting_reason.as_deref() != Some("quota") {
                    self.store.update_agent(&agent.agent_id, None, move |a| {
                        a.state = AgentState::Waiting;
                        a.waiting_reason = Some("quota".into());
                        a.last_activity_at_ms = Some(now);
                        Ok(())
                    })?;
                }
            }
            Phase::Finished | Phase::Cancelled => {
                let stopped = observation.phase == Phase::Cancelled;
                self.settle_observed_turn(project, agent, &run_id, &observation.answer, stopped, stopped && agent.waiting_reason.is_none())?;
            }
            Phase::Failed | Phase::Interrupted if agent.quota_paused() && self.ended_at_limit(&run_id)? => {
                self.resume_after_limit_pause(project, agent, now)?;
            }
            Phase::Failed | Phase::Interrupted => {
                let interrupted = observation.phase == Phase::Interrupted;
                let error = observation.error.clone().unwrap_or_else(|| {
                    if interrupted { "The run was interrupted." } else { "The run failed." }.into()
                });
                // K9.1: an interruption (the app or the PC went away) is a
                // cut-off; a failure is classed by its code from the
                // runtime's one table, and a code it has not is `safe`.
                let code = text::failure_code(&error);
                let (class, known) = if interrupted {
                    (FailureClass::Transient, true)
                } else {
                    self.ports.failure_class(code).map_or((FailureClass::Safe, false), |c| (c, true))
                };
                let end = if interrupted { crate::turns::TurnEnd::Interrupted } else { crate::turns::TurnEnd::Failed };
                ended(end, observation.error.clone(), Some(if known { class.as_str() } else { "unclassified" }))?;
                if interrupted && !journal_gone {
                    self.note_app_closed(&run_id)?;
                }
                let restarted = agent.restarts > 0;
                // n10 A1 (K1.4): a turn the engine did not start is only told.
                // F3-V3 (RV2 T1): on settings that cannot be read nothing
                // starts again and nothing pauses; the owner decides.
                if foreign || project.settings.unreadable {
                    self.fail_turn(project, agent, &run_id, &error, text::failure_words(class, known, restarted, None, &error))?;
                } else {
                    match class {
                        FailureClass::Limit if project.settings.resume_after_limit => {
                            // Like a run paused at its limit: nothing is posted; the
                            // turn starts again after the pause (K9.1).
                            self.store.update_agent(&agent.agent_id, None, move |a| {
                                a.state = AgentState::Waiting;
                                a.waiting_reason = Some("quota".into());
                                a.last_activity_at_ms = Some(now);
                                Ok(())
                            })?;
                        }
                        FailureClass::Limit => self.stop_at_limit(project, agent, &run_id)?,
                        FailureClass::Transient if known && !restarted => self.after_cut_off(project, agent, &run_id, &error, now)?,
                        _ => self.fail_turn(project, agent, &run_id, &error, text::failure_words(class, known, restarted, None, &error))?,
                    }
                }
            }
        }
        Ok(self.store.agent(&agent.agent_id)?.as_ref() != Some(&before))
    }

    /// The authenticated Stop route has already confirmed this exact run in the journal.
    /// Reconcile its agent alone, without running the scheduler or the project poll.
    pub fn on_confirmed_agent_stop(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        run_id: &str,
        answer: &str,
    ) -> MissionsResult<()> {
        let row = {
            let _guard = self.serial(workspace_id);
            let Some(agent) = self.store.agent_by_conversation(workspace_id, conversation_id)? else {
                // A confirmed Stop for this exact coordinator turn, never a
                // cancellation observed during a model switch or a restart.
                if let Some(project) = self.store.project(workspace_id)?.filter(|p|
                    p.coordinator_conversation_id == conversation_id && p.coordinator_run_id.as_deref() == Some(run_id)) {
                    self.stop_parallel_workers(&project, run_id)?;
                }
                return Ok(());
            };
            if agent.run_id.as_deref() != Some(run_id) {
                return Ok(());
            }
            let Some(turn) = self.store.turn_of_run(run_id)? else { return Ok(()) };
            if turn.workspace_id != workspace_id || turn.agent_id != agent.agent_id
                || turn.end.is_some_and(|end| end != crate::turns::TurnEnd::Stopped)
            {
                return Ok(());
            }
            if matches!(agent.state, AgentState::Starting | AgentState::Working | AgentState::Waiting)
                && !matches!(agent.waiting_reason.as_deref(), Some(RESTARTING | EXTERNAL_ACTION | "watchdog"))
            {
                let project = self.project_of(workspace_id)?;
                self.settle_observed_turn(&project, &agent, run_id, answer, true, true)?;
                self.ports.changed(&project);
                return Ok(());
            }
            if agent.state != AgentState::Idle || agent.waiting_reason.is_some()
                || turn.origin.engine_owned() || turn.origin == crate::turns::TurnOrigin::Harness
            {
                return Ok(());
            }
            if turn.end == Some(crate::turns::TurnEnd::Stopped) {
                // The watch can close the ledger ahead of its agent view.
                Some(turn)
            } else {
                self.record_stopped_direct_turn(run_id, answer)?.map(|(row, _)| row)
            }
        };
        // Owner notes may take the engine's lock. A failed follow-up remains
        // marked on the turn and the existing poll retries it.
        if let Some(row) = row {
            self.after_turn_end(workspace_id, &row)?;
            self.store.follow_up_done(run_id)?;
        }
        Ok(())
    }

    pub(crate) fn mark_stopped_direct_agent(
        &self,
        workspace_id: &str,
        agent_id: &str,
        run_id: &str,
    ) -> MissionsResult<()> {
        let marked = {
            // The poll and the Stop acknowledgement can reach this same
            // follow-up. Only the write that marks this run publishes it.
            let _guard = self.serial(workspace_id);
            let current = self.store.agent(agent_id)?.filter(|a| {
                a.run_id.as_deref() == Some(run_id)
                    && a.state == crate::model::AgentState::Idle && a.waiting_reason.is_none()
            });
            if let Some(current) = current {
                self.store.update_agent(&current.agent_id, Some(current.revision), |a| {
                    a.waiting_reason = Some(crate::model::STOPPED_IN_TURN.to_owned());
                    Ok(())
                })?;
                true
            } else {
                false
            }
        };
        if marked {
            if let Ok(project) = self.project_of(workspace_id) {
                self.ports.changed(&project);
            }
        }
        Ok(())
    }

    pub(super) fn settle_observed_turn(
        &self,
        project: &Project,
        agent: &Agent,
        run_id: &str,
        answer: &str,
        stopped: bool,
        owner_stopped_it: bool,
    ) -> MissionsResult<()> {
        // The owner answered a question the app's restart had cut off: their turn took this one's
        // place, so the agent goes on with it. It did not stop, and nobody is told that it did.
        let was_asking = agent.state == AgentState::Waiting && agent.waiting_reason.as_deref() == Some("approval");
        let newer = if stopped { self.owner_turn_after(agent, run_id)? } else { None };
        // A turn the owner stopped is told as stopped, also when they wrote again right after.
        let (next, after_stop) = if was_asking && !owner_stopped_it { (newer, None) } else { (None, newer) };
        let answer = next.as_ref().and_then(|turn| turn.answer.as_deref()).unwrap_or(answer);
        let stopped = next.as_ref().map_or(stopped, |turn| turn.end == Some(crate::turns::TurnEnd::Stopped));
        let next_run = next.as_ref().map(|turn| turn.run_id.clone());
        let continued = next_run.is_some();
        let stored = (!answer.trim().is_empty()).then(|| text::bound(answer, text::ANSWER_MAX_CHARS));
        let waiting = !self.store.pending_inbox(&agent.workspace_id, &agent.agent_id)?.is_empty();
        // STOP-TINE: preserve messages waiting behind an owner's explicit Stop
        // for the next turn the owner actually asks to start.
        let has_more = waiting && !owner_stopped_it;
        let change = move |a: &mut Agent| {
            a.state = if has_more { AgentState::Queued } else { AgentState::Idle };
            a.waiting_reason = (stopped && !has_more).then(|| crate::model::STOPPED_IN_TURN.to_owned());
            a.unread = !continued;
            if let Some(run) = &next_run {
                a.run_id = Some(run.clone());
            }
            if stored.is_some() {
                a.last_answer = stored.clone();
            }
        };
        let code = stopped.then_some(Code::AgentStopped);
        // The shared paths and injection signals ride on the same wake as the result.
        // One that could not be written is told on the next poll, with the turn's end.
        self.tell_shared_files(project, agent, run_id)?;
        if !continued {
            self.tell_injection_signals(project, agent, run_id, answer)?;
            self.report(project, &projected(agent, change.clone()), Some(run_id), code, Some(answer), true)?;
        }
        let end = if stopped || continued { crate::turns::TurnEnd::Stopped } else { crate::turns::TurnEnd::Finished };
        self.record_turn_end(run_id, end, crate::turns::TurnOutcome {
            answer: (!continued && !answer.trim().is_empty()).then(|| answer.to_owned()),
            ..Default::default()
        })?;
        // Last: once the row is at rest no poll comes back to this turn.
        self.store.update_agent(&agent.agent_id, None, move |a| Ok(change(a)))?;
        if let Some(turn) = after_stop {
            // Told; the agent's row now follows what the owner wrote after the Stop, like any turn of theirs.
            self.store.update_agent(&agent.agent_id, None, move |a| {
                if a.state == AgentState::Idle {
                    a.waiting_reason = (turn.end == Some(crate::turns::TurnEnd::Stopped)).then(|| crate::model::STOPPED_IN_TURN.to_owned());
                    a.run_id = Some(turn.run_id);
                    a.unread = false;
                    if let Some(answer) = turn.answer.filter(|answer| !answer.trim().is_empty()) {
                        a.last_answer = Some(text::bound(&answer, text::ANSWER_MAX_CHARS));
                    }
                }
                Ok(())
            })?;
        }
        Ok(())
    }

    /// The newest turn the owner started in the agent's chat after the turn of `run_id`.
    fn owner_turn_after(&self, agent: &Agent, run_id: &str) -> MissionsResult<Option<crate::turns::TurnRecord>> {
        let turns = self.store.agent_turns(&agent.workspace_id, &agent.agent_id)?;
        let Some(this) = turns.iter().find(|turn| turn.run_id == run_id).map(|turn| turn.turn_no) else { return Ok(None) };
        Ok(turns.into_iter().next_back().filter(|turn| turn.turn_no > this && turn.origin == crate::turns::TurnOrigin::Owner))
    }

    /// K9.3: a transient failure is started again once, only after a turn
    /// shorter than 10 minutes (with the PC awake) and with no action that
    /// may have left the computer (K7.10). Otherwise the agent waits for the
    /// owner's answer on the action's card, or ends `failed` and the
    /// Coordinator decides.
    pub(super) fn after_cut_off(&self, project: &Project, agent: &Agent, run_id: &str, error: &str, now: i64) -> MissionsResult<()> {
        if self.hold_for_open_action(project, agent, run_id, error)? {
            return Ok(());
        }
        // n10 A2b: the time the app was closed or the PC off is not turn time.
        let ran = self.store.turn_of_run(run_id)?.and_then(|turn| turn.ran_ms(now));
        if !ran.is_some_and(|ms| ms < watchdog::RESTART_TURN_MAX_MS) {
            self.note_not_again(run_id, error, ran.is_some())?;
            let words = text::failure_words(FailureClass::Transient, true, false, Some(text::NOT_AGAIN_LONG_TURN), error);
            return self.fail_turn(project, agent, run_id, error, words);
        }
        self.restart(project, agent)
    }

    /// An action that may have left the computer, whose outcome nobody knows:
    /// the agent waits for the owner's answer on its card, never starts again by itself.
    pub(super) fn hold_for_open_action(&self, project: &Project, agent: &Agent, run_id: &str, error: &str) -> MissionsResult<bool> {
        let open_action = self
            .store
            .open_external_actions(&agent.workspace_id)?
            .into_iter()
            .any(|a| a.agent_id == agent.agent_id || a.run_id == run_id);
        if open_action {
            let change = |a: &mut Agent| {
                a.state = AgentState::Waiting;
                a.waiting_reason = Some(EXTERNAL_ACTION.into());
                a.unread = true;
            };
            let words = text::failure_words(FailureClass::Transient, true, false, Some(text::NOT_AGAIN_ACTION_OPEN), error);
            self.tell_shared_files(project, agent, run_id)?;
            self.report(project, &projected(agent, change), Some(run_id), Some(Code::AgentActionUnknown), Some(&words), true)?;
            self.store.update_agent(&agent.agent_id, None, move |a| Ok(change(a)))?;
        }
        Ok(open_action)
    }

    /// n10 A2b: writes that the run's turn is alive, at most once a minute
    /// (`turns::ALIVE_STAMP_MS`), and at the first sight after the app opens.
    pub(super) fn stamp_alive(&self, run_id: &str, now: i64) -> MissionsResult<()> {
        let mut stamps = self.alive_stamps.lock().unwrap_or_else(|p| p.into_inner());
        if stamps.get(run_id).is_some_and(|at| now.saturating_sub(*at) < crate::turns::ALIVE_STAMP_MS) {
            return Ok(());
        }
        self.store.stamp_turn_alive(run_id, now)?;
        // n10 Z9 (Z9.3, memory): a stamp older than the interval holds
        // nothing back (the run is stamped again either way), so only the
        // runs stamped within it are kept: bounded by the runs alive now,
        // not by the runs of the last day.
        stamps.retain(|_, at| now.saturating_sub(*at) < crate::turns::ALIVE_STAMP_MS);
        stamps.insert(run_id.to_owned(), now);
        Ok(())
    }

    /// The run ended in a failure the app does not start again: the agent is
    /// `failed` with the error, and the Coordinator hears `words` (K9.2).
    pub(super) fn fail_turn(&self, project: &Project, agent: &Agent, run_id: &str, error: &str, words: String) -> MissionsResult<()> {
        self.note_not_again(run_id, error, false)?;
        let detail = error.to_owned();
        let change = move |a: &mut Agent| {
            a.state = AgentState::Failed;
            a.last_answer = Some(detail.clone());
            a.unread = true;
        };
        self.tell_shared_files(project, agent, run_id)?;
        self.report(project, &projected(agent, change.clone()), Some(run_id), Some(Code::AgentFailed), Some(&words), true)?;
        self.store.update_agent(&agent.agent_id, None, move |a| Ok(change(a)))?;
        Ok(())
    }

    /// Whether the run's turn ended at a usage limit (its class in the ledger).
    pub(super) fn ended_at_limit(&self, run_id: &str) -> MissionsResult<bool> {
        Ok(self.store.turn_of_run(run_id)?.is_some_and(|t| t.error_class.as_deref() == Some(FailureClass::Limit.as_str())))
    }

    /// K9.1: an agent whose run ended at its usage limit waits; after
    /// `LIMIT_PAUSE_MS` (the PC awake) its turn starts again, which is not a
    /// restart. When the owner turned "continue after the limit" off
    /// meanwhile, it is stopped as a paused run would be.
    pub(super) fn resume_after_limit_pause(&self, project: &Project, agent: &Agent, now: i64) -> MissionsResult<()> {
        let run_id = agent.run_id.clone().unwrap_or_default();
        if project.settings.unreadable {
            return Ok(());
        }
        if !project.settings.resume_after_limit {
            return self.stop_at_limit(project, agent, &run_id);
        }
        if now - agent.last_activity_at_ms.unwrap_or(agent.updated_at_ms) >= LIMIT_PAUSE_MS {
            self.relaunch(project, agent, Again::Limit)?;
        }
        Ok(())
    }

    /// The agent's turns that have not ended, other than its current run.
    pub(crate) fn open_turns_of(&self, workspace_id: &str, agent: &Agent) -> MissionsResult<Vec<String>> {
        Ok(self
            .store
            .agent_turns(workspace_id, &agent.agent_id)?
            .into_iter()
            .filter(|t| t.end.is_none() && agent.run_id.as_deref() != Some(t.run_id.as_str()))
            .map(|t| t.run_id)
            .collect())
    }

    /// The turns other than the agent's current run that may still work in its conversation.
    pub(crate) fn other_runs_of(&self, agent: &Agent) -> MissionsResult<Vec<String>> {
        Ok(self.open_turns_of(&agent.workspace_id, agent)?.into_iter().filter(|run| self.run_may_be_active(run)).collect())
    }

    /// Archive's reconcile: what still runs, by the runtime's answer now (not what was
    /// asked). An unreadable journal names the agent or the coordinator too.
    pub(super) fn still_running_at_archive(&self, project: &Project, workspace_id: &str) -> MissionsResult<Vec<String>> {
        let still = |run: &str| match self.ports.observe_known(run) {
            Ok(Some(o)) => matches!(o.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused),
            Ok(None) => false,
            Err(()) => true,
        };
        let mut running = Vec::new();
        for agent in self.store.agents(workspace_id)? {
            let mut runs = self.open_turns_of(workspace_id, &agent)?;
            runs.extend(agent.run_id.clone());
            if runs.iter().any(|run| still(run))
                // Audit 4 Dec: an unreadable journal is no proof that nothing runs.
                || self.ports.conversation_admitted(project, &agent.conversation_id) != Some(false)
            {
                running.push(agent.title.clone());
            }
        }
        // A slash command or an answered question can start a coordinator turn
        // without publishing its run id: ask the runtime about its conversation too.
        if project.coordinator_run_id.as_deref().is_some_and(still)
            || self.ports.conversation_admitted(project, &project.coordinator_conversation_id) != Some(false)
        {
            running.push("coordinator".to_owned());
        }
        Ok(running)
    }
}
