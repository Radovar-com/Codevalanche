//! Facts obtained from the independently verified run journal and visible
//! conversations. Deliberately no commands, approvals, paths or instructions.
use super::{DOMAIN, HELD, KEY};
use crate::{MissionsResult, MissionsStore, Settings};
use rusqlite::{params, Connection, OptionalExtension};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

#[derive(Default)]
pub(crate) struct Gate {
    clear: AtomicBool,
    collecting: Mutex<()>,
}

#[derive(Debug)]
pub struct VisibleMission {
    pub workspace: String,
    pub tenant: String,
    pub owner: String,
    pub coordinator: String,
    pub coordinator_run: String,
    pub goal: String,
    pub agents: Vec<VisibleAgent>,
}

#[derive(Debug)]
pub struct VisibleAgent {
    pub conversation: String,
    pub title: String,
    pub run: String,
    pub answer: Option<String>,
    /// Earlier verified admissions of the same conversation, in journal order.
    pub earlier_runs: Vec<String>,
}

impl MissionsStore {
    /// Checked lazily at the first verified poll, never in the normal open path.
    /// No journal walk for ordinary opens, no SQL on subsequent polls.
    pub fn restore_pending(&self) -> MissionsResult<bool> {
        if self.restore.clear.load(Ordering::Acquire) {
            return Ok(false);
        }
        let pending = self.database().get_document(DOMAIN, KEY)?;
        if pending.as_ref().is_some_and(|doc| doc.kind != "pending.v1") {
            return Err(crate::MissionsError::conflict(
                "missions_restore_version",
                "Unknown recovery marker.",
            ));
        }
        let pending = pending.is_some();
        if !pending {
            self.restore.clear.store(true, Ordering::Release);
        }
        Ok(pending)
    }

    /// The caller must wait for journal verification. The collector does no
    /// work under the writer lock. On error the next poll (or boot) retries.
    pub fn reconcile_restore(
        &self,
        collect: impl FnOnce() -> MissionsResult<Vec<VisibleMission>>,
    ) -> MissionsResult<()> {
        if !self.restore_pending()? {
            return Ok(());
        }
        let _guard = self
            .restore
            .collecting
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !self.restore_pending()? {
            return Ok(());
        }
        // A prepared request may have run after the snapshot. Keep the
        // original receipt lookup and the existing explicit retry path, but
        // don't send it just because the owner asked a different question.
        let workspaces = self.read(|db| {
            let mut query = db.prepare(
                "SELECT DISTINCT workspace_id FROM missions_wake_batches WHERE state='prepared'",
            )?;
            let rows = query.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })?;
        for ws in workspaces {
            if let Some(batch) = self.prepared_wake(&ws)? {
                if self.blocked_wake(&ws)?.as_ref() != Some(&batch.id) {
                    self.wake_refused_for_good(&batch, &self.watch_snapshot(&ws)?)?;
                }
            }
        }
        let missions = collect()?;
        self.transaction(move |db, now| {
            let changed = db.execute(
                "DELETE FROM documents WHERE domain=?1 AND key=?2 AND kind='pending.v1'",
                [DOMAIN, KEY],
            )?;
            if changed == 1 {
                for mission in missions {
                    attach(db, now, mission)?;
                }
            }
            Ok(())
        })?;
        self.restore.clear.store(true, Ordering::Release);
        Ok(())
    }
}

fn attach(db: &Connection, now: i64, facts: VisibleMission) -> MissionsResult<()> {
    let ws = &facts.workspace;
    if [
        ws,
        &facts.tenant,
        &facts.owner,
        &facts.coordinator,
        &facts.coordinator_run,
    ]
    .iter()
    .any(|s| s.trim().is_empty())
    {
        return Ok(());
    }
    let settings = Settings {
        goal: facts.goal.chars().take(8_000).collect(),
        local_access: false,
        ..Settings::default()
    };
    let inserted = db.execute(
        "INSERT INTO missions_projects
         (workspace_id,tenant_id,owner_id,coordinator_conversation_id,lifecycle,coordinator_run_id,settings,created_at_ms,updated_at_ms)
         VALUES (?1,?2,?3,?4,'stopped',?5,?6,?7,?7)
         ON CONFLICT(workspace_id) DO NOTHING",
        params![ws, facts.tenant, facts.owner, facts.coordinator, facts.coordinator_run, crate::model::private_settings_json(&settings), now],
    )?;
    if inserted == 1 {
        db.execute(
            "INSERT OR IGNORE INTO documents(domain,key,kind,body,revision,updated_at_ms)
             VALUES ('missions.restore.paused',?1,'held.v1','true',1,?2)",
            params![ws, now],
        )?;
    }
    // The owner could already be writing by the time the journal is ready.
    // Never use a wall clock to decide whether to override a live row.
    let matches_scope: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM missions_projects WHERE workspace_id=?1 AND tenant_id=?2
         AND owner_id=?3 AND coordinator_conversation_id=?4 AND lifecycle IN ('stopped','active'))",
        params![ws, facts.tenant, facts.owner, facts.coordinator],
        |r| r.get(0),
    )?;
    if !matches_scope {
        return Ok(());
    }
    for agent in facts.agents {
        if agent.conversation == facts.coordinator
            || agent.conversation.is_empty()
            || agent.run.is_empty()
        {
            continue;
        }
        let existing: Option<(String,Option<String>)> = db
            .query_row(
                "SELECT agent_id,run_id FROM missions_agents WHERE workspace_id=?1 AND conversation_id=?2",
                params![ws, agent.conversation],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let id = match existing {
            // A separately truncated journal is not proof that this run
            // superseded the one still named in the snapshot.
            Some((_, Some(old))) if old != agent.run && !agent.earlier_runs.contains(&old) => {
                continue
            }
            Some((id, _)) => id,
            None => {
                // A hashed admission key cannot be inverted. Keep the true
                // conversation and run ids; derive only a missing local row id.
                let id = format!(
                    "agent_recovered_{}",
                    crate::engine::hex(&format!("{ws}\0{}", agent.conversation), 24)
                );
                crate::store::insert_agent_row(
                    db,
                    &crate::NewAgent {
                        agent_id: id.clone(),
                        workspace_id: ws.clone(),
                        conversation_id: agent.conversation,
                        title: agent.title.chars().take(200).collect(),
                        instructions: String::new(),
                        state: crate::AgentState::Idle,
                        worktree_path: None,
                    },
                    now,
                )?;
                db.execute(
                    "UPDATE missions_agents SET waiting_reason=?1 WHERE agent_id=?2",
                    params![HELD, id],
                )?;
                id
            }
        };
        db.execute(
            "UPDATE missions_agents SET run_id=?1, last_answer=coalesce(?2,last_answer),
             state=CASE WHEN ?2 IS NULL THEN state ELSE 'idle' END,
             updated_at_ms=max(?3,updated_at_ms+1), revision=revision+1
             WHERE agent_id=?4 AND workspace_id=?5 AND waiting_reason=?6",
            params![
                agent.run,
                agent.answer.filter(|s| !s.trim().is_empty()),
                now,
                id,
                ws,
                HELD
            ],
        )?;
    }
    Ok(())
}
