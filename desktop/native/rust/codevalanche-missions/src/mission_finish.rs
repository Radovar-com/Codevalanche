//! Completion is a result of the current request, not the project's end.

use crate::engine::Missions;
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, AgentState, Lifecycle, Project};
use crate::store::MissionsStore;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;

/// Called under the native conversation admission gate before reserving a new
/// run. A restart can admit chats before Missions has composed its store.
///
/// N31 (23 Dec 2026): the owner's own message (`by_owner`) to a coordinator that is off is
/// admitted: recording that turn turns the coordinator on (`on_coordinator_turn`), in the
/// same transaction, so a message refused later leaves it off. A wake, a timer, the app's
/// own turn and every turn in an agent's chat stay refused.
pub fn check_archive_admission(store: Option<&MissionsStore>, database: &Path, tenant: &str, workspace: &str, conversation: &str, by_owner: bool) -> MissionsResult<()> {
    let archived = |conn: &rusqlite::Connection| conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM missions_projects p
         WHERE p.tenant_id=?1 AND p.workspace_id=?2 AND p.lifecycle='archived'
           AND ((p.coordinator_conversation_id=?3 AND NOT ?4) OR EXISTS (
               SELECT 1 FROM missions_agents a WHERE a.workspace_id=p.workspace_id AND a.conversation_id=?3)))",
        rusqlite::params![tenant, workspace, conversation, by_owner], |row| row.get::<_, bool>(0),
    );
    let blocked = if let Some(store) = store.filter(|s| s.database().path() == database) {
        store.read(archived)?
    } else {
        if !database.try_exists().map_err(|e| MissionsError::new(503, "missions_store_unavailable", e.to_string()))? { return Ok(()); }
        let conn = rusqlite::Connection::open_with_flags(database, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        // A profile from before Missions can contain the shared database.
        let has_missions: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='missions_projects')", [], |r| r.get(0))?;
        has_missions && archived(&conn)?
    };
    if blocked {
        return Err(MissionsError::conflict("missions_conversation_archived", "Reopen the mission to start another turn."));
    }
    Ok(())
}

// A previous delivery on the same agent does not account for new edits
// the owner accepted in its checkout.
fn accepted_in_copy(project: &Project, agent: &Agent, verified: bool) -> bool {
    let Some(path) = agent.worktree_path.as_deref() else { return false };
    let settings = &project.settings;
    let merge = settings.agent_merges.get(&agent.agent_id);
    let (delivery, _) = crate::dimensions::delivery_of(merge);
    // A later check can pass while the owner declines or undoes the merge.
    if verified && delivery == "delivered" {
        return false;
    }
    if !settings.local_access || settings.accepted_files.get(&agent.agent_id).is_none_or(|files| !files.is_empty()) {
        return true;
    }
    // An empty list alone misses staged-only changes. Confirm the tracked
    // files and index against the original base or the delivered commit.
    let expected = match delivery.as_str() {
        "delivered" => merge.and_then(|m| m["commit"].as_str()),
        "none" => merge.and_then(|m| m["base"]["sha"].as_str()),
        _ => None,
    };
    expected.is_none_or(|commit| !crate::merge::checkout_at(path, commit, &[]))
}

impl Missions {
    /// `missions_finish`: what the current request has left and how what ended
    /// stands. It closes nothing: not the project, its coordinator or an agent.
    ///
    /// 23 Dec 2026: only the agents of the current request count (`requests`).
    /// Another request's work going on does not hold this one, also when this
    /// one started no agent (the note names what still works); an agent whose
    /// request is not known does, and the refusal says why. A request whose
    /// turns ended needs a passed check or owner acceptance for every result.
    /// Acceptance alone cannot deliver changes from a separate checkout.
    ///
    /// The request is that of `run`, the turn that asks: the owner may have
    /// opened another one since. A verifier's or reviewer's own work is not a
    /// result of the request; only whether it still runs counts.
    pub fn finish_mission(&self, workspace_id: &str, run: Option<&str>) -> MissionsResult<Value> {
        let _guard = self.serial(workspace_id);
        let project = self.project_of(workspace_id)?;
        if project.lifecycle != Lifecycle::Active {
            return Err(MissionsError::conflict(
                "missions_finish_inactive",
                "This mission is stopped or archived; there is nothing to finish.",
            ));
        }
        let asked = run.map(|run| self.request_of_run(workspace_id, run)).transpose()?.flatten();
        let current = asked.map_or_else(|| self.store.current_request(workspace_id), |request| Ok(Some(request)))?;
        let of = self.store.requests_by_agent(workspace_id)?;
        let elsewhere = |a: &Agent| of.get(&a.agent_id).is_some_and(|request| Some(request) != current.as_ref());
        let (others, mut own): (Vec<Agent>, Vec<Agent>) = self.store.agents(workspace_id)?.into_iter().partition(elsewhere);
        // A request that only had work of another one checked stands or falls with that work.
        let checked: Vec<&str> = own.iter().filter_map(|a| crate::cross::verifier_of(&project, &a.agent_id)).filter_map(|v| v["of"].as_str()).collect();
        let (mut concerned, others): (Vec<Agent>, Vec<Agent>) = others.into_iter().partition(|a| checked.contains(&a.agent_id.as_str()));
        own.append(&mut concerned);
        let mut left = vec![];
        for agent in &own {
            if let Some(what) = self.still_open(agent)? {
                let unsure = if of.contains_key(&agent.agent_id) { "" } else { " (the app does not know which request it belongs to)" };
                left.push(format!("\"{}\" {what}{unsure}", agent.title));
            }
        }
        if !left.is_empty() {
            return Err(MissionsError::conflict(
                "missions_finish_work_left",
                format!("Not finished: {}. Tell the owner what is left.", left.join("; ")),
            ));
        }
        let mut stands: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        let result = |a: &&Agent| crate::cross::verifier_of(&project, &a.agent_id).is_none();
        let (mut skipped, mut unseen) = (BTreeMap::new(), 0);
        for agent in own.iter().filter(result) {
            let mut how = crate::views::ended_as(&project, agent);
            if how == "verified" && self.lacks_independent_check(agent)? {
                how = "no_independent_check";
            } else if how == "verified" && project.settings.agent_merges.get(&agent.agent_id).is_some_and(|m| m["state"] == "ready" && m["asksOwner"] == true) {
                how = "waits_for_owners_merge";
            } else if agent.state == AgentState::Done
                && agent.waiting_reason.as_deref() == Some(crate::model::ACCEPTED_BY_OWNER)
                && accepted_in_copy(&project, agent, how == "verified")
            {
                how = "accepted_in_copy";
            }
            stands.entry(how).or_default().push(&agent.title);
            let details = project.settings.check_details.get(&agent.agent_id);
            if let Some(n) = details.and_then(|d| d["evidence"]["tests"]["skipped"].as_u64()).filter(|n| *n > 0 && how == "verified") {
                skipped.insert(agent.title.as_str(), n);
            }
            unseen += u64::from(self.ports.active_tasks(&agent.conversation_id).is_none());
        }
        let complete = stands.keys().all(|how| matches!(*how, "verified" | "accepted"));
        let (mut busy, mut unverified) = (vec![], 0);
        for agent in &others {
            if self.still_open(agent)?.is_some() {
                busy.push(agent.title.as_str());
            } else if result(&agent) {
                // "Are we done?" starts no agent: work that failed is said too.
                let how = crate::views::ended_as(&project, agent);
                unverified += i32::from(how == "to_verify" || own.is_empty() && matches!(how, "check_failed" | "not_checkable" | "failed"));
            }
        }
        let mut note = if own.is_empty() {
            "This request started no agent. Nothing of it is left.".to_owned()
        } else if complete {
            "The current request is complete. Tell the owner briefly what was done.".to_owned()
        } else if stands.contains_key("accepted_in_copy") {
            "The request is incomplete. Tell the owner how each result stands, as listed in agents.".to_owned()
        } else {
            "Every turn of the current request ended, but not every result is verified. Tell the owner how each one stands, as listed in agents; never say everything is done.".to_owned()
        };
        if stands.contains_key("no_independent_check") {
            note.push_str(" A check by another agent was asked for and could not be made (no_independent_check): say so. Start one with missions_start_verifier on a model that can run, or the owner accepts the work as it is.");
        }
        if stands.contains_key("waits_for_owners_merge") {
            note.push_str(" Verified work waits for the owner's Merge on its card (waits_for_owners_merge): it is not in the project yet. Say so; never merge it yourself.");
        }
        if stands.contains_key("accepted_in_copy") {
            note.push_str(" Acceptance did not merge changes from the agent's copy (accepted_in_copy). Treat them as not in the project until delivery is confirmed. Respect any merge refusal. The owner can reopen the agent for corrections and verification.");
        }
        if !skipped.is_empty() {
            note.push_str(" Some tests were skipped (skippedTests): name them as not run, never as passed.");
        }
        if unseen > 0 {
            note.push_str(&format!(" The app cannot see background work of {unseen} agent(s)."));
        }
        if !busy.is_empty() {
            note.push_str(&format!(" {} agent(s) still work on another request ({}); say so.", busy.len(), busy.join(", ")));
        }
        if unverified > 0 {
            note.push_str(&format!(" {unverified} result(s) of other requests are not verified: do not call the whole project done."));
        }
        note.push_str(" The project, coordinator and agents stay available for the next message.");
        Ok(json!({"ok": true, "requestComplete": complete, "state": if complete { "complete" } else { "ended_to_verify" },
            "agents": stands, "skippedTests": skipped, "workingOnOtherRequests": busy.len(), "finished": false, "closed": [], "note": note}))
    }

    /// F10: a check by another agent was asked for and could not be made, and
    /// none was made since. It holds through the corrections of that work, and
    /// ends once a later turn begins something new after a pass.
    fn lacks_independent_check(&self, agent: &Agent) -> MissionsResult<bool> {
        let marked = self.store.watch_value(&agent.workspace_id, &format!("{}{}", crate::cross::NO_VERIFIER, agent.agent_id))?.filter(|run| !run.is_empty());
        let Some(run) = marked else { return Ok(false) };
        let turns = self.store.agent_turns(&agent.workspace_id, &agent.agent_id)?;
        let (Some(asked), Some(last)) = (turns.iter().find(|t| t.run_id == run), turns.last()) else { return Ok(agent.run_id.as_deref() == Some(run.as_str())) };
        let checks = self.store.agent_checks(&agent.workspace_id, &agent.agent_id)?;
        Ok(!checks.iter().filter(|c| c.outcome == "passed").any(|c| c.turn_no.is_some_and(|turn| turn >= asked.turn_no
            && (turn < last.turn_no || matches!(c.kind.as_deref(), Some("cross" | "review"))))))
    }

    /// What an agent still does, in words, or `None` when nothing of it runs.
    fn still_open(&self, agent: &Agent) -> MissionsResult<Option<&'static str>> {
        Ok(if agent.quota_paused() {
            Some("is paused at its usage limit and goes on when it resets")
        } else if agent.paused_with_project() {
            Some("is paused with the project and goes on when the owner resumes it")
        } else if agent.stopping() {
            Some("is still stopping")
        } else if agent.state == AgentState::Waiting {
            Some("waits for the owner")
        } else if matches!(agent.state, AgentState::Queued | AgentState::Starting | AgentState::Working) {
            Some("is still working")
        } else if self.direct_turn_running(agent)? {
            Some("is still working on the owner's message in its own chat")
        } else if self.ports.active_tasks(&agent.conversation_id).is_some_and(|tasks| tasks > 0) {
            // A harness that cannot count them is said in the answer's note, never taken for none.
            Some("still has work in the background")
        } else if self.dimension_input(agent)?.0.has_unknown_open_turn {
            Some("has a turn whose state the app cannot read, so it may still be working")
        } else {
            None
        })
    }

    /// The owner's Reopen on a finished or closed (archived) mission (owner,
    /// 9 Nov 2026: "if we close it we can reopen it"). Agents stay as they
    /// are; the coordinator takes the owner's next message.
    pub fn reopen_mission(&self, workspace_id: &str) -> MissionsResult<Project> {
        let _guard = self.serial(workspace_id);
        let project = self.project_of(workspace_id)?;
        if !project.finished() && project.lifecycle != Lifecycle::Archived {
            return Ok(project);
        }
        let project = self.store.update_project(workspace_id, |p| {
            p.settings.finished_at_ms = None;
            if p.lifecycle == Lifecycle::Archived {
                p.lifecycle = Lifecycle::Active;
            }
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(project)
    }

    /// New work clears a finished mark written by an older build.
    pub(crate) fn reopen_if_finished(&self, project: &Project) -> MissionsResult<()> {
        if project.finished() {
            self.store.update_project(&project.workspace_id, |p| {
                p.settings.finished_at_ms = None;
                Ok(())
            })?;
        }
        Ok(())
    }
}
