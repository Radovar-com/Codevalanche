//! Completion is a result of the current request, not the project's end.

use crate::engine::Missions;
use crate::error::{MissionsError, MissionsResult};
use crate::model::{Agent, AgentState, Lifecycle, Project};
use crate::store::MissionsStore;
use std::path::Path;

/// Called under the native conversation admission gate before reserving a new
/// run. A restart can admit chats before Missions has composed its store.
pub fn check_archive_admission(store: Option<&MissionsStore>, database: &Path, tenant: &str, workspace: &str, conversation: &str) -> MissionsResult<()> {
    let archived = |conn: &rusqlite::Connection| conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM missions_projects p
         WHERE p.tenant_id=?1 AND p.workspace_id=?2 AND p.lifecycle='archived'
           AND (p.coordinator_conversation_id=?3 OR EXISTS (
               SELECT 1 FROM missions_agents a WHERE a.workspace_id=p.workspace_id AND a.conversation_id=?3)))",
        rusqlite::params![tenant, workspace, conversation], |row| row.get::<_, bool>(0),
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

impl Missions {
    /// `missions_finish` is retained for existing coordinator sessions. It
    /// checks that the current request has no work left, without closing the
    /// project, its coordinator or its agents. Explicit closing stays separate.
    pub fn finish_mission(&self, workspace_id: &str) -> MissionsResult<(Project, Vec<Agent>)> {
        let _guard = self.serial();
        let project = self.project_of(workspace_id)?;
        if project.lifecycle != Lifecycle::Active {
            return Err(MissionsError::conflict(
                "missions_finish_inactive",
                "This mission is stopped or archived; there is nothing to finish.",
            ));
        }
        let agents = self.store.agents(workspace_id)?;
        let left: Vec<String> = agents
            .iter()
            .filter(|a| a.stopping() || matches!(a.state, AgentState::Queued | AgentState::Starting | AgentState::Working | AgentState::Waiting))
            .map(|a| {
                let what = if a.quota_paused() {
                    "is paused at its usage limit and goes on when it resets"
                } else if a.state == AgentState::Waiting {
                    "waits for the owner"
                } else {
                    "is still working"
                };
                format!("\"{}\" {what}", a.title)
            })
            .collect();
        if !left.is_empty() {
            return Err(MissionsError::conflict(
                "missions_finish_work_left",
                format!("Not finished: {}. Tell the owner what is left.", left.join("; ")),
            ));
        }
        Ok((project, vec![]))
    }

    /// The owner's Reopen on a finished or closed (archived) mission (owner,
    /// 9 Nov 2026: "if we close it we can reopen it"). Agents stay as they
    /// are; the coordinator takes the owner's next message.
    pub fn reopen_mission(&self, workspace_id: &str) -> MissionsResult<Project> {
        let _guard = self.serial();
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
