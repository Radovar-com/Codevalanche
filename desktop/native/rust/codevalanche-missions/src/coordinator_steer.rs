//! 22 Dec 2026: the updates handed to the Coordinator's running turn.
//! The group and its exact words are saved before the call, so a lost receipt
//! or a closed app is settled by asking about the same delivery, never by
//! sending the words again, and never by taking them for received.
use crate::engine::{hex, Phase, WAKE_GAVE_UP};
use crate::steering::SteerOutcome;
use crate::{Missions, MissionsResult, MissionsStore, Project};
use rusqlite::params;
use serde::{Deserialize, Serialize};

/// The watch-state key of a saved group, by its delivery's identity.
const KEY: &str = "coordinator-steer:";
/// Pause between two questions about one unconfirmed delivery: each reads the
/// run's journal. It doubles up to the longest one; the run's end asks at once.
const LOOK_AGAIN_MS: i64 = 2_000;
const LOOK_AGAIN_MAX_MS: i64 = 60_000;

/// `delivered_run_id` of an update whose delivery is not settled. It is out of
/// the queue (older builds read it as delivered, as they always did).
fn tag(intent: &str) -> String {
    format!("{KEY}{intent}")
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SteeredGroup {
    pub run: String,
    pub intent: String,
    pub event_ids: Vec<i64>,
    pub message: String,
    /// The turn ended without a receipt: the updates wait on the owner's card.
    #[serde(default)]
    pub set_aside: bool,
}

/// When an unconfirmed delivery is asked about next (memory only).
#[derive(Debug, Clone, Copy)]
pub(crate) struct NextLook {
    pause_ms: i64,
    at_ms: i64,
}

impl MissionsStore {
    /// Takes the updates out of the queue for this delivery and saves its
    /// words, in one transaction. `false`: one of them is not waiting any more.
    fn reserve_group(&self, workspace: &str, group: &SteeredGroup) -> MissionsResult<bool> {
        let (ws, group) = (workspace.to_owned(), group.clone());
        self.transaction(move |conn, now| {
            for id in &group.event_ids {
                let waits: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM missions_inbox WHERE id = ?1 AND workspace_id = ?2 AND delivered_at_ms IS NULL)",
                    params![id, ws],
                    |r| r.get(0),
                )?;
                if !waits {
                    return Ok(false);
                }
            }
            for id in &group.event_ids {
                conn.execute(
                    "UPDATE missions_inbox SET delivered_at_ms = ?2, delivered_run_id = ?3 WHERE id = ?1",
                    params![id, now, tag(&group.intent)],
                )?;
            }
            save(conn, now, &ws, &group)?;
            Ok(true)
        })
    }

    pub(crate) fn steered_groups(&self, workspace: &str) -> MissionsResult<Vec<SteeredGroup>> {
        let ws = workspace.to_owned();
        self.read(move |conn| {
            let mut stmt = conn.prepare(
                "SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND substr(key, 1, length(?2)) = ?2 ORDER BY updated_at_ms, key",
            )?;
            let rows = stmt.query_map(params![ws, KEY], |r| r.get::<_, String>(0))?;
            Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?.iter().filter_map(|v| serde_json::from_str(v).ok()).collect())
        })
    }

    /// Settles a group: its updates belong to `run` (received), or go back in
    /// the queue (`None`). Only the ones still held by this delivery move.
    fn settle_group(&self, workspace: &str, group: &SteeredGroup, run: Option<&str>) -> MissionsResult<()> {
        let (ws, intent, run) = (workspace.to_owned(), group.intent.clone(), run.map(str::to_owned));
        self.transaction(move |conn, now| {
            conn.execute(
                "UPDATE missions_inbox SET delivered_run_id = ?3, delivered_at_ms = CASE WHEN ?3 IS NULL THEN NULL ELSE ?4 END \
                 WHERE workspace_id = ?1 AND delivered_run_id = ?2",
                params![ws, tag(&intent), run, now],
            )?;
            conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, tag(&intent)])?;
            Ok(())
        })
    }

    /// The turn ended and nothing says whether it got the updates: they wait
    /// on one card for the owner, with the delivery kept for a last question.
    fn set_group_aside(&self, workspace: &str, group: &SteeredGroup) -> MissionsResult<()> {
        let (ws, group) = (workspace.to_owned(), SteeredGroup { set_aside: true, ..group.clone() });
        self.transaction(move |conn, now| {
            conn.execute(
                "UPDATE missions_inbox SET delivered_run_id = ?3 WHERE workspace_id = ?1 AND delivered_run_id = ?2",
                params![ws, tag(&group.intent), WAKE_GAVE_UP],
            )?;
            conn.execute(
                "INSERT OR IGNORE INTO missions_owner_cards (workspace_id, kind, ref, event_ids, resolved, created_at_ms) VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                params![ws, crate::wake_batches::OwnerCardKind::DeliveryUnconfirmed.name(), group.intent, serde_json::to_string(&group.event_ids).unwrap_or_default(), now],
            )?;
            Ok(save(conn, now, &ws, &group)?)
        })
    }

    pub(crate) fn forget_group(&self, workspace: &str, intent: &str) -> MissionsResult<()> {
        let (ws, key) = (workspace.to_owned(), tag(intent));
        self.transaction(move |conn, _| {
            conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key])?;
            Ok(())
        })
    }
}

fn save(conn: &rusqlite::Connection, now: i64, workspace: &str, group: &SteeredGroup) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
        params![workspace, tag(&group.intent), serde_json::to_string(group).unwrap_or_default(), now],
    )?;
    Ok(())
}

impl Missions {
    /// Hands `message`, which carries the updates `ids`, to the running turn.
    pub(crate) fn steer_group(&self, project: &Project, run: &str, ids: Vec<i64>, message: String) -> MissionsResult<()> {
        let ws = project.workspace_id.as_str();
        let intent = hex(&format!("{ws}\0{run}\0{ids:?}"), 32);
        // The runtime answers a delivery it refused with the same refusal:
        // asking again on every poll would change nothing.
        if self.steer_refused.lock().unwrap_or_else(|p| p.into_inner()).get(ws) == Some(&intent) {
            return Ok(());
        }
        let group = SteeredGroup { run: run.to_owned(), intent, event_ids: ids, message, set_aside: false };
        if !self.store.reserve_group(ws, &group)? {
            return Ok(());
        }
        let outcome = self.ports.steer_outcome(&group.run, &group.message, &group.intent, false);
        self.settle_steer(project, &group, outcome)
    }

    fn settle_steer(&self, project: &Project, group: &SteeredGroup, outcome: SteerOutcome) -> MissionsResult<()> {
        let ws = project.workspace_id.as_str();
        match outcome {
            SteerOutcome::Unknown => return Ok(()),
            SteerOutcome::Accepted => {
                self.store.settle_group(ws, group, Some(&group.run))?;
                self.ports.changed(project);
            }
            SteerOutcome::Refused => {
                self.store.settle_group(ws, group, None)?;
                self.steer_refused.lock().unwrap_or_else(|p| p.into_inner()).insert(ws.to_owned(), group.intent.clone());
            }
            SteerOutcome::NotSent => self.store.settle_group(ws, group, None)?,
        }
        self.steer_looks.lock().unwrap_or_else(|p| p.into_inner()).remove(&group.intent);
        Ok(())
    }

    /// Asks again about every delivery that has no receipt yet.
    pub(crate) fn reconcile_groups(&self, project: &Project) -> MissionsResult<()> {
        let ws = project.workspace_id.as_str();
        for group in self.store.steered_groups(ws)?.into_iter().filter(|g| !g.set_aside) {
            let Ok(seen) = self.ports.observe_known(&group.run) else { continue };
            let live = seen.is_some_and(|o| matches!(o.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused));
            let now = self.ports.now_ms();
            {
                let mut looks = self.steer_looks.lock().unwrap_or_else(|p| p.into_inner());
                let look = looks.entry(group.intent.clone()).or_insert(NextLook { pause_ms: LOOK_AGAIN_MS, at_ms: now });
                if live && now < look.at_ms {
                    continue;
                }
                look.at_ms = now + look.pause_ms;
                look.pause_ms = (look.pause_ms * 2).min(LOOK_AGAIN_MAX_MS);
            }
            match self.ports.steer_outcome(&group.run, &group.message, &group.intent, true) {
                SteerOutcome::Unknown if !live => {
                    self.store.set_group_aside(ws, &group)?;
                    self.steer_looks.lock().unwrap_or_else(|p| p.into_inner()).remove(&group.intent);
                    self.ports.changed(project);
                }
                outcome => self.settle_steer(project, &group, outcome)?,
            }
        }
        Ok(())
    }

    /// The owner's "Try again" on an unconfirmed delivery: whether a receipt
    /// has come since, in which case the updates are not told again.
    pub(crate) fn unconfirmed_group_arrived(&self, workspace: &str, intent: &str) -> MissionsResult<Option<String>> {
        let group = self.store.steered_groups(workspace)?.into_iter().find(|g| g.intent == intent);
        Ok(group
            .filter(|g| self.ports.steer_outcome(&g.run, &g.message, &g.intent, true) == SteerOutcome::Accepted)
            .map(|g| g.run))
    }
}
