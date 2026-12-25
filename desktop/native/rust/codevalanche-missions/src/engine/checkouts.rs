//! Worktree checkouts, stopping and restarts of agent runs.
//! Moved out of `engine.rs` unchanged (28 Nov 2026); a private method is `pub(super)`, the same callers as before.

use super::*;

impl Missions {
    /// n10 H2.5 (Settings > Disk space, working copies): the agents whose own
    /// checkout could be given back: closed (done, failed or stopped) and
    /// whose run is no longer running, so no process works in the folder.
    /// Whether the copy holds work is decided when it is removed. Reads only.
    pub fn settled_checkouts(&self) -> MissionsResult<Vec<(Project, Agent)>> {
        Ok(self.checkout_reviews(|project, agent, _| Some((project.clone(), agent.clone())))?
            .into_iter().filter_map(|(_, settled)| settled).collect())
    }

    /// Read ownership and state together. A shared path or an uncertain
    /// runtime observation cannot authorize a removal.
    pub fn checkout_reviews<T>(&self, review: impl Fn(&Project, &Agent, &str) -> Option<T>)
        -> MissionsResult<Vec<(String, Option<T>)>>
    {
        let mut out = Vec::new();
        for project in self.store.projects()? {
            let agents = self.store.agents(&project.workspace_id)?;
            let mut owners = std::collections::HashMap::new();
            for path in agents.iter().filter_map(|a| a.worktree_path.as_deref()) {
                *owners.entry(path).or_insert(0usize) += 1;
            }
            for agent in &agents {
                let Some(path) = agent.worktree_path.as_deref() else { continue };
                let Some(count) = owners.remove(path) else { continue };
                let closed = matches!(agent.state, AgentState::Done | AgentState::Failed | AgentState::Cancelled);
                let eligible = closed && count == 1
                    && agent.run_id.as_deref().is_none_or(|run| {
                        self.ports.observe_known(run).is_ok_and(|seen| seen.is_none_or(|s|
                            !matches!(s.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused)))
                    });
                out.push((path.to_owned(), if eligible { review(&project, agent, path) } else { None }));
            }
        }
        Ok(out)
    }

    pub fn checkouts(&self) -> MissionsResult<Vec<(String, bool)>> {
        Ok(self.checkout_reviews(|_, _, _| Some(()))?.into_iter()
            .map(|(path, eligible)| (path, eligible.is_some())).collect())
    }

    pub fn release_settled_checkouts(&self) -> MissionsResult<Vec<String>> {
        self.release_reviewed_checkouts(|project, path| self.ports.remove_unchanged_worktree(project, path))
    }

    /// Use the same release bookkeeping for a removal bound to a Settings preview.
    pub fn release_reviewed_checkouts(&self, remove: impl Fn(&Project, &str) -> bool) -> MissionsResult<Vec<String>> {
        let mut removed = Vec::new();
        for (project, agent) in self.settled_checkouts()? {
            let path = agent.worktree_path.clone();
            let revision = agent.revision;
            let after = self.release_checkout_with(&project, agent, Some(revision), &remove)?;
            if after.worktree_path.is_none() {
                removed.extend(path);
            }
        }
        Ok(removed)
    }

    /// The agent's own checkout goes away once it changed nothing (or all it
    /// changed is in the project's branch); its next start makes a new one.
    pub(crate) fn release_unchanged_checkout(&self, project: &Project, agent: Agent) -> MissionsResult<Agent> {
        self.release_checkout_with(project, agent, None, |p, path| self.ports.remove_unchanged_worktree(p, path))
    }

    fn release_checkout_with(&self, project: &Project, agent: Agent, revision: Option<u64>,
        remove: impl FnOnce(&Project, &str) -> bool) -> MissionsResult<Agent> {
        let Some(path) = agent.worktree_path.clone() else { return Ok(agent) };
        // RV1 F1: the checkout going away is the app's doing; a pass follows
        // the agent to the files it works on next.
        let before = self.files_now(project, &agent);
        if !remove(&self.for_agent(project, &agent.agent_id), &path) {
            return Ok(agent);
        }
        let released = self.store.update_agent(&agent.agent_id, revision, |a| {
            a.worktree_path = None;
            Ok(())
        })?;
        self.follow_the_apps_change(&project.workspace_id, &released.agent_id, before, self.files_now(project, &released))?;
        Ok(released)
    }

    /// The agent's own checkout, made when it is first needed: only for an
    /// agent the coordinator started with `isolation: "worktree"`. `Err`
    /// carries the sentence the agent fails with.
    pub(super) fn worktree_for(&self, project: &Project, agent_id: &str, conversation_id: &str) -> Result<Option<String>, String> {
        if !(project.settings.local_access && project.settings.isolated_agents.contains(agent_id)) {
            return Ok(None);
        }
        // n10-G1a: the repository may be in a subfolder, chosen by the owner, or have no commit yet.
        // n10-S1: a new checkout keeps its merge base.
        let from = self.branch_before_copy(project, agent_id);
        self.checkout_by_choice(project, agent_id, conversation_id)
            .inspect(|made| if let Some(path) = made { self.remember_merge_base(&project.workspace_id, agent_id, path, from.as_deref()) })
    }

    /// 1.1.70 review #9: a turn the owner starts in the chat of an agent
    /// that asked for its own copy and has none yet (refused, or released)
    /// gets it made now, as a queued start does; the turn never falls back
    /// to the project folder. `Ok(None)`: no copy for now by the host's
    /// answer (K10.4), `Err` the sentence the turn fails with.
    pub fn checkout_for_owner_turn(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Result<Option<String>, String>> {
        // 1.1.70.2 hang: nothing to make (an agent with no copy asked for, or
        // one with its copy) never waits for the lock; under the engine's own
        // lock (a start the engine is making on this thread) it is not taken
        // again.
        let project = self.project_of(workspace_id)?;
        let Some(agent) = self.store.agent(agent_id)? else { return Ok(Ok(None)) };
        if let Some(path) = agent.worktree_path.clone() {
            return Ok(Ok(Some(path)));
        }
        if !(project.settings.local_access && project.settings.isolated_agents.contains(agent_id)) {
            return Ok(Ok(None));
        }
        let _guard = (!serial_held_here(workspace_id)).then(|| self.serial(workspace_id));
        let project = self.project_of(workspace_id)?;
        let Some(agent) = self.store.agent(agent_id)? else { return Ok(Ok(None)) };
        if let Some(path) = agent.worktree_path.clone() {
            return Ok(Ok(Some(path)));
        }
        match self.worktree_for(&project, &agent.agent_id, &agent.conversation_id) {
            Ok(Some(path)) => {
                let kept = path.clone();
                self.store.update_agent(&agent.agent_id, None, move |a| {
                    a.worktree_path = Some(kept);
                    Ok(())
                })?;
                Ok(Ok(Some(path)))
            }
            other => Ok(other),
        }
    }

    /// R2-F3: an agent whose stopped run still runs: `stopping` is its
    /// reason, and every `RESTART_STOP_MS` the run is asked to stop again
    /// (a Codex app-server that never answered its interrupt held one for
    /// 12 minutes on 1.1.69.7). Nothing is killed here.
    pub(super) fn still_stopping(&self, agent: &Agent) -> MissionsResult<()> {
        let now = self.ports.now_ms();
        let since = agent.last_activity_at_ms.unwrap_or(agent.updated_at_ms);
        let again = now - since >= RESTART_STOP_MS;
        if again {
            for run in self.other_runs_of(agent)? {
                self.ports.cancel(&run);
            }
            if let Some(run) = agent.run_id.as_deref() {
                self.ports.cancel(run);
                // F04: from here on the owner reads "not confirmed", never "stopped".
                if self.store.turn_of_run(run)?.is_some_and(|t| t.facts.get(crate::why_started::STOP_UNCONFIRMED_FACT).is_none()) {
                    self.store.add_turn_fact(run, crate::why_started::STOP_UNCONFIRMED_FACT, serde_json::json!(now))?;
                }
            }
        }
        if again || agent.waiting_reason.as_deref() != Some(STOPPING) {
            self.store.update_agent(&agent.agent_id, None, move |a| {
                a.waiting_reason = Some(STOPPING.into());
                if again || a.last_activity_at_ms.is_none() {
                    a.last_activity_at_ms = Some(now);
                }
                Ok(())
            })?;
        }
        Ok(())
    }

    /// Under the scheduling lock. Cancel everyone before considering cleanup.
    /// Owner turns, stale callbacks and terminal workers keep their copies.
    pub(super) fn stop_parallel_workers(&self, project: &Project, run_id: &str) -> MissionsResult<()> {
        let ws = &project.workspace_id;
        if project.lifecycle != Lifecycle::Active || self.store.watch_value(ws, "team-stop")?.as_deref() == Some(run_id) {
            return Ok(());
        }
        let mut stopped = Vec::new();
        for agent in self.store.agents(ws)? {
            if !project.settings.agent_merges.get(&agent.agent_id).is_some_and(|m| m["team"].is_array())
                || !matches!(agent.state, AgentState::Queued | AgentState::Starting | AgentState::Working | AgentState::Waiting) {
                continue;
            }
            if let Some(run) = agent.run_id.as_deref() {
                if self.store.turn_of_run(run)?.is_some_and(|turn| !turn.origin.engine_owned()) {
                    continue;
                }
            }
            let after = self.stop_locked(&agent, |run| self.ports.cancel(run), Some(crate::model::STOPPED_WITH_COORDINATOR))?;
            stopped.push(after);
        }
        self.store.set_watch_value(ws, "team-stop", run_id)?;
        if !stopped.is_empty() {
            self.ports.changed(project);
            for agent in stopped {
                if !agent.stopping() { self.release_stopped_worker(project, agent)?; }
            }
            let _ = self.sync_decisions(ws);
        }
        Ok(())
    }

    fn release_stopped_worker(&self, project: &Project, agent: Agent) -> MissionsResult<()> {
        if agent.state == AgentState::Cancelled && agent.worktree_path.is_some()
            && project.settings.agent_merges.get(&agent.agent_id).is_some_and(|m| m["team"].is_array() && m.get("state").is_none()
                && agent.worktree_path.as_deref().zip(m["base"]["sha"].as_str())
                    .is_some_and(|(path, start)| crate::merge::team::unchanged_copy(path, start)))
            && self.ports.conversation_admitted(project, &agent.conversation_id) == Some(false)
            && !agent.run_id.as_deref().is_some_and(|run| self.run_may_be_active(run)) {
            // The host checks ownership, outstanding work and the branch under
            // the admission gate. Failure to establish any of them keeps it.
            self.release_unchanged_checkout(project, agent)?;
        }
        Ok(())
    }

    /// R2-F3: a stopped agent whose run was still ending: once it ended the
    /// reason goes; until then the stop is sent again.
    pub(crate) fn settle_stopping(&self, project: &Project, agent: &Agent) -> MissionsResult<bool> {
        if !agent.stopping() {
            return Ok(false);
        }
        let mut said = None;
        if let Some(run) = agent.run_id.as_deref() {
            if self.run_may_be_active(run) || !self.other_runs_of(agent)?.is_empty() {
                self.still_stopping(agent)?;
                return Ok(false);
            }
            said = self.record_stopped_run(run)?;
            if self.store.turn_of_run(run)?.is_some_and(|turn| turn.facts.get(OWNER_STOPPED_AT_FACT).is_some()) {
                self.report(project, agent, Some(run), Some(Code::AgentStopped), None, true)?;
            }
        }
        let settled = self.store.update_agent(&agent.agent_id, None, move |a| {
            a.waiting_reason = None;
            if said.is_some() {
                a.last_answer = said;
            }
            Ok(())
        })?;
        self.release_stopped_worker(project, settled)?;
        Ok(true)
    }

    /// Like [`Self::run_is_active`], but a journal that cannot be read now
    /// is no proof the run ended (Astra's reverification, 4 Dec 2026): a Stop
    /// stays "stopping" until the runtime confirms the end.
    pub(crate) fn run_may_be_active(&self, run_id: &str) -> bool {
        !run_id.is_empty() && self.ports.observe_known(run_id)
            .map_or(true, |o| o.is_some_and(|o| matches!(o.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused)))
    }

    pub(crate) fn run_is_active(&self, run_id: &str) -> bool {
        !run_id.is_empty() && self.ports.observe(run_id)
            .is_some_and(|o| matches!(o.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused))
    }

    /// Stop a live turn before restarting it. Preserve an already interrupted
    /// turn in the journal so recovery does not look like an explicit Stop.
    pub(crate) fn restart(&self, project: &Project, agent: &Agent) -> MissionsResult<()> {
        // F3-V3 (RV1 P1): on settings that cannot be read nothing new starts,
        // so nothing is stopped for a restart either; the agent stays as it is.
        if project.settings.unreadable {
            return Ok(());
        }
        let old = agent.run_id.clone().unwrap_or_default();
        // F04: on pause it waits for the project instead.
        if self.paused(&project.workspace_id)? {
            if self.run_is_active(&old) {
                self.ports.cancel(&old);
            }
            return self.hold(agent).map(|_| ());
        }
        if self.run_is_active(&old) {
            self.ports.cancel(&old);
        }
        // n10 A1: the retried turn ends here unless its end was already seen.
        self.record_turn_end(&old, crate::turns::TurnEnd::Stopped, crate::turns::TurnOutcome::default())?;
        self.report(project, agent, Some(&old), Some(Code::AgentRestarted), None, false)?;
        let now = self.ports.now_ms();
        let stopping = self.store.update_agent(&agent.agent_id, None, move |a| {
            a.state = AgentState::Starting;
            a.waiting_reason = Some(RESTARTING.into());
            a.last_activity_at_ms = Some(now);
            Ok(())
        })?;
        self.continue_restart(project, &stopping)
    }

    /// Starts the restart's run once the old one no longer runs.
    pub(super) fn continue_restart(&self, project: &Project, agent: &Agent) -> MissionsResult<()> {
        // F3-V3 (RV2b N1): a restart under way when the settings broke stops
        // nothing more and starts nothing; the agent waits, as restart() does.
        if project.settings.unreadable {
            return Ok(());
        }
        let old = agent.run_id.clone().unwrap_or_default();
        if self.run_is_active(&old) {
            let now = self.ports.now_ms();
            if now - agent.last_activity_at_ms.unwrap_or(agent.updated_at_ms) >= RESTART_STOP_MS {
                self.ports.cancel(&old);
                self.store.update_agent(&agent.agent_id, None, move |a| {
                    a.last_activity_at_ms = Some(now);
                    Ok(())
                })?;
            }
            return Ok(());
        }
        // n10 Z9: a restart the runtime admitted just before the app closed
        // is taken up, not admitted again (or refused as another request
        // when a message came meanwhile). The runtime could not be asked:
        // the next poll asks again.
        match self.take_up_admitted(project, agent, Again::CutOff)? {
            Some(false) => self.relaunch(project, agent, Again::CutOff),
            Some(true) | None => Ok(()),
        }
    }

    /// Starts the agent's turn again in the same conversation, with the same
    /// model: after a short turn cut off from outside (K9.3) or after a
    /// usage-limit pause (K9.1). The agent is asked to check what it already
    /// did; messages that waited for it go with it.
    /// n10 F2 (F2.1): an agent's first prompt: its header from the engine's
    /// data (place, base, the agents working now, what "done" means), the
    /// rules, then its task.
    pub(crate) fn agent_prompt(&self, project: &Project, agent: &Agent) -> MissionsResult<String> {
        let checkout = self.work_folder(project, agent);
        let (name, folder) = self.ports.project_place(project).unwrap_or_else(|| {
            let root = match self.ports.repo_choice(project) {
                crate::repo_roots::RepoChoice::Repo { root, .. } if !root.as_os_str().is_empty() => root.display().to_string(),
                _ => "the project folder".into(),
            };
            ("this project".into(), root)
        });
        let base = self.ports.start_base(project, agent.worktree_path.as_deref());
        let mut peers: Vec<Agent> = self
            .store
            .agents(&project.workspace_id)?
            .into_iter()
            .filter(|a| a.agent_id != agent.agent_id && matches!(a.state, AgentState::Starting | AgentState::Working | AgentState::Waiting))
            .collect();
        peers.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms).then_with(|| b.agent_id.cmp(&a.agent_id)));
        let peers: Vec<String> = peers.into_iter().map(|a| a.title).collect();
        let expected = agent.expected.clone().filter(|e| !e.trim().is_empty()).unwrap_or_else(|| agent.title.clone());
        let owner_changes = self.owner_changes(project, agent);
        let copy_place = self.copy_place(project, agent);
        // n10 G4 (A6, G4.1): the facts read when its copy was made, saved
        // after `project` was read.
        let facts = self.project_of(&project.workspace_id).ok().and_then(|p| p.settings.agent_merges.get(&agent.agent_id)?.get("remote").cloned());
        let upstream = facts.as_ref().and_then(|f| f["upstream"].as_str()).map(|u| u.strip_prefix("refs/remotes/").unwrap_or(u).to_owned());
        let remote = facts.as_ref().map(|f| text::BaseRemote {
            upstream: upstream.as_deref().unwrap_or("its remote"),
            ahead: f["ahead"].as_u64().unwrap_or(0),
            behind: f["behind"].as_u64().unwrap_or(0),
            fetch_failed: f["fetch"] == "failed",
        });
        let header = text::agent_header(&text::AgentHeader {
            project: &name,
            folder: &folder,
            checkout: checkout.as_deref(),
            base: base.as_ref().map(|(b, c)| (b.as_str(), c.as_str())),
            peers: &peers,
            expected: &expected,
            zone: &self.agent_zone(project, agent),
            copy_place: copy_place.as_deref(),
            owner_changes: owner_changes.as_ref().map(|(root, files)| (root.as_str(), files.as_deref())),
            remote,
        });
        let header = self.store.keep_agent_header(&project.workspace_id, &agent.agent_id, &header)?;
        // K11.9: the memory it starts with, kept like the header so a later
        // composition of this first prompt is the same.
        let memory = self.start_memory(project, agent, &header, checkout.as_deref())?;
        Ok(text::agent_first_prompt_with_memory(&header, &memory, &agent.instructions))
    }

    pub(super) fn relaunch(&self, project: &Project, agent: &Agent, again: Again) -> MissionsResult<()> {
        let pending = self.pending_for(agent)?;
        let (key, prompt, display) = match self.relaunch_start(project, agent, again, &pending) {
            Err(error) if crate::start_memory::holds_start(&error) => {
                self.fail_start(project, agent, &error.message)?;
                return Ok(());
            }
            start => start?,
        };
        self.launch(project, agent, key, prompt, display, pending.iter().map(|i| i.id).collect(), again)?;
        Ok(())
    }

    /// The admission key, prompt and shown words of `relaunch` for these messages.
    pub(super) fn relaunch_start(&self, project: &Project, agent: &Agent, again: Again, pending: &[crate::model::InboxItem]) -> MissionsResult<(String, String, String)> {
        let old = agent.run_id.clone().unwrap_or_default();
        let (mut display, prefix) = match again {
            Again::Limit => (text::LIMIT_RESUME_PROMPT.to_owned(), "missions-resume"),
            Again::Pause => (text::PAUSE_RESUME_PROMPT.to_owned(), "missions-unpause"),
            _ => (text::RESTART_PROMPT.to_owned(), "missions-restart"),
        };
        // A new provider session may not carry an interrupted turn's history.
        let assignment = self.agent_prompt(project, agent)?;
        let mut prompt = match self.unknown_effects(agent, false)? {
            Some(first) => format!("{display}\n\n{first}\n\n{assignment}"),
            None => format!("{display}\n\n{assignment}"),
        };
        if let Some(changed) = self.memory_since_start(project, agent, &old)? {
            prompt.push_str("\n\n");
            prompt.push_str(&changed);
        }
        if let Some(owed) = self.owed_answers(agent)? {
            for text in [&mut prompt, &mut display] {
                text.push_str("\n\n");
                text.push_str(&owed);
            }
        }
        if !pending.is_empty() {
            let messages: Vec<(String, String)> = pending.iter().map(|i| (i.kind.clone(), i.body.clone())).collect();
            let follow_up = text::agent_followup_prompt(&messages);
            prompt.push_str("\n\n");
            prompt.push_str(&follow_up);
            display.push_str("\n\n");
            display.push_str(&follow_up);
        }
        let key = format!("{prefix}:{}:{old}", agent.agent_id);
        Ok((key, prompt, display))
    }
}
