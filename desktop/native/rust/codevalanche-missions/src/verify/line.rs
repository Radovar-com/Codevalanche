//! The line a check leaves in the coordinator chat.
use super::*;

impl Missions {
    /// A row in the coordinator chat and a note in its inbox (as `merge_line`).
    pub(crate) fn check_line(&self, project: &Project, agent: &Agent, key: &str, data: Value, note: &str) -> MissionsResult<()> {
        let post_id = format!("{key}:{}:{}", agent.agent_id, self.ports.now_ms());
        self.check_line_id(project, agent, key, &post_id, data, note)
    }

    pub(super) fn check_line_id(&self, project: &Project, agent: &Agent, key: &str, post_id: &str, data: Value, note: &str) -> MissionsResult<()> {
        if project.lifecycle != crate::model::Lifecycle::Active {
            return Ok(());
        }
        let message_id = format!("agent-coordination:missions:{}", crate::engine::hex(&format!("{}\0{post_id}", project.workspace_id), 32));
        let row = format!("[codevalanche:missions.{key}] {data}");
        self.ports.post(project, &message_id, &crate::text::row_body(agent, "", &row))?;
        // One write: a receipt without its note would never be told again.
        let note = (format!("{CHECK_KIND_PREFIX}{}", agent.agent_id), note.to_owned(), None);
        self.store.record_post_with_note(post_id, &project.workspace_id, &agent.agent_id, None, key, &message_id, Some(note))?;
        Ok(())
    }
}
