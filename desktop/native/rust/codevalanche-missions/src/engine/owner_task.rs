//! The owner's task actions from the Overview (Reopen, Verify again and the rest), with
//! B4's once-per-intent key. Here so the engine file stays under its size law.

use super::*;

/// B4: `missions_watch_state` key of an owner's intent already carried out.
const INTENT_PREFIX: &str = "intent:";

/// B4: a refused task action carries the task as it is now and what changed
/// since the revision the screen read.
fn stale_task(agent: &Agent, read: u64) -> serde_json::Value {
    serde_json::json!({"assignmentId": agent.agent_id, "assignmentRevision": agent.revision, "readRevision": read,
        "state": crate::views::task_state(agent, false), "changed": ["revision", "state"]})
}

impl Missions {
    /// The owner writes to the coordinator on Automatic, so no model chosen
    /// before is the coordinator's any more, a restart's included. Told before
    /// the turn is recorded: what waits for the coordinator starts after it.
    pub fn coordinator_on_automatic(&self, workspace_id: &str, conversation_id: &str) -> MissionsResult<()> {
        let old = |p: &Project| p.coordinator_conversation_id == conversation_id && (p.model_id.is_some() || p.settings.coordinator_target.is_some());
        if !self.store.project(workspace_id)?.is_some_and(|p| old(&p)) { return Ok(()) }
        self.store.update_project(workspace_id, |p| {
            (p.model_id, p.settings.coordinator_target) = (None, None);
            Ok(())
        })?;
        Ok(())
    }

    /// The owner's task actions from the Overview (`POST projects {action:"task"}`).
    pub fn task_action(
        &self,
        workspace_id: &str,
        agent_id: &str,
        expected_revision: Option<u64>,
        action: &str,
        note: Option<&str>,
    ) -> MissionsResult<Agent> {
        self.task_action_intent(workspace_id, agent_id, expected_revision, action, note, None)
    }

    /// `task_action` with the screen's intent key (`requestId`): Reopen and
    /// Verify again take effect once per intent (B4).
    pub fn task_action_intent(
        &self,
        workspace_id: &str,
        agent_id: &str,
        expected_revision: Option<u64>,
        action: &str,
        note: Option<&str>,
        intent: Option<&str>,
    ) -> MissionsResult<Agent> {
        let agent = self.store.agent(agent_id)?.filter(|a| a.workspace_id == workspace_id).ok_or_else(|| {
            MissionsError::not_found("projects_task_not_found", "This task is not in this project.")
        })?;
        if matches!(action, "accept" | "accept_as_is") {
            #[cfg(test)]
            crate::engine_gap_tests::before_accept_write();
            return self.accepted(workspace_id, &agent, expected_revision, |a| {
                if a.stopping() || matches!(
                    a.state,
                    AgentState::Queued | AgentState::Starting | AgentState::Working | AgentState::Waiting
                ) {
                    // Accepting an active worker would orphan its run and free its slot.
                    return Err(MissionsError::conflict(
                        "projects_task_stop_required",
                        "This agent is still working. Stop it first, then accept it as is.",
                    ));
                }
                a.state = AgentState::Done;
                (a.unread, a.waiting_reason) = (false, Some(crate::model::ACCEPTED_BY_OWNER.into()));
                Ok(())
            });
        }
        // B4: the same intent again (double click, lost reply, restart) has its one effect only.
        if let Some(intent) = intent.filter(|_| matches!(action, "reopen" | "verify_again")) {
            if self.store.watch_value(workspace_id, &format!("{INTENT_PREFIX}{intent}"))?.is_some() {
                return Ok(agent);
            }
        }
        // N02: a click on a merge card says which version it was about.
        if intent.is_some() && note.is_none() && matches!(action, "merge_deliver" | "merge_with" | "merge_without") {
            return Err(MissionsError::conflict("projects_merge_changed", "The card did not say which version it showed, so nothing was merged. Read it again first."));
        }
        if let Some(expected) = expected_revision {
            if expected != agent.revision {
                return Err(MissionsError::conflict(
                    "projects_task_revision_stale",
                    "This agent changed since the view was read.",
                ).with_current(stale_task(&agent, expected)));
            }
        }
        match action {
            "stop" | "skip" => self.stop_agent_at_revision(workspace_id, agent_id, true, expected_revision),
            "mark_read" => self.store.update_agent(agent_id, None, |a| {
                a.unread = false;
                Ok(())
            }),
            "mark_unread" => self.store.update_agent(agent_id, None, |a| {
                a.unread = true;
                Ok(())
            }),
            "reopen" | "verify_again" => {
                // Audit 4 Dec: revision and message in one transaction, so a retry queues one.
                let default = if action == "reopen" {
                    REOPEN_DEFAULT
                } else {
                    "The owner asks you to verify your work again: check it carefully and report what you found."
                };
                // F10: work sent back after a failed check says what failed.
                let failed = if note.is_none_or(|n| n.trim().is_empty()) { self.what_failed(workspace_id, &agent)? } else { None };
                let failed = failed.map(|failed| format!("{default}\n\n{failed}"));
                let owner = note.is_some_and(|n| !n.trim().is_empty());
                let message = note.filter(|n| !n.trim().is_empty()).or(failed.as_deref()).unwrap_or(default);
                // B4 (5 Dec 2026): Reopen is one transaction: the transition, one
                // revision more, the owner's audit event for the coordinator, the
                // message and the intent's key. The screen sends nothing before it.
                let project = self.project_of(workspace_id)?;
                let audit = (action == "reopen" && agent.shown_state().is_closed() && project.lifecycle == Lifecycle::Active
                    && project.coordinator_run_id.is_some())
                    .then(|| crate::owner_actions::OwnerAction::Reopened.for_model_pub(&agent.title, None));
                let (ws, agent_key, key) = (workspace_id.to_owned(), format!("{}{}", crate::owner_actions::KIND_PREFIX, agent.agent_id),
                    intent.map(|i| format!("{INTENT_PREFIX}{i}")));
                let audit_body = audit.clone();
                let extra: crate::store::InTransaction = Box::new(move |conn, now| {
                    if let Some(body) = &audit_body {
                        crate::store::insert_event_row(conn, &ws, crate::model::COORDINATOR, &agent_key, body, Some(crate::model::EventKind::OwnerAction), now)?;
                    }
                    if let Some(key) = &key {
                        conn.execute(
                            "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, 'done', ?3)",
                            rusqlite::params![ws, key, now],
                        )?;
                    }
                    Ok(())
                });
                let audited = audit.is_some();
                let reopened = self.message_agent_claiming_with(workspace_id, agent_id, message, false, None, expected_revision, Some(extra), owner)?.0;
                if audited {
                    // The visible row follows the committed audit; a chat that cannot be written undoes nothing.
                    let occurrence = intent.map_or_else(|| reopened.revision.to_string(), str::to_owned);
                    let _ = self.post_owner_row(&project, &reopened, crate::owner_actions::OwnerAction::Reopened, &occurrence);
                }
                Ok(reopened)
            }
            other => self.owner_task_action(workspace_id, &agent, other, note),
        }
    }

    /// The owner accepts the work as it is now: "accepted" is said only of these contents.
    pub(crate) fn accepted(
        &self,
        workspace_id: &str,
        agent: &Agent,
        expected_revision: Option<u64>,
        accept: impl FnOnce(&mut Agent) -> MissionsResult<()> + Send + 'static,
    ) -> MissionsResult<Agent> {
        let project = self.project_of(workspace_id)?;
        let (folder, paths) = match agent.worktree_path.clone().filter(|w| std::path::Path::new(w).is_dir()) {
            Some(worktree) => { let changed = crate::merge::changed_in_checkout(&worktree); (Some(worktree), changed) }
            None => (self.ports.project_folder(&project), agent.run_id.as_deref().map(|run| self.ports.files_written(&project, run)).unwrap_or_default()),
        };
        // Read before the acceptance: a file that changes meanwhile is not one the owner accepted.
        let files = folder.map(|f| crate::verify::fingerprints(&f, &paths)).unwrap_or_default();
        let agent = self.store.update_agent(&agent.agent_id, expected_revision, accept)?;
        let id = agent.agent_id.clone();
        self.store.update_project(workspace_id, move |p| { p.settings.accepted_files.insert(id, files); Ok(()) })?;
        Ok(agent)
    }
}
