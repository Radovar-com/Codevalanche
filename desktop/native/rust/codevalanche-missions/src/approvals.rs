//! n10 S3 (K7.6–K7.10): the owner's approvals of protected actions and the
//! journal of actions that leave the computer (migrations 6 and 7).
//!
//! Generic on purpose: an action is a JSON value the caller builds (for a
//! push: the URL, every ref with its old and new commit, forced or not). The
//! store compares it exactly, by a canonical form (keys sorted) and its
//! SHA-256, so two spellings of the same action match and any difference is a
//! new approval. Nothing here knows what git is.
//!
//! * An approval is born only from the owner's route ([`MissionsStore::grant_approval`];
//!   K7.7), is used at most once, only before it expires, and never after
//!   Stop on its run ([`MissionsStore::revoke_run_approvals`]; K7.8).
//! * Using it writes the journal row `pending` in the same transaction, so the
//!   row exists before the action is sent (K7.9). The action's result moves it
//!   to `succeeded` or `failed`; an app that stopped in between leaves it
//!   `pending`, and the next start makes it `unknown`.
//! * A `pending` or `unknown` action is never repeated on its own (K7.10): the
//!   same action again is refused until the owner says what happened.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::error::{MissionsError, MissionsResult};
use crate::store::MissionsStore;

/// Writes one "Yes" of the owner on `conn`, inside the caller's write
/// transaction (n10 S3 p2 A01: the app writes the approval and the answer on
/// the owner's card in one transaction, so neither exists without the other).
pub fn insert_approval(conn: &Connection, a: &NewApproval) -> MissionsResult<()> {
    if a.expires_at_ms <= a.granted_at_ms {
        return Err(MissionsError::invalid("approval_already_expired", "An approval must expire after it is given."));
    }
    if a.run_id.is_empty() {
        return Err(MissionsError::invalid("approval_without_run", "An approval belongs to one run."));
    }
    let canonical = canonical_action(&a.action);
    conn.execute(
        "INSERT INTO missions_approvals (approval_id, workspace_id, agent_id, run_id, harness, kind, action, \
         action_hash, granted_at_ms, expires_at_ms) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            a.approval_id,
            a.workspace_id,
            a.agent_id,
            a.run_id,
            a.harness,
            a.kind,
            canonical,
            action_hash(&canonical),
            a.granted_at_ms,
            a.expires_at_ms
        ],
    )?;
    Ok(())
}

/// One "Yes" of the owner, as the route records it.
#[derive(Debug, Clone, PartialEq)]
pub struct NewApproval {
    pub approval_id: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub harness: String,
    /// What kind of action (`git_push`, `git_raw`, `connector_send`, …).
    pub kind: String,
    pub action: Value,
    pub granted_at_ms: i64,
    pub expires_at_ms: i64,
}

/// An action the app itself is about to send (an app tool with an external
/// effect), journaled before it is sent.
#[derive(Debug, Clone, PartialEq)]
pub struct NewExternalAction {
    pub action_id: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub approval_id: Option<String>,
    pub kind: String,
    pub target: String,
    pub action: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ActionState {
    Pending,
    Succeeded,
    Failed,
    Unknown,
}

impl ActionState {
    pub fn as_str(self) -> &'static str {
        match self {
            ActionState::Pending => "pending",
            ActionState::Succeeded => "succeeded",
            ActionState::Failed => "failed",
            ActionState::Unknown => "unknown",
        }
    }
    pub fn parse(s: &str) -> Option<ActionState> {
        Some(match s {
            "pending" => ActionState::Pending,
            "succeeded" => ActionState::Succeeded,
            "failed" => ActionState::Failed,
            "unknown" => ActionState::Unknown,
            _ => return None,
        })
    }
    /// `pending` and `unknown`: nobody knows whether it left.
    pub fn is_open(self) -> bool {
        matches!(self, ActionState::Pending | ActionState::Unknown)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExternalAction {
    pub action_id: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub run_id: String,
    pub approval_id: Option<String>,
    pub kind: String,
    pub target: String,
    pub action: Value,
    pub state: ActionState,
    pub result: Option<Value>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

/// What the project's approved pushes sent (or may have sent).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PushedCommits {
    /// The commits a determined push sent.
    pub commits: Vec<String>,
    /// RV1 m3: a push whose content the app could not tell (`git_raw`, such
    /// as `--mirror`, or a harness push with no known commit, or one that
    /// sends every branch) succeeded or may have: anything may have left.
    pub undetermined: bool,
    /// RV2 W2: the commits a push of several refs may have sent before it
    /// failed (without `--atomic`, git sends each ref on its own).
    pub maybe: Vec<String>,
}

/// A journal row that sent history somewhere the app cannot name commit by
/// commit. Mail (`send-email`, `imap-send`) sends patches, not history.
fn sent_cannot_be_told(row: &ExternalAction) -> bool {
    match row.kind.as_str() {
        "git_raw" => !matches!(row.action["subcommand"].as_str(), Some("send-email" | "imap-send")),
        "harness_command" => {
            let command = row.action["command"].as_str().unwrap_or_default();
            let words: Vec<&str> = command.split_whitespace().collect();
            let pushes = words.iter().any(|w| *w == "push" || *w == "dcommit" || *w == "submit");
            let everything = words.iter().any(|w| matches!(*w, "--mirror" | "--all" | "--tags"));
            pushes && (everything || row.action["target"]["commit"].as_str().is_none_or(str::is_empty))
        }
        _ => false,
    }
}

/// The approval that was used and the journal row written for it (the row's
/// id is the approval's: one approval, one action).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Consumed {
    pub approval_id: String,
    pub action_id: String,
}

/// The owner's answer on a `pending`/`unknown` action (K7.10's card).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerVerdict {
    /// "s-a făcut"
    Done,
    /// "nu s-a făcut"
    NotDone,
    /// "încearcă din nou": the owner takes it as not done so a new approval
    /// may send it again; the row keeps that the owner chose this.
    TryAgain,
}

/// The action as compared and stored: object keys sorted at every level.
pub fn canonical_action(action: &Value) -> String {
    fn write(v: &Value, out: &mut String) {
        match v {
            Value::Object(map) => {
                let mut keys: Vec<&String> = map.keys().collect();
                keys.sort();
                out.push('{');
                for (i, k) in keys.into_iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&Value::String(k.clone()).to_string());
                    out.push(':');
                    write(&map[k], out);
                }
                out.push('}');
            }
            Value::Array(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write(item, out);
                }
                out.push(']');
            }
            other => out.push_str(&other.to_string()),
        }
    }
    let mut out = String::new();
    write(action, &mut out);
    out
}

pub fn action_hash(canonical: &str) -> String {
    Sha256::digest(canonical.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

const ACTION_COLUMNS: &str = "action_id, workspace_id, agent_id, run_id, approval_id, kind, target, action, state, result, \
    created_at_ms, updated_at_ms";

fn action_row(r: &Row<'_>) -> rusqlite::Result<ExternalAction> {
    let action: String = r.get(7)?;
    let result: Option<String> = r.get(9)?;
    Ok(ExternalAction {
        action_id: r.get(0)?,
        workspace_id: r.get(1)?,
        agent_id: r.get(2)?,
        run_id: r.get(3)?,
        approval_id: r.get(4)?,
        kind: r.get(5)?,
        target: r.get(6)?,
        action: serde_json::from_str(&action).unwrap_or(Value::Null),
        // A state outside the CHECK cannot be stored; read anything else as
        // unknown, the state that is never acted on alone.
        state: ActionState::parse(&r.get::<_, String>(8)?).unwrap_or(ActionState::Unknown),
        result: result.and_then(|t| serde_json::from_str(&t).ok()),
        created_at_ms: r.get(10)?,
        updated_at_ms: r.get(11)?,
    })
}

fn insert_action(conn: &Connection, a: &NewExternalAction, now: i64) -> MissionsResult<()> {
    let canonical = canonical_action(&a.action);
    conn.execute(
        "INSERT INTO missions_external_actions (action_id, workspace_id, agent_id, run_id, approval_id, kind, target, \
         action, action_hash, state, result, created_at_ms, updated_at_ms) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', NULL, ?10, ?10)",
        params![
            a.action_id,
            a.workspace_id,
            a.agent_id,
            a.run_id,
            a.approval_id,
            a.kind,
            a.target,
            canonical,
            action_hash(&canonical),
            now
        ],
    )?;
    Ok(())
}

/// An open (`pending`/`unknown`) journal row of the same agent for exactly
/// this action, if any.
/// The same action of the same actor still open (K7.10). The actor is the
/// project's agent; a run with no project agent (a plain conversation, so
/// `agent_id` is empty) is its own actor (RV1 round 2: an empty id is not an
/// identity shared by every conversation).
fn open_same_action(conn: &Connection, agent_id: &str, run_id: &str, hash: &str) -> rusqlite::Result<Option<ExternalAction>> {
    let (column, actor) = if agent_id.is_empty() { ("run_id", run_id) } else { ("agent_id", agent_id) };
    conn.query_row(
        &format!(
            "SELECT {ACTION_COLUMNS} FROM missions_external_actions \
             WHERE {column} = ?1 AND agent_id = ?3 AND action_hash = ?2 AND state IN ('pending', 'unknown') \
             ORDER BY created_at_ms LIMIT 1"
        ),
        params![actor, hash, agent_id],
        action_row,
    )
    .optional()
}

fn not_repeated(existing: &ExternalAction) -> MissionsError {
    MissionsError::conflict(
        "external_action_outcome_unknown",
        format!(
            "The same action ({}) was started before and nobody knows whether it went out. It is not repeated until the owner says what happened.",
            existing.action_id
        ),
    )
}

impl MissionsStore {
    /// K7.7: called only from the owner's authenticated route.
    pub fn grant_approval(&self, a: NewApproval) -> MissionsResult<()> {
        self.transaction(move |conn, _now| insert_approval(conn, &a))
    }

    /// Finds an unused, unexpired, unrevoked approval of `run_id` for exactly
    /// `action`, marks it used and writes the journal row `pending`, all in
    /// one transaction. `None`: there is none (the caller asks the owner).
    /// `Err(external_action_outcome_unknown)`: the same action of this agent
    /// is still `pending`/`unknown` (K7.10), and the approval stays unused.
    pub fn consume_approval(
        &self,
        run_id: &str,
        action: &Value,
        target: &str,
        now_ms: i64,
    ) -> MissionsResult<Option<Consumed>> {
        self.consume(run_id, action, target, now_ms, false)
    }

    /// The owner's own yes on a card for this exact action (n10-NATIV, ERATA
    /// E1: a retry is a new request with a new approval): the same as
    /// [`Self::consume_approval`], and an open row of the same action does not
    /// refuse it, since the owner was asked. The new run gets its own
    /// `pending` row, so a second interruption leaves a trace too (RV1 N1).
    /// The app never calls this on its own (K7.10).
    pub fn consume_owner_yes(
        &self,
        run_id: &str,
        action: &Value,
        target: &str,
        now_ms: i64,
    ) -> MissionsResult<Option<Consumed>> {
        self.consume(run_id, action, target, now_ms, true)
    }

    fn consume(
        &self,
        run_id: &str,
        action: &Value,
        target: &str,
        now_ms: i64,
        owner_yes: bool,
    ) -> MissionsResult<Option<Consumed>> {
        let run = run_id.to_owned();
        let target = target.to_owned();
        let canonical = canonical_action(action);
        self.transaction(move |conn, now| {
            let hash = action_hash(&canonical);
            let found: Option<(String, String, String, String)> = conn
                .query_row(
                    "SELECT approval_id, workspace_id, agent_id, kind FROM missions_approvals \
                     WHERE run_id = ?1 AND action_hash = ?2 AND action = ?3 AND consumed_at_ms IS NULL \
                     AND revoked_at_ms IS NULL AND granted_at_ms <= ?4 AND ?4 < expires_at_ms \
                     ORDER BY granted_at_ms, approval_id LIMIT 1",
                    params![run, hash, canonical, now_ms],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                )
                .optional()?;
            let Some((approval_id, workspace_id, agent_id, kind)) = found else { return Ok(None) };
            if !owner_yes {
                if let Some(existing) = open_same_action(conn, &agent_id, &run, &hash)? {
                    return Err(not_repeated(&existing));
                }
            }
            let used = conn.execute(
                "UPDATE missions_approvals SET consumed_at_ms = ?2 WHERE approval_id = ?1 AND consumed_at_ms IS NULL",
                params![approval_id, now_ms],
            )?;
            if used != 1 {
                return Ok(None);
            }
            insert_action(
                conn,
                &NewExternalAction {
                    action_id: approval_id.clone(),
                    workspace_id,
                    agent_id,
                    run_id: run.clone(),
                    approval_id: Some(approval_id.clone()),
                    kind,
                    target: target.clone(),
                    action: serde_json::from_str(&canonical).unwrap_or(Value::Null),
                },
                now,
            )?;
            Ok(Some(Consumed { action_id: approval_id.clone(), approval_id }))
        })
    }

    /// K7.8: Stop on an agent. Every approval of its run not yet used stops
    /// counting. Returns how many.
    pub fn revoke_run_approvals(&self, run_id: &str) -> MissionsResult<usize> {
        let run = run_id.to_owned();
        self.transaction(move |conn, now| {
            Ok(conn.execute(
                "UPDATE missions_approvals SET revoked_at_ms = ?2 \
                 WHERE run_id = ?1 AND consumed_at_ms IS NULL AND revoked_at_ms IS NULL",
                params![run, now],
            )?)
        })
    }

    /// K7.9 for the app's own tools: the row is written `pending` before the
    /// action is sent. Refused while the same action of this agent is open.
    pub fn begin_external_action(&self, a: NewExternalAction) -> MissionsResult<()> {
        self.transaction(move |conn, now| {
            let hash = action_hash(&canonical_action(&a.action));
            if let Some(existing) = open_same_action(conn, &a.agent_id, &a.run_id, &hash)? {
                return Err(not_repeated(&existing));
            }
            insert_action(conn, &a, now)
        })
    }

    /// The result of a sent action. Only a `pending` row moves; returns
    /// whether it did.
    pub fn finish_external_action(&self, action_id: &str, state: ActionState, result: Option<Value>) -> MissionsResult<bool> {
        if state == ActionState::Pending {
            return Err(MissionsError::invalid("external_action_state", "A result is succeeded, failed or unknown."));
        }
        let id = action_id.to_owned();
        self.transaction(move |conn, now| {
            Ok(conn.execute(
                "UPDATE missions_external_actions SET state = ?2, result = ?3, updated_at_ms = ?4 \
                 WHERE action_id = ?1 AND state = 'pending'",
                params![id, state.as_str(), result.map(|r| r.to_string()), now],
            )? == 1)
        })
    }

    /// At app start: every action still `pending` was cut off and its
    /// outcome is not known. Returns the ids now `unknown`.
    pub fn settle_interrupted_actions(&self) -> MissionsResult<Vec<String>> {
        self.transaction(move |conn, now| {
            let ids: Vec<String> = conn
                .prepare("SELECT action_id FROM missions_external_actions WHERE state = 'pending' ORDER BY created_at_ms, action_id")?
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            conn.execute(
                "UPDATE missions_external_actions SET state = 'unknown', updated_at_ms = ?1 WHERE state = 'pending'",
                params![now],
            )?;
            Ok(ids)
        })
    }

    /// The run ended: its actions still `pending` (sent, no result came
    /// back) become `unknown`. Returns their ids.
    pub fn settle_run_actions(&self, run_id: &str) -> MissionsResult<Vec<String>> {
        let run = run_id.to_owned();
        self.transaction(move |conn, now| {
            let ids: Vec<String> = conn
                .prepare("SELECT action_id FROM missions_external_actions WHERE run_id = ?1 AND state = 'pending' ORDER BY created_at_ms, action_id")?
                .query_map(params![run], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            conn.execute(
                "UPDATE missions_external_actions SET state = 'unknown', updated_at_ms = ?2 WHERE run_id = ?1 AND state = 'pending'",
                params![run, now],
            )?;
            Ok(ids)
        })
    }

    /// K7.10's card: the owner says whether an open action happened. A
    /// "try again" is a new approval, not a change here.
    pub fn owner_settles_external_action(&self, action_id: &str, verdict: OwnerVerdict) -> MissionsResult<bool> {
        let id = action_id.to_owned();
        self.transaction(move |conn, now| {
            let (state, said) = match verdict {
                OwnerVerdict::Done => (ActionState::Succeeded, "done"),
                OwnerVerdict::NotDone => (ActionState::Failed, "not_done"),
                OwnerVerdict::TryAgain => (ActionState::Failed, "try_again"),
            };
            Ok(conn.execute(
                "UPDATE missions_external_actions SET state = ?2, result = ?3, updated_at_ms = ?4 \
                 WHERE action_id = ?1 AND state IN ('pending', 'unknown')",
                params![id, state.as_str(), serde_json::json!({"settledBy": "owner", "verdict": said}).to_string(), now],
            )? == 1)
        })
    }

    /// Whose run `run_id` is: (workspace, agent), the coordinator's run
    /// included (agent [`crate::model::COORDINATOR`]). `None`: not a Missions run.
    pub fn run_owner(&self, run_id: &str) -> MissionsResult<Option<(String, String)>> {
        let run = run_id.to_owned();
        self.read(move |c| {
            let agent = c
                .query_row(
                    "SELECT workspace_id, agent_id FROM missions_agents WHERE run_id = ?1 ORDER BY updated_at_ms DESC LIMIT 1",
                    params![run],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if agent.is_some() {
                return Ok(agent);
            }
            c.query_row(
                "SELECT workspace_id FROM missions_projects WHERE coordinator_run_id = ?1 LIMIT 1",
                params![run],
                |r| Ok((r.get::<_, String>(0)?, crate::model::COORDINATOR.to_owned())),
            )
            .optional()
        })
    }

    pub fn external_action(&self, action_id: &str) -> MissionsResult<Option<ExternalAction>> {
        let id = action_id.to_owned();
        self.read(move |c| {
            c.query_row(
                &format!("SELECT {ACTION_COLUMNS} FROM missions_external_actions WHERE action_id = ?1"),
                params![id],
                action_row,
            )
            .optional()
        })
    }

    /// n10 S3 (test 22): every commit an agent's push in this project sent or
    /// may have sent: a push that succeeded, failed (it may have sent part),
    /// or whose outcome nobody knows.
    /// `over_before`: the journal rows [`Self::pushes_over`] read just before
    /// the merge asked about was delivered (RV2 W1, X1): a push that cannot
    /// be told commit by commit and was already over then cannot have sent
    /// it; any other one (finished later, or still `pending`/`unknown`) may.
    /// No clock: a row is "before" only if it was seen over before.
    pub fn possibly_pushed_commits(&self, workspace_id: &str, over_before: &[String]) -> MissionsResult<PushedCommits> {
        let ws = workspace_id.to_owned();
        let actions: Vec<ExternalAction> = self.read(move |c| {
            c.prepare(&format!(
                "SELECT {ACTION_COLUMNS} FROM missions_external_actions \
                 WHERE workspace_id = ?1 AND state IN ('succeeded', 'pending', 'unknown', 'failed') \
                 AND kind IN ('git_push', 'git_raw', 'harness_command') ORDER BY created_at_ms, action_id"
            ))?
            .query_map(params![ws], action_row)?
            .collect()
        })?;
        let mut pushed = PushedCommits::default();
        for row in actions {
            // A push is over once it succeeded or failed. One already over
            // when the delivery began cannot have sent it (RV2 W1, X1).
            let over_before = matches!(row.state, ActionState::Succeeded | ActionState::Failed) && over_before.iter().any(|id| *id == row.action_id);
            pushed.undetermined |= sent_cannot_be_told(&row) && !over_before;
            let sent = row.action["updates"].as_array().into_iter().flatten().filter_map(|u| u["source"].as_str());
            // RV1 round 5 (W2-a, W2-b): a failed push may still have moved
            // refs on the remote (one ref of several, `--mirror`/`--all` half
            // way, or the link dropping after the server took it). Its
            // commits count as "may have been pushed", never as not sent.
            let into = if row.state == ActionState::Failed { &mut pushed.maybe } else { &mut pushed.commits };
            for commit in sent.chain(row.action["target"]["commit"].as_str()) {
                if !commit.is_empty() && !into.iter().any(|c| c == commit) {
                    into.push(commit.to_owned());
                }
            }
        }
        Ok(pushed)
    }

    /// RV2 X1: the ids of the project's pushes that cannot be told commit by
    /// commit and are over (`succeeded`/`failed`) now. Read BEFORE a merge is
    /// delivered and kept with it: only these count as over before it.
    pub fn pushes_over(&self, workspace_id: &str) -> MissionsResult<Vec<String>> {
        let ws = workspace_id.to_owned();
        let rows: Vec<ExternalAction> = self.read(move |c| {
            c.prepare(&format!(
                "SELECT {ACTION_COLUMNS} FROM missions_external_actions \
                 WHERE workspace_id = ?1 AND state IN ('succeeded', 'failed') \
                 AND kind IN ('git_raw', 'harness_command') ORDER BY created_at_ms, action_id"
            ))?
            .query_map(params![ws], action_row)?
            .collect()
        })?;
        Ok(rows.into_iter().filter(sent_cannot_be_told).map(|row| row.action_id).collect())
    }

    /// The project's actions whose outcome nobody knows (`pending`/`unknown`),
    /// with those of runs outside any project (`workspace_id` empty: a plain
    /// conversation), which every project's owner card shows (K7.10).
    pub fn open_external_actions(&self, workspace_id: &str) -> MissionsResult<Vec<ExternalAction>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            c.prepare(&format!(
                "SELECT {ACTION_COLUMNS} FROM missions_external_actions \
                 WHERE workspace_id IN (?1, '') AND state IN ('pending', 'unknown') ORDER BY created_at_ms, action_id"
            ))?
            .query_map(params![ws], action_row)?
            .collect()
        })
    }
}
