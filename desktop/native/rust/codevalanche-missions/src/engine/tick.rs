//! The periodic tick: checkouts and the per-project pass.
//! Moved out of `engine.rs` unchanged (28 Nov 2026); a private method is `pub(super)`, the same callers as before.

use super::*;

impl Missions {
    /// One pass over a project: observe each agent's run, post what ended,
    /// apply the watchdog, start queued agents, wake the coordinator.
    pub fn tick(&self, workspace_id: &str) -> MissionsResult<()> {
        self.retry_lessons(workspace_id);
        // K12.6: once per start of the app, checks an older build wrote, and
        // the open turns nobody follows any more (RV2 M1). Before any merge is
        // retried, so a merge never goes on a check that is now legacy (RV1 A1-R3).
        // RV2 M6: the project counts as reconciled only once the step went
        // through; an error or an unreadable run leaves it for the next poll.
        // n10 A1 0005 (RV1 N2): the turns are closed under the lock; what
        // follows each end (the owner's note, the last answer) after it, so
        // the note's own path never waits on the lock it is called under.
        if !self.legacy_reconciled.lock().unwrap_or_else(|p| p.into_inner()).contains(workspace_id) {
            let (_, complete) = {
                let _guard = self.serial();
                self.store.reconcile_legacy(workspace_id)?;
                self.reconcile_open_turns(workspace_id)?
            };
            if complete {
                self.legacy_reconciled.lock().unwrap_or_else(|p| p.into_inner()).insert(workspace_id.to_owned());
            }
        }
        // 1.1.76.4: the owner's own turns that were stopped end in the ledger on this poll, not at
        // the next start of the app (`close_stopped_direct_turns`). Under the lock, like the first
        // poll's reconciliation; what follows each end is done right below, outside it.
        {
            let _guard = self.serial();
            self.close_stopped_direct_turns(workspace_id)?;
        }
        // n10 A1 0006 (RV2 N1): what follows each turn the first poll closed
        // is marked on the turn until it went through. A failure (or the app
        // stopping right after the close) leaves the mark, and a later poll
        // does it; one failing row never holds back the others or the poll.
        for row in self.store.pending_follow_ups(workspace_id)? {
            match self.after_turn_end(workspace_id, &row) {
                Ok(()) => {
                    self.store.follow_up_done(&row.run_id)?;
                    self.follow_ups_logged.lock().unwrap_or_else(|p| p.into_inner()).remove(&row.run_id);
                }
                // RV2 N1a: a row that keeps failing is said in the app's log,
                // once per start of the app, and retried on every poll.
                Err(error) => {
                    if self.follow_ups_logged.lock().unwrap_or_else(|p| p.into_inner()).insert(row.run_id.clone()) {
                        eprintln!("{}", follow_up_failed(&row.run_id, &error));
                    }
                }
            }
        }
        // n10 A3 (K8.6): the watch's settled turns, from the store (outside
        // the engine's lock, as the host called the watch before).
        self.drain_settled(workspace_id)?;
        // Recover approved creation outside the engine lock, using the host key.
        let result=self.reconcile_routines(workspace_id);
        let mut reported=self.routine_reconcile_errors.lock().unwrap_or_else(|p|p.into_inner());
        match result {
            Ok(())=>{reported.remove(workspace_id);},
            Err(error)=>{
                let message=error.to_string();
                if reported.insert(workspace_id.to_owned(),message.clone()).as_deref()!=Some(message.as_str()) {
                    eprintln!("missions routine reconciliation: {error}");
                }
            }
        }
        drop(reported);
        // Merges run hooks: outside the engine's lock, under the repository's (K5.9).
        let mut changed = self.retry_merges(&self.project_of(workspace_id)?)?;
        // 1.1.73.4: queued agents' own copies, side by side and outside the
        // engine's lock, so Stop, messages and the Coordinator never wait on git.
        changed |= self.prepare_checkouts(workspace_id);
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        self.reconcile_steers(&project)?;
        self.discount_sleep(workspace_id)?;
        for agent in self.store.agents(workspace_id)? {
            if matches!(agent.state, AgentState::Starting | AgentState::Working | AgentState::Waiting) {
                changed |= self.observe_agent(&project, &agent)?;
            }
            changed |= self.settle_stopping(&project, &agent)?;
        }
        // B3: each pending request of a worker gets its own decision trace on the poll that saw it.
        let _ = self.sync_decisions(workspace_id);
        // n10 T3: late output of any agent's ended run, told once.
        changed |= self.tell_late_observations(&project)?;
        // n10-G2b: what each ended turn changed, against its zone, before the Coordinator's wake.
        self.settle_turn_files(&project)?;
        let before = self.store.agents(workspace_id)?;
        self.schedule(&project)?;
        // n10 I1.4: a dependency that changed after its agent started is told.
        self.watch_dependencies(&project)?;
        // n10 I2.5: the owner's budget announces at 80% and 100%; it stops nothing.
        self.budget_tick(&project)?;
        changed |= before != self.store.agents(workspace_id)?;
        let project = self.project_of(workspace_id)?;
        // n10 D1 (D1.8): an agent ended and unverified for 10 minutes.
        self.remind_unverified(&project)?;
        let project = self.project_of(workspace_id)?;
        self.deliver_coordinator(&project)?;
        // Delivery may have started a new wake. Observe the latest coordinator,
        // and give a start/end its own durable Attention invalidation version.
        let project = self.project_of(workspace_id)?;
        let busy = self.coordinator_busy(&project);
        let seen = self.coordinator_seen.lock().unwrap_or_else(|p| p.into_inner()).insert(workspace_id.to_owned(), busy);
        // n10 E1 (K8.8): when the coordinator's turn ends, kept in the store.
        if seen == Some(true) && !busy {
            self.store.mark_coordinator_activity(workspace_id, self.ports.now_ms())?;
        }
        // Maintainer, 5 Dec 2026 (1.1.78.2): the first poll after the app starts
        // has seen nothing yet. A coordinator whose idle end was already
        // published is no change: advancing it made every idle project read
        // "active today" after each start. One that ended while the app was
        // away (or a new run) is still published.
        let already_published = seen.is_none()
            && !busy
            && project.coordinator_run_id.is_some()
            && self.store.coordinator_idle_published(workspace_id)?.as_deref() == project.coordinator_run_id.as_deref();
        if seen != Some(busy) && !already_published {
            // An opened coordinator that has never run has no native outcome
            // to invalidate. Its first idle poll remains a read-only no-op.
            let project = if let Some(run) = project.coordinator_run_id.clone() {
                let advanced = self.store.advance_coordinator_view(workspace_id)?;
                if !busy {
                    self.store.set_coordinator_idle_published(workspace_id, &run)?;
                }
                advanced
            } else { project };
            self.ports.changed(&project);
        } else if changed {
            self.ports.changed(&project);
        }
        Ok(())
    }

    /// Makes the own copy of every queued agent that asked for one and has
    /// none yet, all at once, each on its own thread, without the engine's
    /// lock. A copy that fails is left to the agent's start, which says why
    /// (`start_queued`). Returns whether an agent got its copy.
    pub(crate) fn prepare_checkouts(&self, workspace_id: &str) -> bool {
        let Ok(project) = self.project_of(workspace_id) else { return false };
        if project.lifecycle != Lifecycle::Active || project.settings.unreadable || !project.settings.local_access {
            return false;
        }
        let need: Vec<Agent> = self
            .store
            .agents(workspace_id)
            .unwrap_or_default()
            .into_iter()
            .filter(|a| a.state == AgentState::Queued && a.worktree_path.is_none())
            .filter(|a| project.settings.isolated_agents.contains(&a.agent_id))
            .filter(|a| !a.stopping() && !a.run_id.as_deref().is_some_and(|run| self.run_may_be_active(run)))
            .filter(|a| matches!(self.waits_on_dependencies(&a.agent_id), Ok(false)))
            .collect();
        // Claim them: an overlapping poll skips what this one is making.
        let need: Vec<Agent> = {
            let mut preparing = self.preparing.lock().unwrap_or_else(|p| p.into_inner());
            need.into_iter().filter(|a| preparing.insert(a.agent_id.clone())).collect()
        };
        if need.is_empty() {
            return false;
        }
        let project = &project;
        let made = std::thread::scope(|scope| {
            let handles: Vec<_> = need
                .iter()
                .map(|agent| {
                    scope.spawn(move || {
                        let Ok(Some(path)) = self.worktree_for(project, &agent.agent_id, &agent.conversation_id) else {
                            return false;
                        };
                        self.store
                            .update_agent(&agent.agent_id, None, move |a| {
                                if a.worktree_path.is_none() {
                                    a.worktree_path = Some(path.clone());
                                }
                                Ok(())
                            })
                            .is_ok()
                    })
                })
                .collect();
            handles.into_iter().fold(false, |any, handle| handle.join().unwrap_or(false) || any)
        });
        let mut preparing = self.preparing.lock().unwrap_or_else(|p| p.into_inner());
        for agent in &need {
            preparing.remove(&agent.agent_id);
        }
        made
    }

    /// Whether any active or stopped project currently has active/queued/
    /// stopping agents, pending wakes/inbox/follow-ups/routines, or a busy
    /// coordinator. Lets the poll thread sleep calmly while every project is idle.
    pub fn has_live_work(&self) -> bool {
        let Ok(projects) = self.store.projects() else {
            return true;
        };
        for project in projects {
            match project.lifecycle {
                Lifecycle::Archived => continue,
                Lifecycle::Stopped => {
                    if self.store.agents(&project.workspace_id).map_or(true, |a| a.iter().any(Agent::stopping)) {
                        return true;
                    }
                }
                Lifecycle::Active => {
                    let ws = &project.workspace_id;
                    if self.coordinator_busy(&project)
                        || self.store.agents(ws).map_or(true, |a| {
                            a.iter().any(|agent| {
                                agent.stopping()
                                    || matches!(
                                        agent.state,
                                        AgentState::Queued | AgentState::Starting | AgentState::Working | AgentState::Waiting
                                    )
                            })
                        })
                        || self.store.pending_follow_ups(ws).map_or(true, |f| !f.is_empty())
                        || self.store.pending_inbox(ws, COORDINATOR).map_or(true, |i| !i.is_empty())
                        || self.store.open_wake(ws).map_or(true, |w| w.is_some())
                        || self.store.queued_settled_runs(ws).map_or(true, |s| !s.is_empty())
                        || self.store.pending_routine_creations(ws).map_or(true, |r| !r.is_empty())
                    {
                        return true;
                    }
                }
            }
        }
        false
    }

    /// Work which can become due without another write. Keep the existing
    /// maintenance cadence for it, including incomplete startup recovery.
    pub fn needs_maintenance(&self) -> MissionsResult<bool> {
        if !self.late_seen.lock().unwrap_or_else(|p| p.into_inner()).is_empty()
            || !self.lesson_errors.lock().unwrap_or_else(|p| p.into_inner()).is_empty()
            || !self.routine_reconcile_errors.lock().unwrap_or_else(|p| p.into_inner()).is_empty()
        {
            return Ok(true);
        }
        for project in self.store.projects()? {
            if project.lifecycle != Lifecycle::Active { continue }
            let ws = &project.workspace_id;
            if !self.legacy_reconciled.lock().unwrap_or_else(|p| p.into_inner()).contains(ws)
                || !self.store.pending_turn_files(ws)?.is_empty()
                || project.settings.agent_merges.values().any(|merge| {
                    match merge["state"].as_str() {
                        Some("waiting" | "held") => merge["heldAfterRestore"] != true,
                        Some("delivered") => merge["undo"]["offered"] == true
                            || merge["undo"]["reason"].as_str().is_some_and(crate::merge::undo_waits),
                        _ => false,
                    }
                })
            {
                return Ok(true);
            }
            let now = self.ports.now_ms();
            for agent in self.store.agents(ws)?.iter().filter(|a| a.state == AgentState::Idle) {
                let turns = self.store.agent_turns(ws, &agent.agent_id)?;
                let Some(last) = turns.last().filter(|t| t.end == Some(crate::turns::TurnEnd::Finished)) else { continue };
                if now.saturating_sub(last.ended_at_ms.unwrap_or(now)) < crate::verify::UNVERIFIED_REMINDER_MS
                    || self.store.last_coordinator_activity(ws)?.is_some_and(|at|
                        now.saturating_sub(at) < crate::verify::REMINDER_QUIET_AFTER_TURN_MS)
                {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    /// `tick` over every active project; one project's failure never stops the others.
    pub fn tick_all(&self) -> Vec<(String, MissionsError)> {
        let mut failures = vec![];
        for project in self.store.projects().unwrap_or_default() {
            let result = match project.lifecycle {
                Lifecycle::Active => self.tick(&project.workspace_id),
                Lifecycle::Stopped => self.settle_inactive_stops(&project),
                Lifecycle::Archived => continue,
            };
            if let Err(error) = result {
                failures.push((project.workspace_id, error));
            }
        }
        failures
    }

    /// A paused mission may still owe a Stop confirmation. Do not schedule
    /// queued tasks or wake its coordinator while settling that run.
    fn settle_inactive_stops(&self, project: &Project) -> MissionsResult<()> {
        let _guard = self.serial();
        let mut changed = false;
        for agent in self.store.agents(&project.workspace_id)?.into_iter().filter(Agent::stopping) {
            changed |= self.settle_stopping(project, &agent)?;
        }
        if changed { self.ports.changed(project); }
        Ok(())
    }
}
