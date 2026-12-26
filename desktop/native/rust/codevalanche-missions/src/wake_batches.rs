//! n10 A3 (K8.4-K8.6, K8.11, A3.1): what the coordinator's wakes need to
//! survive a restart or a crash of the app.
//!
//! - The wake batch: before a wake starts, the exact events it carries and the
//!   exact request (prompt, display prompt, key) are saved, `prepared`. Its
//!   start makes it `started` with the run; its confirmation marks delivered
//!   only those events (`delivered`). An unconfirmed batch is sent again with
//!   the same admission key. One transaction claims the pending inbox ids
//!   and saves that key before the runtime can start a turn.
//! - The watch state: the counters and moments the engine kept in memory.
//! - The tool calls of a batch's turns, so that another run of the same
//!   events (the same batch, or a later batch that re-sends the events of a
//!   failed one: its "family") does not do a state-changing tool call again
//!   (K8.11).
//! - The owner's cards (A3.1): a wake whose run failed three times leaves its
//!   events on a card; they are never dropped. A wake the runtime keeps
//!   refusing for 15 minutes gets a card too, while its events stay queued
//!   and it is still retried.

use rusqlite::{params, OptionalExtension, Row};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::engine::{Role, RunStart};
use crate::error::{MissionsError, MissionsResult};
use crate::model::Project;
use crate::store::MissionsStore;

mod claims;
mod owner_card;

/// Where a wake batch stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WakeBatchState {
    /// Saved; its start was not confirmed (it may have reached the runtime).
    Prepared,
    /// The runtime confirmed the start; `run_id` is set.
    Started,
    /// Its events are marked delivered to its run.
    Delivered,
    /// Its run did not end well; its events went back in the queue.
    Failed,
    /// Failed `WAKE_MAX_FAILURES` times; its events are on an owner card.
    SetAside,
}

impl WakeBatchState {
    pub fn as_str(self) -> &'static str {
        match self {
            WakeBatchState::Prepared => "prepared",
            WakeBatchState::Started => "started",
            WakeBatchState::Delivered => "delivered",
            WakeBatchState::Failed => "failed",
            WakeBatchState::SetAside => "set_aside",
        }
    }
    fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "prepared" => WakeBatchState::Prepared,
            "started" => WakeBatchState::Started,
            "delivered" => WakeBatchState::Delivered,
            "failed" => WakeBatchState::Failed,
            "set_aside" => WakeBatchState::SetAside,
            _ => return None,
        })
    }
}

/// The request of a wake exactly as it is sent, saved before the start.
#[derive(Debug, Clone, PartialEq)]
pub struct SavedWakeRequest(Value);

impl SavedWakeRequest {
    /// The start and the model and target the project had for it: on a
    /// resend nothing of it is regenerated (K8.5: clock, model, settings).
    pub fn of(start: &RunStart, project: &Project) -> Self {
        let mut saved = json!({
            "modelId": project.model_id,
            "coordinatorTarget": project.settings.coordinator_target,
            "role": if start.role == Role::Coordinator { "coordinator" } else { "agent" },
            "key": start.key,
            "conversationId": start.conversation_id,
            "prompt": start.prompt,
            "displayPrompt": start.display_prompt,
            "workspaceRoot": start.workspace_root,
        });
        // n10-G2b: only a run with a zone says it, so every request saved
        // before keeps its bytes and its hash.
        if !start.zone.is_empty() {
            saved["zone"] = json!(start.zone);
        }
        SavedWakeRequest(saved)
    }
    /// The canonical JSON bytes the request hash is taken over.
    pub fn canonical_bytes(&self) -> Vec<u8> {
        crate::resources::canonical(&self.0).into_bytes()
    }
    pub fn hash(&self) -> String {
        Sha256::digest(self.canonical_bytes()).iter().map(|b| format!("{b:02x}")).collect()
    }
    pub fn prompt(&self) -> &str {
        self.0["prompt"].as_str().unwrap_or_default()
    }
    pub fn key(&self) -> &str {
        self.0["key"].as_str().unwrap_or_default()
    }
    /// The project as the saved request was made for it: its model and the
    /// coordinator's target come from the request, not from the project now.
    pub fn project_as_saved(&self, project: &Project) -> Project {
        let mut saved = project.clone();
        saved.model_id = self.0["modelId"].as_str().map(str::to_owned);
        saved.settings.coordinator_target = self.0.get("coordinatorTarget").filter(|t| !t.is_null()).cloned();
        saved
    }
    /// The start to send again: every field from the saved request.
    pub fn run_start(&self) -> RunStart {
        let text = |k: &str| self.0[k].as_str().unwrap_or_default().to_owned();
        RunStart {
            role: if self.0["role"] == "agent" { Role::Agent } else { Role::Coordinator },
            key: text("key"),
            conversation_id: text("conversationId"),
            prompt: text("prompt"),
            display_prompt: text("displayPrompt"),
            workspace_root: self.0["workspaceRoot"].as_str().map(str::to_owned),
            zone: self.0["zone"].as_array().map(|z| z.iter().filter_map(|p| p.as_str().map(str::to_owned)).collect()).unwrap_or_default(),
        }
    }
}

/// One saved wake batch.
#[derive(Debug, Clone, PartialEq)]
pub struct WakeBatch {
    pub id: String,
    pub workspace_id: String,
    pub state: WakeBatchState,
    pub event_ids: Vec<i64>,
    pub request: SavedWakeRequest,
    pub request_hash: String,
    pub run_id: Option<String>,
    /// K8.11: the first batch these events were in. A batch that re-sends
    /// the events of an earlier one inherits its family; once-only tool keys
    /// are taken over the family, so the same events never start the same
    /// work twice, whichever batch carries them.
    pub family: String,
}

impl WakeBatch {
    /// Every family of the batch (RV1 F2): its tool keys are looked up in each.
    pub fn families(&self) -> Vec<String> {
        families_of(&self.family)
    }
    /// The first family: new tool keys are written under it.
    pub fn first_family(&self) -> String {
        self.families().into_iter().next().unwrap_or_else(|| self.id.clone())
    }
    /// Whether the batch re-sends events an earlier batch carried (K6).
    pub fn inherited(&self) -> bool {
        self.families().iter().any(|f| *f != self.id)
    }
}

const BATCH_COLUMNS: &str = "batch_id, workspace_id, state, event_ids, request, request_hash, run_id, COALESCE(family, batch_id)";

/// K2 (RV2): the key prefix of an A3 wake. The wakes of 1.1.69 and earlier
/// used `missions-wake:<ws>:<first event>`; a different prefix means a new
/// batch can never be admitted as one of those old runs.
pub const WAKE_KEY_PREFIX: &str = "missions-wake-batch:";

fn batch_row(row: &Row) -> rusqlite::Result<WakeBatch> {
    let state: String = row.get(2)?;
    let ids: String = row.get(3)?;
    let request: String = row.get(4)?;
    Ok(WakeBatch {
        id: row.get(0)?,
        workspace_id: row.get(1)?,
        state: WakeBatchState::parse(&state).unwrap_or(WakeBatchState::Failed),
        event_ids: serde_json::from_str(&ids).unwrap_or_default(),
        request: SavedWakeRequest(serde_json::from_str(&request).unwrap_or(Value::Null)),
        request_hash: row.get(5)?,
        run_id: row.get(6)?,
        family: row.get(7)?,
    })
}

/// A3.1: the kinds of card the engine leaves for the owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerCardKind {
    /// A wake whose run failed `WAKE_MAX_FAILURES` times; its events left
    /// the queue for this card.
    WakeFailed,
    /// A wake the runtime refused to start for `WAKE_REFUSED_CARD_MS`
    /// without a break; its events stay queued and it is still retried. It
    /// resolves itself when the wake starts.
    WakeRefused,
    /// Updates handed to a turn that ended without saying whether it got
    /// them (`coordinator_steer`). They are told again only if the owner asks.
    DeliveryUnconfirmed,
}

#[derive(Debug, Clone, PartialEq)]
pub struct OwnerCard {
    pub id: i64,
    pub kind: OwnerCardKind,
    pub event_ids: Vec<i64>,
    pub resolved: bool,
    /// The failed wake's run (`WakeFailed`), the refused batch (`WakeRefused`)
    /// or the delivery's identity (`DeliveryUnconfirmed`).
    pub reference: String,
    pub created_at_ms: i64,
}

/// n10 A3 0005: what a retry from an owner's card found (the route's codes).
#[derive(Debug, Clone, PartialEq)]
pub enum CardRetry {
    /// The card was taken: its events are back in the queue (a failed wake)
    /// or its saved batch is closed for a new one (a refused wake).
    Taken(OwnerCard),
    /// No such card in this project.
    NotFound,
    /// Already resolved (two clicks, two windows).
    Resolved,
}

/// What a once-only tool call key holds (A3 0005, RV2 N2).
#[derive(Debug, Clone, PartialEq)]
pub enum ToolClaim {
    /// The key is this run's now: the call runs, then its result is written.
    Mine,
    /// RV2b K6c: an earlier attempt failed halfway and this run took its
    /// record over: the record's key (it may be under any family of the
    /// batch) and the agents that attempt had already started.
    TakeOver { key: String, agents: Vec<Value> },
    /// Another run of the family made the call: its saved result.
    Done(Value),
    /// A claim has no result. Even its own run cannot safely repeat an
    /// unfinished agent launch under a different provider call id.
    Unknown,
}

/// `delivered_run_id` of no event: the result of a claim not finished yet.
const CLAIMED: &str = "";

/// The watch-state key of a saved batch the runtime refused for good
/// (A3 0005, RV1 F3): it is not resent until the owner retries its card.
const BLOCKED_KEY: &str = "wake-blocked";

/// The families a batch's `family` column holds: one id (every batch before
/// A3 0005) or a JSON list when its events came from several (RV1 F2).
fn families_of(column: &str) -> Vec<String> {
    if column.starts_with('[') {
        serde_json::from_str(column).unwrap_or_else(|_| vec![column.to_owned()])
    } else {
        vec![column.to_owned()]
    }
}

/// Every family the events were in, the earliest batch's first (RV1 F2):
/// a batch that carries the events of two failed batches keeps both.
fn families_in(conn: &rusqlite::Connection, workspace_id: &str, event_ids: &[i64]) -> rusqlite::Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT COALESCE(family, batch_id), event_ids FROM missions_wake_batches WHERE workspace_id = ?1 ORDER BY rowid")?;
    let rows = stmt.query_map([workspace_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let event_ids: std::collections::HashSet<_> = event_ids.iter().copied().collect();
    let mut found: Vec<String> = Vec::new();
    for row in rows {
        let (family, ids) = row?;
        let ids: Vec<i64> = serde_json::from_str(&ids).unwrap_or_default();
        if ids.iter().any(|i| event_ids.contains(i)) {
            for family in families_of(&family) {
                if !found.contains(&family) {
                    found.push(family);
                }
            }
        }
    }
    Ok(found)
}

/// A3 0005 (auto-resolve): every open card whose events have all reached a
/// run of the coordinator (none queued, none set aside) is resolved.
/// Returns how many.
fn resolve_delivered_cards_in(conn: &rusqlite::Connection, workspace_id: &str) -> rusqlite::Result<usize> {
    let cards: Vec<(i64, String)> = {
        let mut stmt = conn.prepare("SELECT id, event_ids FROM missions_owner_cards WHERE workspace_id = ?1 AND resolved = 0")?;
        let rows = stmt.query_map([workspace_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let mut resolved = 0;
    for (id, ids) in cards {
        let ids: Vec<i64> = serde_json::from_str(&ids).unwrap_or_default();
        if ids.is_empty() {
            continue;
        }
        let mut all = true;
        for event in &ids {
            let delivered: Option<(Option<i64>, Option<String>)> = conn
                .query_row("SELECT delivered_at_ms, delivered_run_id FROM missions_inbox WHERE id = ?1", [event], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()?;
            let reached = matches!(&delivered, Some((Some(_), Some(run))) if run != crate::engine::WAKE_GAVE_UP && !run.is_empty() && !crate::steering::waits_on_card(run));
            all &= reached;
        }
        if all {
            resolved += conn.execute("UPDATE missions_owner_cards SET resolved = 1 WHERE id = ?1 AND resolved = 0", [id])?;
        }
    }
    Ok(resolved)
}

fn card_row(r: &Row) -> rusqlite::Result<Option<OwnerCard>> {
    let kind: String = r.get(1)?;
    let ids: String = r.get(2)?;
    let Some(kind) = OwnerCardKind::parse(&kind) else { return Ok(None) };
    Ok(Some(OwnerCard {
        id: r.get(0)?,
        kind,
        event_ids: serde_json::from_str(&ids).unwrap_or_default(),
        resolved: r.get::<_, i64>(3)? != 0,
        reference: r.get(4)?,
        created_at_ms: r.get(5)?,
    }))
}

/// The engine's watch state of a project that used to live in memory (K8.6).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WatchSnapshot {
    /// The settled turns of the watch still waiting for the engine.
    pub queued_run_ids: Vec<String>,
    /// Wakes whose run failed in a row (A3.1: the third puts them on a card).
    pub wake_failures: u32,
    pub next_wake_at_ms: Option<i64>,
    /// Starts the runtime refused in a row (no run was born): retried with a
    /// growing pause, never given up (RV1 A3-R2, RV2 K3).
    pub refusals: u32,
    /// When the current run of refusals began.
    pub refused_since_ms: Option<i64>,
}

/// How long the tool-call keys, the finished wake batches, the delivered
/// settled turns, the `told` keys and the resolved cards are kept (K8.11,
/// K14).
pub const TOOL_CALL_KEEP_MS: i64 = 7 * 24 * 60 * 60_000;
pub const WAKE_HISTORY_KEEP_MS: i64 = TOOL_CALL_KEEP_MS;

fn save_snapshot_in(conn: &rusqlite::Connection, now: i64, workspace_id: &str, snapshot: &WatchSnapshot) -> rusqlite::Result<()> {
    let value = json!({
        "failures": snapshot.wake_failures,
        "nextTryMs": snapshot.next_wake_at_ms,
        "refusals": snapshot.refusals,
        "refusedSinceMs": snapshot.refused_since_ms,
    })
    .to_string();
    conn.execute(
        "INSERT INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, 'wake', ?2, ?3) \
         ON CONFLICT (workspace_id, key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms",
        params![workspace_id, value, now],
    )?;
    Ok(())
}

/// N1 (RV1, RV2): what is done is not kept forever. Batches that ended
/// (delivered, failed, set aside without an open card) and their run
/// bindings, delivered settled turns, `told` keys and resolved cards older
/// than [`WAKE_HISTORY_KEEP_MS`] go. Batch ids come from a counter that is
/// never pruned, so an id (and its runtime key) is never used twice.
fn prune_history_in(conn: &rusqlite::Connection, now: i64) -> rusqlite::Result<()> {
    let before = now - WAKE_HISTORY_KEEP_MS;
    conn.execute(
        "DELETE FROM missions_watch_state WHERE key LIKE 'run-batch:%' AND updated_at_ms < ?1 \
         AND value NOT IN (SELECT batch_id FROM missions_wake_batches WHERE state IN ('prepared', 'started'))",
        params![before],
    )?;
    conn.execute(
        "DELETE FROM missions_wake_batches WHERE updated_at_ms < ?1 AND (state IN ('delivered', 'failed') \
         OR (state = 'set_aside' AND batch_id NOT IN (SELECT ref FROM missions_owner_cards WHERE resolved = 0)))",
        params![before],
    )?;
    conn.execute("DELETE FROM missions_settled_turns WHERE state = 'delivered' AND COALESCE(delivered_at_ms, created_at_ms) < ?1", params![before])?;
    conn.execute("DELETE FROM missions_watch_state WHERE key LIKE 'told:%' AND updated_at_ms < ?1", params![before])?;
    conn.execute("DELETE FROM missions_owner_cards WHERE resolved = 1 AND created_at_ms < ?1", params![before])?;
    Ok(())
}

impl MissionsStore {
    /// Saves a batch before its start (K8.4) and returns it. The batch id is
    /// the workspace, the first event and a per-project counter that is
    /// never reset or pruned, so no id (and no runtime key) is ever used
    /// twice. Its family is the family of the earliest batch that carried
    /// one of its events (K8.11), else its own id. Old finished history is
    /// pruned here (N1).
    pub fn prepare_wake(&self, project: &Project, event_ids: Vec<i64>, start: RunStart) -> MissionsResult<WakeBatch> {
        let ws = project.workspace_id.clone();
        let project = project.clone();
        self.transaction(move |conn, now| {
            let first = *event_ids.first().ok_or_else(|| MissionsError::invalid("missions_wake_empty", "A wake carries at least one event."))?;
            // Selection and prompt construction happen outside this transaction.
            // Another engine can have claimed the ids in an open batch, or
            // already confirmed them. Reject the whole stale prompt: a later
            // tick will rebuild it from only the remaining pending events.
            let open: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM missions_wake_batches WHERE workspace_id = ?1 AND state IN ('prepared', 'started'))",
                [&ws], |row| row.get(0),
            )?;
            let stale = || MissionsError::conflict("missions_wake_superseded", "The coordinator has already taken this update.");
            if open {
                return Err(stale());
            }
            {
                let mut pending = conn.prepare(
                    "SELECT EXISTS(SELECT 1 FROM missions_inbox WHERE id = ?1 AND workspace_id = ?2 AND recipient = ?3 AND delivered_at_ms IS NULL)",
                )?;
                for id in &event_ids {
                    if !pending.query_row(params![id, ws, crate::model::COORDINATOR], |row| row.get::<_, bool>(0))? {
                        return Err(stale());
                    }
                }
            }
            prune_history_in(conn, now)?;
            conn.execute(
                "INSERT INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, 'wake-seq', '1', ?2) \
                 ON CONFLICT (workspace_id, key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT), updated_at_ms = excluded.updated_at_ms",
                params![ws, now],
            )?;
            let seq: String = conn.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = 'wake-seq'", [&ws], |r| r.get(0))?;
            let id = format!("{ws}:{first}:{seq}");
            // RV1 F2: every family the events were in, not only the earliest.
            let family = match families_in(conn, &ws, &event_ids)?.as_slice() {
                [] => id.clone(),
                [one] => one.clone(),
                many => serde_json::to_string(many).unwrap_or_default(),
            };
            let mut start = start;
            start.key = format!("{WAKE_KEY_PREFIX}{id}");
            let request = SavedWakeRequest::of(&start, &project);
            let hash = request.hash();
            conn.execute(
                "INSERT INTO missions_wake_batches (batch_id, workspace_id, event_ids, request, request_hash, state, run_id, family, created_at_ms, updated_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5, 'prepared', NULL, ?6, ?7, ?7)",
                params![id, ws, serde_json::to_string(&event_ids).unwrap_or_default(), request.0.to_string(), hash, family, now],
            )?;
            Ok(WakeBatch { id, workspace_id: ws, state: WakeBatchState::Prepared, event_ids, request, request_hash: hash, run_id: None, family })
        })
    }

    /// The project's batch whose start or confirmation is still open, if any
    /// (`prepared` or `started`): it is sent again before anything new.
    pub fn open_wake(&self, workspace_id: &str) -> MissionsResult<Option<WakeBatch>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            c.query_row(
                &format!("SELECT {BATCH_COLUMNS} FROM missions_wake_batches WHERE workspace_id = ?1 AND state IN ('prepared', 'started') ORDER BY created_at_ms, rowid LIMIT 1"),
                [ws],
                batch_row,
            )
            .optional()
        })
    }

    /// The project's batch saved and not started yet, if any.
    pub fn prepared_wake(&self, workspace_id: &str) -> MissionsResult<Option<WakeBatch>> {
        Ok(self.open_wake(workspace_id)?.filter(|b| b.state == WakeBatchState::Prepared))
    }

    pub fn wake_batch(&self, batch_id: &str) -> MissionsResult<Option<WakeBatch>> {
        let id = batch_id.to_owned();
        self.read(move |c| c.query_row(&format!("SELECT {BATCH_COLUMNS} FROM missions_wake_batches WHERE batch_id = ?1"), [id], batch_row).optional())
    }

    /// The batch a run took, if a wake batch started it.
    pub fn wake_batch_for_run(&self, run_id: &str) -> MissionsResult<Option<WakeBatch>> {
        let run = run_id.to_owned();
        self.read(move |c| {
            if let Some(batch) = c
                .query_row(&format!("SELECT {BATCH_COLUMNS} FROM missions_wake_batches WHERE run_id = ?1 ORDER BY rowid DESC LIMIT 1"), [&run], batch_row)
                .optional()?
            {
                return Ok(Some(batch));
            }
            let bound: Option<String> = c
                .query_row("SELECT value FROM missions_watch_state WHERE key = ?1 LIMIT 1", [format!("run-batch:{run}")], |r| r.get(0))
                .optional()?;
            match bound {
                Some(id) => c.query_row(&format!("SELECT {BATCH_COLUMNS} FROM missions_wake_batches WHERE batch_id = ?1"), [id], batch_row).optional(),
                None => Ok(None),
            }
        })
    }

    /// Another run of the same batch (a resend the runtime admitted anew):
    /// its tool calls are checked against the batch's (K8.11).
    pub fn bind_batch_run(&self, batch_id: &str, run_id: &str) -> MissionsResult<()> {
        let (id, run) = (batch_id.to_owned(), run_id.to_owned());
        self.transaction(move |conn, now| {
            let ws: Option<String> = conn.query_row("SELECT workspace_id FROM missions_wake_batches WHERE batch_id = ?1", [&id], |r| r.get(0)).optional()?;
            let ws = ws.ok_or_else(|| MissionsError::not_found("missions_wake_not_found", "That wake batch is not known."))?;
            conn.execute(
                "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![ws, format!("run-batch:{run}"), id, now],
            )?;
            Ok(())
        })
    }

    /// The last batch of the project that a run took, if its run was not
    /// settled as failed or set aside: after a restart this is the wake to
    /// watch (RV1 N3, RV2 N1), whatever run the project points at.
    pub fn last_delivered_wake(&self, workspace_id: &str) -> MissionsResult<Option<WakeBatch>> {
        let ws = workspace_id.to_owned();
        Ok(self
            .read(move |c| {
                c.query_row(
                    &format!("SELECT {BATCH_COLUMNS} FROM missions_wake_batches WHERE workspace_id = ?1 AND run_id IS NOT NULL ORDER BY rowid DESC LIMIT 1"),
                    [ws],
                    batch_row,
                )
                .optional()
            })?
            .filter(|b| matches!(b.state, WakeBatchState::Started | WakeBatchState::Delivered)))
    }

    /// The batch's run did not end well: the batch is closed `state`.
    pub fn close_wake_of_run(&self, run_id: &str, state: WakeBatchState) -> MissionsResult<()> {
        let (run, state) = (run_id.to_owned(), state.as_str());
        self.transaction(move |conn, now| {
            conn.execute("UPDATE missions_wake_batches SET state = ?2, updated_at_ms = ?3 WHERE run_id = ?1", params![run, state, now])?;
            Ok(())
        })
    }

    /// A start the runtime refused (no run was born, RV1 A3-R2): the counters
    /// as given, and a `WakeRefused` card for `batch` when `card` (its events
    /// stay queued), in one transaction.
    pub fn wake_refused(&self, batch: &WakeBatch, counters: &WatchSnapshot, card: bool) -> MissionsResult<()> {
        let (ws, id, ids, counters) = (batch.workspace_id.clone(), batch.id.clone(), serde_json::to_string(&batch.event_ids).unwrap_or_default(), counters.clone());
        self.transaction(move |conn, now| {
            save_snapshot_in(conn, now, &ws, &counters)?;
            if card {
                conn.execute(
                    "INSERT OR IGNORE INTO missions_owner_cards (workspace_id, kind, ref, event_ids, resolved, created_at_ms) VALUES (?1, 'wake_refused', ?2, ?3, 0, ?4)",
                    params![ws, id, ids, now],
                )?;
            }
            Ok(())
        })
    }

    pub fn watch_snapshot(&self, workspace_id: &str) -> MissionsResult<WatchSnapshot> {
        let ws = workspace_id.to_owned();
        let value: Option<String> = self.read(move |c| {
            c.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = 'wake'", [ws], |r| r.get(0)).optional()
        })?;
        let v: Value = value.and_then(|v| serde_json::from_str(&v).ok()).unwrap_or(Value::Null);
        let queued_run_ids = self.queued_settled_runs(workspace_id)?.into_iter().map(|(run, _)| run).collect();
        Ok(WatchSnapshot {
            queued_run_ids,
            wake_failures: v["failures"].as_u64().unwrap_or(0) as u32,
            next_wake_at_ms: v["nextTryMs"].as_i64().filter(|t| *t > 0),
            refusals: v["refusals"].as_u64().unwrap_or(0) as u32,
            refused_since_ms: v["refusedSinceMs"].as_i64(),
        })
    }

    pub fn save_watch_snapshot(&self, workspace_id: &str, snapshot: &WatchSnapshot) -> MissionsResult<()> {
        let (ws, snapshot) = (workspace_id.to_owned(), snapshot.clone());
        self.transaction(move |conn, now| Ok(save_snapshot_in(conn, now, &ws, &snapshot)?))
    }

    /// A flag of the watch kept in the store (K8.6).
    pub fn set_watch_flag(&self, workspace_id: &str, key: &str) -> MissionsResult<()> {
        let (ws, key) = (workspace_id.to_owned(), format!("flag:{key}"));
        self.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, 'true', ?3)",
                params![ws, key, now],
            )?;
            Ok(())
        })
    }

    /// Takes a flag set by [`MissionsStore::set_watch_flag`]: `true` once.
    pub fn take_watch_flag(&self, workspace_id: &str, key: &str) -> MissionsResult<bool> {
        let (ws, key) = (workspace_id.to_owned(), format!("flag:{key}"));
        self.transaction(move |conn, _| Ok(conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key])? == 1))
    }

    /// Whether one of these agents left the Coordinator such an event after `event_id`.
    pub(crate) fn event_after(&self, workspace_id: &str, agent_ids: &[String], event: crate::model::EventKind, event_id: i64) -> MissionsResult<bool> {
        let (ws, ids) = (workspace_id.to_owned(), agent_ids.to_vec());
        self.read(move |c| {
            let mut stmt = c.prepare("SELECT kind FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 AND event_kind = ?3 AND id > ?4")?;
            let kinds = stmt.query_map(params![ws, crate::model::COORDINATOR, event.as_str(), event_id], |r| r.get::<_, String>(0))?;
            let kinds = kinds.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(kinds.iter().any(|kind| ids.contains(kind)))
        })
    }

    /// Something said once (K8.6): `true` the first time `key` is recorded.
    pub fn told_once(&self, workspace_id: &str, key: &str) -> MissionsResult<bool> {
        let (ws, key) = (workspace_id.to_owned(), key.to_owned());
        self.transaction(move |conn, now| Ok(crate::store::tell_once_in(conn, &ws, &key, now)?))
    }

    /// What was kept about something already said; it goes with the `told` keys.
    pub(crate) fn told_value(&self, workspace_id: &str, key: &str) -> MissionsResult<Option<String>> {
        let (ws, key) = (workspace_id.to_owned(), format!("told:{key}"));
        self.read(move |c| {
            c.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key], |r| r.get(0)).optional()
        })
    }

    /// A3.1: a card for the owner (one per `kind` and `reference`).
    pub fn add_owner_card(&self, workspace_id: &str, kind: OwnerCardKind, reference: &str, event_ids: &[i64]) -> MissionsResult<()> {
        let (ws, kind, reference, ids) = (workspace_id.to_owned(), kind.as_str(), reference.to_owned(), serde_json::to_string(event_ids).unwrap_or_default());
        self.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR IGNORE INTO missions_owner_cards (workspace_id, kind, ref, event_ids, resolved, created_at_ms) VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                params![ws, kind, reference, ids, now],
            )?;
            Ok(())
        })
    }

    pub fn owner_cards(&self, workspace_id: &str) -> MissionsResult<Vec<OwnerCard>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare("SELECT id, kind, event_ids, resolved, ref, created_at_ms FROM missions_owner_cards WHERE workspace_id = ?1 ORDER BY id")?;
            let rows = stmt.query_map([ws], card_row)?;
            Ok(rows.filter_map(Result::ok).flatten().collect())
        })
    }

    /// A3 0005: the cards still open, in the order they were made (the
    /// owner's card route).
    pub fn open_owner_cards(&self, workspace_id: &str) -> MissionsResult<Vec<OwnerCard>> {
        Ok(self.owner_cards(workspace_id)?.into_iter().filter(|c| !c.resolved).collect())
    }

    /// A3 0005: takes card `id` of the project for the owner's "try again",
    /// in one transaction: the card is resolved, the failure and refusal
    /// counters and their pause are cleared, a block on a refused batch is
    /// lifted; a failed wake's events go back in the queue (only those of
    /// this card that are still set aside); a refused wake's saved batch is
    /// closed, so the next wake is a new batch with the settings of now and
    /// the same family (RV2 K5). The caller made sure the refused batch got
    /// no run (`lookup_admission`). A recovered original answer confirms
    /// the held events on that run in the same transaction instead.
    /// `arrived_in`: the run a late receipt says got an unconfirmed delivery.
    pub fn take_owner_card(&self, workspace_id: &str, id: i64, confirm_original: bool, arrived_in: Option<String>) -> MissionsResult<CardRetry> {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| {
            let card = conn
                .query_row("SELECT id, kind, event_ids, resolved, ref, created_at_ms FROM missions_owner_cards WHERE workspace_id = ?1 AND id = ?2", params![ws, id], card_row)
                .optional()?
                .flatten();
            let Some(card) = card else { return Ok(CardRetry::NotFound) };
            if card.resolved || conn.execute("UPDATE missions_owner_cards SET resolved = 1 WHERE id = ?1 AND resolved = 0", [id])? == 0 {
                return Ok(CardRetry::Resolved);
            }
            match card.kind {
                OwnerCardKind::DeliveryUnconfirmed => {
                    for event in &card.event_ids {
                        conn.execute(
                            "UPDATE missions_inbox SET delivered_run_id = ?1, delivered_at_ms = CASE WHEN ?1 IS NULL THEN NULL ELSE delivered_at_ms END \
                             WHERE id = ?2 AND workspace_id = ?3 AND delivered_run_id = ?4",
                            params![arrived_in, event, ws, crate::engine::WAKE_GAVE_UP],
                        )?;
                    }
                    // Another wake's pause or block is not this card's to lift.
                    return Ok(CardRetry::Taken(card));
                }
                OwnerCardKind::WakeFailed if confirm_original => {
                    for event in &card.event_ids {
                        conn.execute(
                            "UPDATE missions_inbox SET delivered_run_id = ?1 WHERE id = ?2 AND workspace_id = ?3 AND delivered_run_id = ?4",
                            params![card.reference, event, ws, crate::engine::WAKE_GAVE_UP],
                        )?;
                    }
                    conn.execute(
                        "UPDATE missions_wake_batches SET state = 'delivered', updated_at_ms = ?3 WHERE workspace_id = ?1 AND run_id = ?2 AND state = 'set_aside'",
                        params![ws, card.reference, now],
                    )?;
                    // This closes the original run, without changing the
                    // retry schedule or block of another pending wake.
                    return Ok(CardRetry::Taken(card));
                }
                OwnerCardKind::WakeFailed => {
                    for event in &card.event_ids {
                        conn.execute(
                            "UPDATE missions_inbox SET delivered_at_ms = NULL, delivered_run_id = NULL WHERE id = ?1 AND workspace_id = ?2 AND delivered_run_id = ?3",
                            params![event, ws, crate::engine::WAKE_GAVE_UP],
                        )?;
                    }
                }
                OwnerCardKind::WakeRefused => {
                    conn.execute(
                        "UPDATE missions_wake_batches SET state = 'failed', updated_at_ms = ?3 WHERE workspace_id = ?1 AND batch_id = ?2 AND state = 'prepared'",
                        params![ws, card.reference, now],
                    )?;
                }
            }
            conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, BLOCKED_KEY])?;
            let counters = WatchSnapshot::default();
            save_snapshot_in(conn, now, &ws, &counters)?;
            Ok(CardRetry::Taken(card))
        })
    }

    /// RV1 F3: the saved batch the runtime refused for good, if any: it is
    /// not resent until the owner retries its card.
    pub fn blocked_wake(&self, workspace_id: &str) -> MissionsResult<Option<String>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| c.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, BLOCKED_KEY], |r| r.get(0)).optional())
    }

    /// RV2 N3: a wake whose run failed, in ONE transaction: its events go
    /// back in the queue and its batch is closed `failed`, or (`give_up`)
    /// its events are set aside on an owner's card and the batch with them;
    /// and the counters are saved. Returns whether a card was made.
    /// `taken` (R2-B): the wake's turn was live (stopped for silence, or cut
    /// by the app closing): an owner's-message announcement it took stays
    /// delivered to it ([`crate::store::keep_told`]).
    pub fn fail_wake(&self, workspace_id: &str, run_id: &str, counters: &WatchSnapshot, give_up: bool, taken: bool) -> MissionsResult<bool> {
        let (ws, run, counters) = (workspace_id.to_owned(), run_id.to_owned(), counters.clone());
        let keep = crate::store::keep_told(taken);
        self.transaction(move |conn, now| {
            let mut card = false;
            if give_up {
                let ids: Vec<i64> = {
                    let mut stmt = conn.prepare(&format!("SELECT id FROM missions_inbox WHERE delivered_run_id = ?1{keep} ORDER BY id"))?;
                    let rows = stmt.query_map([&run], |r| r.get(0))?;
                    rows.collect::<rusqlite::Result<_>>()?
                };
                conn.execute(&format!("UPDATE missions_inbox SET delivered_run_id = ?2 WHERE delivered_run_id = ?1{keep}"), params![run, crate::engine::WAKE_GAVE_UP])?;
                conn.execute("UPDATE missions_wake_batches SET state = 'set_aside', updated_at_ms = ?2 WHERE run_id = ?1", params![run, now])?;
                if !ids.is_empty() {
                    card = conn.execute(
                        "INSERT OR IGNORE INTO missions_owner_cards (workspace_id, kind, ref, event_ids, resolved, created_at_ms) VALUES (?1, 'wake_failed', ?2, ?3, 0, ?4)",
                        params![ws, run, serde_json::to_string(&ids).unwrap_or_default(), now],
                    )? == 1;
                }
            } else {
                conn.execute(&format!("UPDATE missions_inbox SET delivered_at_ms = NULL, delivered_run_id = NULL WHERE delivered_run_id = ?1{keep}"), params![run])?;
                conn.execute("UPDATE missions_wake_batches SET state = 'failed', updated_at_ms = ?2 WHERE run_id = ?1", params![run, now])?;
            }
            save_snapshot_in(conn, now, &ws, &counters)?;
            Ok(card)
        })
    }

    /// RV1 F3: a start the runtime refused for good: the batch is blocked
    /// (no more resends) and a `WakeRefused` card is made at once, with the
    /// counters, in one transaction. Returns whether a card was made.
    pub fn wake_refused_for_good(&self, batch: &WakeBatch, counters: &WatchSnapshot) -> MissionsResult<bool> {
        let (ws, id, ids, counters) = (batch.workspace_id.clone(), batch.id.clone(), serde_json::to_string(&batch.event_ids).unwrap_or_default(), counters.clone());
        self.transaction(move |conn, now| {
            save_snapshot_in(conn, now, &ws, &counters)?;
            conn.execute(
                "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![ws, BLOCKED_KEY, id, now],
            )?;
            Ok(conn.execute(
                "INSERT OR IGNORE INTO missions_owner_cards (workspace_id, kind, ref, event_ids, resolved, created_at_ms) VALUES (?1, 'wake_refused', ?2, ?3, 0, ?4)",
                params![ws, id, ids, now],
            )? == 1)
        })
    }

    /// K6: the families the events were in before (none: a first send).
    pub fn families_of_events(&self, workspace_id: &str, event_ids: &[i64]) -> MissionsResult<Vec<String>> {
        self.read(|c| families_in(c, workspace_id, event_ids))
    }
}

/// K8.11: the key of a tool call of a batch's turn: SHA-256 over the
/// batch's family (the first batch its events were in), the tool's name and
/// its arguments in canonical JSON.
pub fn tool_call_key(family: &str, tool: &str, args: &Value) -> String {
    crate::resources::hash(&json!({"family": family, "tool": tool, "args": args}))
}

/// The confirmation of a started batch (K8.4): only its own events are
/// marked delivered to its run, and it becomes `delivered`. An event that
/// arrived meanwhile stays in the queue.
fn confirm_wake_in(conn: &rusqlite::Connection, now: i64, batch_id: &str) -> rusqlite::Result<()> {
    let (ids, run): (String, Option<String>) = conn.query_row(
        "SELECT event_ids, run_id FROM missions_wake_batches WHERE batch_id = ?1 AND state = 'started'",
        [batch_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let run = run.unwrap_or_default();
    for event in serde_json::from_str::<Vec<i64>>(&ids).unwrap_or_default() {
        conn.execute(
            "UPDATE missions_inbox SET delivered_at_ms = ?2, delivered_run_id = CASE \
             WHEN delivered_run_id LIKE 'missions-steer:refused:%' THEN delivered_run_id ELSE ?3 END \
             WHERE id = ?1 AND delivered_at_ms IS NULL",
            params![event, now, run],
        )?;
    }
    conn.execute("UPDATE missions_wake_batches SET state = 'delivered', updated_at_ms = ?2 WHERE batch_id = ?1", params![batch_id, now])?;
    Ok(())
}

/// RV1 N3, RV2 N1: a wake the runtime took, in ONE transaction with the
/// project's `coordinator_run_id` (written by the caller in the same
/// transaction): the batch is started and confirmed, the refusal counters
/// are cleared and its refusal card resolves. A crash leaves either all of
/// it or none of it.
pub(crate) fn wake_started_in(conn: &rusqlite::Connection, now: i64, batch: &WakeBatch, run_id: &str) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE missions_wake_batches SET state = 'started', run_id = ?2, updated_at_ms = ?3 WHERE batch_id = ?1 AND state = 'prepared'",
        params![batch.id, run_id, now],
    )?;
    confirm_wake_in(conn, now, &batch.id)?;
    let value: Option<String> = conn
        .query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = 'wake'", [&batch.workspace_id], |r| r.get(0))
        .optional()?;
    if let Some(value) = value {
        let mut v: Value = serde_json::from_str(&value).unwrap_or(Value::Null);
        if v.is_object() {
            v["refusals"] = json!(0);
            v["refusedSinceMs"] = Value::Null;
            conn.execute(
                "UPDATE missions_watch_state SET value = ?2, updated_at_ms = ?3 WHERE workspace_id = ?1 AND key = 'wake'",
                params![batch.workspace_id, v.to_string(), now],
            )?;
        }
    }
    conn.execute(
        "UPDATE missions_owner_cards SET resolved = 1 WHERE workspace_id = ?1 AND kind = 'wake_refused' AND ref = ?2",
        params![batch.workspace_id, batch.id],
    )?;
    // A3 0005: a card whose events this (or any) wake has now carried.
    resolve_delivered_cards_in(conn, &batch.workspace_id)?;
    conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2 AND value = ?3", params![batch.workspace_id, BLOCKED_KEY, batch.id])?;
    Ok(())
}


/// What became of a settled turn of the watch (K8.6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SettledOutcome {
    /// Waiting for the engine.
    Queued,
    /// The engine read it (it told the Coordinator if it needed the owner).
    Delivered,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettledReceipt {
    pub run_id: String,
    pub outcome: SettledOutcome,
}

fn turn_json(turn: &crate::watch::WatchedTurn) -> Value {
    use crate::watch::TurnEnd;
    let (end, code) = match &turn.end {
        TurnEnd::Finished => ("finished", None),
        TurnEnd::Stopped => ("stopped", None),
        TurnEnd::Failed(code) => ("failed", Some(code.clone())),
    };
    json!({
        "conversationId": turn.conversation_id,
        "title": turn.title,
        "end": end,
        "code": code,
        "answer": turn.answer,
        "changedFiles": turn.changed_files,
    })
}

fn turn_of_json(value: &Value) -> crate::watch::WatchedTurn {
    use crate::watch::TurnEnd;
    let text = |k: &str| value[k].as_str().unwrap_or_default().to_owned();
    crate::watch::WatchedTurn {
        conversation_id: text("conversationId"),
        title: text("title"),
        end: match value["end"].as_str() {
            Some("stopped") => TurnEnd::Stopped,
            Some("failed") => TurnEnd::Failed(text("code")),
            _ => TurnEnd::Finished,
        },
        answer: text("answer"),
        changed_files: value["changedFiles"].as_array().map(|a| a.iter().filter_map(|f| f.as_str().map(str::to_owned)).collect()).unwrap_or_default(),
    }
}

/// The engine read this settled turn, marked in the transaction that tells it.
pub(crate) fn settled_delivered_in(conn: &rusqlite::Connection, run_id: &str, now: i64) -> rusqlite::Result<()> {
    conn.execute(
        "UPDATE missions_settled_turns SET state = 'delivered', delivered_at_ms = ?2 WHERE run_id = ?1 AND state = 'queued'",
        params![run_id, now],
    )?;
    Ok(())
}

impl MissionsStore {
    /// K8.6: a settled turn waits in the store for the engine (once per run).
    pub fn queue_settled_run(&self, workspace_id: &str, run_id: &str, turn: &crate::watch::WatchedTurn) -> MissionsResult<()> {
        let (ws, run, turn) = (workspace_id.to_owned(), run_id.to_owned(), turn_json(turn).to_string());
        self.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR IGNORE INTO missions_settled_turns (run_id, workspace_id, turn, state, created_at_ms) VALUES (?1, ?2, ?3, 'queued', ?4)",
                params![run, ws, turn, now],
            )?;
            Ok(())
        })
    }

    /// The project's settled turns still waiting, oldest first.
    pub fn queued_settled_runs(&self, workspace_id: &str) -> MissionsResult<Vec<(String, crate::watch::WatchedTurn)>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare(
                "SELECT run_id, turn FROM missions_settled_turns WHERE workspace_id = ?1 AND state = 'queued' ORDER BY created_at_ms, rowid",
            )?;
            let rows = stmt.query_map([ws], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            Ok(rows
                .filter_map(Result::ok)
                .map(|(run, turn)| (run, turn_of_json(&serde_json::from_str(&turn).unwrap_or(Value::Null))))
                .collect())
        })
    }

    pub fn settled_delivered(&self, run_id: &str) -> MissionsResult<()> {
        let run = run_id.to_owned();
        self.transaction(move |conn, now| Ok(settled_delivered_in(conn, &run, now)?))
    }

    /// Every settled turn of the project and what became of it.
    pub fn settled_receipts(&self, workspace_id: &str) -> MissionsResult<Vec<SettledReceipt>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare("SELECT run_id, state FROM missions_settled_turns WHERE workspace_id = ?1 ORDER BY created_at_ms, rowid")?;
            let rows = stmt.query_map([ws], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
            Ok(rows
                .filter_map(Result::ok)
                .map(|(run_id, state)| SettledReceipt {
                    run_id,
                    outcome: if state == "delivered" { SettledOutcome::Delivered } else { SettledOutcome::Queued },
                })
                .collect())
        })
    }
}

impl crate::engine::Missions {
    /// K8.11: the wake group a run belongs to, from the runtime's trusted
    /// context only: the run the store bound to it, or the run the host
    /// derives from an open group's saved request key (a start whose
    /// confirmation never came back). Never from anything the model wrote.
    pub fn wake_batch_of_run(&self, workspace_id: &str, run_id: &str) -> MissionsResult<Option<WakeBatch>> {
        if let Some(batch) = self.store.wake_batch_for_run(run_id)? {
            return Ok(Some(batch));
        }
        Ok(self
            .store
            .open_wake(workspace_id)?
            .filter(|batch| self.ports.expected_run_id(&batch.request.run_start()).as_deref() == Some(run_id)))
    }

    /// K8.6: the host hands a settled turn of the watch to the store, never
    /// to a capped queue in memory; the poll reads it ([`Self::drain_settled`]).
    pub fn record_settled_run(&self, workspace_id: &str, run_id: &str, turn: crate::watch::WatchedTurn) -> MissionsResult<()> {
        self.store.queue_settled_run(workspace_id, run_id, &turn)
    }

    /// The poll's step: every waiting settled turn goes to the watch, oldest
    /// first, and is marked delivered. One the watch could not read waits
    /// for the next poll.
    pub(crate) fn drain_settled(&self, workspace_id: &str) -> MissionsResult<()> {
        for (run, turn) in self.store.queued_settled_runs(workspace_id)? {
            if self.observe_turn_of_run(workspace_id, &run, turn).is_ok() {
                self.store.settled_delivered(&run)?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod claim_tests;
