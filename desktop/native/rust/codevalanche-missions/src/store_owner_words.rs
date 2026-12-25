//! F03: the notes the owner leaves on an agent's task, as they wait and as they were taken.

use super::*;

impl MissionsStore {
    /// The owner's own words left for the project's agents, newest first: who
    /// they are for, the message, the run that took them and whether that run
    /// also took somebody else's. A correction the working turn refused keeps
    /// that receipt instead of the run that took it later, so it is known by
    /// the moment: one turn takes all its messages at once.
    pub(crate) fn owner_messages(&self, workspace_id: &str) -> MissionsResult<Vec<(String, i64, Option<String>, bool)>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare(
                "SELECT i.recipient, i.id, i.delivered_run_id, EXISTS (SELECT 1 FROM missions_inbox o WHERE o.workspace_id = i.workspace_id \
                 AND o.recipient = i.recipient AND o.kind <> i.kind AND (o.delivered_run_id = i.delivered_run_id \
                 OR (o.delivered_at_ms = i.delivered_at_ms AND o.delivered_run_id LIKE 'missions-steer:refused:%'))) \
                 FROM missions_inbox i WHERE i.workspace_id = ?1 AND i.kind = ?2 ORDER BY i.id DESC LIMIT 200",
            )?;
            let rows = stmt.query_map(params![ws, crate::model::OWNER_WORDS], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?;
            rows.collect()
        })
    }

    /// How many notes the owner ever left for this agent.
    pub(crate) fn owner_message_count(&self, workspace_id: &str, recipient: &str) -> MissionsResult<usize> {
        let (ws, to) = (workspace_id.to_owned(), recipient.to_owned());
        self.read(move |c| {
            c.query_row("SELECT COUNT(*) FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 AND kind = ?3",
                params![ws, to, crate::model::OWNER_WORDS], |r| r.get::<_, i64>(0)).map(|n| n as usize)
        })
    }
}
