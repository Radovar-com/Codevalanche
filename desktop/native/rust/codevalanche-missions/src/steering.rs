//! Native delivery has three outcomes. A transport error is never permission
//! to send the words again through another path.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SteerOutcome {
    Accepted,
    Refused,
    Unknown,
}

use crate::{
    engine::{hex, Delivery, Missions},
    Agent, AgentState, MissionsError, MissionsResult, MissionsStore, Project,
};
use rusqlite::{params, OptionalExtension};

const PREFIX: &str = "missions-steer:";

/// A reserved inbox row is kept outside the runnable queue even in old builds.
/// Its tag also survives queue delivery, so replaying a tool never dispatches it twice.
pub(crate) struct ReservedSteer {
    id: i64,
    agent: String,
    run: String,
    intent: String,
    phase: String,
    body: String,
    nudge: bool,
    handled: bool,
    fresh: bool,
}

impl ReservedSteer {
    fn tag(&self, phase: &str) -> String {
        format!("{PREFIX}{phase}:{}:{}", self.run, self.intent)
    }
    fn delivery(&self) -> Delivery {
        match self.phase.as_str() {
            "accepted" => Delivery::Steered,
            "refused" if !self.handled => Delivery::Queued,
            "pending" => Delivery::Unconfirmed,
            "obsolete" => Delivery::Failed(crate::engine::NOT_DELIVERED_SUPERSEDED),
            _ => Delivery::Handled,
        }
    }
}

fn reservation(row: &rusqlite::Row<'_>) -> rusqlite::Result<ReservedSteer> {
    let tag: String = row.get(4)?;
    let parts: Vec<_> = tag.splitn(4, ':').collect();
    if parts.len() != 4 || parts[0] != "missions-steer" {
        return Err(rusqlite::Error::InvalidQuery);
    }
    Ok(ReservedSteer {
        id: row.get(0)?,
        agent: row.get(1)?,
        body: row.get(2)?,
        nudge: row.get::<_, String>(3)? == "watchdog_nudge",
        phase: parts[1].into(),
        run: parts[2].into(),
        intent: parts[3].into(),
        handled: row.get::<_, Option<i64>>(5)?.is_some(),
        fresh: false,
    })
}

const COLUMNS: &str = "id, recipient, body, kind, delivered_run_id, delivered_at_ms";

impl MissionsStore {
    fn find_steer(&self, workspace: &str, agent: &str, intent: &str) -> MissionsResult<Option<ReservedSteer>> {
        self.read(|conn| {
            conn.query_row(
                &format!(
                    "SELECT {COLUMNS} FROM missions_inbox WHERE workspace_id=?1 AND recipient=?2 \
            AND delivered_run_id LIKE 'missions-steer:%' AND substr(delivered_run_id,-64)=?3 LIMIT 1"
                ),
                params![workspace, agent, intent],
                reservation,
            )
            .optional()
        })
    }

    fn reserve_steer(
        &self,
        workspace: &str,
        agent: &str,
        run: &str,
        body: &str,
        intent: Option<&str>,
        nudge: bool,
    ) -> MissionsResult<ReservedSteer> {
        let (workspace, agent, run, body, intent) = (
            workspace.to_owned(),
            agent.to_owned(),
            run.to_owned(),
            body.to_owned(),
            intent.map(str::to_owned),
        );
        self.transaction(move |conn, now| {
            if let Some(intent) = intent.as_deref() {
                let existing = conn.query_row(&format!("SELECT {COLUMNS} FROM missions_inbox WHERE workspace_id=?1 AND recipient=?2 \
                    AND delivered_run_id LIKE 'missions-steer:%' AND substr(delivered_run_id,-64)=?3 LIMIT 1"),
                    params![workspace, agent, intent], reservation).optional()?;
                if let Some(existing) = existing {
                    if existing.body != body {
                        return Err(MissionsError::conflict("missions_message_identity_conflict", "This tool request already names different words."));
                    }
                    return Ok(existing);
                }
            }
            conn.execute("INSERT INTO missions_inbox(workspace_id,recipient,kind,body,created_at_ms,delivered_at_ms) VALUES(?1,?2,?3,?4,?5,?5)",
                params![workspace, agent, if nudge { "watchdog_nudge" } else { "correction" }, body, now])?;
            let id = conn.last_insert_rowid();
            let intent = intent.unwrap_or_else(|| hex(&format!("missions-steer\0{workspace}\0{agent}\0{id}"), 64));
            let reserved = ReservedSteer { id, agent, run, intent, phase: "pending".into(), body, nudge, handled: true, fresh: true };
            conn.execute("UPDATE missions_inbox SET delivered_run_id=?2 WHERE id=?1", params![id, reserved.tag("pending")])?;
            Ok(reserved)
        })
    }

    fn pending_steers(&self, workspace: &str, after: i64) -> MissionsResult<Vec<ReservedSteer>> {
        self.read(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {COLUMNS} FROM missions_inbox WHERE workspace_id=?1 \
                AND delivered_run_id LIKE 'missions-steer:pending:%' AND id>?2 ORDER BY id LIMIT 64"
            ))?;
            let rows = stmt.query_map(params![workspace, after], reservation)?;
            rows.collect()
        })
    }

    fn finish_steer(&self, row: &ReservedSteer, phase: &str) -> MissionsResult<()> {
        let (agent, accepted, run, nudge) = (row.agent.clone(), phase == "accepted", row.run.clone(), row.nudge);
        let (id, before, after, queued) = (
            row.id,
            row.tag("pending"),
            row.tag(phase),
            phase == "refused" && !row.nudge,
        );
        self.transaction(move |conn, now| {
            let changed = conn.execute(
                "UPDATE missions_inbox SET delivered_run_id=?3,delivered_at_ms=?4 WHERE id=?1 AND delivered_run_id=?2",
                params![id, before, after, if queued { None } else { Some(now) }],
            )?;
            if accepted && changed != 0 {
                let workspace: Option<String> = conn.query_row("SELECT workspace_id FROM missions_agents WHERE agent_id=?1", params![agent], |r| r.get(0)).optional()?;
                if let Some(workspace) = workspace {
                    // n10-NATIV B1-A1-revert: the message voids no pass; the
                    // turn's end looks at the files. n10 A1 (K4.3): a message confirmed inside the turn
                    // is a new requirement, and that turn now answers it (also
                    // when its receipt is read after the turn ended). The
                    // app's own nudge is no message from the owner or the coordinator.
                    if !nudge {
                        let rev = crate::turns::bump_requirement(conn, &workspace, &agent, now)?;
                        conn.execute(
                            "UPDATE missions_turns SET requirement_rev = ?2 WHERE run_id = ?1",
                            params![run, rev as i64],
                        )?;
                    }
                }
            }
            Ok(())
        })
    }

    pub(crate) fn steer_unconfirmed(&self, workspace: &str, agent: &str, run: &str) -> MissionsResult<bool> {
        let prefix = format!("{PREFIX}pending:{run}:");
        self.read(|conn| conn.query_row("SELECT EXISTS(SELECT 1 FROM missions_inbox WHERE workspace_id=?1 AND recipient=?2 AND substr(delivered_run_id,1,length(?3))=?3)",
            params![workspace, agent, prefix], |r| r.get(0)))
    }
}

impl Missions {
    pub(crate) fn correction_delivery(
        &self,
        project: &Project,
        agent: &Agent,
        body: &str,
        identity: Option<&str>,
    ) -> MissionsResult<Option<Delivery>> {
        let intent = identity.map(|id| {
            hex(
                &format!(
                    "missions-correction\0{}\0{}\0{id}",
                    project.workspace_id, agent.agent_id
                ),
                64,
            )
        });
        if let Some(row) = intent
            .as_ref()
            .map(|intent| self.store.find_steer(&project.workspace_id, &agent.agent_id, intent))
            .transpose()?
            .flatten()
        {
            if row.body != body {
                return Err(MissionsError::conflict(
                    "missions_message_identity_conflict",
                    "This tool request already names different words.",
                ));
            }
            return Ok(Some(if row.phase == "pending" {
                self.deliver_reserved(project, agent, &row, true)?
            } else {
                row.delivery()
            }));
        }
        if agent.state != AgentState::Working {
            return Ok(None);
        }
        let Some(run) = agent.run_id.as_deref() else {
            return Ok(None);
        };
        let row = self.store.reserve_steer(
            &project.workspace_id,
            &agent.agent_id,
            run,
            body,
            intent.as_deref(),
            false,
        )?;
        if row.phase == "pending" {
            self.deliver_reserved(project, agent, &row, !row.fresh).map(Some)
        } else {
            Ok(Some(row.delivery()))
        }
    }

    fn deliver_reserved(
        &self,
        project: &Project,
        agent: &Agent,
        row: &ReservedSteer,
        reconcile: bool,
    ) -> MissionsResult<Delivery> {
        if agent.run_id.as_deref() != Some(&row.run) || matches!(agent.state, AgentState::Done | AgentState::Cancelled)
        {
            self.store.finish_steer(row, "obsolete")?;
            return Ok(Delivery::Failed(crate::engine::NOT_DELIVERED_SUPERSEDED));
        }
        let outcome = self.ports.steer_outcome(&row.run, &row.body, &row.intent, reconcile);
        match outcome {
            SteerOutcome::Unknown => Ok(Delivery::Unconfirmed),
            SteerOutcome::Accepted => {
                self.store.finish_steer(row, "accepted")?;
                // The words reached the running turn: the agent's chat keeps
                // them (a nudge from the watchdog is no message). A chat that
                // cannot be written never undoes the delivery.
                if !row.nudge {
                    let _ = self.ports.post_in(project, &agent.conversation_id, &format!("missions-delivered:{}:{}", row.run, row.intent), &row.body);
                }
                let (now, nudge) = (self.ports.now_ms(), row.nudge);
                self.store.update_agent(&agent.agent_id, None, move |a| {
                    // A confirmed live input gets time to be picked up before
                    // the watchdog acts on silence from before that input.
                    a.last_activity_at_ms = Some(now);
                    a.nudged_at_ms = if nudge { Some(now) } else { None };
                    Ok(())
                })?;
                self.ports.changed(project);
                Ok(Delivery::Steered)
            }
            SteerOutcome::Refused => {
                self.store.finish_steer(row, "refused")?;
                if row.nudge {
                    // n10 A2 (K9.6): a nudge the turn did not take restarts
                    // nothing; it counts as given, so "possibly stuck" follows.
                    let now = self.ports.now_ms();
                    self.store.update_agent(&agent.agent_id, None, move |a| {
                        a.nudged_at_ms = Some(now);
                        Ok(())
                    })?;
                } else {
                    // n10-NATIV T6c (RV1 N2): the turn may have ended while
                    // the CLI was still answering; the agent as stored now,
                    // not as it was before the call, decides, so the words
                    // start the next turn by themselves.
                    self.store.update_agent(&agent.agent_id, None, |a| {
                        if matches!(a.state, AgentState::Idle | AgentState::Failed) {
                            a.state = AgentState::Queued;
                            a.waiting_reason = None;
                        }
                        Ok(())
                    })?;
                    // SOL-24n: the running turn did not take it; it waits for the
                    // next turn, and the agent's chat shows that at once.
                    self.post_waiting_message(project, agent, row.id, &row.body);
                }
                self.ports.changed(project);
                Ok(Delivery::Queued)
            }
        }
    }

    pub(crate) fn reconcile_steers(&self, project: &Project) -> MissionsResult<()> {
        let after = self
            .steer_cursor
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&project.workspace_id)
            .copied()
            .unwrap_or(0);
        let mut rows = self.store.pending_steers(&project.workspace_id, after)?;
        if rows.is_empty() && after != 0 {
            rows = self.store.pending_steers(&project.workspace_id, 0)?;
        }
        for row in rows {
            self.steer_cursor
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(project.workspace_id.clone(), row.id);
            match self.store.agent(&row.agent)? {
                Some(agent) => {
                    self.deliver_reserved(project, &agent, &row, true)?;
                }
                None => self.store.finish_steer(&row, "obsolete")?,
            }
        }
        Ok(())
    }

    pub(crate) fn nudge_delivery(&self, project: &Project, agent: &Agent, run: &str) -> MissionsResult<()> {
        let intent = hex(
            &format!(
                "missions-nudge\0{}\0{}\0{run}\0{:?}\0{}\0{}",
                project.workspace_id, agent.agent_id, agent.last_activity_at_ms, agent.observed_seq, agent.restarts
            ),
            64,
        );
        let row = self.store.reserve_steer(
            &project.workspace_id,
            &agent.agent_id,
            run,
            crate::text::NUDGE,
            Some(&intent),
            true,
        )?;
        if row.phase == "pending" {
            self.deliver_reserved(project, agent, &row, !row.fresh)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod reservation_tests {
    use std::sync::{Arc, Barrier};

    #[test]
    fn concurrent_stable_intent_reservations_are_one_atomic_inbox_row() {
        let dir = tempfile::tempdir().unwrap();
        let store = crate::store_tests::open(&dir);
        store.ensure_project(crate::store_tests::project("ws")).unwrap();
        store
            .insert_agents(vec![crate::store_tests::agent("ws", "agent")])
            .unwrap();
        let barrier = Arc::new(Barrier::new(2));
        let mut threads = vec![];
        for _ in 0..2 {
            let (store, barrier) = (store.clone(), barrier.clone());
            threads.push(std::thread::spawn(move || {
                barrier.wait();
                store
                    .reserve_steer("ws", "agent", "run_1", "Use blue.", Some(&"a".repeat(64)), false)
                    .unwrap();
            }));
        }
        for thread in threads {
            thread.join().unwrap();
        }
        assert_eq!(store.pending_steers("ws", 0).unwrap().len(), 1);
    }
}
