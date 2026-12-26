//! A restored snapshot is evidence of earlier work, never a dispatch queue.
//! Run before publishing Missions to either the scheduler or restart-resume.
use crate::{MissionsResult, MissionsStore};
use codevalanche_store::{OpenReport, RecoveryCode, Store};
use std::sync::Arc;

#[path = "restore_catalog.rs"]
mod catalog;
pub(crate) use catalog::Gate;
pub use catalog::{VisibleAgent, VisibleMission};

const DOMAIN: &str = "missions.restore";
const KEY: &str = "verified-journal";

pub(crate) const HELD: &str = "held_after_restore";

// Clearing and reopening are one transaction. If a delayed internal turn
// attempts it, returning an error rolls both changes back.
pub(crate) fn reopen(db: &rusqlite::Connection, ws: &str, automatic: bool) -> MissionsResult<()> {
    let held = db.execute(
        "DELETE FROM documents WHERE domain='missions.restore.paused' AND key=?1 AND kind='held.v1'",
        [ws],
    )?;
    if automatic && held != 0 {
        return Err(crate::MissionsError::conflict(
            "missions_restore_pending",
            "Awaiting an owner turn.",
        ));
    }
    Ok(())
}

// Keep the full candidate and the existing owner choices. An explicit
// action creates a new state. Already delivered entries are never tagged.
fn hold_deliveries(conn: &rusqlite::Connection) -> codevalanche_store::Result<()> {
    let rows = {
        let mut query = conn.prepare(
            "SELECT workspace_id,settings FROM missions_projects WHERE instr(settings,'agentMerges')>0"
        )?;
        let rows = query.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (ws, raw) in rows {
        let Ok(mut settings) = serde_json::from_str::<serde_json::Value>(&raw) else {
            continue;
        };
        let Some(entries) = settings
            .get_mut("agentMerges")
            .and_then(|v| v.as_object_mut())
        else {
            continue;
        };
        let mut changed = false;
        for entry in entries.values_mut() {
            if matches!(entry["state"].as_str(), Some("waiting" | "held"))
                && entry["heldAfterRestore"] != true
            {
                entry["heldAfterRestore"] = true.into();
                changed = true;
            }
        }
        if changed {
            conn.execute(
                "UPDATE missions_projects SET settings=?1,settings_revision=settings_revision+1,revision=revision+1 WHERE workspace_id=?2",
                rusqlite::params![settings.to_string(),ws],
            )?;
        }
    }
    Ok(())
}

impl MissionsStore {
    pub fn after_open(store: Arc<Store>, report: &OpenReport) -> MissionsResult<Self> {
        let missions = Self::new(store);
        // A crash between publishing a restored database and starting
        // Missions loses OpenReport. Compare durable generations in one
        // read snapshot. No scheduling, table walk or writes on a normal boot.
        let (generation, consumed) = missions.database().read(|view| {
            let Some(token) = view.get_document("store.recovery", "generation")? else {
                return Ok((None, false));
            };
            let Some(value) = token.body.as_str().filter(|s| {
                token.kind == "generation.v1"
                    && s.len() == 32
                    && s.bytes()
                        .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
            }) else {
                return Err(codevalanche_store::StoreError::InvalidInput(
                    "Invalid restore generation".into(),
                ));
            };
            let consumed = view
                .get_document(DOMAIN, "generation")?
                .is_some_and(|seen| seen.kind == token.kind && seen.body == token.body);
            Ok((Some(value.to_owned()), consumed))
        })?;
        let legacy = matches!(
            report.recovery.as_ref().map(|r| r.code),
            Some(RecoveryCode::RestoredFromBackup)
        );
        if !consumed && (generation.is_some() || legacy) {
            missions.hold_snapshot(generation)?;
        }
        Ok(missions)
    }

    fn hold_snapshot(&self, generation: Option<String>) -> MissionsResult<()> {
        self.database().write(move |txn| {
            if let Some(id) = generation {
                // Check again under the single writer for simultaneous opens.
                if txn
                    .get_document(DOMAIN, "generation")?
                    .is_some_and(|seen| seen.kind == "generation.v1" && seen.body == id)
                {
                    return Ok(());
                }
                txn.put_document(
                    DOMAIN,
                    "generation",
                    "generation.v1",
                    &id,
                    codevalanche_store::Expect::Any,
                )?;
            }
            let conn = txn.connection();
            let now = txn.now_ms();
            txn.put_document(
                DOMAIN,
                KEY,
                "pending.v1",
                &true,
                codevalanche_store::Expect::Any,
            )?;
            // A run key and the corresponding chat row both embed the inbox
            // number. A rollback must not reuse numbers already seen outside
            // this database. Reserve a fresh range in this AUTOINCREMENT table
            // with a transaction-private sentinel, never a user row. The random
            // gap also separates independent restores of the very same copy.
            let boundary: i64 = conn.query_row(
                "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='missions_inbox'),0)
                 + (1 << 40) + (random() & ((1 << 41)-1))",
                [],
                |row| row.get(0),
            )?;
            if boundary >= (1_i64 << 53) - (1_i64 << 40) {
                return Err(codevalanche_store::StoreError::from(
                    rusqlite::Error::IntegralValueOutOfRange(0, boundary),
                ));
            }
            conn.execute(
                "INSERT INTO missions_inbox(id,workspace_id,recipient,kind,body,created_at_ms)
                 VALUES (?1,'','','restore_boundary','',?2)",
                rusqlite::params![boundary, now],
            )?;
            conn.execute("DELETE FROM missions_inbox WHERE id=?1", [boundary])?;
            // Keep the text, original ids, answers, checkouts, and evidence of any
            // prior delivery. A held message is not a receipt for a run, also
            // when it kept the identity of the tool request that left it.
            conn.execute(
                "UPDATE missions_inbox SET delivered_at_ms=?1,
                    delivered_run_id=CASE WHEN delivered_run_id LIKE 'missions-steer:refused:%' THEN ?2 ELSE coalesce(delivered_run_id,?2) END
                 WHERE delivered_at_ms IS NULL",
                rusqlite::params![now, HELD],
            )?;
            // The automation can have been created and then removed. Never
            // synthesize its id, change the answer, or retry this old request.
            conn.execute(
                "INSERT OR IGNORE INTO documents(domain,key,kind,body,revision,updated_at_ms)
                 SELECT 'missions.restore.routine',request_id,'held.v1','true',1,?1
                 FROM missions_routine_proposals WHERE state='accepted' AND routine_id IS NULL",
                [now],
            )?;
            // Finish observation of old turns in the ledger, without running
            // their outbound notifications or promoting a stale answer again.
            conn.execute(
                "UPDATE missions_turns SET facts_json = json_set(facts_json, '$.held_after_restore', json('true'))
                 WHERE ended_at_ms IS NULL OR json_extract(facts_json,'$.follow_up_pending')=1",
                [],
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO documents(domain,key,kind,body,revision,updated_at_ms)
                 SELECT 'missions.restore.paused', workspace_id,'held.v1','true',1,?1 FROM missions_projects
                 WHERE lifecycle IN ('active','stopped')",
                [now],
            )?;
            hold_deliveries(conn)?;
            crate::goal_move::hold_restored_goals(txn)?;
            // No cancellation, checkout cleanup or inferred success. A restored
            // idle agent may already have been stopped in the missing interval.
            conn.execute(
                "UPDATE missions_agents SET
                    state=CASE WHEN state='idle' THEN state ELSE 'cancelled' END,
                    waiting_reason=?1, revision=revision+1, updated_at_ms=max(?2,updated_at_ms+1)
                 WHERE state IN ('queued','starting','working','waiting')
                    OR (state='idle' AND waiting_reason IS NULL)",
                rusqlite::params![HELD, now],
            )?;
            conn.execute(
                "UPDATE missions_projects SET lifecycle='stopped', revision=revision+1,
                    updated_at_ms=max(?1,updated_at_ms+1) WHERE lifecycle='active'",
                [now],
            )?;
            Ok(())
        })?;
        Ok(())
    }
}
