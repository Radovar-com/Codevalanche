//! Two agents wrote the same file (Maintainer, 14 Nov 2026).
//!
//! Agents in the project folder share it (no copy of their own). When an
//! agent's turn ends, the files its run wrote are compared with the files the
//! other agents of that folder wrote within `watch::WINDOW_MS`, and with what
//! a still-running agent wrote so far. A file both wrote and nobody committed
//! since is told once to the Coordinator, naming both agents, and both task
//! cards carry it (`views`) until it is committed or two hours old. Nothing
//! is stopped or blocked: the owner decides.
//!
//! What each agent wrote lives in memory, like the rest of the watch: after a
//! restart it starts again from nothing. What was told is stored per pair and
//! file ([`Told`]): the same turn read again tells nothing, and a new clash
//! after the first one was settled is told again.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::engine::{hex, Missions};
use crate::error::MissionsResult;
use crate::model::{Agent, AgentState, Project};
use crate::watch::WINDOW_MS;

/// The inbox kind of a notice: `files:<agent id>`.
pub const KIND_PREFIX: &str = "files:";
/// Files named in one notice.
const FILES_SHOWN: usize = 8;
/// How often the cards' warnings are held against Git, while there are any.
const SETTLE_EVERY_MS: i64 = 30_000;

/// What one agent wrote in the project folder lately.
/// file → its last write. Each file has its own time: work on one never makes
/// the change of another look recent.
pub(crate) type Written = BTreeMap<String, Write>;

/// When a file was written last, and in which turn when that is known.
#[derive(Debug, Clone)]
pub(crate) struct Write {
    pub at_ms: i64,
    pub run: Option<String>,
}

/// Forgets the writes older than the watch looks back; whether any is left.
pub(crate) fn keep_recent(files: &mut Written, now: i64) -> bool {
    files.retain(|_, write| now - write.at_ms < WINDOW_MS);
    !files.is_empty()
}

/// One clash told for a pair and a file: when it was last seen, and the turns
/// that made it.
#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Told {
    seen_at_ms: i64,
    runs: Vec<String>,
}

/// Turns remembered for one clash.
const TOLD_RUNS: usize = 16;

/// A pair that wrote the same files: the side whose turn just ended, and the other.
pub(crate) struct Pair<'a> {
    /// `files` (agents of the folder) or `watch` (the project's conversations).
    pub kind: &'a str,
    pub ended: &'a str,
    pub ended_run: Option<&'a str>,
    pub other: &'a str,
}

/// What a turn's end says about the files both sides wrote.
pub(crate) struct Clash {
    /// The Coordinator was not told of it yet.
    pub new: bool,
    /// The files this turn was not known to share: none when a turn is read again.
    pub files: Vec<String>,
    /// What to remember of each, kept in one transaction with the notice.
    pub marks: Vec<(String, String)>,
}

/// One card's warning: the other agent and the files both wrote, each with
/// when that was seen last.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedWith {
    pub agent_id: String,
    pub title: String,
    pub files: BTreeMap<String, i64>,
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
    /// The files of `mine` the other side wrote too and nobody committed since.
    pub(crate) fn clashing(&self, project: &Project, mine: &BTreeSet<String>, theirs: &Written) -> Vec<String> {
        mine.iter()
            .filter(|file| theirs.get(*file).is_some_and(|write| !self.ports.committed_since(project, file, write.at_ms)))
            .cloned()
            .collect()
    }

    /// Which of the files both sides wrote are news from this turn, whether one
    /// is a clash not told yet, and what to remember of each: the caller keeps
    /// it with the notice, in one transaction, so a notice that failed is still
    /// news. A turn that is already known brings the same news again.
    /// The clash told before is over when the file was committed since, or
    /// when two hours passed and the other side wrote it in another turn too.
    pub(crate) fn clash_news(&self, project: &Project, pair: &Pair, files: &[String], theirs: &Written) -> MissionsResult<Clash> {
        let now = self.ports.now_ms();
        let (a, b) = if pair.ended < pair.other { (pair.ended, pair.other) } else { (pair.other, pair.ended) };
        let mut clash = Clash { new: false, files: vec![], marks: vec![] };
        for file in files {
            let other_run = theirs.get(file).and_then(|write| write.run.as_deref());
            let key = format!("clash\0{}", hex(&format!("{}\0{a}\0{b}\0{file}", pair.kind), 32));
            // n10 A3 (K8.6): said once survives a restart of the app.
            let told: Option<Told> = self.store.told_value(&project.workspace_id, &key)?.and_then(|value| serde_json::from_str(&value).ok());
            let known = |run: Option<&str>| run.is_some_and(|run| told.as_ref().is_some_and(|told| told.runs.iter().any(|r| r == run)));
            // A turn told while it still ran may write the file again after the
            // commit that settled it: with a turn of the other side not told yet, that is news.
            let settled = || told.as_ref().is_some_and(|told| self.ports.committed_since(project, file, told.seen_at_ms));
            if known(pair.ended_run) && (other_run.is_none() || known(other_run) || !settled()) {
                continue;
            }
            clash.files.push(file.clone());
            clash.new |= told.as_ref().is_none_or(|told| {
                self.ports.committed_since(project, file, told.seen_at_ms) || (now - told.seen_at_ms >= WINDOW_MS && !known(other_run))
            });
            let mut runs = told.map(|told| told.runs).unwrap_or_default();
            for run in [other_run, pair.ended_run].into_iter().flatten() {
                if !runs.iter().any(|r| r == run) {
                    runs.push(run.to_owned());
                }
            }
            runs.drain(..runs.len().saturating_sub(TOLD_RUNS));
            let told = serde_json::to_string(&Told { seen_at_ms: now, runs }).unwrap_or_default();
            clash.marks.push((key, told));
        }
        Ok(clash)
    }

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
        let (mut told, mut marked) = (false, false);
        {
            let watch = self.watch_of(&project.workspace_id);
            let mut state = watch.lock().unwrap_or_else(|p| p.into_inner());
            let state = &mut *state;
            state.agent_files.retain(|_, files| keep_recent(files, now));
            for other in &others {
                let mut theirs = state.agent_files.get(&other.agent_id).cloned().unwrap_or_default();
                // A running turn's writes count from its agent's last change: when it wrote each is not known yet.
                theirs.extend(running.get(&other.agent_id).into_iter().flatten().map(|file| {
                    (file.clone(), Write { at_ms: other.updated_at_ms, run: other.run_id.clone() })
                }));
                let shared = self.clashing(project, &mine, &theirs);
                let pair = Pair { kind: "files", ended: &agent.agent_id, ended_run: Some(run_id), other: &other.agent_id };
                if shared.is_empty() {
                    continue;
                }
                let clash = self.clash_news(project, &pair, &shared, &theirs)?;
                if clash.files.is_empty() {
                    continue;
                }
                let note = clash.new.then(|| {
                    format!(
                        "Agents \"{}\" and \"{}\" both wrote {} in the project folder, and it is not committed yet: one may have \
overwritten the other's change. Tell the owner and let them decide; both agents keep working. Do not change these files yourself.",
                        other.title,
                        agent.title,
                        files_line(&shared)
                    )
                });
                self.store.push_told_values(&project.workspace_id, clash.marks, &format!("{KIND_PREFIX}{}", agent.agent_id), note, crate::model::EventKind::FileConflict)?;
                told |= clash.new;
                marked = true;
                for (one, two) in [(agent, other), (other, agent)] {
                    let cards = state.shared_files.entry(one.agent_id.clone()).or_default();
                    let at = cards.iter().position(|s| s.agent_id == two.agent_id).unwrap_or_else(|| {
                        cards.push(SharedWith { agent_id: two.agent_id.clone(), title: String::new(), files: BTreeMap::new() });
                        cards.len() - 1
                    });
                    cards[at].title.clone_from(&two.title);
                    cards[at].files.extend(clash.files.iter().map(|file| (file.clone(), now)));
                }
            }
            let entry = state.agent_files.entry(agent.agent_id.clone()).or_default();
            entry.extend(mine.into_iter().map(|file| (file, Write { at_ms: now, run: Some(run_id.to_owned()) })));
        }
        if marked {
            self.ports.changed(project);
        }
        Ok(told)
    }

    /// Takes off the cards the files committed since both wrote them, and the
    /// ones seen two hours ago; returns whether a card changed.
    pub(crate) fn settle_shared_files(&self, workspace_id: &str) -> MissionsResult<bool> {
        let Some(watch) = self.watch_if_any(workspace_id) else { return Ok(false) };
        let mut state = watch.lock().unwrap_or_else(|p| p.into_inner());
        let now = self.ports.now_ms();
        if state.shared_files.is_empty() || now - state.shared_settled_at_ms < SETTLE_EVERY_MS {
            return Ok(false);
        }
        state.shared_settled_at_ms = now;
        let project = self.project_of(workspace_id)?;
        let mut changed = false;
        state.shared_files.retain(|_, cards| {
            cards.retain_mut(|card| {
                let before = card.files.len();
                card.files.retain(|file, seen| now - *seen < WINDOW_MS && !self.ports.committed_since(&project, file, *seen));
                changed |= card.files.len() != before;
                !card.files.is_empty()
            });
            !cards.is_empty()
        });
        Ok(changed)
    }

    /// Whether a card of the project carries a warning that a commit or time settles.
    pub(crate) fn shares_files(&self, workspace_id: &str) -> bool {
        self.watch_if_any(workspace_id).is_some_and(|watch| !watch.lock().unwrap_or_else(|p| p.into_inner()).shared_files.is_empty())
    }

    /// The warnings a task card carries: each other agent that wrote the same files.
    pub fn shared_files(&self, workspace_id: &str, agent_id: &str) -> Vec<SharedWith> {
        self.watch_if_any(workspace_id)
            .and_then(|watch| watch.lock().unwrap_or_else(|p| p.into_inner()).shared_files.get(agent_id).cloned())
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
                    .map(|s| json!({"agentId": s.agent_id, "title": s.title, "files": s.files.keys().collect::<Vec<_>>()}))
                    .collect();
            }
        }
    }
}
