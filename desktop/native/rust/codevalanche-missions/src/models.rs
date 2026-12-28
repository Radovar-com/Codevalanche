//! A model of its own for a helper agent.
//!
//! Owner, 9 Nov 2026: "delegate an agent on Luna" started a helper on the
//! coordinator's own model, merely named "Luna". Every helper ran on the
//! coordinator's model and effort, so reading a folder cost what the hardest
//! work costs, times the agents working at once.
//!
//! The coordinator may now give an agent a model (`missions_start_agents`,
//! `model` and `effort`) out of what the app can run now
//! (`missions_list_models`). The choice is kept per agent in the project's
//! settings and every run of that agent uses it; an agent without one runs
//! on the coordinator's model, as before.

use std::collections::{BTreeSet, HashMap};

use serde_json::{json, Value};

use crate::engine::{hex, Missions, STARTED_POST};
use crate::model::{Agent, Project};
use crate::resources::{Entry, Target};
use crate::{MissionsError, MissionsResult};

/// One tool response is bounded; the continuation exposes every remaining choice.
pub const LIST_PAGE_SIZE: usize = 64;

/// One agent of `missions_start_agents`, as the tool read it.
#[derive(Debug, Clone, Default)]
pub struct AgentSpec {
    /// Its place in the call (n10 F1.1: kept when an agent before it did not start).
    pub index: usize,
    pub title: String,
    pub instructions: String,
    /// Its own model, else the coordinator's.
    pub target: Option<Value>,
    /// Its own Git copy (`isolation: "worktree"`).
    pub isolated: bool,
    pub local_worktree_source: bool,
    /// n10-G2b: where it works in the project folder; empty is all of it.
    pub zone: Vec<String>,
    /// n10-G1b: the repository its own copy comes from (a root, canonical).
    pub repo: Option<String>,
}

/// The id of agent `index` of one `missions_start_agents` call.
pub(crate) fn agent_id_of(workspace_id: &str, call_id: &str, index: usize) -> String {
    format!("agent_{}", hex(&format!("{workspace_id}\0{call_id}\0{index}"), 24))
}

fn refuse(message: String) -> MissionsError {
    MissionsError::conflict("missions_model_unavailable", message)
}

fn label(entry: &Entry) -> &str {
    entry.summary["model"]["label"].as_str().filter(|l| !l.is_empty()).unwrap_or(&entry.model_id)
}

fn tool(entry: &Entry) -> &str {
    entry.model_choice["harnessId"].as_str().unwrap_or("")
}

fn bare(entry: &Entry) -> &str {
    entry.model_choice["modelId"].as_str().unwrap_or("")
}

/// Which account a model runs on, in the coordinator's words. Maintainer's rule
/// (14 Nov 2026): never money, so no "pay per use" and no "free" either.
fn billed(entry: &Entry) -> &'static str {
    match entry.summary["billing"]["kind"].as_str().unwrap_or("") {
        "metered" => "API key",
        "subscription" => "subscription",
        "local" => "on this computer",
        _ => "account unknown",
    }
}

/// The models an agent can run on now, one row per model and tool, by name.
///
/// Maintainer, 14 Nov 2026: GPT-6-Astra, Sol and Luna came twice with the same
/// name (the subscription and the pay-per-use API key), and Opus, Sonnet,
/// Haiku and Fable twice under two ids of one model (an alias). A name shared
/// by models billed differently now says how each is paid for, and one model
/// listed under several ids for the same tool and billing comes once.
pub fn listed(entries: &[Entry]) -> Vec<Value> {
    let mut rows: Vec<&Entry> = entries.iter().filter(|e| e.allowed).collect();
    rows.sort_by(|a, b| (label(a), tool(a), &a.candidate_ref).cmp(&(label(b), tool(b), &b.candidate_ref)));
    let mut seen = BTreeSet::new();
    let mut named = BTreeSet::new();
    // n10 F1.4: one id is one row, also when two tools run it: the first
    // tool, the one `pick` starts an agent named by that id on.
    let rows: Vec<&Entry> = rows.into_iter()
        .filter(|e| seen.insert(e.model_id.clone()))
        .filter(|e| named.insert((label(e).to_owned(), tool(e).to_owned(), billed(e), e.efforts.clone())))
        .collect();
    let mut billings: HashMap<&str, BTreeSet<&str>> = HashMap::new();
    for e in &rows {
        billings.entry(label(e)).or_default().insert(billed(e));
    }
    rows.into_iter()
        .map(|e| {
            let name = if billings[label(e)].len() > 1 { format!("{} ({})", label(e), billed(e)) } else { label(e).to_owned() };
            json!({"model": e.model_id, "name": name, "tool": tool(e), "efforts": e.efforts,
                "billing": e.summary["billing"]["kind"], "runsOn": e.summary["inferenceLocation"],
                // n10 F2 (F2.6): measured facts of its tool (yes, no or unknown).
                "takesCorrections": e.summary["facts"]["takesCorrections"],
                "reportsBackgroundTasks": e.summary["facts"]["reportsBackgroundTasks"]})
        })
        .collect()
}

/// A bounded view of the complete inventory. A changed inventory invalidates
/// its cursor instead of silently skipping models between two pages.
pub fn page(rows: &[Value], cursor: Option<&str>) -> MissionsResult<Value> {
    let revision = crate::resources::hash(&json!(rows));
    let prefix = format!("missions-models:{revision}:");
    let invalid = || MissionsError::conflict("missions_models_cursor_stale", "This model list page is no longer valid. Read the list again without cursor.");
    let offset = match cursor {
        None => 0,
        Some(cursor) => cursor.strip_prefix(&prefix)
            .and_then(|offset| offset.parse::<usize>().ok())
            .filter(|offset| *offset > 0 && *offset < rows.len() && *offset % LIST_PAGE_SIZE == 0)
            .ok_or_else(invalid)?,
    };
    let end = rows.len().min(offset.saturating_add(LIST_PAGE_SIZE));
    let next_cursor = (end < rows.len()).then(|| format!("{prefix}{end}"));
    Ok(json!({"ok": true, "models": &rows[offset..end], "total": rows.len(), "nextCursor": next_cursor,
        "note": "An agent runs on your own model unless you give it one of these as model. When nextCursor is not null, call missions_list_models again with cursor equal to nextCursor before treating an absent model as unavailable."}))
}

/// Why a model the app knows cannot run an agent now, in the coordinator's
/// words (the Resources `workerDispatch.reason`), so it can tell the owner.
fn why_not(entry: &Entry) -> &'static str {
    match entry.summary["workerDispatch"]["reason"].as_str().unwrap_or("") {
        "catalog_stale" => "its tool's model list is out of date; it is read again shortly",
        "catalog_not_observed" => "its tool's model list is still loading; try again in a minute",
        "projects_autonomy_mode_unsupported" => "its tool cannot run in this project's autonomy mode",
        "connection_readiness_unknown" => "its account has not been checked yet",
        "native_binding_unavailable" => "its tool cannot run agents in this app",
        "entitlement_denied" => "its account does not allow it",
        _ => "its tool or account is not ready",
    }
}

/// n10 F1.2: the ids an error offers, from `listed` (what
/// `missions_list_models` shows): the same ids in the same order, each once,
/// all of them. `only` keeps those of the models that fit a word; one the
/// list shows under another id (an alias) comes after them.
fn names(entries: &[Entry], only: Option<&BTreeSet<&str>>) -> String {
    let rows = listed(entries);
    let mut ids: Vec<&str> = rows.iter().filter_map(|row| row["model"].as_str()).filter(|id| only.is_none_or(|only| only.contains(id))).collect();
    if let Some(only) = only {
        let shown: BTreeSet<&str> = ids.iter().copied().collect();
        ids.extend(only.iter().copied().filter(|id| !shown.contains(id)));
    }
    ids.join(", ")
}

/// The model the coordinator means by `wanted`: its id, its bare name or its
/// label, else the one model whose id or label holds the word ("luna"). A
/// word that fits no model the app can run now, or more than one, is refused
/// with the choices. `prefer_connection` breaks a tie between accounts.
pub fn pick(entries: &[Entry], wanted: &str, effort: Option<&str>, prefer_connection: Option<&str>) -> MissionsResult<Target> {
    let word = wanted.trim().to_lowercase();
    let runnable: Vec<&Entry> = entries.iter().filter(|e| e.allowed).collect();
    if word.is_empty() {
        return Err(refuse(format!("Give model: one of {}.", names(entries, None))));
    }
    let is = |e: &Entry| [e.model_id.as_str(), bare(e), label(e)].iter().any(|name| name.to_lowercase() == word);
    let holds = |e: &Entry| e.model_id.to_lowercase().contains(&word) || label(e).to_lowercase().contains(&word);
    let mut found: Vec<&Entry> = runnable.iter().copied().filter(|e| is(e)).collect();
    if found.is_empty() {
        found = runnable.iter().copied().filter(|e| holds(e)).collect();
    }
    let models: BTreeSet<&str> = found.iter().map(|e| e.model_id.as_str()).collect();
    if models.is_empty() {
        let known = entries.iter().find(|e| is(e)).or_else(|| entries.iter().find(|e| holds(e)));
        return Err(refuse(if let Some(entry) = known {
            let can = if runnable.is_empty() { "none right now".to_owned() } else { names(entries, None) };
            format!("The model \"{}\" cannot run agents right now: {}. The ones that can: {can}.", wanted.trim(), why_not(entry))
        } else {
            format!("No model the app can run now is called \"{}\". The ones it can run: {}.", wanted.trim(), names(entries, None))
        }));
    }
    if models.len() > 1 {
        return Err(refuse(format!("\"{}\" fits more than one model: {}. Give the exact id.", wanted.trim(), names(entries, Some(&models)))));
    }
    found.sort_by(|a, b| (tool(a), &a.candidate_ref).cmp(&(tool(b), &b.candidate_ref)));
    let entry = found
        .iter()
        .find(|e| prefer_connection.is_some() && e.model_choice["connectionId"].as_str() == prefer_connection)
        .unwrap_or(&found[0]);
    let effort = effort.map(str::trim).filter(|e| !e.is_empty());
    if let Some(effort) = effort {
        if !entry.efforts.iter().any(|offered| offered == effort) {
            return Err(refuse(if entry.efforts.is_empty() {
                format!("{} has no effort setting; leave effort out.", entry.model_id)
            } else {
                format!("{} does not offer the effort \"{effort}\". It offers: {}.", entry.model_id, entry.efforts.join(", "))
            }).because("effort"));
        }
    }
    Ok(Target {
        model_id: entry.model_id.clone(),
        model_choice: entry.model_choice.clone(),
        // 1.1.73.6: no effort named runs the model's own default, written
        // out, so the agent never inherits a lower one from anywhere else.
        reasoning_effort: effort.map(str::to_owned).or_else(|| entry.default_effort.clone()),
        native_parameter: None,
    })
}

/// N17: why the saved choice of an agent can no longer run, in the words it
/// fails with, or `None`. Only a list that was read says that something is
/// gone; one still loading, or an account not checked yet, says nothing, and
/// the tool itself decides then, as it does for every other start.
pub fn gone(entries: &[Entry], target: &Value) -> Option<String> {
    let (id, choice) = (target["selectedModelId"].as_str()?, &target["modelChoice"]);
    let same = |e: &Entry, key: &str| e.model_choice[key] == choice[key];
    let account: Vec<&Entry> = entries.iter().filter(|e| same(e, "connectionId") && same(e, "harnessId")).collect();
    let lost = || {
        let can = Some(names(entries, None)).filter(|ids| !ids.is_empty()).unwrap_or_else(|| "none right now".into());
        Some(format!("The model {id} is no longer offered by its account, and the app does not move an agent to another model or account by itself. The ones that can run now: {can}."))
    };
    let Some(entry) = account.iter().find(|e| e.model_id == id) else {
        return if account.iter().any(|e| e.allowed) { lost() } else { None };
    };
    if entry.summary["workerDispatch"]["reason"] == "catalog_not_observed" {
        return None;
    }
    if entry.summary["entitlement"] == "denied" {
        return lost();
    }
    let effort = target["reasoningEffort"].as_str().filter(|effort| entry.allowed && !entry.efforts.iter().any(|offered| offered == effort))?;
    let offers = if entry.efforts.is_empty() { include_str!("data/agent_text/no_effort_now.txt").to_owned() } else { format!("It offers: {}.", entry.efforts.join(", ")) };
    Some(format!("{id} no longer offers the effort \"{effort}\", and the app does not change an agent's effort by itself. {offers}"))
}

impl Missions {
    /// Which coordinator turn started each agent: agent id → run id.
    pub fn started_by_run(&self, workspace_id: &str) -> MissionsResult<HashMap<String, String>> {
        Ok(self
            .store
            .posts(workspace_id)?
            .into_iter()
            .filter(|(_, _, run, kind, _, _)| kind == STARTED_POST && run.is_some())
            .map(|(_, agent, run, _, _, _)| (agent, run.unwrap_or_default()))
            .collect())
    }

    /// `missions_list_models`.
    pub fn models(&self, workspace_id: &str) -> MissionsResult<Vec<Value>> {
        let mut rows=self.ports.models(&self.project_of(workspace_id)?)?;
        self.measured_models(workspace_id,&mut rows)?;
        Ok(rows)
    }

    /// The run target of the model the coordinator named for an agent.
    pub fn resolve_model(&self, workspace_id: &str, model: &str, effort: Option<&str>) -> MissionsResult<Value> {
        self.ports.resolve_model(&self.project_of(workspace_id)?, model, effort)
    }

    /// `start_agents_in_run` where an agent may come with its model's target.
    /// A target is recorded under the agent's id before the agent exists, so
    /// its first run already uses it; a replayed call keeps the first choice.
    pub fn start_agents_with_models(
        &self,
        workspace_id: &str,
        call_id: &str,
        run_id: Option<&str>,
        items: Vec<AgentSpec>,
    ) -> MissionsResult<Vec<Agent>> {
        self.start_agents_after(workspace_id, call_id, run_id, items, vec![])
    }

    /// `start_agents_with_models` where `items[k]` waits for `after[k]` (n10
    /// I1): agents of the same call by their place in it (n10 F1.1: also
    /// when an agent before them did not start), or agents that exist. The
    /// waiting is recorded before the agents exist, so the first schedule
    /// already holds them and their own copy is made when they start.
    pub fn start_agents_after(
        &self,
        workspace_id: &str,
        call_id: &str,
        run_id: Option<&str>,
        items: Vec<AgentSpec>,
        after: Vec<Vec<crate::dependencies::AfterRef>>,
    ) -> MissionsResult<Vec<Agent>> {
        let id_of = |index: usize| agent_id_of(workspace_id, call_id, index);
        // 1.1.69.4 P1 (6): a call that names an agent that already exists
        // gets that agent back as it is: its model, its own copy, its zone,
        // its repository and what it waits for are never changed by it.
        let mut known = std::collections::HashSet::new();
        for spec in &items {
            if self.store.agent(&id_of(spec.index))?.is_some() {
                known.insert(spec.index);
            }
        }
        let items_for_new = || items.iter().filter(|spec| !known.contains(&spec.index));
        let waits: Vec<(String, Vec<String>)> = after
            .iter()
            .zip(&items)
            .filter(|(_, spec)| !known.contains(&spec.index))
            .filter(|(refs, _)| !refs.is_empty())
            .map(|(refs, spec)| {
                let ids = refs.iter().map(|r| match r {
                    crate::dependencies::AfterRef::InCall(i) => id_of(*i),
                    crate::dependencies::AfterRef::Existing(id) => id.clone(),
                }).collect();
                (id_of(spec.index), ids)
            })
            .collect();
        let waiting: Vec<String> = waits.iter().map(|(id, _)| id.clone()).collect();
        if !waits.is_empty() {
            self.store.add_dependencies(workspace_id, waits)?;
        }
        let chosen: Vec<(String, Value)> = items_for_new().filter_map(|spec| spec.target.clone().map(|t| (id_of(spec.index), t))).collect();
        // `isolation: "worktree"`: recorded before the agent exists, so its
        // first start already makes its own copy; a replayed call keeps it.
        let isolated: Vec<String> = items_for_new().filter(|spec| spec.isolated).map(|spec| id_of(spec.index)).collect();
        // n10-G2b: the agent's zone, recorded the same way (an empty zone is the whole folder, not stored).
        let zones: Vec<(String, Vec<String>)> =
            items_for_new().filter(|spec| !spec.zone.is_empty()).map(|spec| (id_of(spec.index), spec.zone.clone())).collect();
        // n10-G1b: its repository, the same way, before its first copy is made.
        let repos: Vec<(String, String)> = items_for_new().filter_map(|spec| spec.repo.clone().map(|root| (id_of(spec.index), root))).collect();
        let local_sources: Vec<_> = items_for_new()
            .filter(|spec| spec.local_worktree_source)
            .map(|spec| id_of(spec.index))
            .collect();
        let ids: Vec<String> = chosen
            .iter()
            .map(|(id, _)| id.clone())
            .chain(isolated.iter().cloned())
            .chain(local_sources.iter().cloned())
            .chain(zones.iter().map(|(id, _)| id.clone()))
            .chain(repos.iter().map(|(id, _)| id.clone()))
            .collect();
        // Group only independent siblings. A dependent checkout must start
        // after its prerequisite is delivered, never wait on its own batch.
        let mut teams = std::collections::BTreeMap::<_, Vec<String>>::new();
        if waiting.is_empty() && known.is_empty() {
            for spec in items_for_new().filter(|s| s.isolated) {
                teams.entry(spec.repo.clone()).or_default().push(id_of(spec.index));
            }
        }
        if !ids.is_empty() {
            self.store.update_project(workspace_id, move |p| {
                for team in teams.values().filter(|t| t.len() > 1) {
                    for id in team {
                        let merge = p.settings.agent_merges.entry(id.clone()).or_insert_with(|| serde_json::json!({}));
                        if merge.get("team").is_none() {
                            merge["team"] = serde_json::json!(team);
                        }
                    }
                }
                for (id, target) in chosen {
                    p.settings.agent_targets.entry(id).or_insert(target);
                }
                p.settings.isolated_agents.extend(isolated);
                p.settings.agent_local_worktree_sources.extend(local_sources);
                for (id, zone) in zones {
                    p.settings.agent_zones.entry(id).or_insert(zone);
                }
                for (id, root) in repos {
                    p.settings.agent_repos.entry(id).or_insert(root);
                }
                Ok(())
            })?;
        }
        let plain = items.into_iter().map(|spec| (spec.index, spec.title, spec.instructions)).collect();
        let started = self.start_agents_at(workspace_id, call_id, run_id, plain);
        if started.is_err() && !waiting.is_empty() {
            let unborn: Vec<String> = waiting.into_iter().filter(|id| !matches!(self.store.agent(id), Ok(Some(_)))).collect();
            let _ = self.store.drop_dependencies(unborn);
        }
        if started.is_err() && !ids.is_empty() {
            // Nothing was started: a choice for an agent that does not exist is not kept.
            let unborn: Vec<String> = ids.into_iter().filter(|id| !matches!(self.store.agent(id), Ok(Some(_)))).collect();
            let _ = self.store.update_project(workspace_id, move |p| {
                p.settings.agent_targets.retain(|id, _| !unborn.contains(id));
                p.settings.isolated_agents.retain(|id| !unborn.contains(id));
                p.settings.agent_local_worktree_sources.retain(|id| !unborn.contains(id));
                p.settings.agent_zones.retain(|id, _| !unborn.contains(id));
                p.settings.agent_repos.retain(|id, _| !unborn.contains(id));
                p.settings.agent_merges.retain(|id, _| !unborn.contains(id));
                Ok(())
            });
        }
        started
    }

    /// The target of the agent that owns `conversation_id`: the model the
    /// coordinator chose for it, else the one the owner chose for all agents
    /// in Project settings; `None` runs it on the coordinator's.
    pub fn agent_target(&self, project: &Project, conversation_id: &str) -> Option<Value> {
        let agents = self.store.agents(&project.workspace_id).ok()?;
        let agent = agents.iter().find(|a| a.conversation_id == conversation_id)?;
        project.settings.agent_targets.get(&agent.agent_id).cloned().or_else(|| project.settings.agents_target().map(std::borrow::Cow::into_owned))
    }
}
