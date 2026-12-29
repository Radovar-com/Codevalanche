//! A local receipt for the sending turn, written only on successful delivery.
//! Each project reads its own receipts, never the other project's conversation.
use super::*;

const PREFIX: &str = "project-sent:";

pub(super) fn record(conn: &Connection, delivery: &Delivery, now: i64) -> MissionsResult<()> {
    let letter = &delivery.letter;
    let message = if let Some(asked) = &letter.reply_to {
        // Only the original conversation and the expected peer can add an answer.
        conn.execute(
            "UPDATE missions_watch_state SET value = json_insert(value, '$.projectMessage.answers[#]', ?3)
             WHERE workspace_id = ?1 AND key = ?2 AND json_extract(value, '$.peer') = ?4
             AND json_extract(value, '$.chat') = ?5 AND json_extract(value, '$.projectMessage.kind') = 'asked'",
            params![letter.to, format!("{PREFIX}{asked}"), letter.message, delivery.from, letter.to_chat],
        )?;
        json!({"kind":"sent"})
    } else {
        json!({"kind":"asked", "message":letter.message, "answers":[]})
    };
    let id = delivery.kind.rsplit(':').next().unwrap_or_default();
    let receipt = json!({"chat":letter.from_chat, "peer":letter.to, "run":delivery.run, "title":letter.to_name, "projectMessage":message});
    conn.execute(
        "INSERT INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
        params![delivery.from, format!("{PREFIX}{id}"), receipt.to_string(), now],
    )?;
    crate::store::mark_view_changed(conn, &delivery.from, now)?;
    crate::store::mark_view_changed(conn, &letter.to, now)?;
    Ok(())
}

impl MissionsStore {
    pub(crate) fn sent_project_messages(&self, workspace: &str, count: usize) -> MissionsResult<Vec<(String, Value)>> {
        self.read(|conn| {
            let mut query = conn.prepare(
                "SELECT s.value, s.updated_at_ms FROM missions_watch_state s
                 JOIN missions_projects p USING (workspace_id)
                 WHERE s.workspace_id = ?1 AND s.key GLOB 'project-sent:*'
                 AND json_extract(s.value, '$.chat') = p.coordinator_conversation_id
                 ORDER BY s.updated_at_ms DESC, s.key DESC LIMIT ?2",
            )?;
            let mut sent = vec![];
            let mut rows = query.query(params![workspace, count as i64])?;
            while let Some(row) = rows.next()? {
                let body: String = row.get(0)?;
                let Ok(receipt) = serde_json::from_str::<Value>(&body) else { continue };
                let Some(run) = receipt["run"].as_str().filter(|s| !s.is_empty()) else { continue };
                let at: i64 = row.get(1)?;
                sent.push((run.to_owned(), json!({
                    "agentId":null, "conversationId":null, "title":receipt["title"], "event":"project_message",
                    "atMs":at, "projectMessage":receipt["projectMessage"],
                })));
            }
            sent.reverse();
            Ok(sent)
        })
    }
}
