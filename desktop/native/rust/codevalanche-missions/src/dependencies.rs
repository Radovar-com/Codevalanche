//! n10 I1: a task that waits for others (`after` on `missions_start_agents`).
//!
//! An agent started with `after` stays queued until every agent it names
//! passed its check (`passed` of this build, not `passed_legacy`, not
//! `stale`) and its work is delivered, or there is nothing to deliver
//! (I1.2). Its own copy of the project is made when it starts, so it holds
//! what they delivered (I1.3). When it starts, the app keeps what each one
//! was (turn, requirement revision, candidate commit and newest check, I1.4);
//! a later change of one is told to the Coordinator, and the agent works on:
//! the app stops no agent by itself (Maintainer's native rule, 15 Nov 2026). A
//! dependency that failed, was stopped, rejected or closed unchecked keeps
//! the agent queued and is told once (I1.6); it starts by itself if that one
//! gets there later. There is no planner and no graph: only this field.
//!
//! Generic: the engine reads only the K2 values of the agents named.

use std::collections::BTreeMap;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use crate::dimensions::{delivery_of, verification_of};
use crate::engine::Missions;
use crate::model::{Agent, AgentState, Project, COORDINATOR};
use crate::store::MissionsStore;
use crate::text;
use crate::{MissionsError, MissionsResult};

/// I1.1: agents one agent can wait for.
pub const AFTER_MAX: usize = 10;
/// The queued agent's reason while a dependency has not passed its check.
pub const WAITING_DEPENDENCY: &str = "waiting_dependency";
/// ... while every dependency passed but one's work is not delivered yet.
pub const WAITING_DELIVERY: &str = "waiting_delivery";
/// ... while a dependency failed, was stopped, rejected or closed unchecked.
pub const DEPENDENCY_FAILED: &str = "dependency_failed";

/// Whether `reason` is one of I1's queue reasons.
pub fn is_queue_reason(reason: &str) -> bool {
    matches!(reason, WAITING_DEPENDENCY | WAITING_DELIVERY | DEPENDENCY_FAILED)
}

/// One `after` entry: agent `agent_id` waits for `depends_on`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Dependency {
    pub agent_id: String,
    pub depends_on: String,
    pub position: i64,
    /// When the waiting agent started; `None` while it waits.
    pub started_at_ms: Option<i64>,
    /// I1.4: what the dependency was when it started.
    pub turn_no: Option<u64>,
    pub requirement_rev: Option<u64>,
    pub candidate: Option<String>,
    pub check_id: Option<i64>,
    /// I1.6: its failure was told (once, until it recovers).
    pub failed_told: bool,
    /// I1.4: the change after the start was told.
    pub stale_told_at_ms: Option<i64>,
}

/// A name in `after`: an agent of the same call (its index) or one that exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AfterRef {
    InCall(usize),
    Existing(String),
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Dependency> {
    Ok(Dependency {
        agent_id: r.get(0)?,
        depends_on: r.get(1)?,
        position: r.get(2)?,
        started_at_ms: r.get(3)?,
        turn_no: r.get::<_, Option<i64>>(4)?.map(|n| n as u64),
        requirement_rev: r.get::<_, Option<i64>>(5)?.map(|n| n as u64),
        candidate: r.get(6)?,
        check_id: r.get(7)?,
        failed_told: r.get::<_, i64>(8)? != 0,
        stale_told_at_ms: r.get(9)?,
    })
}

const COLUMNS: &str = "agent_id, depends_on, position, started_at_ms, turn_no, requirement_rev, candidate, check_id, failed_told, stale_told_at_ms";

fn of_agent(c: &Connection, workspace_id: &str, agent_id: &str) -> rusqlite::Result<Vec<Dependency>> {
    let mut s = c.prepare(&format!("SELECT {COLUMNS} FROM missions_dependencies WHERE workspace_id = ?1 AND agent_id = ?2 ORDER BY position"))?;
    let rows = s.query_map(params![workspace_id, agent_id], row)?;
    rows.collect()
}

impl MissionsStore {
    /// The agents `agent_id` waits for, in the order given.
    pub fn dependencies(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Vec<Dependency>> {
        let (ws, id) = (workspace_id.to_owned(), agent_id.to_owned());
        self.read(move |c| of_agent(c, &ws, &id))
    }

    /// Every `after` entry of the project, by waiting agent.
    pub fn project_dependencies(&self, workspace_id: &str) -> MissionsResult<BTreeMap<String, Vec<Dependency>>> {
        let ws = workspace_id.to_owned();
        let rows = self.read(move |c| {
            let mut s = c.prepare(&format!("SELECT {COLUMNS} FROM missions_dependencies WHERE workspace_id = ?1 ORDER BY agent_id, position"))?;
            let rows = s.query_map(params![ws], row)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
        })?;
        let mut by_agent: BTreeMap<String, Vec<Dependency>> = BTreeMap::new();
        for dependency in rows {
            by_agent.entry(dependency.agent_id.clone()).or_default().push(dependency);
        }
        Ok(by_agent)
    }

    /// Whether `agent_id` has `after` entries.
    pub fn has_dependencies(&self, agent_id: &str) -> MissionsResult<bool> {
        let id = agent_id.to_owned();
        self.read(move |c| {
            c.query_row("SELECT 1 FROM missions_dependencies WHERE agent_id = ?1 LIMIT 1", params![id], |_| Ok(()))
                .optional()
                .map(|found| found.is_some())
        })
    }

    /// Records `after` for agents about to be made (a replayed call adds nothing).
    pub(crate) fn add_dependencies(&self, workspace_id: &str, entries: Vec<(String, Vec<String>)>) -> MissionsResult<()> {
        let ws = workspace_id.to_owned();
        self.transaction(move |conn, now| {
            for (agent, after) in &entries {
                for (position, depends_on) in after.iter().enumerate() {
                    conn.execute(
                        "INSERT OR IGNORE INTO missions_dependencies (workspace_id, agent_id, depends_on, position, created_at_ms)
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        params![ws, agent, depends_on, position as i64, now],
                    )?;
                }
            }
            Ok(())
        })
    }

    /// Drops `after` of agents that were never made (a start that failed).
    pub(crate) fn drop_dependencies(&self, agent_ids: Vec<String>) -> MissionsResult<()> {
        self.transaction(move |conn, _| {
            for id in &agent_ids {
                conn.execute("DELETE FROM missions_dependencies WHERE agent_id = ?1", params![id])?;
            }
            Ok(())
        })
    }

    fn mark_dependency(&self, agent_id: &str, depends_on: &str, sql: &'static str, value: Option<i64>) -> MissionsResult<()> {
        self.mark_dependency_telling(agent_id, depends_on, sql, value, None)
    }

    /// `tell`: the project and what its Coordinator is told, in the same
    /// transaction as the mark that keeps it from being told again.
    fn mark_dependency_telling(
        &self, agent_id: &str, depends_on: &str, sql: &'static str, value: Option<i64>, tell: Option<(String, String)>,
    ) -> MissionsResult<()> {
        let (agent, on) = (agent_id.to_owned(), depends_on.to_owned());
        self.transaction(move |conn, now| {
            conn.execute(sql, params![agent, on, value.unwrap_or(now)])?;
            if let Some((workspace, section)) = tell {
                crate::store::insert_event_row(conn, &workspace, COORDINATOR, &agent, &section, None, now)?;
            }
            Ok(())
        })
    }

    /// I1.4: what each dependency was when the agent started.
    fn record_start(&self, agent_id: &str, snapshots: Vec<(String, Snapshot)>) -> MissionsResult<()> {
        let agent = agent_id.to_owned();
        self.transaction(move |conn, now| {
            for (on, s) in &snapshots {
                conn.execute(
                    "UPDATE missions_dependencies SET started_at_ms = ?3, turn_no = ?4, requirement_rev = ?5, candidate = ?6, check_id = ?7,
                       stale_told_at_ms = NULL
                     WHERE agent_id = ?1 AND depends_on = ?2",
                    params![agent, on, now, s.turn_no.map(|n| n as i64), s.requirement_rev as i64, s.candidate, s.check_id],
                )?;
            }
            Ok(())
        })
    }
}

/// What a dependency is now, as far as the agent waiting for it is concerned.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Standing {
    /// Passed and delivered (or nothing to deliver): the agent may start.
    Ready,
    /// Not passed yet.
    Unverified,
    /// Passed, its work not delivered yet.
    Undelivered,
    /// Failed, stopped, rejected or closed unchecked: the reason, for the Coordinator.
    Failed(&'static str),
}

/// I1.4: what is kept of a dependency when the waiting agent starts.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Snapshot {
    turn_no: Option<u64>,
    requirement_rev: u64,
    candidate: Option<String>,
    check_id: Option<i64>,
}

/// The `after` names of each agent of one `missions_start_agents` call,
/// resolved: an agent of the same call (by its title) or an agent of this
/// project (its id, conversation link or exact title). At most
/// [`AFTER_MAX`] each; a cycle is refused with its chain (I1.5).
pub fn resolve_after(missions: &Missions, workspace_id: &str, titles: &[String], after: &[Vec<String>]) -> MissionsResult<Vec<Vec<AfterRef>>> {
    let normal = |t: &str| t.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    let mut out = Vec::with_capacity(after.len());
    for (index, names) in after.iter().enumerate() {
        if names.len() > AFTER_MAX {
            return Err(MissionsError::invalid("dependency_invalid", format!("after names at most {AFTER_MAX} agents.")));
        }
        let mut refs: Vec<AfterRef> = Vec::new();
        for name in names {
            let wanted = normal(name);
            let in_call: Vec<usize> = titles.iter().enumerate().filter(|(_, t)| normal(t) == wanted).map(|(i, _)| i).collect();
            let found = match in_call.as_slice() {
                [one] => AfterRef::InCall(*one),
                [] => match missions.resolve(workspace_id, name) {
                    Ok(agent) => {
                        // A verifier is never checked itself (D2.4), so its pass would never come.
                        if missions.is_verifier(workspace_id, &agent.agent_id)? {
                            return Err(MissionsError::conflict(crate::cross::IS_VERIFIER, format!(
                                "\"{}\" in after of \"{}\" is a verifier: it is never checked itself, so nothing can start after it. Name the agent it checks instead.",
                                text::row_title(&agent.title), text::row_title(&titles[index]))));
                        }
                        AfterRef::Existing(agent.agent_id)
                    }
                    Err(_) => {
                        return Err(MissionsError::invalid("dependency_invalid", format!(
                            "\"{}\" in after of \"{}\" is not an agent of this project or of this call. Name an agent by its id from missions_list_agents, or by the title of an agent in this call.",
                            text::row_title(name), text::row_title(&titles[index]))));
                    }
                },
                _ => {
                    return Err(MissionsError::invalid("dependency_invalid", format!(
                        "\"{}\" in after names more than one agent of this call; give them different titles.", text::row_title(name))));
                }
            };
            if !refs.contains(&found) {
                refs.push(found);
            }
        }
        out.push(refs);
    }
    if let Some(chain) = cycle(&out) {
        let named: Vec<String> = chain.iter().map(|i| text::row_title(&titles[*i])).collect();
        return Err(MissionsError::invalid("dependency_cycle", format!(
            "These agents wait for each other, so none would ever start: {}. Remove one after.", named.join(" → "))));
    }
    Ok(out)
}

/// A cycle among the agents of one call, as the chain of indexes that
/// closes it (`[0, 1, 2, 0]`). Agents that exist already cannot wait for an
/// agent of this call, so a cycle can only be within it.
fn cycle(after: &[Vec<AfterRef>]) -> Option<Vec<usize>> {
    fn visit(node: usize, after: &[Vec<AfterRef>], state: &mut [u8], path: &mut Vec<usize>) -> Option<Vec<usize>> {
        state[node] = 1;
        path.push(node);
        for next in after[node].iter().filter_map(|r| match r { AfterRef::InCall(i) => Some(*i), AfterRef::Existing(_) => None }) {
            if state[next] == 1 {
                let start = path.iter().position(|n| *n == next).unwrap_or(0);
                let mut chain = path[start..].to_vec();
                chain.push(next);
                return Some(chain);
            }
            if state[next] == 0 {
                if let Some(chain) = visit(next, after, state, path) {
                    return Some(chain);
                }
            }
        }
        path.pop();
        state[node] = 2;
        None
    }
    let mut state = vec![0u8; after.len()];
    for node in 0..after.len() {
        if state[node] == 0 {
            if let Some(chain) = visit(node, after, &mut state, &mut Vec::new()) {
                return Some(chain);
            }
        }
    }
    None
}

/// The merge looked at the agent's branch and found nothing the target does
/// not have (`GitMerge::AlreadyIn`). A `none` with a reason is a delivery
/// that was dropped, and one without a branch was never looked at.
fn nothing_to_merge(merge: &serde_json::Value) -> bool {
    merge["state"] == "none" && merge["reason"].is_null() && merge["branch"].is_string()
}

/// The newest check was made for an earlier requirement than the agent's own now.
pub(crate) fn check_outdated(checks: &[crate::turns::CheckRecord], requirement_rev: u64) -> bool {
    checks.last().and_then(|c| c.requirement_rev).is_some_and(|rev| rev < requirement_rev)
}

impl Missions {
    /// Whether `agent` is on a turn, waits for one, or has words nobody gave it yet.
    fn has_work(&self, agent: &Agent) -> MissionsResult<bool> {
        Ok(matches!(agent.state, AgentState::Queued | AgentState::Starting | AgentState::Working | AgentState::Waiting)
            || self.direct_turn_running(agent)?
            || !self.store.pending_inbox(&agent.workspace_id, &agent.agent_id)?.is_empty())
    }

    /// What dependency `on` is now for an agent waiting for it.
    fn standing(&self, project: &Project, on: Option<&Agent>) -> MissionsResult<Standing> {
        let Some(on) = on else { return Ok(Standing::Failed("was deleted")) };
        match on.state {
            AgentState::Failed => return Ok(Standing::Failed("failed")),
            AgentState::Cancelled => return Ok(Standing::Failed("was stopped")),
            _ => {}
        }
        // An earlier pass (and its delivery) says nothing of the work it does now, or has yet to do.
        if self.has_work(on)? {
            return Ok(Standing::Unverified);
        }
        let checks = self.store.agent_checks(&project.workspace_id, &on.agent_id)?;
        let verification = verification_of(&checks, on.requirement_rev);
        if verification == "passed" && check_outdated(&checks, on.requirement_rev) {
            return Ok(Standing::Unverified);
        }
        match verification.as_str() {
            "failed" => return Ok(Standing::Failed("did not pass its check")),
            "unable" => return Ok(Standing::Failed("could not be checked")),
            _ => {}
        }
        // A pass of this build that the summary agrees with (K6.10): never a legacy one.
        let passed = verification == "passed" && self.passed_now(project, &on.agent_id);
        if !passed {
            if on.state == AgentState::Done {
                return Ok(Standing::Failed("was closed without a passed check"));
            }
            return Ok(Standing::Unverified);
        }
        let merge = project.settings.agent_merges.get(&on.agent_id);
        let (delivery, _) = delivery_of(merge);
        let own_copy = on.worktree_path.is_some() || project.settings.isolated_agents.contains(&on.agent_id);
        Ok(match delivery.as_str() {
            "delivered" => Standing::Ready,
            // Nothing to deliver: it worked in the project folder, or there is no repository.
            "none" if !own_copy => Standing::Ready,
            // Its own copy was looked at for the check and holds no change (it read or planned).
            "none" if merge.is_some_and(nothing_to_merge) => Standing::Ready,
            // The owner's choice stands until they change it: waiting quietly would never end.
            "declined" => Standing::Failed("passed its check, but the owner chose not to merge its work"),
            "undone" => Standing::Failed("passed its check, but the owner undid the merge of its work"),
            _ => Standing::Undelivered,
        })
    }

    fn snapshot(&self, project: &Project, on: &Agent) -> MissionsResult<Snapshot> {
        let turns = self.store.agent_turns(&project.workspace_id, &on.agent_id)?;
        let checks = self.store.agent_checks(&project.workspace_id, &on.agent_id)?;
        let merge = project.settings.agent_merges.get(&on.agent_id);
        let candidate = merge
            .and_then(|m| m["commit"].as_str().or_else(|| m["candidate"]["commit"].as_str()))
            .map(str::to_owned);
        Ok(Snapshot {
            turn_no: turns.iter().rev().find(|t| t.ended_at_ms.is_some()).map(|t| t.turn_no),
            requirement_rev: on.requirement_rev,
            candidate,
            check_id: checks.last().map(|c| c.id),
        })
    }

    /// Whether the agent still waits for others: its own copy of the project
    /// is made only once they are ready (I1.3), so it holds their work.
    pub(crate) fn waits_on_dependencies(&self, project: &Project, agent_id: &str) -> MissionsResult<bool> {
        for dependency in self.store.dependencies(&project.workspace_id, agent_id)? {
            if dependency.started_at_ms.is_none()
                && self.standing(project, self.store.agent(&dependency.depends_on)?.as_ref())? != Standing::Ready
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// I1.2, I1.6: whether queued `agent` may start now. While it may not,
    /// its waiting reason says why, and a failed dependency is told to the
    /// Coordinator once (until it recovers).
    pub(crate) fn dependencies_release(&self, project: &Project, agent: &Agent) -> MissionsResult<bool> {
        let dependencies = self.store.dependencies(&project.workspace_id, &agent.agent_id)?;
        if dependencies.is_empty() || dependencies.iter().all(|d| d.started_at_ms.is_some()) {
            return Ok(true);
        }
        let mut failed: Vec<(Dependency, String, &'static str)> = vec![];
        let mut unverified = false;
        let mut undelivered = false;
        for dependency in &dependencies {
            let on = self.store.agent(&dependency.depends_on)?;
            match self.standing(project, on.as_ref())? {
                Standing::Ready => {
                    if dependency.failed_told {
                        self.store.mark_dependency(&agent.agent_id, &dependency.depends_on,
                            "UPDATE missions_dependencies SET failed_told = 0 WHERE agent_id = ?1 AND depends_on = ?2 AND ?3 IS NOT NULL", None)?;
                    }
                }
                Standing::Unverified => unverified = true,
                Standing::Undelivered => undelivered = true,
                Standing::Failed(why) => {
                    let title = on.map(|a| a.title).unwrap_or_else(|| dependency.depends_on.clone());
                    failed.push((dependency.clone(), title, why));
                }
            }
        }
        let reason = if !failed.is_empty() {
            Some(DEPENDENCY_FAILED)
        } else if unverified {
            Some(WAITING_DEPENDENCY)
        } else if undelivered {
            Some(WAITING_DELIVERY)
        } else {
            None
        };
        for (dependency, on_title, why) in failed.iter().filter(|(d, _, _)| !d.failed_told) {
            self.store.mark_dependency_telling(&agent.agent_id, &dependency.depends_on,
                "UPDATE missions_dependencies SET failed_told = 1 WHERE agent_id = ?1 AND depends_on = ?2 AND ?3 IS NOT NULL", None,
                Some((project.workspace_id.clone(), text::dependency_failed(agent, on_title, why))))?;
        }
        match reason {
            Some(reason) => {
                if agent.waiting_reason.as_deref() != Some(reason) {
                    self.store.update_agent(&agent.agent_id, None, move |a| {
                        a.waiting_reason = Some(reason.to_owned());
                        Ok(())
                    })?;
                }
                Ok(false)
            }
            None => {
                if agent.waiting_reason.as_deref().is_some_and(is_queue_reason) {
                    self.store.update_agent(&agent.agent_id, None, |a| {
                        a.waiting_reason = None;
                        Ok(())
                    })?;
                }
                Ok(true)
            }
        }
    }

    /// Whether a queued agent waits for `agent_id` (its check or its delivery).
    pub(crate) fn waited_for(&self, project: &Project, agent_id: &str) -> MissionsResult<bool> {
        for (waiting, dependencies) in self.store.project_dependencies(&project.workspace_id)? {
            if dependencies.iter().any(|d| d.depends_on == agent_id && d.started_at_ms.is_none())
                && self.store.agent(&waiting)?.is_some_and(|a| a.state == AgentState::Queued)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// I1.4: once the agent started, what each dependency was.
    pub(crate) fn dependencies_started(&self, project: &Project, agent_id: &str) -> MissionsResult<()> {
        let dependencies = self.store.dependencies(&project.workspace_id, agent_id)?;
        if dependencies.is_empty() || dependencies.iter().all(|d| d.started_at_ms.is_some()) {
            return Ok(());
        }
        let mut snapshots = vec![];
        for dependency in &dependencies {
            if let Some(on) = self.store.agent(&dependency.depends_on)? {
                snapshots.push((dependency.depends_on.clone(), self.snapshot(project, &on)?));
            }
        }
        self.store.record_start(agent_id, snapshots)
    }

    /// I1.4: a dependency that changed after the agent started (no longer
    /// passed, its delivery undone or failed, a new requirement or a new
    /// candidate) is told to the Coordinator once. The agent is not touched.
    pub(crate) fn watch_dependencies(&self, project: &Project) -> MissionsResult<()> {
        let all = self.store.project_dependencies(&project.workspace_id)?;
        for (agent_id, dependencies) in all {
            // Its first turn is recorded and what the others were then is not (the write failed, or
            // the app closed in between): kept now, or their later changes would never be told.
            if dependencies.iter().any(|d| d.started_at_ms.is_none())
                && self.store.agent_turns(&project.workspace_id, &agent_id)?.iter().any(|t| t.origin.engine_owned())
            {
                self.dependencies_started(project, &agent_id)?;
                continue;
            }
            let open: Vec<&Dependency> = dependencies.iter().filter(|d| d.started_at_ms.is_some() && d.stale_told_at_ms.is_none()).collect();
            if open.is_empty() {
                continue;
            }
            let Some(agent) = self.store.agent(&agent_id)? else { continue };
            for dependency in open {
                let on = self.store.agent(&dependency.depends_on)?;
                let why = match &on {
                    None => Some("it was deleted"),
                    Some(on) => {
                        let now = self.snapshot(project, on)?;
                        let (delivery, _) = delivery_of(project.settings.agent_merges.get(&on.agent_id));
                        let checks = self.store.agent_checks(&project.workspace_id, &on.agent_id)?;
                        let verification = verification_of(&checks, on.requirement_rev);
                        if matches!(delivery.as_str(), "undone" | "failed") {
                            Some("its delivery was undone or failed")
                        } else if verification != "passed" {
                            Some("its check is no longer a pass")
                        } else if dependency.requirement_rev.is_some_and(|rev| rev != now.requirement_rev) {
                            Some("it got a new request")
                        } else if dependency.candidate.is_some() && now.candidate.is_some() && dependency.candidate != now.candidate {
                            Some("its delivered version changed")
                        } else {
                            None
                        }
                    }
                };
                if let Some(why) = why {
                    let on_title = on.as_ref().map(|a| a.title.clone()).unwrap_or_else(|| dependency.depends_on.clone());
                    self.store.mark_dependency_telling(&agent_id, &dependency.depends_on,
                        "UPDATE missions_dependencies SET stale_told_at_ms = ?3 WHERE agent_id = ?1 AND depends_on = ?2", None,
                        Some((project.workspace_id.clone(), text::dependency_stale(&agent, &on_title, why))))?;
                }
            }
        }
        Ok(())
    }

    /// A `decide` event about `agent` for the Coordinator: it wakes it, with
    /// the agent as its heading, like the agent's own events.
    /// `after` of one agent for the tools and the screens: each one's id,
    /// title, and (once started) what it was then.
    pub fn after_json(&self, workspace_id: &str, agent_id: &str) -> MissionsResult<Vec<Value>> {
        let mut rows = vec![];
        for d in self.store.dependencies(workspace_id, agent_id)? {
            let title = self.store.agent(&d.depends_on)?.map(|a| a.title);
            rows.push(json!({"id": d.depends_on, "title": title, "turnNo": d.turn_no, "requirementRev": d.requirement_rev,
                "candidateCommit": d.candidate, "startedAt": d.started_at_ms.map(crate::views::iso)}));
        }
        Ok(rows)
    }

    /// n10-I1 for the overview (U-2): each task that runs after others gets
    /// `after: [{assignmentId, title}]`, and a queued one its `queueReason` and, on each
    /// of `after`, its `state` now (N34): `ready`, `waiting` (not verified yet),
    /// `undelivered` or `failed`, so the screen names only the ones the reason is about.
    pub fn mark_dependencies(&self, workspace_id: &str, view: &mut Value) {
        let Some(tasks) = view["tasks"].as_array_mut() else { return };
        let project = self.store.project(workspace_id).ok().flatten();
        for task in tasks {
            let Some(id) = task["assignmentId"].as_str().map(str::to_owned) else { continue };
            let Ok(after) = self.after_json(workspace_id, &id) else { continue };
            if after.is_empty() {
                continue;
            }
            task["after"] = after.iter().map(|a| json!({"assignmentId": a["id"], "title": a["title"]})).collect();
            if let Ok(Some(agent)) = self.store.agent(&id) {
                if agent.state == crate::AgentState::Queued {
                    if let Some(reason) = agent.waiting_reason.as_deref().filter(|r| is_queue_reason(r)) {
                        task["queueReason"] = json!(reason);
                    }
                    for item in task["after"].as_array_mut().into_iter().flatten() {
                        let (Some(project), Some(on)) = (project.as_ref(), item["assignmentId"].as_str()) else { continue };
                        // What cannot be read is not said.
                        let Ok(standing) = self.store.agent(on).and_then(|on| self.standing(project, on.as_ref())) else { continue };
                        item["state"] = json!(match standing {
                            Standing::Ready => "ready",
                            Standing::Unverified => "waiting",
                            Standing::Undelivered => "undelivered",
                            Standing::Failed(_) => "failed",
                        });
                    }
                }
            }
        }
    }
}
