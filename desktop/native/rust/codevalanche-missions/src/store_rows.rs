//! How the missions rows read back from SQLite and how one agent changes (split out of `store.rs`).

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;

use super::{no_agent, next_view_change_at, read_agent, write_agent, MissionsStore, INBOX_COLUMNS};
use crate::error::MissionsResult;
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

pub(crate) fn inbox_row(r: &Row<'_>) -> rusqlite::Result<InboxItem> {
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

/// Changes an agent inside the caller's transaction.
pub(crate) fn change_agent_in(conn: &Connection, agent_id: &str, now: i64, change: impl FnOnce(&mut Agent) -> MissionsResult<()>) -> MissionsResult<Agent> {
    let mut agent = read_agent(conn, agent_id)?
        .ok_or_else(no_agent)?;
    let before = agent.clone();
    change(&mut agent)?;
    if agent != before {
        // n10-NATIV B1-A1-revert (Maintainer, 15 Nov 2026): a new turn no
        // longer voids the pass by itself; its end does, when the
        // agent's files changed (`recheck_if_work_changed`).
        agent.revision = before.revision + 1;
        agent.updated_at_ms = next_view_change_at(conn, &agent.workspace_id, now)?;
        write_agent(conn, &agent)?;
    }
    Ok(agent)
}

/// A chat post's record, inside the caller's transaction. `false`: it was there.
pub(crate) fn insert_post(conn: &Connection, post_id: &str, workspace: &str, agent: &str, run: Option<&str>, kind: &str, message_id: &str, now: i64) -> rusqlite::Result<bool> {
    Ok(conn.execute(
        "INSERT OR IGNORE INTO missions_posts (post_id, workspace_id, agent_id, run_id, kind, message_id, created_at_ms) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![post_id, workspace, agent, run, kind, message_id, now],
    )? == 1)
}

/// Something said once (K8.6), marked in the transaction that says it. `false`: it was said.
pub(crate) fn tell_once_in(conn: &Connection, workspace: &str, key: &str, now: i64) -> rusqlite::Result<bool> {
    Ok(conn.execute(
        "INSERT OR IGNORE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, 'true', ?3)",
        params![workspace, format!("told:{key}"), now],
    )? == 1)
}

/// What was told under `key`, kept in the transaction that tells it.
pub(crate) fn set_told_in(conn: &Connection, workspace: &str, key: &str, value: &str, now: i64) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms",
        params![workspace, format!("told:{key}"), value, now],
    )?;
    Ok(())
}

/// [`MissionsStore::mark_delivered`] inside the caller's transaction.
pub(crate) fn mark_delivered_in(conn: &Connection, ids: &[i64], run_id: Option<&str>, now: i64) -> rusqlite::Result<usize> {
    let mut n = 0;
    for id in ids {
        n += conn.execute(
            "UPDATE missions_inbox SET delivered_at_ms = ?2, delivered_run_id = CASE \
             WHEN delivered_run_id LIKE 'missions-steer:refused:%' \
             THEN COALESCE('missions-steer:refused:' || ?3 || ':' || substr(delivered_run_id, -64), delivered_run_id) ELSE ?3 END \
             WHERE id = ?1 AND delivered_at_ms IS NULL",
            params![id, now, run_id],
        )?;
    }
    Ok(n)
}

impl MissionsStore {
    /// `keep_agent_value` with what goes with it, in one transaction: a text
    /// kept now is never without its account.
    pub fn keep_agent_value_with(&self, workspace_id: &str, key: &str, value: &str, with_key: &str, with: &str) -> MissionsResult<String> {
        let (ws, key, value, with_key, with) = (workspace_id.to_owned(), key.to_owned(), value.to_owned(), with_key.to_owned(), with.to_owned());
        self.transaction(move |conn, now| {
            let kept_now = conn.execute(
                "INSERT OR IGNORE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![ws, key, value, now],
            )? == 1;
            if kept_now {
                conn.execute(
                    "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                    params![ws, with_key, with, now],
                )?;
            }
            Ok(conn.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key], |r| r.get(0))?)
        })
    }

    /// An event for the Coordinator told once under `key`, with its mark. `false`: it was told.
    pub(crate) fn push_told(&self, workspace_id: &str, key: &str, kind: &str, body: &str, event: crate::model::EventKind) -> MissionsResult<bool> {
        let (ws, key, kind, body) = (workspace_id.to_owned(), key.to_owned(), kind.to_owned(), body.to_owned());
        self.transaction(move |conn, now| {
            let first = tell_once_in(conn, &ws, &key, now)?;
            if first {
                super::insert_event_row(conn, &ws, crate::model::COORDINATOR, &kind, &body, Some(event), now)?;
            }
            Ok(first)
        })
    }

    /// Keeps what was told ([`set_told_in`]) with the note that tells it, when there is one.
    pub(crate) fn push_told_values(&self, workspace_id: &str, marks: Vec<(String, String)>, kind: &str, note: Option<String>, event: crate::model::EventKind) -> MissionsResult<()> {
        let (ws, kind) = (workspace_id.to_owned(), kind.to_owned());
        self.transaction(move |conn, now| {
            for (key, value) in &marks {
                set_told_in(conn, &ws, key, value, now)?;
            }
            if let Some(note) = &note {
                super::insert_event_row(conn, &ws, crate::model::COORDINATOR, &kind, note, Some(event), now)?;
            }
            Ok(())
        })
    }

    pub fn drop_watch_values<const N: usize>(&self, workspace_id: &str, keys: [String; N]) -> MissionsResult<()> {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, _| {
            for key in &keys {
                conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key])?;
            }
            Ok(())
        })
    }

    /// The messages with these ids, in that order; one no longer kept is left out.
    pub(crate) fn inbox_rows(&self, workspace_id: &str, ids: &[i64]) -> MissionsResult<Vec<InboxItem>> {
        self.read(|c| {
            let mut stmt = c.prepare(&format!("SELECT {INBOX_COLUMNS} FROM missions_inbox WHERE workspace_id = ?1 AND id = ?2"))?;
            ids.iter().filter_map(|id| stmt.query_row(params![workspace_id, id], inbox_row).optional().transpose()).collect()
        })
    }
}
