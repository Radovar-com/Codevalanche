//! Two agents wrote the same file (Maintainer, 14 Nov 2026).
//!
//! Agents in the project folder share it (no copy of their own). When an
//! agent's turn ends, the files its run wrote are compared with the files the
//! other agents of that folder wrote within `watch::WINDOW_MS`, and with what
//! a still-running agent wrote so far. A file both wrote and nobody committed
//! since is told once to the Coordinator, naming both agents, and both task
//! cards carry it (`views`). Nothing is stopped or blocked: the owner decides.
//!
//! What each agent wrote lives in memory, like the rest of the watch: after a
//! restart it starts again from nothing.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::engine::{hex, Missions};
use crate::error::MissionsResult;
use crate::model::{Agent, AgentState, Project};
use crate::watch::WINDOW_MS;

/// The inbox kind of a notice: `files:<agent id>`.
pub const KIND_PREFIX: &str = "files:";
/// Files named in one notice or on one card.
const FILES_SHOWN: usize = 8;

/// What one agent wrote in the project folder lately.
#[derive(Debug, Clone, Default)]
pub(crate) struct Written {
    pub files: BTreeSet<String>,
    pub at_ms: i64,
}

/// One card's warning: the other agent and the files both wrote.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedWith {
    pub agent_id: String,
    pub title: String,
    pub files: Vec<String>,
}

fn active(agent: &Agent) -> bool {
    matches!(agent.state, AgentState::Starting | AgentState::Working | AgentState::Waiting)
}

fn files_line(files: &[String]) -> String {
    let more = files.len().saturating_sub(FILES_SHOWN);
    let mut line = files.iter().take(FILES_SHOWN).map(String::as_str).collect::<Vec<_>>().join(", ");
    if more > 0 {
        line.push_str(&format!(" and {more} more"));
    }
    line
}

impl Missions {
    /// The agent's run `run_id` ended: tells the Coordinator about each file
    /// it and another agent of the same folder both wrote. Never fails the
    /// turn; returns whether it told something.
    pub(crate) fn tell_shared_files(&self, project: &Project, agent: &Agent, run_id: &str) -> MissionsResult<bool> {
        if agent.worktree_path.is_some() {
            return Ok(false);
        }
        let mine: BTreeSet<String> = self
            .ports
            .files_written(project, run_id)
            .into_iter()
            .map(|f| f.trim().replace('\\', "/"))
            .filter(|f| !f.is_empty())
            .collect();
        if mine.is_empty() {
            return Ok(false);
        }
        let now = self.ports.now_ms();
        let others: Vec<Agent> = self
            .store
            .agents(&project.workspace_id)?
            .into_iter()
            .filter(|a| a.agent_id != agent.agent_id && a.worktree_path.is_none())
            .collect();
        // What the running ones wrote so far, read before taking the lock.
        let running: BTreeMap<String, BTreeSet<String>> = others
            .iter()
            .filter(|a| active(a))
            .filter_map(|a| Some((a.agent_id.clone(), a.run_id.as_deref()?)))
            .map(|(id, run)| (id, self.ports.files_written(project, run).into_iter().map(|f| f.trim().replace('\\', "/")).collect()))
            .collect();
        let mut notices = vec![];
        {
            let mut all = self.watch.lock().unwrap_or_else(|p| p.into_inner());
            let state = all.entry(project.workspace_id.clone()).or_default();
            state.agent_files.retain(|_, w| now - w.at_ms < WINDOW_MS);
            for other in &others {
                let earlier = state.agent_files.get(&other.agent_id).cloned().unwrap_or_default();
                let since = if earlier.files.is_empty() { other.updated_at_ms } else { earlier.at_ms.min(other.updated_at_ms) };
                let mut theirs = earlier.files;
                theirs.extend(running.get(&other.agent_id).cloned().unwrap_or_default());
                let shared: Vec<String> = mine
                    .intersection(&theirs)
                    .filter(|file| !self.ports.committed_since(project, file, since))
                    .cloned()
                    .collect();
                if shared.is_empty() {
                    continue;
                }
                let (a, b) = if agent.agent_id < other.agent_id { (&agent.agent_id, &other.agent_id) } else { (&other.agent_id, &agent.agent_id) };
                let key = format!("files\0{}", hex(&format!("{a}\0{b}\0{}", shared.join("\0")), 32));
                // n10 A3 (K8.6): said once survives a restart of the app.
                if !self.store.told_once(&project.workspace_id, &key)? {
                    continue;
                }
                for (one, two) in [(agent, other), (other, agent)] {
                    let cards = state.shared_files.entry(one.agent_id.clone()).or_default();
                    cards.retain(|s| s.agent_id != two.agent_id);
                    cards.push(SharedWith { agent_id: two.agent_id.clone(), title: two.title.clone(), files: shared.clone() });
                }
                notices.push(format!(
                    "Agents \"{}\" and \"{}\" both wrote {} in the project folder, and it is not committed yet: one may have \
overwritten the other's change. Tell the owner and let them decide; both agents keep working. Do not change these files yourself.",
                    other.title,
                    agent.title,
                    files_line(&shared)
                ));
            }
            let entry = state.agent_files.entry(agent.agent_id.clone()).or_default();
            entry.files.extend(mine);
            entry.at_ms = now;
        }
        for note in &notices {
            self.store.push_event(&project.workspace_id, &format!("{KIND_PREFIX}{}", agent.agent_id), note, crate::model::EventKind::FileConflict)?;
        }
        if !notices.is_empty() {
            self.ports.changed(project);
        }
        Ok(!notices.is_empty())
    }

    /// The warnings a task card carries: each other agent that wrote the same files.
    pub fn shared_files(&self, workspace_id: &str, agent_id: &str) -> Vec<SharedWith> {
        self.watch
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(workspace_id)
            .and_then(|state| state.shared_files.get(agent_id).cloned())
            .unwrap_or_default()
    }

    /// The overview's task cards with their `sharedFiles` warnings.
    /// n10 H3.4: the agents whose current turn runs without a snapshot (no
    /// Undo): `snapshot: "none"` and the reason, on each agent's row of the
    /// overview (`assignmentId`) or of `missions_list_agents` (`id`).
    pub fn mark_turn_snapshots(&self, project: &crate::model::Project, agents: &[crate::model::Agent], rows: &mut [Value]) {
        for row in rows {
            let Some(id) = row["assignmentId"].as_str().or_else(|| row["id"].as_str()) else { continue };
            let Some(agent) = agents.iter().find(|a| a.agent_id == id) else { continue };
            let Some(run) = agent.run_id.as_deref() else { continue };
            if let Some(reason) = self.ports.turn_snapshot_missing(project, run) {
                row["snapshot"] = json!("none");
                row["snapshotReason"] = json!(reason);
            }
        }
    }
    pub fn mark_shared_files(&self, workspace_id: &str, view: &mut Value) {
        let Some(tasks) = view["tasks"].as_array_mut() else { return };
        for task in tasks {
            let Some(id) = task["assignmentId"].as_str().map(str::to_owned) else { continue };
            let shared = self.shared_files(workspace_id, &id);
            if !shared.is_empty() {
                task["sharedFiles"] = shared
                    .iter()
                    .map(|s| json!({"agentId": s.agent_id, "title": s.title, "files": s.files}))
                    .collect();
            }
        }
    }
}
