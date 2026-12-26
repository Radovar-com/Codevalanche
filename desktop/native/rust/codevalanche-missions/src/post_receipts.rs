//! The receipt of a line told once, kept only together with the Coordinator's
//! note about it.

use rusqlite::params;

use crate::model::{EventKind, COORDINATOR};
use crate::store::{insert_event_row, MissionsStore};
use crate::MissionsResult;

impl MissionsStore {
    /// Commit the receipt and its optional wake together. The receipt suppresses
    /// later retries, so it must never outlive a failed inbox insert.
    pub(crate) fn record_post_with_wake(
        &self,
        post_id: &str,
        workspace_id: &str,
        agent_id: &str,
        run_id: Option<&str>,
        kind: &str,
        message_id: &str,
        wake: Option<(String, EventKind)>,
    ) -> MissionsResult<bool> {
        let note = wake.map(|(body, event)| (agent_id.to_owned(), body, Some(event)));
        self.record_post_with_note(post_id, workspace_id, agent_id, run_id, kind, message_id, note)
    }

    /// `record_post_with_wake` for a note of any inbox kind: `(kind, body, event)`.
    pub(crate) fn record_post_with_note(
        &self,
        post_id: &str,
        workspace_id: &str,
        agent_id: &str,
        run_id: Option<&str>,
        kind: &str,
        message_id: &str,
        note: Option<(String, String, Option<EventKind>)>,
    ) -> MissionsResult<bool> {
        let row = (
            post_id.to_owned(),
            workspace_id.to_owned(),
            agent_id.to_owned(),
            run_id.map(str::to_owned),
            kind.to_owned(),
            message_id.to_owned(),
        );
        self.transaction(move |conn, now| {
            let inserted = conn.execute(
                "INSERT OR IGNORE INTO missions_posts (post_id, workspace_id, agent_id, run_id, kind, message_id, created_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![row.0, row.1, row.2, row.3, row.4, row.5, now],
            )? == 1;
            if let Some((kind, body, event)) = note.filter(|_| inserted) {
                insert_event_row(conn, &row.1, COORDINATOR, &kind, &body, event, now)?;
            }
            Ok(inserted)
        })
    }
}
