//! Delivering to the coordinator and waking it: batches, steering, back-off and the wake watch.
//! Moved out of `engine.rs` unchanged (28 Nov 2026); a private method is `pub(super)`, the same callers as before.

use super::*;

impl Missions {
    /// Whether every other agent started by `agent`'s `missions_start_agents`
    /// call has ended (none queued, starting, working or waiting). An agent
    /// with no recorded call (started before stage 4) is its own call.
    pub(super) fn call_finished(&self, agent: &Agent) -> MissionsResult<bool> {
        let Some(call) = self.store.call_of(&agent.agent_id)? else { return Ok(true) };
        let siblings = self.store.agents_of_call(&agent.workspace_id, &call)?;
        let agents = self.store.agents(&agent.workspace_id)?;
        Ok(agents.iter().filter(|a| a.agent_id != agent.agent_id && siblings.contains(&a.agent_id)).all(|a| {
            !matches!(a.state, AgentState::Queued | AgentState::Starting | AgentState::Working | AgentState::Waiting)
        }))
    }

    pub(crate) fn coordinator_busy(&self, project: &Project) -> bool {
        let Some(run) = project.coordinator_run_id.as_deref() else {
            return false;
        };
        if !self.ports.run_executing(run)
            && self
                .store
                .coordinator_idle_published(&project.workspace_id)
                .ok()
                .flatten()
                .as_deref()
                == Some(run)
        {
            return false;
        }
        self.ports
            .observe(run)
            .is_some_and(|o| matches!(o.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused))
    }

    /// Wakes the coordinator with every waiting event in one turn, when it is
    /// idle. n10 A3 (K8.4, K8.5, K8.11): the group and its exact request are
    /// saved before the start; only the group's events are confirmed. A group
    /// whose start was not confirmed (the app closed, the receipt was lost)
    /// goes first, with the same saved request: the runtime is asked for the
    /// run it may already have, then the same request is sent again (its
    /// admission finds that run by key). A stale selection cannot reserve
    /// a second key for events another engine has already taken.
    pub(super) fn deliver_coordinator(&self, project: &Project) -> MissionsResult<()> {
        let ws = project.workspace_id.as_str();
        let open = |m: &Self| -> MissionsResult<Vec<i64>> { Ok(m.store.open_owner_cards(ws)?.into_iter().map(|c| c.id).collect()) };
        let before = open(self)?;
        let delivered = self.deliver_coordinator_now(project);
        if open(self)? != before {
            self.ports.owner_cards_changed(ws);
        }
        delivered
    }

    pub(super) fn deliver_coordinator_now(&self, project: &Project) -> MissionsResult<()> {
        if project.lifecycle != Lifecycle::Active || project.coordinator_run_id.is_none() {
            return Ok(());
        }
        self.watch_wake(project)?;
        let ws = project.workspace_id.as_str();
        // n10 E1 (K8.9): a coordinator stopped by its plan's limit takes no
        // wake; the rows are written, the events wait, and the owner reads
        // one row in its chat. Nothing of the agents is stopped.
        self.quota_row(project)?;
        let now = self.ports.now_ms();
        if self.ports.owner_queued(project) {
            return Ok(());
        }
        if self.coordinator_busy(project) {
            return self.steer_coordinator(project);
        }
        let open = self.store.open_wake(ws)?;
        if let Some(batch) = &open {
            // K8.11: once per start of the app, an unconfirmed group first
            // asks the runtime for the run it may already have, whatever the
            // pause before a resend.
            let first_look = self.wake_lookups.lock().unwrap_or_else(|p| p.into_inner()).insert(batch.id.clone());
            if first_look && batch.state == crate::wake_batches::WakeBatchState::Prepared {
                let saved = batch.request.project_as_saved(project);
                // A lookup that fails here is asked again (and counted) by the resend.
                if let Ok(Some(run)) = self.ports.lookup_admission(&saved, &batch.request.run_start(), &batch.request_hash) {
                    return self.wake_started(project, batch, run);
                }
            }
        }
        if self.store.watch_snapshot(ws)?.next_wake_at_ms.is_some_and(|at| now < at) {
            return Ok(());
        }
        if let Some(batch) = open {
            // RV1 F3: a batch the runtime refused for good waits for the
            // owner's card; nothing is resent behind it.
            if self.store.blocked_wake(ws)?.as_deref() == Some(batch.id.as_str()) {
                return Ok(());
            }
            return self.send_wake(project, batch, true);
        }
        let pending = self.store.pending_inbox(ws, COORDINATOR)?;
        let pending = self.watch_gate(project, pending)?;
        let Some(pending) = wake_group(pending) else { return Ok(()) };
        // n10 I3: the owner's Da/Nu on a proposed routine.
        let first = if pending[0].kind == "routine_answer" {
            Some(("Scheduled task".into(), project.coordinator_conversation_id.clone()))
        } else if crate::watch::is_notice(&pending[0]) {
            crate::watch::heading_of(&pending[0])
        } else if let Some(heading) = crate::questions::heading(&pending[0], &project.coordinator_conversation_id) {
            Some(heading)
        } else {
            let agent = crate::owner_actions::note_agent(&pending[0]).unwrap_or(&pending[0].kind);
            self.store.agent(agent)?.map(|agent| (agent.title, agent.conversation_id))
        };
        let Some((title, conversation_id)) = first else {
            self.store.mark_delivered(vec![pending[0].id], Some("orphan".into()))?;
            return Ok(());
        };
        let sections: Vec<String> = pending.iter().map(crate::watch::section).collect();
        let trailer = crate::watch::trailer_for(&pending);
        let (prompt, delivered) = text::wake_prompt_for(&title, &conversation_id, &sections, trailer);
        // The wake's first lines: the owner's clock, then the board.
        let clock = self.ports.owner_message(project).map(|owner| text::owner_clock(owner.at_ms.map(|at| now - at), owner.replies_since));
        let head: Vec<String> = clock.into_iter().chain(self.board(project, now)?).collect();
        let prompt = if head.is_empty() { prompt } else { format!("{}\n\n{prompt}", head.join("\n")) };
        // RV2 K6: updates an earlier attempt already answered in part start
        // with what that attempt did, so the model does not do it twice.
        let ids: Vec<i64> = pending[..delivered].iter().map(|i| i.id).collect();
        let families = self.store.families_of_events(ws, &ids)?;
        let done = crate::tools::family_history(self, ws, &families)?;
        let prompt = if done.is_empty() { prompt } else { format!("{}\n\n{prompt}", text::earlier_attempt(&done)) };
        // n10 E1 (K8.8): after a long pause or a restart of the app, the wake
        // starts with the app's own summary of every agent.
        let prompt = match self.resume_summary(project, now)? {
            Some(summary) => format!("{summary}\n\n{prompt}"),
            None => prompt,
        };
        let start = RunStart {
            role: Role::Coordinator,
            // The saved batch names the key (its id), never regenerated.
            key: String::new(),
            conversation_id: project.coordinator_conversation_id.clone(),
            prompt: prompt.clone(),
            display_prompt: prompt,
            workspace_root: None,
            zone: Vec::new(),
        };
        let mut selected_project = project.clone();
        selected_project.settings.coordinator_target = self.ports.coordinator_wake_target(project)?;
        match self.store.prepare_wake(&selected_project, ids, start) {
            Ok(batch) => self.send_wake(project, batch, false),
            Err(error) if error.code == "missions_wake_superseded" => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// 1.1.69.4 P8 (RENOTARE row 67): while the Coordinator's turn is live,
    /// the waiting updates go into that turn, as an owner's message does (the
    /// CLI reads them at its next step), with the same grouping as a wake.
    /// A turn that does not take them leaves them for the next wake; a
    /// delivery whose outcome is not known is never sent again.
    pub(super) fn steer_coordinator(&self, project: &Project) -> MissionsResult<()> {
        let ws = project.workspace_id.as_str();
        let Some(run) = project.coordinator_run_id.clone() else { return Ok(()) };
        if !self.ports.observe(&run).is_some_and(|o| o.phase == Phase::Running) {
            return Ok(());
        }
        // A saved wake group goes first, as a new turn, after this one.
        if self.store.open_wake(ws)?.is_some() {
            return Ok(());
        }
        let pending = self.store.pending_inbox(ws, COORDINATOR)?;
        let pending = self.watch_gate(project, pending)?;
        // Round 4 (1.1.69.8): the owner's own choices never wake the
        // Coordinator, but a turn already running takes them, as the CLI takes
        // a message at its next step. Its first answer after the owner's
        // "Undo" said Undo was not pressed: it knew only the merge.
        let owner_choices = || {
            let mut quiet: Vec<_> = pending.iter().filter(|i| i.event == Some(crate::model::EventKind::OwnerAction)).cloned().collect();
            quiet.truncate(EVENTS_PER_WAKE);
            (!quiet.is_empty()).then_some(quiet)
        };
        let Some(pending) = wake_group(pending.clone()).or_else(owner_choices) else { return Ok(()) };
        let first = if crate::watch::is_notice(&pending[0]) {
            crate::watch::heading_of(&pending[0])
        } else if let Some(heading) = crate::questions::heading(&pending[0], &project.coordinator_conversation_id) {
            Some(heading)
        } else {
            let agent = crate::owner_actions::note_agent(&pending[0]).unwrap_or(&pending[0].kind);
            self.store.agent(agent)?.map(|agent| (agent.title, agent.conversation_id))
        };
        let Some((title, conversation_id)) = first else { return Ok(()) };
        let sections: Vec<String> = pending.iter().map(crate::watch::section).collect();
        let trailer = crate::watch::trailer_for(&pending);
        let (message, delivered) = text::wake_prompt_for(&title, &conversation_id, &sections, trailer);
        let ids: Vec<i64> = pending[..delivered].iter().map(|i| i.id).collect();
        let intent = hex(&format!("{ws}\0{run}\0{ids:?}"), 32);
        match self.ports.steer_outcome(&run, &message, &intent, false) {
            crate::steering::SteerOutcome::Refused => Ok(()),
            crate::steering::SteerOutcome::Accepted | crate::steering::SteerOutcome::Unknown => {
                self.store.mark_delivered(ids, Some(run))?;
                self.ports.changed(project);
                Ok(())
            }
        }
    }

    /// Starts a saved batch (or finds its run) and confirms only its events.
    /// `resend`: the batch was saved before (its start may have reached the
    /// runtime), so the runtime is asked first (K8.11).
    pub(super) fn send_wake(&self, project: &Project, batch: crate::wake_batches::WakeBatch, resend: bool) -> MissionsResult<()> {
        let found = match (&batch.state, batch.run_id.clone()) {
            (crate::wake_batches::WakeBatchState::Started, Some(run)) => Ok(Some(run)),
            _ if resend => self.ports.lookup_admission(&batch.request.project_as_saved(project), &batch.request.run_start(), &batch.request_hash),
            _ => Ok(None),
        };
        let run = match found {
            Ok(Some(run)) => run,
            Ok(None) => match self.ports.start_run(&batch.request.project_as_saved(project), &batch.request.run_start()) {
                Ok(run) => run,
                Err(error) => return self.wake_refused(&batch, refused_for_good(&error)),
            },
            // N2 (RV1): a lookup that fails is a refused start, counted and retried.
            Err(_) => return self.wake_refused(&batch, false),
        };
        self.wake_started(project, &batch, run)
    }

    /// A start the runtime refused: no run was born, the events stay queued
    /// in their saved batch, and it is tried again after a pause that
    /// doubles up to `WAKE_RETRY_MAX_MS`, forever. After `WAKE_REFUSED_CARD_MS`
    /// of refusals without a break the owner gets a card (RV1 A3-R2, RV2 K3).
    /// Refusals never count toward `WAKE_MAX_FAILURES`, which is for runs
    /// that started and failed.
    /// RV1 F3: a refusal that cannot pass by waiting (`for_good`: the
    /// runtime says the request itself is wrong) is not retried: the batch
    /// waits, blocked, for the owner's card, which is shown at once.
    pub(super) fn wake_refused(&self, batch: &crate::wake_batches::WakeBatch, for_good: bool) -> MissionsResult<()> {
        let now = self.ports.now_ms();
        let mut counters = self.store.watch_snapshot(&batch.workspace_id)?;
        counters.refusals = counters.refusals.saturating_add(1);
        let since = *counters.refused_since_ms.get_or_insert(now);
        if for_good {
            counters.next_wake_at_ms = None;
            self.store.wake_refused_for_good(batch, &counters)?;
            return Ok(());
        }
        let pause = WAKE_RETRY_MS.saturating_mul(1i64 << (counters.refusals - 1).min(10)).min(WAKE_RETRY_MAX_MS);
        counters.next_wake_at_ms = Some(now + pause);
        self.store.wake_refused(batch, &counters, now - since >= WAKE_REFUSED_CARD_MS)
    }

    /// The runtime has the group's run: it is started, only its events are
    /// confirmed (K8.4) and the project points at the run, in one
    /// transaction (RV1 N3, RV2 N1); the wake is watched from now.
    pub(super) fn wake_started(&self, project: &Project, batch: &crate::wake_batches::WakeBatch, run: String) -> MissionsResult<()> {
        let ws = project.workspace_id.as_str();
        self.log_wake_timing(ws, batch, &run)?;
        let (taken, started) = (batch.clone(), run.clone());
        self.store.update_project_with(ws, move |p, conn, now| {
            crate::wake_batches::wake_started_in(conn, now, &taken, &started)?;
            p.coordinator_run_id = Some(started);
            Ok(())
        })?;
        let now = self.ports.now_ms();
        // n10 E1 (K8.8): a wake is the coordinator working.
        self.store.mark_coordinator_activity(ws, now)?;
        let mut wakes = self.wakes.lock().unwrap_or_else(|p| p.into_inner());
        wakes.insert(ws.to_owned(), WakeWatch { run, quiet_since_ms: now, ..WakeWatch::default() });
        Ok(())
    }

    pub(super) fn wake_backoff(failures: u32) -> i64 {
        WAKE_BACKOFF_MS[(failures.max(1) as usize - 1).min(WAKE_BACKOFF_MS.len() - 1)]
    }

    /// Looks after the project's latest wake, the run that took the queued
    /// events. An owner message can preempt this wake and the watchdog still
    /// stops stalled work. The original run is then checked before the events
    /// can go back into the queue.
    /// The wake is followed by its own run id, so it is settled even when the
    /// owner's next turn has already taken the conversation.
    pub(super) fn watch_wake(&self, project: &Project) -> MissionsResult<()> {
        let mut wakes = self.wakes.lock().unwrap_or_else(|p| p.into_inner());
        if !wakes.contains_key(&project.workspace_id) {
            // After the app restarts: pick up the last wake that took events
            // and was not settled as failed (RV1 N3, RV2 N1: from the batches,
            // not only from the run the project points at), if it took events.
            let last = self.store.last_delivered_wake(&project.workspace_id)?.and_then(|b| b.run_id);
            let run = match (last, project.coordinator_run_id.as_deref()) {
                (Some(run), _) => run,
                (None, Some(run)) if self.store.wake_batch_for_run(run)?.is_none() => run.to_owned(),
                _ => return Ok(()),
            };
            if self.store.delivered_by(&run)?.is_empty() {
                return Ok(());
            }
            wakes.insert(project.workspace_id.clone(), WakeWatch { run, ..WakeWatch::default() });
        }
        let watch = wakes.get_mut(&project.workspace_id).expect("inserted above");
        if watch.run.is_empty() {
            return Ok(());
        }
        let run = watch.run.clone();
        let Some(seen) = self.ports.observe(&run) else { return Ok(()) };
        let now = self.ports.now_ms();
        if watch.quiet_since_ms == 0 {
            watch.quiet_since_ms = now;
        }
        // n10 A2 (K9.8, RV3 F1): inside a command the journal does not grow;
        // the wake then gets an agent's patience before its first nudge in a
        // step (twice the nudge time, 40 minutes by default), not 5 minutes.
        let wake_silent_limit = if seen.phase == Phase::Running && self.ports.step_running_ms(&run).is_some() {
            watchdog::nudge_ms(&project.settings, true).max(WAKE_SILENT_MS)
        } else {
            WAKE_SILENT_MS
        };
        match seen.phase {
            Phase::Running | Phase::Waiting | Phase::QuotaPaused => {
                // Only a running turn accrues silence.
                if seen.seq != watch.seq || seen.phase != Phase::Running {
                    watch.seq = seen.seq;
                    watch.quiet_since_ms = now;
                }
                if watch.stop.is_some() {
                    return Ok(());
                }
                watch.stop = if self.ports.owner_queued(project) {
                    Some(WakeStop::Owner)
                } else if now - watch.quiet_since_ms >= wake_silent_limit {
                    Some(WakeStop::Silent)
                } else {
                    return Ok(());
                };
                self.ports.cancel(&run);
                if let Some(after_cancel) = self.ports.observe(&run) {
                    if self.settle_wake(project, &run, &after_cancel, watch.stop.as_ref(), now)? {
                        watch.run.clear();
                    }
                }
            }
            _ => {
                if self.settle_wake(project, &run, &seen, watch.stop.as_ref(), now)? {
                    watch.run.clear();
                }
            }
        }
        Ok(())
    }

    fn settle_wake(&self, project: &Project, run: &str, seen: &Observation, stop: Option<&WakeStop>, now: i64) -> MissionsResult<bool> {
        let ws = project.workspace_id.as_str();
        match seen.phase {
            Phase::Running | Phase::Waiting | Phase::QuotaPaused => return Ok(false),
            Phase::Cancelled if stop.is_none() => {}
            _ if seen.phase == Phase::Finished || !seen.answer.trim().is_empty() => {
                let mut counters = self.store.watch_snapshot(ws)?;
                if counters.wake_failures != 0 || counters.next_wake_at_ms.is_some() {
                    counters.wake_failures = 0;
                    counters.next_wake_at_ms = None;
                    self.store.save_watch_snapshot(ws, &counters)?;
                }
            }
            _ => {
                let taken = stop.is_some() || seen.phase == Phase::Interrupted;
                if !self.ports.wake_proven_not_dispatched(run) {
                    // The run and batch stay linked. The owner can recover
                    // the original conversation before deciding to retry.
                    let mut counters = self.store.watch_snapshot(ws)?;
                    counters.wake_failures = 0;
                    counters.next_wake_at_ms = None;
                    self.store.fail_wake(ws, run, &counters, true, taken)?;
                } else if matches!(stop, Some(WakeStop::Owner)) {
                    self.store.requeue(run, true)?;
                    self.store.close_wake_of_run(run, crate::wake_batches::WakeBatchState::Failed)?;
                } else {
                    self.wake_failed(ws, run, now, taken)?;
                }
            }
        }
        Ok(true)
    }

    /// A wake that did not get through: its events go back after a pause, or
    /// after `WAKE_MAX_FAILURES` in a row go on one owner's card (A3.1). The
    /// count and the pause are in the store (K8.6).
    /// `taken` (R2-B): the wake's turn was live, see `MissionsStore::requeue`.
    pub(super) fn wake_failed(&self, workspace_id: &str, run: &str, now: i64, taken: bool) -> MissionsResult<()> {
        let mut counters = self.store.watch_snapshot(workspace_id)?;
        counters.wake_failures += 1;
        let give_up = counters.wake_failures >= WAKE_MAX_FAILURES;
        if give_up {
            counters.wake_failures = 0;
            counters.next_wake_at_ms = None;
        } else {
            counters.next_wake_at_ms = Some(now + Self::wake_backoff(counters.wake_failures));
        }
        // RV2 N3: events, batch and counters in one transaction.
        self.store.fail_wake(workspace_id, run, &counters, give_up, taken)?;
        Ok(())
    }

    /// n10 E1 (K8.10, E1.5): `T_trezire` of each event of a wake that
    /// started: event -> start of the coordinator's turn, in the app's log.
    pub(super) fn log_wake_timing(&self, workspace_id: &str, batch: &crate::wake_batches::WakeBatch, run: &str) -> MissionsResult<()> {
        let now = self.ports.now_ms();
        let ids: std::collections::HashSet<i64> = batch.event_ids.iter().copied().collect();
        for item in self.store.inbox_items(workspace_id, COORDINATOR, &ids)? {
            eprintln!("{}", text::event_timing("t_wake", item.id, &item, now - item.created_at_ms, run));
        }
        Ok(())
    }

    /// n10 E1 (K8.9, Maintainer 15 Nov: no new cards): a coordinator stopped by
    /// its plan's limit gets one row in its chat per paused run, saying what
    /// the owner can do (wait for the reset, or choose another model in that
    /// conversation, the action that already exists). It takes no wake; the
    /// events wait in the queue and no agent is stopped.
    pub(super) fn quota_row(&self, project: &Project) -> MissionsResult<()> {
        let Some(run) = project.coordinator_run_id.as_deref() else { return Ok(()) };
        if !self.ports.observe(run).is_some_and(|o| o.phase == Phase::QuotaPaused) {
            return Ok(());
        }
        let post_id = format!("{}:{run}", text::Code::CoordinatorPlanLimit.key());
        if self.store.has_post(&post_id)? || self.store.pending_inbox(&project.workspace_id, COORDINATOR)?.is_empty() {
            return Ok(());
        }
        let message_id = format!("agent-coordination:missions:{}", hex(&format!("{}\0{post_id}", project.workspace_id), 32));
        let body = text::coordinator_row(&project.coordinator_conversation_id, run, &text::Code::CoordinatorPlanLimit.marker());
        self.ports.post(project, &message_id, &body)?;
        self.store.record_post(&post_id, &project.workspace_id, COORDINATOR, Some(run), text::Code::CoordinatorPlanLimit.key(), &message_id)?;
        Ok(())
    }

    /// n10 E1 (K8.8): the app's summary of the project from the store, at
    /// the head of a wake when the coordinator's conversation is taken up
    /// again after more than `RESUME_IDLE_MS`, or for the first wake after
    /// the app started. `None` otherwise.
    /// The board line of a wake (`board::board`), from the store as it is now:
    /// the project's new tokens and every agent's group, with how long ago
    /// each running agent last moved.
    pub(super) fn board(&self, project: &Project, now: i64) -> MissionsResult<Option<String>> {
        let ws = project.workspace_id.as_str();
        let agents = self.store.agents(ws)?;
        let records = self.store.usage(ws)?;
        let new_tokens = crate::usage::view_running(project, &agents, &records, &[], &[])["newTokens"].as_u64();
        let rows: Vec<crate::board::BoardAgent> = agents
            .iter()
            .map(|agent| crate::board::BoardAgent {
                title: agent.title.clone(),
                group: crate::views::owner_status(project, agent).0,
                quiet_ms: (agent.state == AgentState::Working).then_some(agent.last_activity_at_ms).flatten().map(|at| (now - at).max(0)),
            })
            .collect();
        Ok(crate::board::board(new_tokens, &rows))
    }

    pub(super) fn resume_summary(&self, project: &Project, now: i64) -> MissionsResult<Option<String>> {
        let ws = project.workspace_id.as_str();
        let first = self.resumed.lock().unwrap_or_else(|p| p.into_inner()).insert(ws.to_owned());
        let worked = self.store.last_coordinator_activity(ws)?;
        let last = worked.into_iter().chain(self.ports.owner_message(project).and_then(|o| o.at_ms)).max();
        // A restart counts only for a coordinator the app woke or saw work
        // before it (a new project's coordinator has nothing to be reminded of).
        // n10 Z9 (Z9.4): a coordinator whose turn began before this start of
        // the app worked too, even when that turn ended with the app closed
        // (the owner closed it for the night during the first turn).
        let before_start = project.coordinator_run_id.is_some()
            && !self.begun_here.lock().unwrap_or_else(|p| p.into_inner()).contains(ws);
        let restarted = first && (worked.is_some_and(|at| at <= self.started_ms) || before_start);
        let idle = last.is_some_and(|at| now - at > RESUME_IDLE_MS);
        if !restarted && !idle {
            return Ok(None);
        }
        let agents = self.store.agents(ws)?;
        if agents.is_empty() {
            return Ok(None);
        }
        let mut rows = Vec::with_capacity(agents.len());
        for agent in &agents {
            let dims = self.dimensions_of(agent)?;
            let turn = self.store.agent_turns(ws, &agent.agent_id)?.last().map(|t| t.turn_no);
            rows.push(text::SummaryRow {
                title: agent.title.clone(),
                phase: dims.phase,
                turn,
                verification: dims.verification,
                delivery: dims.delivery,
            });
        }
        Ok(Some(text::resume_summary(&rows)))
    }
}
