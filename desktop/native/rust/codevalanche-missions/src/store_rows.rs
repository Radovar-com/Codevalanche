//! How the missions rows read back from SQLite (split out of `store.rs`, by move only).

use rusqlite::Row;
use serde_json::Value;

use crate::model::{Agent, AgentState, InboxItem};

pub(super) fn json_opt(text: Option<String>) -> Option<Value> {
    text.and_then(|t| serde_json::from_str(&t).ok())
}

pub(super) fn agent_row(r: &Row<'_>) -> rusqlite::Result<Agent> {
    Ok(Agent {
        agent_id: r.get(0)?,
        workspace_id: r.get(1)?,
        conversation_id: r.get(2)?,
        title: r.get(3)?,
        instructions: r.get(4)?,
        state: AgentState::parse(&r.get::<_, String>(5)?).unwrap_or(AgentState::Failed),
        run_id: r.get(6)?,
        worktree_path: r.get(7)?,
        waiting_reason: r.get(8)?,
        last_answer: r.get(9)?,
        unread: r.get::<_, i64>(10)? != 0,
        restarts: r.get::<_, i64>(11)? as u32,
        nudged_at_ms: r.get(12)?,
        last_activity_at_ms: r.get(13)?,
        revision: r.get::<_, i64>(14)? as u64,
        created_at_ms: r.get(15)?,
        updated_at_ms: r.get(16)?,
        observed_seq: r.get::<_, i64>(17)? as u64,
        requirement_rev: r.get::<_, i64>(18)?.max(1) as u64,
        expected: r.get(19)?,
    })
}

pub(super) fn inbox_row(r: &Row<'_>) -> rusqlite::Result<InboxItem> {
    Ok(InboxItem {
        id: r.get(0)?,
        workspace_id: r.get(1)?,
        recipient: r.get(2)?,
        kind: r.get(3)?,
        body: r.get(4)?,
        created_at_ms: r.get(5)?,
        delivered_at_ms: r.get(6)?,
        delivered_run_id: r.get(7)?,
        // n10 E1: a type this build does not know reads as an older row.
        event: r.get::<_, Option<String>>(8)?.as_deref().and_then(crate::model::EventKind::parse),
    })
}
