//! n10 A1 (K1): the turn ledger, one row per turn of an agent's conversation,
//! whoever started it, and the checks that used to live only in the settings
//! JSON (store migration 7).
//!
//! - K1.1 a start with a known `run_id` creates nothing; `turn_no` is the
//!   agent's highest + 1, in the same transaction.
//! - K1.2 an end updates only the row with that `run_id`, and only once; the
//!   agent's own fields change only when the run is the agent's current one
//!   (the engine's and hooks' business, not this module's).
//! - K1.3 `origin` comes from trusted metadata given by the caller, never
//!   from any text of the request.
//! - K1.8 the answer is stored whole.
//! - K12.5/K12.6 the JSON summary stays; a check an older build wrote there
//!   after ours is imported as what it said (a pass stays a pass, n10-NATIV:
//!   an update makes nothing "old") at the next reconciliation.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::Serialize;
use serde_json::{json, Value};

use crate::error::{MissionsError, MissionsResult};
use crate::store::MissionsStore;

mod reconcile;
mod rows;
use rows::{check_row, turn_row};

/// Who started a turn (K1.3). Exactly these six; there is no "owner = the rest".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnOrigin {
    /// The engine started the run (`MISSIONS_RUN…`).
    Coordinator,
    /// The engine restarted a run; `retry_of_run_id` names the one retried.
    Restart,
    /// The agent's own CLI started the turn (`is_harness_turn_input`).
    Harness,
    /// Another agent's message (`agents_tools_peer`).
    Peer,
    /// The server marked the request as the owner's, on the authenticated route.
    Owner,
    /// Anything else.
    Unknown,
}

impl TurnOrigin {
    pub fn as_str(self) -> &'static str {
        match self {
            TurnOrigin::Coordinator => "coordinator",
            TurnOrigin::Restart => "restart",
            TurnOrigin::Harness => "harness",
            TurnOrigin::Peer => "peer",
            TurnOrigin::Owner => "owner",
            TurnOrigin::Unknown => "unknown",
        }
    }

    pub fn parse(value: &str) -> Option<TurnOrigin> {
        Some(match value {
            "coordinator" => TurnOrigin::Coordinator,
            "restart" => TurnOrigin::Restart,
            "harness" => TurnOrigin::Harness,
            "peer" => TurnOrigin::Peer,
            "owner" => TurnOrigin::Owner,
            "unknown" => TurnOrigin::Unknown,
            _ => return None,
        })
    }

    /// K1.4: only the engine's own turns are the watchdog's to act on.
    pub fn engine_owned(self) -> bool {
        matches!(self, TurnOrigin::Coordinator | TurnOrigin::Restart)
    }
}

/// How a turn ended, as the runtime said it (no model decides it).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnEnd {
    Finished,
    Failed,
    Interrupted,
    Stopped,
}

impl TurnEnd {
    pub fn as_str(self) -> &'static str {
        match self {
            TurnEnd::Finished => "finished",
            TurnEnd::Failed => "failed",
            TurnEnd::Interrupted => "interrupted",
            TurnEnd::Stopped => "stopped",
        }
    }

    pub fn parse(value: &str) -> Option<TurnEnd> {
        Some(match value {
            "finished" => TurnEnd::Finished,
            "failed" => TurnEnd::Failed,
            "interrupted" => TurnEnd::Interrupted,
            "stopped" => TurnEnd::Stopped,
            _ => return None,
        })
    }

    /// The end of a run the engine observed.
    pub fn of_phase(phase: crate::engine::Phase) -> Option<TurnEnd> {
        use crate::engine::Phase;
        match phase {
            Phase::Finished => Some(TurnEnd::Finished),
            Phase::Failed => Some(TurnEnd::Failed),
            Phase::Interrupted => Some(TurnEnd::Interrupted),
            Phase::Cancelled => Some(TurnEnd::Stopped),
            Phase::Running | Phase::Waiting | Phase::QuotaPaused => None,
        }
    }
}

/// n10 A2b: how often the app writes that it saw a turn alive.
pub const ALIVE_STAMP_MS: i64 = 60_000;
/// n10 A2b: a turn last seen alive longer ago than this was not watched
/// since: the app was closed or the PC was off.
pub const ALIVE_GAP_MS: i64 = 3 * ALIVE_STAMP_MS;

/// One row of `missions_turns`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecord {
    pub workspace_id: String,
    pub agent_id: String,
    pub turn_no: u64,
    pub run_id: String,
    pub retry_of_run_id: Option<String>,
    pub origin: TurnOrigin,
    pub requirement_rev: u64,
    pub started_at_ms: Option<i64>,
    pub ended_at_ms: Option<i64>,
    pub end: Option<TurnEnd>,
    pub answer: Option<String>,
    pub error: Option<String>,
    pub error_class: Option<String>,
    pub report: Option<Value>,
    pub facts: Value,
}

impl TurnRecord {
    /// n10 A2 (K9.3, K9.9): how long the turn has run with the PC
    /// awake; `None` when the ledger has no start for it.
    pub fn awake_ms(&self, now_ms: i64) -> Option<i64> {
        let slept = self.facts.get("sleptMs").and_then(Value::as_i64).unwrap_or(0);
        self.started_at_ms.map(|start| now_ms.saturating_sub(start).saturating_sub(slept).max(0))
    }

    /// n10 A2b (K9.3): how long the turn really ran. While the app watched
    /// it, its awake time until `now_ms`; when the app was closed or the PC
    /// off since it last saw the turn alive (`aliveAtMs`, more than
    /// `ALIVE_GAP_MS` ago), at most the time from the start to then: the time
    /// away is not turn time, whether or not a sleep was also counted (RV3 F1).
    pub fn ran_ms(&self, now_ms: i64) -> Option<i64> {
        let awake = self.awake_ms(now_ms)?;
        let start = self.started_at_ms?;
        // SOL-F sol_f_03: the app saw the turn at its start; a turn no poll
        // stamped since (the app closed right after starting it) was not
        // watched after that start.
        let seen = self.facts.get("aliveAtMs").and_then(Value::as_i64).unwrap_or(start);
        Some(if now_ms.saturating_sub(seen) > ALIVE_GAP_MS { awake.min(seen.saturating_sub(start).max(0)) } else { awake })
    }
}

/// What a finished turn carries (K1, K3).
#[derive(Debug, Clone, Default)]
pub struct TurnOutcome {
    pub answer: Option<String>,
    pub error: Option<String>,
    pub error_class: Option<String>,
    pub report: Option<Value>,
    pub facts: Value,
}

/// One row of `missions_checks`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckRecord {
    pub id: i64,
    pub agent_id: String,
    pub turn_no: Option<u64>,
    pub run_id: Option<String>,
    pub requirement_rev: Option<u64>,
    /// `passed`, `failed`, `unable` or `passed_legacy`.
    pub outcome: String,
    pub note: Option<String>,
    pub tests: Option<i64>,
    pub round: Option<i64>,
    /// When the check was made (the JSON's `atMs` for an imported one); 0 if unknown.
    pub source_at_ms: i64,
    pub stale_at_ms: Option<i64>,
    pub legacy: Option<Value>,
    /// n10 D1 (K6.2): `command`, `recompute`, `cross`, `review` or `read`; none for
    /// checks made before D1.
    pub kind: Option<String>,
    /// n10 D1 (K6.11): what the app ran or attached, bound to the candidate.
    pub evidence: Option<Value>,
    /// n10 D1 (K6.9): why a pass went stale (`new_turn`, `candidate_changed`,
    /// `target_moved`, `file_changed`). A message to the agent is no reason
    /// (n10-NATIV B1-A1-revert); `requirement_changed` is only read in
    /// rows written before it.
    pub stale_reason: Option<String>,
    #[serde(skip)]
    pub(crate) unconfirmed_changes: bool,
}

/// The fact a turn closed at the first poll carries until what follows its
/// end went through (RV2 N1): written with the close, removed after.
const FOLLOW_UP_PENDING: &str = "follow_up_pending";

const TURN_COLUMNS: &str = "workspace_id, agent_id, turn_no, run_id, retry_of_run_id, origin, requirement_rev, \
    started_at_ms, ended_at_ms, \"end\", answer, error, error_class, report_json, facts_json";

fn json_text(text: Option<String>) -> Option<Value> {
    text.and_then(|t| serde_json::from_str(&t).ok())
}

pub(crate) fn turn_by_run(conn: &Connection, run_id: &str) -> rusqlite::Result<Option<TurnRecord>> {
    conn.query_row(&format!("SELECT {TURN_COLUMNS} FROM missions_turns WHERE run_id = ?1"), [run_id], turn_row)
        .optional()
}

/// [`MissionsStore::patch_turn_facts`] inside the caller's transaction.
pub(crate) fn patch_facts_in(c: &Connection, run_id: &str, change: impl FnOnce(&mut Value)) -> rusqlite::Result<()> {
    let Some(turn) = turn_by_run(c, run_id)? else { return Ok(()) };
    let mut facts = if turn.facts.is_object() { turn.facts } else { json!({}) };
    change(&mut facts);
    c.execute("UPDATE missions_turns SET facts_json = ?2 WHERE run_id = ?1", params![run_id, facts.to_string()])?;
    Ok(())
}

/// [`MissionsStore::add_turn_fact`] inside the caller's transaction.
pub(crate) fn add_fact_in(c: &Connection, run_id: &str, key: &str, value: &Value) -> rusqlite::Result<()> {
    c.execute(
        "UPDATE missions_turns SET facts_json = json_set(COALESCE(facts_json, '{}'), ?2, \
         json_insert(COALESCE(json_extract(COALESCE(facts_json, '{}'), ?2), json('[]')), '$[#]', json(?3))) WHERE run_id = ?1",
        params![run_id, format!("$.{key}"), value.to_string()],
    )?;
    Ok(())
}

fn turns_of(conn: &Connection, workspace_id: &str, agent_id: &str) -> rusqlite::Result<Vec<TurnRecord>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {TURN_COLUMNS} FROM missions_turns WHERE workspace_id = ?1 AND agent_id = ?2 ORDER BY turn_no"
    ))?;
    let rows = stmt.query_map([workspace_id, agent_id], turn_row)?;
    rows.collect()
}

pub(crate) fn checks_of(conn: &Connection, workspace_id: &str, agent_id: &str) -> rusqlite::Result<Vec<CheckRecord>> {
    let mut stmt = conn.prepare_cached("SELECT id, agent_id, turn_no, run_id, requirement_rev, outcome, note, tests, round, at_ms, \
        stale_at_ms, legacy_json, kind, evidence_json, stale_reason FROM missions_checks WHERE workspace_id = ?1 AND agent_id = ?2 ORDER BY id")?;
    let rows = stmt.query_map([workspace_id, agent_id], check_row)?.collect::<rusqlite::Result<_>>()?;
    crate::dimensions::review_latest_claims(conn, workspace_id, rows)
}

/// Inserts the turn unless its run is already known (K1.1). Returns the row
/// and whether it was new. Runs inside the caller's transaction.
pub(crate) fn insert_turn(
    conn: &Connection,
    workspace_id: &str,
    agent_id: &str,
    run_id: &str,
    origin: TurnOrigin,
    retry_of: Option<&str>,
    requirement_rev: u64,
    now: i64,
) -> MissionsResult<(TurnRecord, bool)> {
    if run_id.is_empty() {
        return Err(MissionsError::invalid("missions_turn_run_missing", "A turn needs its run."));
    }
    let inserted = conn.execute(
        "INSERT INTO missions_turns (workspace_id, agent_id, turn_no, run_id, retry_of_run_id, origin, requirement_rev, \
         started_at_ms, facts_json) \
         VALUES (?1, ?2, (SELECT COALESCE(MAX(turn_no), 0) + 1 FROM missions_turns WHERE workspace_id = ?1 AND agent_id = ?2), \
         ?3, ?4, ?5, ?6, ?7, '{}') ON CONFLICT(run_id) DO NOTHING",
        params![workspace_id, agent_id, run_id, retry_of, origin.as_str(), requirement_rev.max(1) as i64, now],
    )?;
    let row = turn_by_run(conn, run_id)?.expect("the run's turn exists");
    Ok((row, inserted == 1))
}

/// 1.1.69.4 P2 (2): the answer (and its report) of a turn that ended
/// before its final text was written; only a turn with no answer yet.
pub(crate) fn fill_late_answer(conn: &Connection, run_id: &str, answer: &str, report: Option<&Value>, facts: &Value) -> MissionsResult<Option<(TurnRecord, bool)>> {
    conn.execute(
        "UPDATE missions_turns SET answer = ?2, report_json = COALESCE(report_json, ?3), facts_json = json_patch(facts_json, ?4) \
         WHERE run_id = ?1 AND ended_at_ms IS NOT NULL AND answer IS NULL",
        params![run_id, answer, report.map(Value::to_string), if facts.is_object() { facts.to_string() } else { "{}".to_owned() }],
    )?;
    Ok(turn_by_run(conn, run_id)?.map(|row| (row, false)))
}

/// Ends the turn of `run_id` once (K1.2). Returns the row and whether this
/// call ended it; `None` when the run has no turn.
pub(crate) fn end_turn(
    conn: &Connection,
    run_id: &str,
    end: TurnEnd,
    outcome: &TurnOutcome,
    now: i64,
) -> MissionsResult<Option<(TurnRecord, bool)>> {
    let changed = conn.execute(
        "UPDATE missions_turns SET ended_at_ms = ?2, \"end\" = ?3, answer = ?4, error = ?5, error_class = ?6, \
         report_json = ?7, facts_json = json_patch(facts_json, ?8) WHERE run_id = ?1 AND ended_at_ms IS NULL",
        params![
            run_id,
            now,
            end.as_str(),
            outcome.answer,
            outcome.error,
            outcome.error_class,
            outcome.report.as_ref().map(Value::to_string),
            if outcome.facts.is_object() { outcome.facts.to_string() } else { "{}".to_owned() },
        ],
    )?;
    Ok(turn_by_run(conn, run_id)?.map(|row| (row, changed == 1)))
}

/// K4.3: the agent's requirement moves on (a turn started on the older one
/// cannot be passed, K4.4). Inside the caller's transaction. Returns the new
/// revision. n10-NATIV B1-A1-revert (Maintainer): it no longer makes a pass
/// stale; only changed files do (`recheck_if_work_changed`).
pub(crate) fn bump_requirement(conn: &Connection, workspace_id: &str, agent_id: &str, _now: i64) -> MissionsResult<u64> {
    conn.execute(
        "UPDATE missions_agents SET requirement_rev = requirement_rev + 1 WHERE workspace_id = ?1 AND agent_id = ?2",
        params![workspace_id, agent_id],
    )?;
    Ok(requirement_rev(conn, workspace_id, agent_id)?)
}

pub(crate) fn requirement_rev(conn: &Connection, workspace_id: &str, agent_id: &str) -> rusqlite::Result<u64> {
    conn.query_row(
        "SELECT requirement_rev FROM missions_agents WHERE workspace_id = ?1 AND agent_id = ?2",
        params![workspace_id, agent_id],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map(|rev| rev.unwrap_or(1).max(1) as u64)
}

/// The outcome a check from the JSON is stored with.
fn legacy_outcome(entry: &Value) -> &'static str {
    match entry["outcome"].as_str() {
        Some("passed") => "passed",
        Some("failed") => "failed",
        _ => "unable",
    }
}

/// K12.6: every check in the JSON newer than the agent's newest row is
/// imported (an older build wrote it after us). Same JSON entry twice is
/// imported once.
fn import_legacy_checks(conn: &Connection, workspace_id: &str, now: i64) -> MissionsResult<usize> {
    let settings: Option<String> = conn
        .query_row("SELECT settings FROM missions_projects WHERE workspace_id = ?1", [workspace_id], |r| r.get(0))
        .optional()?;
    let Some(settings) = settings.and_then(|s| serde_json::from_str::<Value>(&s).ok()) else { return Ok(0) };
    let Some(checks) = settings["agentChecks"].as_object() else { return Ok(0) };
    let mut imported = 0;
    for (agent_id, entry) in checks {
        if !entry.is_object() {
            continue;
        }
        let at = entry["atMs"].as_i64();
        let newest: Option<(Option<i64>, Option<String>)> = conn
            .query_row(
                "SELECT at_ms, legacy_json FROM missions_checks WHERE workspace_id = ?1 AND agent_id = ?2 \
                 ORDER BY COALESCE(at_ms, 0) DESC, id DESC LIMIT 1",
                params![workspace_id, agent_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let newer = match &newest {
            None => true,
            Some((row_at, legacy)) => {
                let same = legacy.as_deref().and_then(|l| serde_json::from_str::<Value>(l).ok()).as_ref() == Some(entry);
                !same && at.unwrap_or(0) > row_at.unwrap_or(0)
            }
        };
        if !newer {
            continue;
        }
        conn.execute(
            "INSERT INTO missions_checks (workspace_id, agent_id, outcome, note, tests, round, at_ms, legacy_json, created_at_ms) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                workspace_id,
                agent_id,
                legacy_outcome(entry),
                entry["note"].as_str(),
                entry["tests"].as_i64(),
                entry["round"].as_i64(),
                at,
                entry.to_string(),
                now
            ],
        )?;
        imported += 1;
    }
    Ok(imported)
}

impl MissionsStore {
    /// The agent's turns, oldest first.
    pub fn agent_turns(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Vec<TurnRecord>> {
        #[cfg(test)]
        crate::tools::repetition_tests::TURN_READS.with(|n| n.set(n.get() + 1));
        self.read(|c| turns_of(c, workspace_id, agent_id))
    }

    /// n10 A1 0006 (RV2 N1): turns the first poll closed whose follow-up
    /// (the owner's note, the last answer) has not gone through yet.
    pub(crate) fn pending_follow_ups(&self, workspace_id: &str) -> MissionsResult<Vec<TurnRecord>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare(&format!(
                "SELECT {TURN_COLUMNS} FROM missions_turns WHERE workspace_id = ?1 AND ended_at_ms IS NOT NULL \
                 AND json_extract(facts_json, '$.{FOLLOW_UP_PENDING}') = 1 ORDER BY agent_id, turn_no"
            ))?;
            let rows = stmt.query_map([&ws], turn_row)?;
            rows.collect()
        })
    }

    /// n10-G2b: ended turns whose files the journal has not been asked about yet.
    pub(crate) fn pending_turn_files(&self, workspace_id: &str) -> MissionsResult<Vec<TurnRecord>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare(&format!(
                "SELECT {TURN_COLUMNS} FROM missions_turns WHERE workspace_id = ?1 AND ended_at_ms IS NOT NULL \
                 AND (json_extract(facts_json, '$.{}') = 1 OR json_extract(facts_json, '$.{}') IS NOT NULL) ORDER BY ended_at_ms, agent_id, turn_no",
                crate::zone_turns::FILES_PENDING, crate::zone_turns::LOG_PENDING
            ))?;
            let rows = stmt.query_map([&ws], turn_row)?;
            rows.collect()
        })
    }

    /// Changes the facts of `run_id`'s turn, read and written in one transaction.
    pub(crate) fn patch_turn_facts(&self, run_id: &str, change: impl FnOnce(&mut Value) + Send + 'static) -> MissionsResult<()> {
        let run = run_id.to_owned();
        self.transaction(move |c, _| Ok(patch_facts_in(c, &run, change)?))
    }

    /// The follow-up of `run_id`'s turn went through.
    pub(crate) fn follow_up_done(&self, run_id: &str) -> MissionsResult<()> {
        let run = run_id.to_owned();
        self.transaction(move |c, _| {
            c.execute(&format!("UPDATE missions_turns SET facts_json = json_remove(facts_json, '$.{FOLLOW_UP_PENDING}') WHERE run_id = ?1"), [&run])?;
            Ok(())
        })
    }

    /// n10 A2b: the app saw the run's turn alive at `at_ms` (`aliveAtMs`).
    pub(crate) fn stamp_turn_alive(&self, run_id: &str, at_ms: i64) -> MissionsResult<()> {
        let run = run_id.to_owned();
        self.transaction(move |c, _| {
            c.execute(
                "UPDATE missions_turns SET facts_json = json_set(facts_json, '$.aliveAtMs', ?2) WHERE run_id = ?1 AND ended_at_ms IS NULL",
                rusqlite::params![run, at_ms],
            )?;
            Ok(())
        })
    }

    /// n10 A2 (K9.9): the PC slept `gap_ms` during the open turn of
    /// `run_id`; that time is not the turn's length (`awake_ms`).
    pub(crate) fn add_turn_sleep(&self, run_id: &str, gap_ms: i64) -> MissionsResult<()> {
        let run = run_id.to_owned();
        self.transaction(move |c, _| {
            c.execute(
                "UPDATE missions_turns SET facts_json = json_set(facts_json, '$.sleptMs', COALESCE(json_extract(facts_json, '$.sleptMs'), 0) + ?2) \
                 WHERE run_id = ?1 AND ended_at_ms IS NULL",
                rusqlite::params![run, gap_ms],
            )?;
            Ok(())
        })
    }

    /// The turn of a run, if the ledger has it.
    /// n10 F4: adds `value` to the list `key` of the run's turn facts; nothing when the run has no turn.
    pub fn add_turn_fact(&self, run_id: &str, key: &str, value: Value) -> MissionsResult<()> {
        let (run, key) = (run_id.to_owned(), key.to_owned());
        self.transaction(move |conn, _| Ok(add_fact_in(conn, &run, &key, &value)?))
    }

    pub fn turn_of_run(&self, run_id: &str) -> MissionsResult<Option<TurnRecord>> {
        self.read(|c| turn_by_run(c, run_id))
    }

    /// The agent's checks, oldest first.
    pub fn agent_checks(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Vec<CheckRecord>> {
        let (ws, id) = (workspace_id.to_owned(), agent_id.to_owned());
        self.read(move |c| checks_of(c, &ws, &id))
    }

    /// The agent's delivery rows (history copied from the JSON at migration 7), oldest first.
    pub fn agent_deliveries(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Vec<Value>> {
        let (ws, id) = (workspace_id.to_owned(), agent_id.to_owned());
        self.read(move |c| {
            let mut stmt = c.prepare(
                "SELECT state, reason, at_ms, legacy_json FROM missions_deliveries \
                 WHERE workspace_id = ?1 AND agent_id = ?2 ORDER BY id",
            )?;
            let rows = stmt.query_map([&ws, &id], |r| {
                Ok(json!({
                    "state": r.get::<_, String>(0)?,
                    "reason": r.get::<_, Option<String>>(1)?,
                    "atMs": r.get::<_, Option<i64>>(2)?,
                    "legacy": json_text(r.get(3)?),
                }))
            })?;
            rows.collect()
        })
    }

    /// The agent's requirement revision (K4.1).
    pub fn requirement_rev(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<u64> {
        let (ws, id) = (workspace_id.to_owned(), agent_id.to_owned());
        self.read(move |c| requirement_rev(c, &ws, &id))
    }

    /// K12.6 for a project whose checks were only in the JSON (a database
    /// that reached 7 before this project had any row): the same import.
    pub fn migrate_legacy_snapshot(&self, workspace_id: &str) -> MissionsResult<()> {
        self.reconcile_legacy(workspace_id)
    }

    /// K12.6: imports the checks an older build wrote in the JSON after ours.
    pub fn reconcile_legacy(&self, workspace_id: &str) -> MissionsResult<()> {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| import_legacy_checks(conn, &ws, now).map(|_| ()))
    }
}

impl crate::engine::Missions {
    /// Records the start of a turn in an agent's conversation (K1.1). The
    /// agent's current requirement revision goes with it (K4.3). An owner's
    /// turn first moves the revision on (K4.2). `None` when
    /// the conversation is no agent's. Idempotent per run.
    pub(crate) fn record_turn_start(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        run_id: &str,
        origin: TurnOrigin,
        retry_of: Option<&str>,
    ) -> MissionsResult<Option<TurnRecord>> {
        let (ws, conv, run) = (workspace_id.to_owned(), conversation_id.to_owned(), run_id.to_owned());
        let retry = retry_of.filter(|r| !r.is_empty()).map(str::to_owned);
        let now = self.ports.now_ms();
        let model=self.ports.model_of_run(run_id);
        self.store.transaction(move |conn, _| {
            let agent: Option<(String, i64)> = conn
                .query_row(
                    "SELECT agent_id, requirement_rev FROM missions_agents WHERE workspace_id = ?1 AND conversation_id = ?2",
                    params![ws, conv],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((agent_id, rev)) = agent else { return Ok(None) };
            // n10 A1-R2 (K4.2): the owner's own message to the agent is a new
            // requirement, once per run; the turn answers that revision.
            let rev = if origin == TurnOrigin::Owner && turn_by_run(conn, &run)?.is_none() {
                bump_requirement(conn, &ws, &agent_id, now)?
            } else {
                rev.max(1) as u64
            };
            let (mut row, inserted) = insert_turn(conn, &ws, &agent_id, &run, origin, retry.as_deref(), rev, now)?;
            if let Some(model)=model.filter(|m|inserted && !m.is_empty()) {
                conn.execute("UPDATE missions_turns SET facts_json=json_set(facts_json,'$.i4ModelId',?2) WHERE run_id=?1",params![run,model])?;
                row.facts["i4ModelId"]=model.into();
            }
            // F09: the request it works for, as it is now; the agent may serve another one later.
            if inserted {
                if let Some(request) = crate::requests::of_agent(conn, &ws, &agent_id)? {
                    conn.execute("UPDATE missions_turns SET facts_json=json_set(facts_json,'$.request',?2) WHERE run_id=?1", params![run, request])?;
                    row.facts["request"] = request.into();
                }
            }
            Ok(Some(row))
        })
    }

    /// Ends the ledger turn of `run_id` (once). Returns the row and whether
    /// this call ended it. A run without a turn is not an error here.
    pub(crate) fn record_turn_end(&self, run_id: &str, end: TurnEnd, mut outcome: TurnOutcome) -> MissionsResult<Option<(TurnRecord, bool)>> {
        // n10 A1-R1 (K3.1, K3.3): what the runtime reports of the session's
        // tasks after the turn is written with its end; a harness that cannot
        // say writes `background_observable: false`.
        let open = match self.store.turn_of_run(run_id)? {
            Some(turn) if turn.ended_at_ms.is_none() => self.store.agent(&turn.agent_id)?.map(|a| (turn, a)),
            // 1.1.69.4 P2 (2): the end was first seen before the run's final
            // text was written (no answer). The answer that follows, and its
            // report, are kept on that turn; nothing else about it changes.
            Some(turn) if turn.answer.is_none() && outcome.answer.as_deref().is_some_and(|a| !a.trim().is_empty()) => {
                let answer = outcome.answer.clone().unwrap_or_default();
                let observed = match self.store.agent(&turn.agent_id)? {
                    Some(agent) => self.observed_files(&turn.workspace_id, &agent, run_id).0,
                    None => Vec::new(),
                };
                let found = crate::report::facts(&answer, &observed);
                let run = run_id.to_owned();
                return self.store.transaction(move |conn, _| fill_late_answer(conn, &run, &answer, found.report_json.as_ref(), &found.facts));
            }
            _ => None,
        };
        // n10 D1.1-D1.3, step 3: the agent's report, checked against what
        // the app saw, and the commands its harness reported, labelled as the
        // agent's (K6.12). A missing or invalid report is a fact, not an error.
        // F3.1: the files the app saw this turn change, for its log line too.
        let log = if let Some((turn, agent)) = open {
            let (observed, shared_folder) = self.observed_files(&turn.workspace_id, &agent, run_id);
            if !outcome.facts.is_object() {
                outcome.facts = serde_json::json!({});
            }
            // The first observation belongs to this run. Late answers and
            // later writes in the shared folder cannot replace its contents.
            if let Some(facts) = outcome.facts.as_object_mut() {
                facts.remove("observedWork");
                if let Some(folder) = shared_folder.filter(|_| end == TurnEnd::Finished && !observed.is_empty()) {
                    facts.insert("observedWork".into(), crate::verify::observe_work(run_id, &folder, &observed));
                }
            }
            if outcome.report.is_none() && outcome.facts.get("report").is_none() {
                let found = crate::report::facts(outcome.answer.as_deref().unwrap_or_default(), &observed);
                outcome.report = found.report_json;
                if let Some(extra) = found.facts.as_object() {
                    for (key, value) in extra {
                        outcome.facts[key] = value.clone();
                    }
                }
            }
            if let Some(commands) = self.ports.agent_commands(run_id) {
                let labelled: Vec<Value> = commands.into_iter().map(|mut c| {
                    if c.is_object() {
                        c["by"] = json!("agent");
                    }
                    c
                }).collect();
                outcome.facts["agent_commands"] = Value::Array(labelled);
            }
            // n10-G2b: the journal's files of this turn are looked at on the next polls.
            outcome.facts[crate::zone_turns::FILES_PENDING] = true.into();
            // Its log line is owed from the moment the turn ended until it is in the file.
            if turn.origin.engine_owned() {
                outcome.facts[crate::zone_turns::LOG_PENDING] = agent.title.into();
            }
            let tasks = self.ports.active_tasks(&agent.conversation_id);
            outcome.facts["background_observable"] = tasks.is_some().into();
            if let Some(n) = tasks {
                outcome.facts["active_tasks"] = n.into();
            }
            Some(observed)
        } else {
            None
        };
        let run = run_id.to_owned();
        let now = self.ports.now_ms();
        let ended = self.store.transaction(move |conn, _| end_turn(conn, &run, end, &outcome, now))?;
        if let Some((row, true)) = &ended {
            if let (Some(observed), true) = (log, row.origin.engine_owned()) {
                self.log_turn(row, &observed);
            }
            self.recheck_if_work_changed(row)?;
        }
        Ok(ended)
    }

    /// n10 F3.1 (K11.5): one line in `agents-log.md` for a turn the engine
    /// started, written by the app with no model turn. A memory that cannot be
    /// written never holds up the end of a turn: the polls write the line later.
    fn log_turn(&self, row: &TurnRecord, files: &[String]) {
        let Ok(project) = self.project_of(&row.workspace_id) else { return };
        // Round 4 (17 Nov 2026, "files: none" on turn 2): a turn that changed
        // files only through commands is seen by the journal, which the shell
        // may close after the engine saw the run end. Its line waits for it.
        if files.is_empty() && self.ports.turn_files(&project, &row.run_id).is_some_and(|turn| !turn.finished) {
            return;
        }
        if let Err(error) = self.write_owed_log_line(&project, &row.run_id, files, false) {
            eprintln!("missions_agents_log_unwritten code={}; tried again on the next polls", error.code);
        }
    }

    /// The `agents-log.md` line of an ended turn. `again`: an earlier try may
    /// have written it without the app knowing.
    pub(crate) fn write_log_line(&self, project: &crate::model::Project, row: &TurnRecord, title: &str, files: &[String], again: bool) -> MissionsResult<()> {
        let seen;
        let files = if files.is_empty() {
            seen = self.files_changed_in_turn_time(project, row);
            &seen[..]
        } else {
            files
        };
        let end = row.end.map_or("ended", TurnEnd::as_str);
        let day = crate::engine::date(row.ended_at_ms.unwrap_or_else(|| self.ports.now_ms()));
        let line = crate::text::agents_log_line(&day, row.turn_no, title, end, files, row.answer.as_deref().unwrap_or_default());
        if again && self.ports.memory_text(project, "agents-log.md")?.is_some_and(|log| crate::text::log_holds(&log, &line)) {
            return Ok(());
        }
        self.ports.append_memory(project, "agents-log.md", &line).map(|_| ())
    }

    /// 1.1.69.9 re-probe (R5-P2 turn 3, "files: none"): a turn that changed
    /// files only through a shell command, when no journal turn shows it
    /// (none was kept for the run). The files the agent's report names, as
    /// the app finds them: in its folder (its zone, if it has one), changed on
    /// disk while the turn ran. A claim the disk does not bear out is left out.
    fn files_changed_in_turn_time(&self, project: &crate::model::Project, row: &TurnRecord) -> Vec<String> {
        const SLACK_MS: i64 = 2_000;
        let (Some(start), Some(end)) = (row.started_at_ms, row.ended_at_ms) else { return vec![] };
        let claimed: Vec<String> = row.report.as_ref().and_then(|r| r["changed_files"].as_array()).into_iter().flatten()
            .filter_map(Value::as_str).map(|p| p.replace('\\', "/").trim_start_matches("./").to_owned()).filter(|p| !p.is_empty() && !codevalanche_projects::fs::climbs(p) && !absolute(p)).collect();
        // RV2b r5: only paths inside the agent's folder, never `/etc/x` or `C:/…`.
        fn absolute(path: &str) -> bool {
            let b = path.as_bytes();
            std::path::Path::new(path).is_absolute() || path.starts_with('/') || path.starts_with('\\') || (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':')
        }
        if claimed.is_empty() {
            return vec![];
        }
        let Ok(Some(agent)) = self.store.agent(&row.agent_id) else { return vec![] };
        let (root, zone) = match agent.worktree_path.clone() {
            Some(checkout) => (checkout, self.agent_zone(project, &agent)),
            None => match self.ports.project_folder(project) {
                Some(folder) => (folder, crate::zones::zone_of(project, &agent.agent_id)),
                None => return vec![],
            },
        };
        let changed_then = |path: &str| -> bool {
            let Ok(modified) = std::fs::metadata(std::path::Path::new(&root).join(path)).and_then(|m| m.modified()) else { return false };
            let Ok(at) = modified.duration_since(std::time::UNIX_EPOCH) else { return false };
            let at = at.as_millis() as i64;
            at >= start - SLACK_MS && at <= end + SLACK_MS
        };
        let mut out: Vec<String> = vec![];
        for path in claimed {
            // As named, or (an agent working in its zone's folder) under one of its zone's folders.
            let candidates = std::iter::once(path.clone()).chain(zone.iter().map(|z| format!("{}/{path}", z.trim_end_matches('/'))));
            if let Some(found) = candidates.filter(|c| crate::zones::contains(&zone, c)).find(|c| changed_then(c)) {
                if !out.contains(&found) {
                    out.push(found);
                }
            }
        }
        out
    }

    /// n10-NATIV B1-A1-revert (Maintainer, 15 Nov 2026): after a turn, a pass
    /// stands while the agent's files are what was verified; a message alone
    /// voids nothing. Changed (or unknown: no checkout, or a pass from before
    /// this version), the pass is stale and checked again.
    fn recheck_if_work_changed(&self, row: &TurnRecord) -> MissionsResult<()> {
        let (workspace_id, agent_id) = (row.workspace_id.as_str(), row.agent_id.as_str());
        let project = self.project_of(workspace_id)?;
        let Some(check) = project.settings.agent_checks.get(agent_id) else { return Ok(()) };
        if let Some(run) = check["correctionsEnded"].as_str() {
            // A wake cannot resolve the owner's decision. A completed correction
            // may put a different version up for checking, never mark it passed.
            if run == row.run_id.as_str() || row.end != Some(TurnEnd::Finished)
                || !matches!(row.origin, TurnOrigin::Owner | TurnOrigin::Coordinator)
                || check["outcome"] == "checking" {
                return Ok(());
            }
            let Some(previous) = check["work"].as_str() else { return Ok(()) };
            let Some(agent) = self.store.agent(agent_id)? else { return Ok(()) };
            if agent.run_id.as_deref() != Some(row.run_id.as_str())
                || crate::verify::rejected_work(&project, &agent).is_none_or(|now| now == previous) {
                return Ok(());
            }
            let (id, expected) = (agent_id.to_owned(), check.clone());
            let updated = self.store.update_project_with(workspace_id, move |p, conn, _| {
                if p.settings.agent_checks.get(&id) == Some(&expected) && crate::store::read_agent(conn, &id)? == Some(agent) {
                    let fields = p.settings.agent_checks.get_mut(&id).and_then(Value::as_object_mut);
                    if let Some(fields) = fields { fields.remove("correctionsEnded"); fields.remove("work"); }
                }
                Ok(())
            })?;
            self.ports.changed(&updated);
            return Ok(());
        }
        if check["outcome"] != "passed" { return Ok(()); }
        let verified = check["work"].as_str().map(str::to_owned);
        let Some(agent) = self.store.agent(agent_id)? else { return Ok(()) };
        let now_work = self.files_now(&project, &agent);
        if verified.is_some() && verified == now_work {
            return Ok(());
        }
        let (ws, id) = (workspace_id.to_owned(), agent_id.to_owned());
        // Not a new requirement: the turn that changed them is the one to check.
        self.store.transaction(move |conn, now| crate::store::invalidate_passed_check(conn, &ws, &id, now))?;
        self.ports.changed(&self.project_of(workspace_id)?);
        Ok(())
    }

    /// n10 D1.3: the files a turn changed, as the app saw them: what the run
    /// wrote (`files_written`), and in an own checkout what git shows changed.
    fn observed_files(&self, workspace_id: &str, agent: &crate::model::Agent, run_id: &str) -> (Vec<String>, Option<String>) {
        let mut shared_folder = None;
        let mut files = match self.store.project(workspace_id) {
            Ok(Some(project)) => {
                let mut files = self.ports.files_written(&project, run_id);
                // Round 2 (16 Nov 2026): what a command changed (a shell
                // `echo`, a commit) is seen by the turn's journal, not by the
                // CLI's edit tools; "files: none" was written for such turns.
                if agent.worktree_path.is_none() {
                    if let Some(turn) = self.ports.turn_files(&project, run_id) {
                        // Not what agents in other zones wrote meanwhile (RV2b).
                        let seen: Vec<String> = turn.inside.into_iter().chain(turn.outside).collect();
                        files.extend(self.own_turn_paths(&project, agent, run_id, seen).unwrap_or_default());
                    }
                    if !files.is_empty() {
                        shared_folder = self.ports.project_folder(&project);
                    }
                }
                files
            }
            _ => vec![],
        };
        if let Some(worktree) = agent.worktree_path.as_deref() {
            files.extend(crate::merge::changed_in_checkout(worktree));
        }
        (files, shared_folder)
    }

    /// K1: the host's hook for every admitted turn of an agent's conversation,
    /// whoever started it. `origin` comes from trusted metadata only (K1.3).
    /// A harness turn is the agent's own work (`on_agent_self_turn`); an
    /// owner's, a peer's or an unmarked one is a direct turn
    /// (`on_direct_agent_turn`); the engine's own runs were recorded when it
    /// started them, so only the ledger row is made here.
    pub fn on_agent_turn_started(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        run_id: &str,
        origin: TurnOrigin,
        retry_of: Option<&str>,
    ) -> MissionsResult<TurnRecord> {
        match origin {
            TurnOrigin::Harness => {
                self.on_agent_self_turn(workspace_id, conversation_id, run_id)?;
            }
            TurnOrigin::Owner | TurnOrigin::Peer | TurnOrigin::Unknown => {
                self.direct_turn(workspace_id, conversation_id, run_id, origin)?;
            }
            TurnOrigin::Coordinator | TurnOrigin::Restart => {}
        }
        self.record_turn_start(workspace_id, conversation_id, run_id, origin, retry_of)?
            .ok_or_else(|| MissionsError::not_found("missions_turn_agent_unknown", "This conversation is no agent's."))
    }

    /// K1.2: the end of a turn, as the runtime reported it. Only that run's
    /// row changes, once. The agent's answer changes only when the run is the
    /// agent's current one; its state stays the engine's (the poll still
    /// follows the run to its card and the coordinator's notice). K1.5: an
    /// owner's turn, ended here, is the one "the owner wrote" note.
    #[allow(clippy::too_many_arguments)]
    pub fn on_agent_turn_finished(
        &self,
        workspace_id: &str,
        conversation_id: &str,
        run_id: &str,
        end: TurnEnd,
        answer: &str,
        error: Option<&str>,
        error_class: Option<&str>,
        report: Option<Value>,
        facts: Value,
    ) -> MissionsResult<TurnRecord> {
        let agent = self
            .store
            .agent_by_conversation(workspace_id, conversation_id)?
            .ok_or_else(|| MissionsError::not_found("missions_turn_agent_unknown", "This conversation is no agent's."))?;
        let outcome = TurnOutcome {
            answer: (!answer.trim().is_empty()).then(|| answer.to_owned()),
            error: error.map(str::to_owned),
            error_class: error_class.map(str::to_owned),
            report,
            facts,
        };
        let Some((row, ended_now)) = self.record_turn_end(run_id, end, outcome)? else {
            return Err(MissionsError::not_found("missions_turn_unknown", "This run has no turn."));
        };
        if row.agent_id != agent.agent_id {
            return Err(MissionsError::conflict("missions_turn_other_agent", "This run is another agent's."));
        }
        if ended_now {
            self.after_turn_end(workspace_id, &row)?;
        }
        Ok(row)
    }

    /// What follows a turn's end, once, by whoever ended it (K1.2): the
    /// answer becomes the agent's last one when the run is still its current
    /// run, and an owner's turn tells the Coordinator "the owner wrote"
    /// (K1.5). n10 A1 0005 (RV1 N2): also for the turns the first poll closes
    /// under the engine's lock, called after the lock is released.
    pub(crate) fn after_turn_end(&self, workspace_id: &str, row: &TurnRecord) -> MissionsResult<()> {
        if row.facts[crate::restore::HELD] == true {
            return Ok(());
        }
        let Some(agent) = self.store.agent(&row.agent_id)? else { return Ok(()) };
        // Round 2 G5 (16 Nov 2026): a direct turn (the owner's, a peer's)
        // in the conversation of an agent that is not on a run of the
        // engine's (stopped, failed) is its newest answer too; its
        // `lastAnswer` stayed on the turn before.
        let origin = row.origin;
        let direct = move |a: &crate::model::Agent| {
            !origin.engine_owned()
                && origin != TurnOrigin::Harness
                && !matches!(a.state, crate::model::AgentState::Queued | crate::model::AgentState::Starting | crate::model::AgentState::Working | crate::model::AgentState::Waiting)
        };
        // Only a turn newer than the agent's current run's: an older one never replaces it (RV1 N2).
        let current_no = match agent.run_id.as_deref() {
            Some(run) => self.store.turn_of_run(run)?.map(|t| t.turn_no),
            None => None,
        };
        let newest = current_no.is_none_or(|no| row.turn_no > no);
        let direct = move |a: &crate::model::Agent| newest && direct(a);
        if agent.run_id.as_deref() == Some(row.run_id.as_str()) || direct(&agent) {
            if let Some(stored) = row.answer.as_deref().map(|a| crate::text::bound(a, crate::text::ANSWER_MAX_CHARS)) {
                let run = row.run_id.clone();
                self.store.update_agent(&agent.agent_id, None, move |a| {
                    // Re-read inside the write: still this run's agent, or still not on one of the engine's.
                    if a.run_id.as_deref() == Some(run.as_str()) || direct(a) {
                        a.last_answer = Some(stored);
                    }
                    Ok(())
                })?;
            }
        }
        // 1.1.76.3 (D20 "stopped"): a turn the engine does not follow (the owner wrote in the agent's
        // chat; the agent stays Idle on that run) that ended stopped marks the agent `stopped_in_turn`,
        // as the end of a stopped turn of the engine's own does. Without the mark the card and Tasks
        // read the agent as "done", and only the turn ledger knew it had been stopped. Only the
        // agent's current run, only at rest, and never over a reason someone else wrote.
        if row.end == Some(TurnEnd::Stopped) && !origin.engine_owned() && origin != TurnOrigin::Harness {
            self.mark_stopped_direct_agent(workspace_id, &agent.agent_id, &row.run_id)?;
        }
        // n10 E1 (K8.3): told at the turn's start, with the owner's words,
        // when the host gave them; else here, as before.
        // 1.1.69.4 (RENOTARE row 66): an owner's turn from long ago that the
        // first poll after a restart closes is no news; the Coordinator's
        // first wake after a restart already carries the app's summary.
        let stale = row.facts["closed_at_reconciliation"] == true
            && row.started_at_ms.is_some_and(|at| self.ports.now_ms() - at > crate::engine::RESUME_IDLE_MS);
        if row.origin == TurnOrigin::Owner && !stale {
            self.owner_wrote(workspace_id, &agent.agent_id, None, Some(&row.run_id))?;
        }
        // N33: its card showed the agent at work on this turn (`agents_shown`).
        if !origin.engine_owned() && origin != TurnOrigin::Harness {
            if let Some(project) = self.store.project(workspace_id)? {
                self.ports.changed(&project);
            }
        }
        Ok(())
    }

    /// Stops exactly the turn of `run_id` (never the conversation's current
    /// run by another name). An ended or unknown turn: nothing happens.
    pub fn stop_agent_turn(&self, workspace_id: &str, conversation_id: &str, run_id: &str) -> MissionsResult<()> {
        let _guard = self.serial(workspace_id);
        let Some(turn) = self.store.turn_of_run(run_id)? else { return Ok(()) };
        if turn.ended_at_ms.is_some() || turn.workspace_id != workspace_id {
            return Ok(());
        }
        let Some(agent) = self.store.agent_by_conversation(workspace_id, conversation_id)? else { return Ok(()) };
        if agent.agent_id != turn.agent_id {
            return Ok(());
        }
        if agent.run_id.as_deref() == Some(run_id) {
            self.stop_locked(&agent, |run| self.ports.cancel(run), None)?;
        } else {
            self.ports.cancel(run_id);
            self.record_turn_end(run_id, TurnEnd::Stopped, TurnOutcome::default())?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod reconcile_tests;
