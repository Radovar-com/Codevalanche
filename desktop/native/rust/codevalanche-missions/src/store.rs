//! Missions rows in the one local database (`codevalanche-store`, migration 3).
//!
//! Every write is one transaction: a domain error inside it rolls everything
//! back. Revisions back the owner's optimistic edits (settings, autonomy, data
//! policy, task actions); the app's own writes never fail on a revision.

use std::sync::{Arc, Mutex};

use codevalanche_store::{Store, StoreError};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;

use crate::error::{MissionsError, MissionsResult};
use crate::model::{
    Agent, InboxItem, Lifecycle, NewAgent, NewProject, Project, Settings, UsageRecord, COORDINATOR,
};

#[path = "store_owner_words.rs"]
mod owner_words;
#[path = "store_rows.rs"]
mod rows;
#[path = "store_usage.rs"]
mod usage_rows;
pub(crate) use rows::{change_agent_in, inbox_row, insert_post, mark_delivered_in, set_told_in, tell_once_in};
use rows::{agent_row, json_opt};

pub(crate) fn no_agent() -> MissionsError {
    MissionsError::not_found("missions_agent_not_found", "There is no agent with that id.")
}

#[derive(Clone)]
pub struct MissionsStore {
    store: Arc<Store>,
    changed: Arc<std::sync::OnceLock<fn()>>,
    pub(crate) restore: Arc<crate::restore::Gate>,
}

const PROJECT_COLUMNS: &str = "workspace_id, tenant_id, owner_id, coordinator_conversation_id, lifecycle, model_id, \
    settings, settings_revision, autonomy, autonomy_revision, data_policy, data_policy_revision, coordinator_run_id, \
    revision, migrated_from, created_at_ms, updated_at_ms";
const AGENT_COLUMNS: &str = "agent_id, workspace_id, conversation_id, title, instructions, state, run_id, worktree_path, \
    waiting_reason, last_answer, unread, restarts, nudged_at_ms, last_activity_at_ms, revision, created_at_ms, updated_at_ms, observed_seq, \
    requirement_rev, expected";
/// n10 E1 (K8.1): `missions_watch_state` key of the first waiting `inform`.
/// n10 E1 (K8.8): the watch-state key of when the coordinator last worked.
const COORDINATOR_ACTIVITY_KEY: &str = "coordinator-activity";
/// The coordinator run whose idle state was last published (bug 12, 5 Dec 2026).
const COORDINATOR_IDLE_PUBLISHED_KEY: &str = "coordinator-idle-published";

/// n10 E1: the post kind that records an agent's `missions_start_agents` call.
pub const CALL_POST: &str = "call";

pub(crate) const INBOX_COLUMNS: &str =
    "id, workspace_id, recipient, kind, body, created_at_ms, delivered_at_ms, delivered_run_id, event_kind";

fn project_row(r: &Row<'_>) -> rusqlite::Result<Project> {
    stored_project_row(r).map(|(project, _)| project)
}

/// Which saved project columns this app could read. Settings or a lifecycle
/// it cannot take are shown as defaults, but a write path never saves those
/// defaults over what is stored (F3-V2 F2).
#[derive(Clone, Copy)]
struct Readable {
    settings: bool,
    lifecycle: bool,
}

fn stored_project_row(r: &Row<'_>) -> rusqlite::Result<(Project, Readable)> {
    let settings: String = r.get(6)?;
    let read = serde_json::from_str::<Settings>(&settings).ok();
    let lifecycle = Lifecycle::parse(&r.get::<_, String>(4)?);
    let readable = Readable { settings: read.is_some(), lifecycle: lifecycle.is_some() };
    Ok((Project {
        workspace_id: r.get(0)?,
        tenant_id: r.get(1)?,
        owner_id: r.get(2)?,
        coordinator_conversation_id: r.get(3)?,
        lifecycle: lifecycle.unwrap_or(Lifecycle::Active),
        model_id: r.get(5)?,
        settings: read.unwrap_or_else(|| Settings::locked_from(&settings)),
        settings_revision: r.get::<_, i64>(7)? as u64,
        autonomy: json_opt(r.get(8)?),
        autonomy_revision: r.get::<_, i64>(9)? as u64,
        data_policy: json_opt(r.get(10)?),
        data_policy_revision: r.get::<_, i64>(11)? as u64,
        coordinator_run_id: r.get(12)?,
        revision: r.get::<_, i64>(13)? as u64,
        migrated_from: r.get(14)?,
        created_at_ms: r.get(15)?,
        updated_at_ms: r.get(16)?,
    }, readable))
}

pub(crate) fn read_project(conn: &Connection, workspace_id: &str) -> rusqlite::Result<Option<Project>> {
    let project = conn
        .query_row(&format!("SELECT {PROJECT_COLUMNS} FROM missions_projects WHERE workspace_id = ?1"), [workspace_id], project_row)
        .optional()?;
    project.map(|p| with_check_verification(conn, p)).transpose()
}

/// n10 A1 0005 (R34-05): fills [`crate::model::Settings::check_verification`]
/// from the check rows, the projection the tools read (`verification_of`).
/// An agent with no check row yet keeps its JSON summary on the cards.
fn with_check_verification(conn: &Connection, mut project: Project) -> rusqlite::Result<Project> {
    let ids: Vec<String> = project.settings.agent_checks.keys().cloned().collect();
    for id in ids {
        let checks = crate::turns::checks_of(conn, &project.workspace_id, &id)?;
        if checks.is_empty() {
            continue;
        }
        let rev: Option<i64> = conn.query_row("SELECT requirement_rev FROM missions_agents WHERE agent_id = ?1", [&id], |r| r.get(0)).optional()?;
        let last_ended: Option<i64> = conn.query_row("SELECT MAX(turn_no) FROM missions_turns WHERE workspace_id = ?1 AND agent_id = ?2 AND ended_at_ms IS NOT NULL",
            [&project.workspace_id, &id], |r| r.get(0))?;
        let told = crate::dimensions::current_check(&checks, rev.unwrap_or(1).max(1) as u64,
            last_ended.and_then(|n| u64::try_from(n).ok()), project.settings.agent_checks.get(&id));
        let (verification, stale_reason) = crate::dimensions::told_now(told, &checks, project.settings.agent_merges.get(&id));
        // n10 D1: what the cards show of the newest check (U1b).
        let last = checks.last().expect("not empty");
        // F10: a failure told in words keeps what the app saw fail on the same turn.
        let shown = if last.outcome == "failed" && last.evidence.is_none() {
            checks.iter().rev().take_while(|c| c.turn_no == last.turn_no).find(|c| c.outcome == "failed" && c.evidence.is_some()).unwrap_or(last)
        } else {
            last
        };
        let evidence = shown.evidence.clone().map(crate::mission_result::public_evidence);
        project.settings.check_details.insert(id.clone(), serde_json::json!({"staleReason": stale_reason, "kind": shown.kind, "evidence": evidence}));
        project.settings.check_verification.insert(id, verification);
    }
    Ok(project)
}

/// For a read-modify-write: the project and which columns were read.
fn read_stored_project(conn: &Connection, workspace_id: &str) -> MissionsResult<Option<(Project, Readable)>> {
    Ok(conn
        .query_row(
            &format!("SELECT {PROJECT_COLUMNS} FROM missions_projects WHERE workspace_id = ?1"),
            [workspace_id],
            stored_project_row,
        )
        .optional()?)
}

/// F3-V3: what the coordinator is told when it tries to start an agent.
pub(crate) fn settings_unreadable_no_start() -> MissionsError {
    MissionsError::conflict(
        "projects_settings_unreadable",
        "This project's saved settings cannot be read, so no new agent can start. Tell the owner: they can reset the settings in Project settings.",
    )
}

pub(crate) fn settings_unreadable() -> MissionsError {
    MissionsError::conflict("projects_settings_unreadable", "This project's saved settings cannot be read, so they were not changed.")
}

pub(crate) fn read_agent(conn: &Connection, agent_id: &str) -> rusqlite::Result<Option<Agent>> {
    conn.query_row(
        &format!("SELECT {AGENT_COLUMNS} FROM missions_agents WHERE agent_id = ?1"),
        [agent_id],
        agent_row,
    )
    .optional()
}

fn read_agents(conn: &Connection, workspace_id: &str) -> rusqlite::Result<Vec<Agent>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT {AGENT_COLUMNS} FROM missions_agents WHERE workspace_id = ?1 ORDER BY creation_order"
    ))?;
    let rows = stmt.query_map([workspace_id], agent_row)?;
    rows.collect()
}

/// A column that was not read keeps its saved text as it is.
fn write_project(conn: &Connection, p: &Project, read: Readable) -> MissionsResult<()> {
    if read.settings {
        conn.execute(
            "UPDATE missions_projects SET settings=?2 WHERE workspace_id=?1",
            params![p.workspace_id, crate::model::private_settings_json(&p.settings)],
        )?;
    }
    if read.lifecycle {
        conn.execute(
            "UPDATE missions_projects SET lifecycle=?2 WHERE workspace_id=?1",
            params![p.workspace_id, p.lifecycle.as_str()],
        )?;
    }
    conn.execute(
        "UPDATE missions_projects SET tenant_id=?2, owner_id=?3, coordinator_conversation_id=?4, model_id=?5, \
         settings_revision=?6, autonomy=?7, autonomy_revision=?8, data_policy=?9, data_policy_revision=?10, \
         coordinator_run_id=?11, revision=?12, migrated_from=?13, updated_at_ms=?14 WHERE workspace_id=?1",
        params![
            p.workspace_id,
            p.tenant_id,
            p.owner_id,
            p.coordinator_conversation_id,
            p.model_id,
            p.settings_revision as i64,
            p.autonomy.as_ref().map(Value::to_string),
            p.autonomy_revision as i64,
            p.data_policy.as_ref().map(Value::to_string),
            p.data_policy_revision as i64,
            p.coordinator_run_id,
            p.revision as i64,
            p.migrated_from,
            p.updated_at_ms,
        ],
    )?;
    Ok(())
}

fn write_agent(conn: &Connection, a: &Agent) -> MissionsResult<()> {
    conn.execute(
        "UPDATE missions_agents SET title=?2, instructions=?3, state=?4, run_id=?5, worktree_path=?6, waiting_reason=?7, \
         last_answer=?8, unread=?9, restarts=?10, nudged_at_ms=?11, last_activity_at_ms=?12, revision=?13, updated_at_ms=?14, \
         observed_seq=?15, requirement_rev=?16, expected=?17 WHERE agent_id=?1",
        params![
            a.agent_id,
            a.title,
            a.instructions,
            a.state.as_str(),
            a.run_id,
            a.worktree_path,
            a.waiting_reason,
            a.last_answer,
            a.unread as i64,
            a.restarts as i64,
            a.nudged_at_ms,
            a.last_activity_at_ms,
            a.revision as i64,
            a.updated_at_ms,
            a.observed_seq as i64,
            a.requirement_rev.max(1) as i64,
            a.expected,
        ],
    )?;
    Ok(())
}

/// `views::revision` is the newest project/agent change time. Every material
/// write advances it even within one millisecond or after a wall-clock change.
fn next_view_change_at(conn: &Connection, workspace_id: &str, now: i64) -> MissionsResult<i64> {
    let latest: Option<i64> = conn.query_row(
        "SELECT MAX(changed_at) FROM (SELECT updated_at_ms AS changed_at FROM missions_projects WHERE workspace_id=?1 \
         UNION ALL SELECT updated_at_ms AS changed_at FROM missions_agents WHERE workspace_id=?1)",
        [workspace_id], |row| row.get(0),
    )?;
    Ok(latest.map_or(now, |previous| now.max(previous.saturating_add(1))))
}

/// What the owner sees changed in a value kept beside the rows (a plan, a pause, a takeover): open windows
/// follow `views::revision`, so it moves in the same transaction.
pub(crate) fn mark_view_changed(conn: &Connection, workspace_id: &str, now: i64) -> MissionsResult<()> {
    let at = next_view_change_at(conn, workspace_id, now)?;
    conn.execute("UPDATE missions_projects SET updated_at_ms = ?2 WHERE workspace_id = ?1", params![workspace_id, at])?;
    Ok(())
}

/// Changes a project inside the caller's transaction (`update_project_with`).
pub(crate) fn change_project_in(
    conn: &Connection, workspace_id: &str, now: i64, change: impl FnOnce(&mut Project, &Connection, i64) -> MissionsResult<()>,
) -> MissionsResult<Project> {
    let (mut project, read) = read_stored_project(conn, workspace_id)?.ok_or_else(|| {
        MissionsError::not_found("projects_mode_unavailable", "This workspace has no project.")
    })?;
    let before = project.clone();
    change(&mut project, conn, now)?;
    let settings_changed = project.settings != before.settings || project.settings_revision != before.settings_revision;
    if (!read.settings && settings_changed) || (!read.lifecycle && project.lifecycle != before.lifecycle) {
        return Err(settings_unreadable());
    }
    if project != before {
        project.revision = before.revision + 1;
        project.updated_at_ms = next_view_change_at(conn, workspace_id, now)?;
        if before.settings.project_messages && !project.settings.project_messages {
            crate::project_messages::forget_allowed(conn, workspace_id)?;
        }
        write_project(conn, &project, read)?;
    }
    // RV1 P1: what a write returns shows what a read shows.
    Ok(with_check_verification(conn, project)?)
}

pub(crate) fn insert_agent_row(conn: &Connection, a: &NewAgent, now: i64) -> MissionsResult<()> {
    let updated_at = next_view_change_at(conn, &a.workspace_id, now)?;
    // The store serializes writes. Assign order in the same transaction as the row.
    conn.execute(
        "INSERT INTO missions_agents (agent_id, workspace_id, conversation_id, title, instructions, state, worktree_path, \
         last_activity_at_ms, created_at_ms, updated_at_ms, creation_order) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9, \
         (SELECT COALESCE(MAX(creation_order), 0) + 1 FROM missions_agents WHERE workspace_id = ?2))",
        params![
            a.agent_id,
            a.workspace_id,
            a.conversation_id,
            a.title,
            a.instructions,
            a.state.as_str(),
            a.worktree_path,
            now,
            updated_at
        ],
    )?;
    Ok(())
}

fn insert_inbox_row(conn: &Connection, workspace: &str, recipient: &str, kind: &str, body: &str, now: i64) -> rusqlite::Result<i64> {
    insert_event_row(conn, workspace, recipient, kind, body, None, now)
}

/// n10 E1 (K8.1): an inbox row with its event type (the priority's source).
/// Round 2 (16 Nov 2026, R2-B): the SQL that keeps, when a wake's events go
/// back in the queue, the announcements of an owner's direct message to an
/// agent (`owner_wrote`) that a live turn of the Coordinator already took
/// into its conversation (`taken`). Its CLI keeps that turn's prompt, as the
/// native CLI keeps an interrupted message; sent again, the Coordinator read
/// "the owner wrote" twice (1.1.69.7, after a restart).
pub(crate) fn keep_told(taken: bool) -> &'static str {
    if taken { " AND COALESCE(event_kind, '') != 'owner_wrote'" } else { "" }
}

/// A write that joins another one's transaction.
pub(crate) type InTransaction = Box<dyn FnOnce(&Connection, i64) -> MissionsResult<()> + Send>;

pub(crate) fn insert_event_row(
    conn: &Connection,
    workspace: &str,
    recipient: &str,
    kind: &str,
    body: &str,
    event: Option<crate::model::EventKind>,
    now: i64,
) -> rusqlite::Result<i64> {
    conn.execute(
        "INSERT INTO missions_inbox (workspace_id, recipient, kind, body, created_at_ms, event_kind) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![workspace, recipient, kind, body, now, event.map(crate::model::EventKind::as_str)],
    )?;
    Ok(conn.last_insert_rowid())
}

impl MissionsStore {
    pub fn new(store: Arc<Store>) -> Self {
        MissionsStore { store, changed: Arc::default(), restore: Arc::default() }
    }

    /// One wake for a committed change from any clone, on the caller thread
    /// after the writer releases the transaction. No event for reads/rollback.
    pub fn on_mission_change(&self, wake: fn()) {
        let _ = self.changed.set(wake);
    }

    pub fn database(&self) -> &Arc<Store> {
        &self.store
    }

    /// One write transaction; a domain error rolls it back and is returned as is.
    pub fn transaction<R, F>(&self, f: F) -> MissionsResult<R>
    where
        F: FnOnce(&Connection, i64) -> MissionsResult<R> + Send + 'static,
        R: Send + 'static,
    {
        let failure: Arc<Mutex<Option<MissionsError>>> = Arc::default();
        let slot = failure.clone();
        let outcome = self.store.write(move |w| {
            let before = w.connection().total_changes();
            match f(w.connection(), w.now_ms()) {
                Ok(r) => Ok((r, before != w.connection().total_changes())),
                Err(e) => {
                    *slot.lock().unwrap() = Some(e);
                    Err(StoreError::InvalidInput("missions transaction rolled back".into()))
                }
            }
        });
        match outcome {
            Ok((r, changed)) => {
                // A pass's own writes ask for no other pass.
                if changed && !crate::engine::in_pass() {
                    if let Some(wake) = self.changed.get() {
                        wake();
                    }
                }
                Ok(r)
            }
            Err(e) => Err(failure.lock().unwrap().take().unwrap_or_else(|| e.into())),
        }
    }

    pub(crate) fn read<R>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<R>) -> MissionsResult<R> {
        Ok(self.store.read(|v| Ok(f(v.connection())?))?)
    }

    /// Creates the project when missing (idempotent) and returns it.
    pub fn ensure_project(&self, new: NewProject) -> MissionsResult<Project> {
        self.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR IGNORE INTO missions_projects (workspace_id, tenant_id, owner_id, coordinator_conversation_id, \
                 lifecycle, model_id, settings, migrated_from, created_at_ms, updated_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6, ?7, ?8, ?8)",
                params![
                    new.workspace_id,
                    new.tenant_id,
                    new.owner_id,
                    new.coordinator_conversation_id,
                    new.model_id,
                    crate::model::private_settings_json(&new.settings),
                    new.migrated_from,
                    now
                ],
            )?;
            Ok(read_project(conn, &new.workspace_id)?.expect("just inserted"))
        })
    }

    /// `ensure_project`, and when this call inserted the row, `fill` sets
    /// its remaining fields in the same transaction (RV1, S40-04). `None`:
    /// the row existed before, untouched.
    pub fn ensure_project_then<F>(&self, new: NewProject, fill: F) -> MissionsResult<Option<Project>>
    where
        F: FnOnce(&mut Project) + Send + 'static,
    {
        self.transaction(move |conn, now| {
            let inserted = conn.execute(
                "INSERT OR IGNORE INTO missions_projects (workspace_id, tenant_id, owner_id, coordinator_conversation_id, \
                 lifecycle, model_id, settings, migrated_from, created_at_ms, updated_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6, ?7, ?8, ?8)",
                params![
                    new.workspace_id,
                    new.tenant_id,
                    new.owner_id,
                    new.coordinator_conversation_id,
                    new.model_id,
                    crate::model::private_settings_json(&new.settings),
                    new.migrated_from,
                    now
                ],
            )? == 1;
            if !inserted {
                return Ok(None);
            }
            let (mut project, read) = read_stored_project(conn, &new.workspace_id)?.expect("just inserted");
            let before = project.clone();
            fill(&mut project);
            if project != before {
                project.revision = before.revision + 1;
                write_project(conn, &project, read)?;
            }
            Ok(Some(with_check_verification(conn, project)?))
        })
    }

    pub fn project(&self, workspace_id: &str) -> MissionsResult<Option<Project>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| read_project(c, &ws))
    }

    pub fn projects(&self) -> MissionsResult<Vec<Project>> {
        self.read(|c| {
            let mut stmt = c.prepare(&format!(
                "SELECT {PROJECT_COLUMNS} FROM missions_projects ORDER BY workspace_id"
            ))?;
            let rows = stmt.query_map([], project_row)?;
            rows.map(|p| with_check_verification(c, p?)).collect()
        })
    }

    /// Read-modify-write of a project. `f` may refuse (nothing is written).
    /// The project revision is bumped when anything changed.
    pub fn update_project<F>(&self, workspace_id: &str, f: F) -> MissionsResult<Project>
    where
        F: FnOnce(&mut Project) -> MissionsResult<()> + Send + 'static,
    {
        self.update_project_with(workspace_id, move |p, _, _| f(p))
    }

    /// [`Self::update_project`] whose `f` also writes other rows in the same
    /// transaction (n10 A1: a check goes to its table and to the JSON summary
    /// together, K12.5).
    pub(crate) fn update_project_with<F>(&self, workspace_id: &str, f: F) -> MissionsResult<Project>
    where
        F: FnOnce(&mut Project, &Connection, i64) -> MissionsResult<()> + Send + 'static,
    {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| change_project_in(conn, &ws, now, f))
    }

    /// F3-V3: the owner's confirmed save over settings that cannot be read,
    /// in ONE transaction (RV1 R1): the reset and the save are written
    /// together, or, when the save is refused, nothing is. The reset starts
    /// from the locked values the screen showed (RV1 R2), not the permissive
    /// defaults, and keeps the unreadable text as `unreadableBackup`
    /// (nothing deleted); `f` then sets what the owner chose. Readable
    /// settings: a plain `update_project`.
    pub fn reset_unreadable_then_update<F>(&self, workspace_id: &str, f: F) -> MissionsResult<Project>
    where
        F: FnOnce(&mut Project) -> MissionsResult<()> + Send + 'static,
    {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| {
            let (mut project, mut read) = read_stored_project(conn, &ws)?.ok_or_else(|| {
                MissionsError::not_found("projects_mode_unavailable", "This workspace has no project.")
            })?;
            let before = project.clone();
            if !read.settings {
                let saved: String = conn.query_row("SELECT settings FROM missions_projects WHERE workspace_id=?1", [&ws], |r| r.get(0))?;
                // A reset starts with locked settings. Forget previous grants in this same write.
                crate::project_messages::forget_allowed(conn, &ws)?;
                project.settings = Settings { unreadable: false, unreadable_backup: Some(saved.clone()), ..Settings::locked_from(&saved) };
                read.settings = true;
            }
            f(&mut project)?;
            if !read.lifecycle && project.lifecycle != before.lifecycle {
                return Err(settings_unreadable());
            }
            if project != before {
                project.revision = before.revision + 1;
                project.updated_at_ms = next_view_change_at(conn, &ws, now)?;
                write_project(conn, &project, read)?;
            }
            // RV2b N1: like every write that returns the project (RV1 P1).
            Ok(with_check_verification(conn, project)?)
        })
    }

    /// Publish a coordinator activity transition in the same durable version
    /// space as settings and helper changes. Does not alter lifecycle/settings.
    pub fn advance_coordinator_view(&self, workspace_id: &str) -> MissionsResult<Project> {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| {
            let (mut project, _) = read_stored_project(conn, &ws)?.ok_or_else(|| {
                MissionsError::not_found("projects_mode_unavailable", "This workspace has no project.")
            })?;
            project.updated_at_ms = next_view_change_at(conn, &ws, now)?;
            project.revision += 1;
            write_project(conn, &project, Readable { settings: false, lifecycle: false })?;
            Ok(with_check_verification(conn, project)?)
        })
    }

    /// Inserts agents (idempotent per agent id). Returns every agent asked for,
    /// existing ones as they are.
    pub fn insert_agents(&self, agents: Vec<NewAgent>) -> MissionsResult<Vec<Agent>> {
        self.transaction(move |conn, now| {
            let mut out = vec![];
            for a in agents {
                if read_agent(conn, &a.agent_id)?.is_none() {
                    insert_agent_row(conn, &a, now)?;
                }
                out.push(read_agent(conn, &a.agent_id)?.expect("just inserted"));
            }
            Ok(out)
        })
    }

    pub fn agent(&self, agent_id: &str) -> MissionsResult<Option<Agent>> {
        let id = agent_id.to_owned();
        self.read(move |c| read_agent(c, &id))
    }

    pub fn agent_by_conversation(
        &self,
        workspace_id: &str,
        conversation_id: &str,
    ) -> MissionsResult<Option<Agent>> {
        let (ws, conv) = (workspace_id.to_owned(), conversation_id.to_owned());
        self.read(move |c| {
            c.query_row(
                &format!("SELECT {AGENT_COLUMNS} FROM missions_agents WHERE workspace_id = ?1 AND conversation_id = ?2"),
                params![ws, conv],
                agent_row,
            )
            .optional()
        })
    }

    pub fn agents(&self, workspace_id: &str) -> MissionsResult<Vec<Agent>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| read_agents(c, &ws))
    }

    /// Read-modify-write of an agent. With `expected_revision`, a different
    /// revision refuses with `projects_task_revision_stale` (the owner edited an
    /// old view). The revision is bumped when anything changed.
    pub fn update_agent<F>(
        &self,
        agent_id: &str,
        expected_revision: Option<u64>,
        f: F,
    ) -> MissionsResult<Agent>
    where
        F: FnOnce(&mut Agent) -> MissionsResult<()> + Send + 'static,
    {
        let id = agent_id.to_owned();
        self.transaction(move |conn, now| change_agent_in(conn, &id, now, |agent| {
            if expected_revision.is_some_and(|expected| expected != agent.revision) {
                return Err(MissionsError::conflict(
                    "projects_task_revision_stale",
                    "This agent changed since the view was read.",
                ));
            }
            f(agent)
        }))
    }

    pub fn push_inbox(&self, workspace_id: &str, recipient: &str, kind: &str, body: &str) -> MissionsResult<i64> {
        self.push_inbox_claiming(workspace_id, recipient, kind, body, None, None, false)
    }

    /// Commit the viewed revision, requeued agent, reopened mission and inbox
    /// message together. A replay after commit finds a stale revision.
    pub fn push_inbox_claiming(
        &self, workspace_id: &str, recipient: &str, kind: &str, body: &str, claim: Option<u64>,
        requeue: Option<Box<dyn FnOnce(&mut Agent) + Send>>, reopen_finished: bool,
    ) -> MissionsResult<i64> {
        self.push_inbox_claiming_with(workspace_id, recipient, kind, body, claim, requeue, reopen_finished, None, None)
    }

    /// `push_inbox_claiming` with one more write in the same transaction
    /// (B4: the owner's Reopen writes its audit event and its intent key there).
    /// `receipt`: the tool request the words came with, kept while they wait.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn push_inbox_claiming_with(
        &self, workspace_id: &str, recipient: &str, kind: &str, body: &str, claim: Option<u64>,
        requeue: Option<Box<dyn FnOnce(&mut Agent) + Send>>, reopen_finished: bool, extra: Option<InTransaction>,
        receipt: Option<String>,
    ) -> MissionsResult<i64> {
        let (ws, to, kind, body) = (workspace_id.to_owned(), recipient.to_owned(), kind.to_owned(), body.to_owned());
        self.transaction(move |conn, now| {
            if let Some(extra) = extra {
                extra(conn, now)?;
            }
            if claim.is_some() || requeue.is_some() {
                let mut agent = read_agent(conn, &to)?
                    .ok_or_else(no_agent)?;
                if claim.is_some_and(|expected| agent.revision != expected) {
                    return Err(MissionsError::conflict("projects_task_revision_stale", "This agent changed since the view was read."));
                }
                if let Some(change) = requeue { change(&mut agent); }
                agent.revision += 1;
                agent.updated_at_ms = next_view_change_at(conn, &agent.workspace_id, now)?;
                write_agent(conn, &agent)?;
            }
            if reopen_finished {
                if let Some((mut project, read)) = read_stored_project(conn, &ws)? {
                    if read.settings && project.settings.finished_at_ms.take().is_some() {
                        project.revision += 1;
                        project.updated_at_ms = next_view_change_at(conn, &ws, now)?;
                        write_project(conn, &project, read)?;
                    }
                }
            }
            let id = insert_inbox_row(conn, &ws, &to, &kind, &body, now)?;
            if let Some(receipt) = receipt {
                if let Some((_, intent)) = receipt.rsplit_once(':') {
                    crate::requests::bind_inbox(conn, now, &ws, id, intent)?;
                }
                conn.execute("UPDATE missions_inbox SET delivered_run_id = ?2 WHERE id = ?1", params![id, receipt])?;
            }
            #[cfg(test)]
            if FAIL_AFTER_OWNER_MESSAGE.lock().unwrap_or_else(|p| p.into_inner()).as_deref() == Some(body.as_str()) {
                return Err(MissionsError::conflict("test_fault", "fault after the owner's message, before commit"));
            }
            Ok(id)
        })
    }

    /// n10 E1 (K8.1): an event for the coordinator, with its fixed type.
    pub fn push_event(&self, workspace_id: &str, kind: &str, body: &str, event: crate::model::EventKind) -> MissionsResult<i64> {
        let (ws, kind, body) = (workspace_id.to_owned(), kind.to_owned(), body.to_owned());
        self.transaction(move |conn, now| Ok(insert_event_row(conn, &ws, COORDINATOR, &kind, &body, Some(event), now)?))
    }

    /// Undelivered messages for a recipient, oldest first.
    pub fn pending_inbox(&self, workspace_id: &str, recipient: &str) -> MissionsResult<Vec<InboxItem>> {
        let (ws, to) = (workspace_id.to_owned(), recipient.to_owned());
        self.read(move |c| {
            let mut stmt = c.prepare(&format!(
                "SELECT {INBOX_COLUMNS} FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 \
                 AND delivered_at_ms IS NULL ORDER BY id"
            ))?;
            let rows = stmt.query_map(params![ws, to], inbox_row)?;
            rows.collect()
        })
    }

    /// Marks messages delivered by a run. Already delivered ones stay as they were.
    /// The words of a tool request keep its identity, now with the run that took them.
    pub fn mark_delivered(&self, ids: Vec<i64>, run_id: Option<String>) -> MissionsResult<usize> {
        self.transaction(move |conn, now| Ok(rows::mark_delivered_in(conn, &ids, run_id.as_deref(), now)?))
    }

    /// n10 D2: every message delivered to a recipient, by any of its runs.
    pub fn delivered_to(&self, workspace_id: &str, recipient: &str) -> MissionsResult<Vec<InboxItem>> {
        let (ws, to) = (workspace_id.to_owned(), recipient.to_owned());
        self.read(move |c| {
            let mut stmt = c.prepare(&format!(
                "SELECT {INBOX_COLUMNS} FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 \
                 AND delivered_at_ms IS NOT NULL AND delivered_run_id IS NOT ?3 ORDER BY delivered_at_ms, id"
            ))?;
            let rows = stmt.query_map(params![ws, to, crate::restore::HELD], inbox_row)?;
            rows.collect()
        })
    }

    /// The messages a run took, oldest first (with a tool request's identity or without).
    pub fn delivered_by(&self, run_id: &str) -> MissionsResult<Vec<InboxItem>> {
        let run = run_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare(&format!("SELECT {INBOX_COLUMNS} FROM missions_inbox WHERE delivered_run_id = ?1 \
                 OR (delivered_at_ms IS NOT NULL AND substr(delivered_run_id, 1, length(?2)) = ?2) ORDER BY id"))?;
            let rows = stmt.query_map(params![run, format!("missions-steer:refused:{run}:")], inbox_row)?;
            rows.collect()
        })
    }

    /// Puts the messages a run took back in the queue (its wake did not end well).
    /// `taken`: the run's turn was live, so the Coordinator's conversation
    /// already holds them; an announcement of the owner's direct message
    /// then stays delivered (Round 2 R2-B: told once, across restarts).
    pub fn requeue(&self, run_id: &str, taken: bool) -> MissionsResult<usize> {
        let run = run_id.to_owned();
        self.transaction(move |conn, _now| {
            Ok(conn.execute(&format!("UPDATE missions_inbox SET delivered_at_ms = NULL, delivered_run_id = NULL WHERE delivered_run_id = ?1{}", keep_told(taken)), params![run])?)
        })
    }

    /// Marks the messages a run took as handled by `tag` instead (kept, not deleted).
    pub fn retag_delivered(&self, run_id: &str, tag: &str) -> MissionsResult<usize> {
        let (run, tag) = (run_id.to_owned(), tag.to_owned());
        self.transaction(move |conn, _now| {
            Ok(conn.execute("UPDATE missions_inbox SET delivered_run_id = ?2 WHERE delivered_run_id = ?1", params![run, tag])?)
        })
    }

    /// Drops an agent's undelivered messages (it was stopped).
    pub fn discard_pending(&self, workspace_id: &str, recipient: &str) -> MissionsResult<usize> {
        let (ws, to) = (workspace_id.to_owned(), recipient.to_owned());
        self.transaction(move |conn, now| {
            Ok(conn.execute(
                "UPDATE missions_inbox SET delivered_at_ms = ?3, delivered_run_id = 'discarded' \
                 WHERE workspace_id = ?1 AND recipient = ?2 AND delivered_at_ms IS NULL",
                params![ws, to, now],
            )?)
        })
    }

    /// Records a chat post. `true` when it is new, `false` when it was already
    /// recorded (the caller must not post again).
    pub fn record_post(
        &self,
        post_id: &str,
        workspace_id: &str,
        agent_id: &str,
        run_id: Option<&str>,
        kind: &str,
        message_id: &str,
    ) -> MissionsResult<bool> {
        self.record_post_with_wake(post_id, workspace_id, agent_id, run_id, kind, message_id, None)
    }

    /// n10 E1 (K8.10): the coordinator's inbox rows with these ids.
    pub fn inbox_items(&self, workspace_id: &str, recipient: &str, ids: &std::collections::HashSet<i64>) -> MissionsResult<Vec<InboxItem>> {
        let (ws, to, ids) = (workspace_id.to_owned(), recipient.to_owned(), ids.clone());
        self.read(move |c| {
            let mut stmt = c.prepare(&format!("SELECT {INBOX_COLUMNS} FROM missions_inbox WHERE workspace_id = ?1 AND recipient = ?2 AND id = ?3"))?;
            let mut out = vec![];
            let mut sorted: Vec<i64> = ids.into_iter().collect();
            sorted.sort_unstable();
            for id in sorted {
                if let Some(item) = stmt.query_row(params![ws, to, id], inbox_row).optional()? {
                    out.push(item);
                }
            }
            Ok(out)
        })
    }

    /// n10 F2 (F2.1): an agent's header as first composed, kept so every
    /// later composition of its first prompt (a resumed start's lookup, a
    /// restart) is byte for byte the same: written once, never replaced.
    pub fn keep_agent_header(&self, workspace_id: &str, agent_id: &str, header: &str) -> MissionsResult<String> {
        self.keep_agent_value(workspace_id, &format!("agent-header:{agent_id}"), header)
    }

    /// A value of an agent's first prompt, written once and read back after.
    pub fn keep_agent_value(&self, workspace_id: &str, key: &str, value: &str) -> MissionsResult<String> {
        let (ws, key, header) = (workspace_id.to_owned(), key.to_owned(), value.to_owned());
        self.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR IGNORE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![ws, key, header, now],
            )?;
            Ok(conn.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key], |r| r.get(0))?)
        })
    }

    /// A kept value of the engine's own (`missions_watch_state`).
    pub fn watch_value(&self, workspace_id: &str, key: &str) -> MissionsResult<Option<String>> {
        let (ws, key) = (workspace_id.to_owned(), key.to_owned());
        self.read(move |c| c.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key], |r| r.get(0)).optional())
    }

    pub fn set_watch_value(&self, workspace_id: &str, key: &str, value: &str) -> MissionsResult<()> {
        let (ws, key, value) = (workspace_id.to_owned(), key.to_owned(), value.to_owned());
        self.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![ws, key, value, now],
            )?;
            Ok(())
        })
    }

    /// What follows `prefix` in the project's kept keys, oldest first.
    pub fn watch_keys(&self, workspace_id: &str, prefix: &str) -> MissionsResult<Vec<String>> {
        let (ws, prefix) = (workspace_id.to_owned(), prefix.to_owned());
        self.read(move |c| {
            let mut stmt = c.prepare("SELECT substr(key, length(?2) + 1) FROM missions_watch_state WHERE workspace_id = ?1 AND substr(key, 1, length(?2)) = ?2 ORDER BY updated_at_ms, key")?;
            let rows = stmt.query_map(params![ws, prefix], |r| r.get(0))?;
            rows.collect()
        })
    }

    pub fn clear_watch_value(&self, workspace_id: &str, key: &str) -> MissionsResult<()> {
        let (ws, key) = (workspace_id.to_owned(), key.to_owned());
        self.transaction(move |conn, _now| {
            conn.execute("DELETE FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, key])?;
            Ok(())
        })
    }

    /// n10 E1 (K8.8): the coordinator worked at `at` (a wake started, or
    /// its turn ended), on the engine's clock. Kept in the store, so a
    /// restart still knows how long it has been idle.
    pub fn mark_coordinator_activity(&self, workspace_id: &str, at: i64) -> MissionsResult<()> {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![ws, COORDINATOR_ACTIVITY_KEY, at.to_string(), now],
            )?;
            Ok(())
        })
    }

    /// Maintainer, 5 Dec 2026 (1.1.78.2): the coordinator run whose idle state
    /// the view last published, kept in the store so the first poll after a
    /// start can tell "nothing happened" from "it ended while the app was away".
    pub fn coordinator_idle_published(&self, workspace_id: &str) -> MissionsResult<Option<String>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            c.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, COORDINATOR_IDLE_PUBLISHED_KEY], |r| r.get(0)).optional()
        })
    }

    pub fn set_coordinator_idle_published(&self, workspace_id: &str, run_id: &str) -> MissionsResult<()> {
        let (ws, run) = (workspace_id.to_owned(), run_id.to_owned());
        self.transaction(move |conn, now| {
            conn.execute(
                "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
                params![ws, COORDINATOR_IDLE_PUBLISHED_KEY, run, now],
            )?;
            Ok(())
        })
    }

    /// n10 E1 (K8.8): when the coordinator last worked. `None`: never.
    pub fn last_coordinator_activity(&self, workspace_id: &str) -> MissionsResult<Option<i64>> {
        let ws = workspace_id.to_owned();
        let value: Option<String> = self.read(move |c| {
            c.query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", params![ws, COORDINATOR_ACTIVITY_KEY], |r| r.get(0)).optional()
        })?;
        Ok(value.and_then(|v| v.parse().ok()))
    }

    /// n10 E1: records which `missions_start_agents` call started an agent
    /// (a post `call:<agent>` whose message id is the call id). Once.
    pub fn record_call(&self, workspace_id: &str, agent_id: &str, call_id: &str) -> MissionsResult<()> {
        self.record_post(&format!("{CALL_POST}:{agent_id}"), workspace_id, agent_id, None, CALL_POST, call_id)?;
        Ok(())
    }

    /// The call that started an agent, when recorded.
    pub fn call_of(&self, agent_id: &str) -> MissionsResult<Option<String>> {
        let id = format!("{CALL_POST}:{agent_id}");
        self.read(move |c| c.query_row("SELECT message_id FROM missions_posts WHERE post_id = ?1", [id], |r| r.get(0)).optional())
    }

    /// The agents one call started.
    pub fn agents_of_call(&self, workspace_id: &str, call_id: &str) -> MissionsResult<Vec<String>> {
        let (ws, call) = (workspace_id.to_owned(), call_id.to_owned());
        self.read(move |c| {
            let mut stmt = c.prepare("SELECT agent_id FROM missions_posts WHERE workspace_id = ?1 AND kind = ?2 AND message_id = ?3")?;
            let rows = stmt.query_map(params![ws, CALL_POST, call], |r| r.get(0))?;
            rows.collect()
        })
    }

    pub fn has_post(&self, post_id: &str) -> MissionsResult<bool> {
        let id = post_id.to_owned();
        self.read(move |c| {
            Ok(c.query_row("SELECT 1 FROM missions_posts WHERE post_id = ?1", [id], |_| Ok(()))
                .optional()?
                .is_some())
        })
    }

    /// Posts of a workspace, oldest first: `(post_id, agent_id, run_id, kind, message_id, created_at_ms)`.
    /// Call records are bookkeeping, not posts, and are left out.
    #[allow(clippy::type_complexity)]
    pub fn posts(
        &self,
        workspace_id: &str,
    ) -> MissionsResult<Vec<(String, String, Option<String>, String, String, i64)>> {
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare(
                "SELECT post_id, agent_id, run_id, kind, message_id, created_at_ms FROM missions_posts \
                 WHERE workspace_id = ?1 AND kind != ?2 ORDER BY created_at_ms, post_id",
            )?;
            let rows = stmt.query_map(params![ws, CALL_POST], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?))
            })?;
            rows.collect()
        })
    }

    /// Every recorded run of a project, oldest first.
    pub fn usage(&self, workspace_id: &str) -> MissionsResult<Vec<UsageRecord>> {
        #[cfg(test)]
        crate::tools::repetition_tests::USAGE_READS.with(|n| n.set(n.get() + 1));
        let ws = workspace_id.to_owned();
        self.read(move |c| {
            let mut stmt = c.prepare(
                "SELECT run_id, workspace_id, conversation_id, model_id, input_tokens, output_tokens, cache_read_tokens, \
                 cache_write_tokens, total_tokens, recorded_at_ms FROM missions_usage WHERE workspace_id = ?1 ORDER BY recorded_at_ms, run_id",
            )?;
            let n = |v: Option<i64>| v.map(|n| n.max(0) as u64);
            let rows = stmt.query_map([ws], |r| {
                Ok(UsageRecord {
                    run_id: r.get(0)?,
                    workspace_id: r.get(1)?,
                    conversation_id: r.get(2)?,
                    model_id: r.get(3)?,
                    input: n(r.get(4)?),
                    output: n(r.get(5)?),
                    cache_read: n(r.get(6)?),
                    cache_write: n(r.get(7)?),
                    total: r.get::<_, i64>(8)?.max(0) as u64,
                    recorded_at_ms: r.get(9)?,
                })
            })?;
            rows.collect()
        })
    }
}

/// Called only inside the accepted-work transaction. Failed checks retain the
/// coordinator's round and sent-back instructions for the work they requested.
/// n10 A1-R2 (K4.2, K2): the ledger's pass becomes stale in the same
/// transaction, so the tools never read "passed" for work a new turn changed.
pub(crate) fn invalidate_passed_check(conn: &Connection, workspace_id: &str, agent_id: &str, now: i64) -> MissionsResult<()> {
    conn.execute(
        "UPDATE missions_checks SET stale_at_ms = ?3 WHERE workspace_id = ?1 AND agent_id = ?2 \
         AND outcome IN ('passed', 'passed_legacy') AND stale_at_ms IS NULL",
        params![workspace_id, agent_id, now],
    )?;
    // Unreadable settings hold no passed check this app can see; nothing to undo.
    let Some((mut project, read)) = read_stored_project(conn, workspace_id)? else { return Ok(()) };
    if !read.settings {
        return Ok(());
    }
    if !project.settings.agent_checks.get(agent_id).is_some_and(|check| check["outcome"] == "passed") {
        return Ok(());
    }
    project.settings.agent_checks.remove(agent_id);
    project.revision += 1;
    project.updated_at_ms = next_view_change_at(conn, workspace_id, now)?;
    write_project(conn, &project, Readable { settings: true, lifecycle: false })
}

/// A fault after the owner's message with this body was written, before commit.
#[cfg(test)]
pub(crate) static FAIL_AFTER_OWNER_MESSAGE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
/// Test hook: the app stops right after the owner's message committed.
#[cfg(test)]
pub(crate) static CRASH_AFTER_MESSAGE_KEPT: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
