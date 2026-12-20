//! Starting, messaging, stopping, closing and renaming agents.
//! Moved out of `engine.rs` unchanged (28 Nov 2026); a private method is `pub(super)`, the same callers as before.

use super::*;

impl Missions {
    /// `missions_start_agents`: one agent per item, queued, started within the
    /// parallel limit. Idempotent per tool call (`call_id`).
    pub fn start_agents(
        &self,
        workspace_id: &str,
        call_id: &str,
        items: Vec<(String, String)>,
    ) -> MissionsResult<Vec<Agent>> {
        self.start_agents_in_run(workspace_id, call_id, None, items)
    }

    /// `start_agents` from the coordinator turn `run_id`: each agent remembers
    /// the turn that started it, so the coordinator's answer shows one live
    /// card per agent it started (owner, 8 Nov 2026: "like Claude's threads").
    pub fn start_agents_in_run(
        &self,
        workspace_id: &str,
        call_id: &str,
        run_id: Option<&str>,
        items: Vec<(String, String)>,
    ) -> MissionsResult<Vec<Agent>> {
        let items = items.into_iter().enumerate().map(|(index, (title, instructions))| (index, title, instructions)).collect();
        self.start_agents_at(workspace_id, call_id, run_id, items)
    }

    /// `start_agents_in_run` where each agent comes with its place in the
    /// call (n10 F1.1: an agent left out keeps the others' ids as they were).
    pub(crate) fn start_agents_at(
        &self,
        workspace_id: &str,
        call_id: &str,
        run_id: Option<&str>,
        items: Vec<(usize, String, String)>,
    ) -> MissionsResult<Vec<Agent>> {
        if items.is_empty() || items.len() > AGENTS_PER_CALL {
            return Err(invalid(format!("Give between 1 and {AGENTS_PER_CALL} agents.")));
        }
        for (_, title, instructions) in &items {
            if title.trim().is_empty() || title.chars().count() > TITLE_MAX {
                return Err(invalid(format!("Each agent needs a title of 1 to {TITLE_MAX} characters.")));
            }
            if instructions.trim().is_empty() || instructions.chars().count() > INSTRUCTIONS_MAX {
                return Err(invalid(format!(
                    "Each agent needs instructions of 1 to {INSTRUCTIONS_MAX} characters."
                )));
            }
        }
        // Network work must never hold the engine lock used by Stop/messages.
        self.prepare_remotes_before_start(workspace_id, call_id, items.len())?;
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        // F3-V3: no new agent on settings that cannot be read.
        if project.settings.unreadable {
            return Err(crate::store::settings_unreadable_no_start());
        }
        if project.lifecycle == Lifecycle::Archived {
            return Err(MissionsError::conflict(
                "projects_archived",
                "This project is archived; agents cannot be started.",
            ));
        }
        self.reopen_if_finished(&project)?;
        let mut made = vec![];
        for (index, title, instructions) in items {
            let agent_id = crate::models::agent_id_of(workspace_id, call_id, index);
            if let Some(existing) = self.store.agent(&agent_id)? {
                made.push(existing);
                continue;
            }
            let title = clean(&title);
            let conversation_id = self.ports.create_conversation(&project, &title, &agent_id)?;
            // n10 Z9: the agent's row is written before its own checkout is
            // made, so an app that closes in between leaves no checkout
            // without its agent's card: the agent's start makes (or finds)
            // the checkout, as it does after a refused one.
            let inserted = self.store.insert_agents(vec![NewAgent {
                agent_id: agent_id.clone(),
                workspace_id: workspace_id.into(),
                conversation_id: conversation_id.clone(),
                title,
                instructions: clean(&instructions),
                state: AgentState::Queued,
                worktree_path: None,
            }])?;
            // 1.1.73.4 (Maintainer's probe, 22 Nov 2026): the agent's own copy is
            // made when it starts, never here. Copies of a large repository
            // took almost two minutes each, one after another, and held the
            // Coordinator's tool call (and its answers to the owner) for over
            // three minutes. The call now returns at once with the agents
            // queued; the poll makes their copies side by side
            // (`prepare_checkouts`), and a refused copy fails the agent with
            // its reason as before ("Try again" makes it again).
            made.extend(inserted);
        }
        // n10 E1 (K8.1): which call started each agent, so the last one to
        // end wakes the coordinator at once ("all of them finished").
        for agent in &made {
            self.store.record_call(workspace_id, &agent.agent_id, call_id)?;
        }
        if let Some(run) = run_id.map(str::trim).filter(|r| !r.is_empty()) {
            for agent in &made {
                self.store.record_post_with_wake(
                    &format!("{STARTED_POST}:{}", agent.agent_id),
                    workspace_id,
                    &agent.agent_id,
                    Some(run),
                    STARTED_POST,
                    "",
                    None,
                )?;
            }
        }
        self.schedule_soon(&project)?;
        self.ports.changed(&project);
        made.into_iter()
            .map(|a| Ok(self.store.agent(&a.agent_id)?.unwrap_or(a)))
            .collect()
    }

    /// An agent by id, conversation id, conversation link or exact title.
    pub fn resolve(&self, workspace_id: &str, reference: &str) -> MissionsResult<Agent> {
        let reference = reference.trim();
        let reference = reference.strip_prefix(text::LINK_PREFIX).unwrap_or(reference);
        let agents = self.store.agents(workspace_id)?;
        let found = agents
            .iter()
            .find(|a| a.agent_id == reference || a.conversation_id == reference)
            .or_else(|| {
                let same: Vec<&Agent> = agents.iter().filter(|a| a.title.eq_ignore_ascii_case(reference)).collect();
                (same.len() == 1).then(|| same[0])
            });
        found.cloned().ok_or_else(|| {
            MissionsError::not_found(
                "missions_agent_not_found",
                "There is no agent with that id in this project. Call missions_list_agents for the ids.",
            )
        })
    }

    /// `missions_message_agent`.
    pub fn message_agent_identified(
        &self, workspace_id: &str, reference: &str, message: &str, correction: bool, identity: Option<&str>,
    ) -> MissionsResult<(Agent, Delivery)> {
        self.message_agent_claiming(workspace_id, reference, message, correction, identity, None)
    }

    /// `claim`: the agent revision the owner's view was read at, taken in the
    /// same transaction that leaves the message (Reopen, Verify again).
    pub(crate) fn message_agent_claiming(
        &self, workspace_id: &str, reference: &str, message: &str, correction: bool, identity: Option<&str>, claim: Option<u64>,
    ) -> MissionsResult<(Agent, Delivery)> {
        self.message_agent_claiming_with(workspace_id, reference, message, correction, identity, claim, None)
    }

    /// `message_agent_claiming` with one more write in the transaction that leaves the message.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn message_agent_claiming_with(
        &self, workspace_id: &str, reference: &str, message: &str, correction: bool, identity: Option<&str>, claim: Option<u64>,
        extra: Option<crate::store::InTransaction>,
    ) -> MissionsResult<(Agent, Delivery)> {
        self.retry_lessons(workspace_id);
        if message.trim().is_empty() || message.chars().count() > MESSAGE_MAX {
            return Err(invalid(format!("The message must have 1 to {MESSAGE_MAX} characters.")));
        }
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        let agent = self.resolve(workspace_id, reference)?;
        // n10 F1.7: words that cannot reach the agent are not queued, and the
        // agent is not restarted into a conversation that no longer exists.
        if project.lifecycle == Lifecycle::Archived {
            return Ok((agent, Delivery::Failed(NOT_DELIVERED_ARCHIVED)));
        }
        if agent.waiting_reason.as_deref() == Some(crate::model::DELETED_BY_OWNER) {
            return Ok((agent, Delivery::Failed(NOT_DELIVERED_DELETED)));
        }
        // SOL-24n 0035 (D20, Maintainer's yes 25 Nov 2026): the coordinator, woken by the owner's Stop, sent
        // "Proceeding with the next task" and started the agent again. Until the owner writes to the
        // coordinator after the stop, the coordinator's words do not reach it. 0036: only the coordinator's
        // tool call carries an identity; the owner's own Reopen and "Verify again" go through here too.
        if identity.is_some() && self.owner_stop_unanswered(&project, &agent)? {
            return Ok((agent, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER)));
        }
        let kind = if correction { "correction" } else { "queue" };
        if correction {
            if let Some(delivery) = self.correction_delivery(&project, &agent, message, identity)? {
                return Ok((self.store.agent(&agent.agent_id)?.unwrap_or(agent), delivery));
            }
        }
        let (delivery, requeue): (Delivery, Option<Box<dyn FnOnce(&mut Agent) + Send>>) = match agent.state {
            AgentState::Starting | AgentState::Working => (Delivery::Queued, None),
            AgentState::Waiting if agent.waiting_reason.as_deref() != Some("watchdog") => (Delivery::Queued, None),
            AgentState::Queued => (Delivery::Started, None),
            AgentState::Waiting | AgentState::Idle | AgentState::Done | AgentState::Failed | AgentState::Cancelled => {
                // The coordinator's words, arriving while a turn the owner started in the agent's chat
                // still runs: they wait behind it, and the agent remembers why (see `start_queued`).
                let behind_owner_turn = identity.is_some() && agent.state == AgentState::Idle && self.direct_turn_running(&agent)?;
                // Queued in the transaction that leaves the message (Astra, 4 Dec 2026).
                (Delivery::Started, Some(Box::new(move |a: &mut Agent| {
                    a.state = AgentState::Queued;
                    // 1.1.70 review #6: only a stop still ending stays one; a
                    // message never turns a running turn into a stop.
                    a.waiting_reason = if behind_owner_turn {
                        Some(crate::model::BEHIND_OWNER_TURN.to_owned())
                    } else {
                        a.waiting_reason.take().filter(|r| r == STOPPING)
                    };
                })))
            }
        };
        let inbox_id = self.store.push_inbox_claiming_with(workspace_id, &agent.agent_id, kind, message, claim, requeue, project.finished(), extra)?;
        #[cfg(test)]
        if crate::store::CRASH_AFTER_MESSAGE_KEPT.lock().unwrap_or_else(|p| p.into_inner()).as_deref() == Some(message) {
            return Err(MissionsError::conflict("test_fault", "the app stopped right after the message was kept"));
        }
        let delivery = if delivery == Delivery::Started && project.settings.unreadable { Delivery::HeldUnreadable } else { delivery };
        if delivery == Delivery::Queued {
            self.post_waiting_message(&project, &agent, inbox_id, message);
        }
        self.schedule_soon(&project)?;
        self.ports.changed(&project);
        Ok((self.store.agent(&agent.agent_id)?.unwrap_or(agent), delivery))
    }

    /// A caller without a native tool-call identity starts a new message.
    /// SOL-24n: words that wait for the agent's next turn show in its chat at
    /// once, as the Coordinator's (`missions-queued:<inbox id>`), so the screen
    /// never hides a message that was sent. A chat that cannot be written never
    /// undoes the queueing.
    pub(crate) fn post_waiting_message(&self, project: &Project, agent: &Agent, inbox_id: i64, body: &str) {
        let _ = self.ports.post_in(project, &agent.conversation_id, &format!("{MISSIONS_QUEUED}{inbox_id}"), body);
    }

    pub fn message_agent(&self, workspace_id: &str, reference: &str, message: &str, correction: bool) -> MissionsResult<(Agent, Delivery)> {
        self.message_agent_identified(workspace_id, reference, message, correction, None)
    }

    pub fn list_agents(&self, workspace_id: &str) -> MissionsResult<Vec<Agent>> {
        self.project_of(workspace_id)?;
        self.store.agents(workspace_id)
    }

    /// The owner's latest words, marked for an agent (`attach_owner_message`).
    pub fn owner_words(&self, workspace_id: &str) -> MissionsResult<String> {
        let project = self.project_of(workspace_id)?;
        match self.ports.owner_message(&project) {
            Some(owner) if !owner.text.trim().is_empty() => Ok(text::owner_words(&text::bound(&owner.text, OWNER_WORDS_MAX))),
            _ => Err(invalid("There is no message from the owner in this chat to attach.")),
        }
    }

    /// Read-only list of active conversations in this workspace started directly
    /// by the owner (excluding the Coordinator itself and mission-owned workers).
    pub fn owner_project_tasks(&self, project: &Project, agents: &[Agent]) -> Vec<serde_json::Value> {
        let managed: std::collections::HashSet<&str> = agents
            .iter()
            .map(|a| a.conversation_id.as_str())
            .chain(std::iter::once(project.coordinator_conversation_id.as_str()))
            .collect();
        self.ports
            .owner_project_tasks(project)
            .into_iter()
            .filter(|row| {
                row["conversationId"]
                    .as_str()
                    .is_some_and(|cid| !cid.is_empty() && !managed.contains(cid))
            })
            .collect()
    }

    /// Read-only fallback for `missions_read_agent` when the Coordinator asks to
    /// inspect an owner-started task in the same workspace by conversationId or title.
    pub fn read_owner_project_task(
        &self,
        workspace_id: &str,
        reference: &str,
        limit: Option<usize>,
    ) -> MissionsResult<Option<(serde_json::Value, Vec<ChatRow>)>> {
        let trimmed = reference.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        let project = self.project_of(workspace_id)?;
        let agents = self.store.agents(workspace_id)?;
        let needle = trimmed.to_lowercase();
        let matched = self.owner_project_tasks(&project, &agents).into_iter().find(|row| {
            row["conversationId"].as_str() == Some(trimmed)
                || row["title"].as_str().is_some_and(|t| t.trim().to_lowercase() == needle)
        });
        let Some(task) = matched else {
            return Ok(None);
        };
        let Some(cid) = task["conversationId"].as_str() else {
            return Ok(None);
        };
        let limit = limit.unwrap_or(READ_DEFAULT).clamp(1, READ_MAX);
        let rows = self.ports.read_conversation(&project, cid, limit)?;
        Ok(Some((task, rows)))
    }

    /// `missions_read_agent`: the agent, its last `limit` rows and, while it waits, its
    /// request, which is no chat row: the coordinator could not see it (ui-1145).
    pub fn read_agent(&self, workspace_id: &str, reference: &str, limit: Option<usize>) -> MissionsResult<(Agent, Vec<ChatRow>, Option<serde_json::Value>)> {
        let project = self.project_of(workspace_id)?;
        let agent = self.resolve(workspace_id, reference)?;
        let limit = limit.unwrap_or(READ_DEFAULT).clamp(1, READ_MAX);
        let rows = self.ports.read_conversation(&project, &agent.conversation_id, limit)?;
        let request = (agent.state == AgentState::Waiting).then(|| self.ports.pending_request(&project, &agent)).flatten();
        Ok((agent, rows, request))
    }

    /// `missions_stop_agent` (and the owner's stop/skip). An owner's stop is
    /// reported in the coordinator chat so the coordinator learns of it.
    pub fn stop_agent(&self, workspace_id: &str, reference: &str, by_owner: bool) -> MissionsResult<Agent> {
        self.stop_agent_at_revision(workspace_id, reference, by_owner, None)
    }

    pub(super) fn stop_agent_at_revision(&self, workspace_id: &str, reference: &str, by_owner: bool, revision: Option<u64>) -> MissionsResult<Agent> {
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        let agent = self.resolve(workspace_id, reference)?;
        if revision.is_some_and(|r| r != agent.revision) {
            return Err(MissionsError::conflict("projects_task_revision_stale", "This agent changed since the view was read."));
        }
        let stopped = self.stop_locked(&agent, |run| self.ports.cancel(run), None)?;
        if by_owner {
            // SOL-24n 0036: Stop on the card leaves the agent cancelled with no mark of who stopped it.
            if let Some(run) = stopped.run_id.as_deref() {
                self.store.add_turn_fact(run, OWNER_STOPPED_AT_FACT, serde_json::json!(self.ports.now_ms()))?;
            }
            if !stopped.stopping() {
                self.report(&project, &stopped, stopped.run_id.as_deref(), Some(Code::AgentStopped), None, true)?;
            }
        }
        // B3: the stopped agent's open requests end with it (their traces stay).
        let _ = self.sync_decisions(workspace_id);
        self.schedule_soon(&project)?;
        self.deliver_coordinator(&project)?;
        self.ports.changed(&project);
        Ok(stopped)
    }

    /// SOL-24n 0036: the owner stopped this agent (Stop in its chat, or on its card) and has not
    /// written to the coordinator since. The stop's time is its turn's end, or the time recorded
    /// by the card's Stop, never `updated_at_ms`: marking the agent read moves that.
    pub(crate) fn owner_stop_unanswered(&self, project: &Project, agent: &Agent) -> MissionsResult<bool> {
        let turn = match agent.run_id.as_deref() {
            Some(run) => self.store.turn_of_run(run)?,
            None => None,
        };
        let stopped_at = if agent.state == AgentState::Idle && agent.waiting_reason.as_deref() == Some(crate::model::STOPPED_IN_TURN) {
            Some(turn.as_ref().and_then(|t| t.ended_at_ms).unwrap_or(agent.updated_at_ms))
        } else if agent.state == AgentState::Cancelled {
            turn.as_ref()
                .and_then(|t| t.facts.get(OWNER_STOPPED_AT_FACT)?.as_array()?.iter().filter_map(serde_json::Value::as_i64).max())
        } else if agent.state == AgentState::Idle && agent.waiting_reason.is_none() {
            // 1.1.76.2 (D20 "stopped", 27 Nov 2026): the stopped turn was one the owner started by
            // writing in the agent's chat. The engine does not follow such a turn (the agent stays
            // Idle on it), so its end never marked the agent `stopped_in_turn`, and four seconds
            // after the owner's Stop the coordinator's "Proceed with the next step" started the agent
            // again. The ledger, or the runtime when the ledger has not caught up, says it was stopped.
            self.direct_turn_stopped_at(agent)?
        } else {
            None
        };
        let Some(stopped_at) = stopped_at else { return Ok(false) };
        Ok(!self.ports.owner_message(project).and_then(|owner| owner.at_ms).is_some_and(|at| at > stopped_at))
    }

    /// The agent's current run, when it is a turn the engine did not start and the agent's own CLI
    /// did not start either: the owner (or a peer) wrote in the agent's chat (`direct_turn`).
    pub(super) fn direct_turn_of(&self, agent: &Agent) -> MissionsResult<Option<crate::turns::TurnRecord>> {
        let Some(run) = agent.run_id.as_deref() else { return Ok(None) };
        Ok(self.store.turn_of_run(run)?.filter(|turn| !turn.origin.engine_owned() && turn.origin != crate::turns::TurnOrigin::Harness))
    }

    /// Whether such a turn is running now.
    pub(super) fn direct_turn_running(&self, agent: &Agent) -> MissionsResult<bool> {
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

    pub(crate) fn stop_locked(&self, agent: &Agent, cancel: impl FnOnce(&str), why: Option<&'static str>) -> MissionsResult<Agent> {
        let mut ending = false;
        // 1.1.70 review #5: an Idle agent may be running a turn the owner
        // started in its chat (`direct_turn` keeps it Idle with that run):
        // Stop stops that run too, not only the agent's row.
        let direct = agent.run_id.as_deref().is_some_and(|run| self.run_may_be_active(run));
        if agent.state.is_running() || agent.state == AgentState::Waiting || direct {
            if let Some(run) = agent.run_id.as_deref() {
                cancel(run);
                ending = self.run_may_be_active(run);
                if !ending {
                    self.record_turn_end(run, crate::turns::TurnEnd::Stopped, crate::turns::TurnOutcome::default())?;
                }
            }
        }
        self.store.discard_pending(&agent.workspace_id, &agent.agent_id)?;
        let now = self.ports.now_ms();
        self.store.update_agent(&agent.agent_id, None, move |a| {
            a.state = AgentState::Cancelled;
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

    /// `missions_close_agents`: the owner asked the coordinator to close
    /// agents whose work is over (like closing a thread). Closing keeps the
    /// conversation and never deletes anything; the agent becomes `done` and
    /// a new message reopens it. An agent still working, starting, queued or
    /// waiting is skipped with a reason unless `stop_running` is set, so the
    /// coordinator asks the owner first instead of cutting work short.
    pub fn close_agents(
        &self,
        workspace_id: &str,
        references: &[String],
        stop_running: bool,
    ) -> MissionsResult<(Vec<Agent>, Vec<(String, String)>)> {
        if references.is_empty() || references.len() > CLOSE_MAX {
            return Err(invalid(format!("Give 1 to {CLOSE_MAX} agents to close.")));
        }
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        let mut closed = vec![];
        let mut skipped = vec![];
        for reference in references {
            let agent = match self.resolve(workspace_id, reference) {
                Ok(agent) => agent,
                Err(error) => {
                    skipped.push((reference.clone(), error.message));
                    continue;
                }
            };
            if closed.iter().any(|a: &Agent| a.agent_id == agent.agent_id) {
                continue;
            }
            let active = matches!(
                agent.state,
                AgentState::Queued | AgentState::Starting | AgentState::Working | AgentState::Waiting
            );
            if agent.stopping() {
                skipped.push((agent.title.clone(), "The runtime is still stopping this agent.".into()));
                continue;
            }
            if active && !stop_running {
                skipped.push((
                    agent.title.clone(),
                    "It is still working or waiting. Ask the owner; to close it anyway, call again with stop_running: true.".into(),
                ));
                continue;
            }
            if active {
                if self.stop_locked(&agent, |run| self.ports.cancel(run), None)?.stopping() {
                    skipped.push((agent.title.clone(), "The runtime is still stopping this agent.".into()));
                    continue;
                }
            } else {
                self.store.discard_pending(&agent.workspace_id, &agent.agent_id)?;
            }
            // Maintainer, 14 Nov 2026: a failed agent read "done" once closed, and could
            // then be checked as passed and merged. A failed or stopped agent is
            // closed already: closing keeps how it ended.
            // It still reads as closed, so it leaves what can be closed.
            if matches!(agent.state, AgentState::Failed | AgentState::Cancelled) {
                let kept = self.store.update_agent(&agent.agent_id, None, |a| {
                    // An agent the owner deleted keeps saying so.
                    if a.waiting_reason.as_deref() != Some(crate::model::DELETED_BY_OWNER) {
                        a.waiting_reason = Some(crate::model::CLOSED_BY_COORDINATOR.into());
                    }
                    a.unread = false;
                    Ok(())
                })?;
                closed.push(kept);
                continue;
            }
            let done = self.store.update_agent(&agent.agent_id, None, |a| {
                a.state = AgentState::Done;
                a.waiting_reason = Some(crate::model::CLOSED_BY_COORDINATOR.into());
                a.unread = false;
                Ok(())
            })?;
            // Coordinator close is not the owner's explicit cleanup consent.
            closed.push(done);
        }
        if !closed.is_empty() {
            self.schedule_soon(&project)?;
            self.ports.changed(&project);
        }
        Ok((closed, skipped))
    }

    /// The Studio owner's explicit Close, separate from a Coordinator tool.
    /// A still-admitted or uncertain process keeps its checkout.
    pub fn close_agents_by_owner(&self, workspace_id: &str, references: &[String]) -> MissionsResult<(Vec<Agent>, Vec<(String, String)>)> {
        let (closed, skipped) = self.close_agents(workspace_id, references, false)?;
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        let mut kept = Vec::new();
        for agent in closed {
            let agent = if self.ports.conversation_admitted(&project, &agent.conversation_id) == Some(false) {
                self.release_unchanged_checkout(&project, agent)?
            } else { agent };
            kept.push(agent);
        }
        self.ports.changed(&project);
        Ok((kept, skipped))
    }

    /// `missions_reopen_agent`: a closed (or stopped, failed, finished) agent
    /// works again in the same conversation, with what to do next.
    ///
    /// `identity`: the coordinator's tool call. With it the reopen is the
    /// coordinator's word, held like its message while the owner's Stop
    /// stands (SOL-24n 0035; 1.1.82: it went through without one, so a
    /// reopen started again the agent a message could not).
    pub fn reopen_agent(&self, workspace_id: &str, reference: &str, note: Option<&str>, identity: Option<&str>) -> MissionsResult<(Agent, Delivery)> {
        let agent = self.resolve(workspace_id, reference)?;
        if !agent.state.is_closed() && agent.state != AgentState::Idle {
            return Err(invalid(format!(
                "\"{}\" is not closed (it is {}). Send it a message with missions_message_agent instead.",
                agent.title,
                agent.state.as_str()
            )));
        }
        let note = note.map(str::trim).filter(|n| !n.is_empty()).unwrap_or(REOPEN_DEFAULT);
        self.message_agent_identified(workspace_id, &agent.agent_id, note, false, identity)
    }

    /// `missions_rename_agent`: a new short title when the agent's goal changes.
    pub fn rename_agent(&self, workspace_id: &str, reference: &str, title: &str) -> MissionsResult<Agent> {
        let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
        if title.is_empty() || title.chars().count() > TITLE_MAX {
            return Err(invalid(format!("The title must have 1 to {TITLE_MAX} characters.")));
        }
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        let agent = self.resolve(workspace_id, reference)?;
        let renamed = self.store.update_agent(&agent.agent_id, None, move |a| {
            a.title = title.clone();
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(renamed)
    }
}
