//! Recheck the project pair and quota in the same write that delivers the message.
//! External reads (the owner's latest chat message and redaction) happen before this write.
use super::*;

pub(super) fn sent_since(conn: &Connection, from: &str, to: &str, since_ms: i64) -> rusqlite::Result<i64> {
    conn.query_row(
        "SELECT COUNT(*) FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2
         AND substr(kind, 1, length(?3)) = ?3 AND created_at_ms > ?4",
        params![to, COORDINATOR, format!("{KIND_PREFIX}{from}:"), since_ms],
        |r| r.get(0),
    )
}

pub(super) fn limit_reached(name: &str) -> MissionsError {
    refused(format!(
        "Not sent: {UNATTENDED_MAX} messages already went to \"{name}\" since the owner last wrote in either project. Tell the owner where this stands; their next message lets it go on."
    ))
}

pub(super) fn put(conn: &Connection, delivery: &Delivery, needs_grant: bool, now: i64) -> MissionsResult<()> {
    let letter = &delivery.letter;
    let known: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 AND kind = ?3)",
        params![letter.to, COORDINATOR, delivery.kind],
        |r| r.get(0),
    )?;
    if known {
        return Ok(());
    }

    let project = |id: &str| -> MissionsResult<Project> {
        crate::store::read_project(conn, id)?.ok_or_else(|| refused(include_str!("../data/agent_text/message_project_gone.txt")))
    };
    let from = project(&delivery.from)?;
    let to = project(&letter.to)?;
    Missions::may_message(&from, &to, &letter.to_name).map_err(refused)?;
    if from.coordinator_conversation_id != letter.from_chat || to.coordinator_conversation_id != letter.to_chat {
        return Err(refused(include_str!("../data/agent_text/message_chat_gone.txt")));
    }
    if needs_grant {
        let allowed: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2 AND value = '1')",
            params![delivery.from, format!("{ALLOW_PREFIX}{}", letter.to)],
            |r| r.get(0),
        )?;
        if !allowed {
            return Err(refused(include_str!("../data/agent_text/message_grant_ended.txt")));
        }
    }
    if sent_since(conn, &delivery.from, &letter.to, delivery.owner_at)? >= UNATTENDED_MAX {
        return Err(limit_reached(&letter.to_name));
    }
    crate::store::insert_event_row(conn, &letter.to, COORDINATOR, &delivery.kind, &delivery.body, Some(EventKind::ProjectMessage), now)?;
    super::transcript::record(conn, delivery, now)?;
    Ok(())
}
