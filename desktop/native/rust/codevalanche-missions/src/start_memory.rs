//! F08, 23 Dec 2026: what an agent received when it started, and what the
//! next one would receive now. One composition serves both, so the preview is
//! never a second description that can drift from the message really sent. The
//! text and its account are kept with the agent once, and replaced only while
//! no start of it was admitted: a later change of the instructions shows as a
//! difference, not as a rewrite of what the agent heard.

use serde_json::{json, Value};

use crate::engine::{hex, Delivery};
use crate::model::{Agent, AgentState, Lifecycle};
use crate::text::{self, MemoryPart};
use crate::{Missions, MissionsError, MissionsResult, Project};

/// The parts whose change matters to an agent at work (the log grows by itself).
const STANDING: [&str; 3] = ["instructions", "rules", "index"];

fn parts_json(parts: &[MemoryPart]) -> Value {
    parts
        .iter()
        .map(|p| json!({"kind": p.kind, "version": p.version, "bytes": p.bytes, "limit": p.limit, "included": p.included, "total": p.total, "cut": p.cut, "omitted": p.omitted, "withheld": p.withheld, "withheldShown": p.withheld_shown}))
        .collect()
}

/// What replaces the earlier instructions and rules, for an agent that heard those.
fn replaced(memory: &str, parts: &[MemoryPart]) -> String {
    // The app's own heading and its record of work stay; no word of the owner's does.
    if parts.iter().filter(|p| STANDING.contains(&p.kind)).all(|p| p.included == 0) {
        text::MEMORY_WITHDRAWN.to_owned()
    } else {
        format!("{}\n\n{}", text::MEMORY_REPLACED, memory.trim())
    }
}

/// A turn of it runs now and is not being stopped.
fn at_work(agent: &Agent) -> Option<&str> {
    agent.run_id.as_deref().filter(|_| agent.state == AgentState::Working && !agent.stopping())
}

/// The parts that changed since `kept`, the account of what an agent has.
/// `None`: there is no account (it started before the app kept one), so
/// nobody knows, which is not the same as nothing changed.
fn older(kept: &Value, now: &[MemoryPart]) -> Option<Vec<&'static str>> {
    let kept = kept["parts"].as_array()?;
    let version = |kind: &str| kept.iter().find(|p| p["kind"] == kind)?["version"].as_str();
    Some(now.iter().filter(|p| STANDING.contains(&p.kind)).filter(|p| version(p.kind).is_some_and(|v| v != p.version)).map(|p| p.kind).collect())
}

fn current(kept: &Value, now: &[MemoryPart]) -> bool {
    older(kept, now).is_some_and(|older| older.is_empty())
}

/// The run's fact of whose choice its model was, written at its start.
const SOURCE_FACT: &str = "modelSource";

/// The run's fact of the model and effort it was launched with, read once from its journal.
const LAUNCHED_FACT: &str = "launched";

/// Whole journals one look at the project may read; the agents left over get theirs at the next looks.
const JOURNALS_A_LOOK: usize = 8;

const UNREADABLE: &str = "missions_memory_unreadable";

const RULE_TOO_LONG: &str = "missions_rule_too_long";

/// The owner's instructions or rules could not be read, or a rule would lose
/// its end: nothing starts without them, and the owner is told why.
pub(crate) fn holds_start(error: &MissionsError) -> bool {
    [UNREADABLE, RULE_TOO_LONG].contains(&error.code.as_ref())
}

/// The end of a rule may be what it forbids: an agent gets it whole or not at all.
fn whole_rules((memory, parts): (String, Vec<MemoryPart>)) -> MissionsResult<(String, Vec<MemoryPart>)> {
    if parts.iter().any(|p| p.kind == "rules" && p.cut) {
        let most = text::AGENT_RULES_MAX_BYTES / 1024;
        return Err(MissionsError::conflict(RULE_TOO_LONG, format!("The newest rule in rules.md is too long to reach an agent whole (at most about {most} KB). Shorten it or split it, then try again.")));
    }
    Ok((memory, parts))
}

/// The model the provider itself named in the run's journal: the app's checked
/// identity first, else what the tool printed. `None`: it said nothing, and
/// the model on screen stays "requested".
pub(crate) fn confirmed_model(events: &[Value]) -> Option<String> {
    let checked = events.iter().rev().find_map(|e| e["payload"]["output"]["capabilityManifest"]["executedModelId"].as_str());
    let printed = || {
        events.iter().rev().flat_map(|e| crate::context_use::lines_of(e).into_iter().rev()).find_map(|line| {
            let raw: Value = serde_json::from_str(line).ok()?;
            if !raw["parent_tool_use_id"].is_null() {
                return None;
            }
            let model = match raw["type"].as_str()? {
                "system" if raw["subtype"] == "init" => raw["model"].as_str(),
                "assistant" => raw["message"]["model"].as_str(),
                _ => None,
            };
            // A CLI gives a made-up name to a line it wrote itself ("<synthetic>").
            model.filter(|m| !m.trim().is_empty() && !m.starts_with('<')).map(str::to_owned)
        })
    };
    checked.map(str::to_owned).or_else(printed)
}

/// What the run was really launched with: its model, effort, folders and permission mode.
fn launched_with(events: &[Value]) -> Option<&Value> {
    events.iter().rev().find(|e| e["kind"] == "tool.requested" && e["payload"]["capabilityId"] == "external_agent.run")?["payload"].get("input")
}

fn folders_of(input: &Value) -> Vec<&str> {
    input["executionContext"]["additionalFolderPaths"].as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

impl Missions {
    /// `agent`: who it is for, `None` for the next one started. A verifier
    /// gets no record of recent work (N06): the newest line there is the very
    /// answer it has to find by itself.
    fn compose_start_memory(&self, project: &Project, agent: Option<&str>) -> MissionsResult<(String, Vec<MemoryPart>)> {
        let verifier = agent.is_some_and(|id| crate::cross::verifier_of(project, id).is_some());
        // The record of earlier work is no instruction: one that cannot be read holds nothing back.
        let log = (!verifier).then(|| self.ports.memory_text(project, "agents-log.md").ok().flatten()).flatten();
        self.compose_memory(project, log.as_deref())
    }

    /// An absent file holds nothing; one that cannot be read is refused, never taken for empty.
    fn compose_memory(&self, project: &Project, log: Option<&str>) -> MissionsResult<(String, Vec<MemoryPart>)> {
        let told = |read: MissionsResult<Option<String>>| read.map_err(|e| MissionsError::new(e.status, UNREADABLE, e.message));
        let (memory, facts) = text::agent_memory_block(
            told(self.ports.memory_text(project, "rules.md"))?.as_deref(),
            log,
        );
        // Round 3 J4: the owner's instructions and memory rows reach every agent.
        let (owner, standing) = text::agent_owner_block(
            told(self.ports.owner_instructions(project))?.as_deref(),
            told(self.ports.memory_text(project, crate::memory::INDEX))?.as_deref(),
        );
        let [instructions, index] = standing;
        let [rules, log] = facts;
        Ok((format!("{memory}{owner}"), vec![instructions, rules, index, log]))
    }

    /// The memory in an agent's first message: composed at its first start,
    /// then read back.
    pub(crate) fn start_memory(&self, project: &Project, agent: &Agent, header: &str, checkout: Option<&str>) -> MissionsResult<String> {
        let (ws, key) = (project.workspace_id.as_str(), format!("agent-memory:{}", agent.agent_id));
        if let Some(kept) = self.store.watch_value(ws, &key)? {
            return Ok(kept);
        }
        let (memory, parts) = whole_rules(self.compose_start_memory(project, Some(&agent.agent_id))?)?;
        let memory = text::agent_start_context(header, checkout, memory);
        let account = json!({"atMs": self.ports.now_ms(), "bytes": memory.trim().len(), "parts": parts_json(&parts)});
        self.store.keep_agent_value_with(ws, &key, &memory, &format!("agent-start:{}", agent.agent_id), &account.to_string())
    }

    /// A start (or the restart of the agent's turn) that was surely never
    /// admitted was heard by nobody: the next one is put together from what
    /// the owner's instructions, rules and notes say then.
    pub(crate) fn forget_start_memory(&self, agent: &Agent) -> MissionsResult<()> {
        let id = &agent.agent_id;
        let kept = match agent.run_id.as_deref() {
            None => [format!("agent-memory:{id}"), format!("agent-start:{id}")],
            Some(run) => [format!("agent-memory-now:{id}:{run}"), format!("agent-memory-sent:{id}:{run}")],
        };
        self.store.drop_watch_values(&agent.workspace_id, kept)
    }

    /// What the owner changed in the instructions, rules or index since the
    /// agent started, for a turn that repeats its first message: a rule they
    /// deleted is not told again as if it held. When nobody knows what it
    /// heard, or it was told something else since, the current ones go whole.
    /// Kept for that turn with what it says, so the same start asked again is
    /// the same message, and once admitted counts as heard (`restart_heard`).
    pub(crate) fn memory_since_start(&self, project: &Project, agent: &Agent, run: &str) -> MissionsResult<Option<String>> {
        let (ws, key) = (project.workspace_id.as_str(), format!("agent-memory-now:{}:{run}", agent.agent_id));
        if let Some(kept) = self.store.watch_value(ws, &key)? {
            return Ok(Some(kept).filter(|kept| !kept.is_empty()));
        }
        let (memory, parts) = whole_rules(self.compose_start_memory(project, Some(&agent.agent_id))?)?;
        let same = current(&self.start_account(ws, &agent.agent_id)?, &parts) && current(&self.heard(ws, &agent.agent_id)?, &parts);
        let changed = if same { String::new() } else { replaced(&memory, &parts) };
        let account = json!({"atMs": self.account_time(ws, &agent.agent_id)?, "parts": parts_json(&parts)});
        let kept = self.store.keep_agent_value_with(ws, &key, &changed, &format!("agent-memory-sent:{}:{run}", agent.agent_id), &account.to_string())?;
        Ok(Some(kept).filter(|kept| !kept.is_empty()))
    }

    /// The restart of the agent's turn `run` was admitted with `memory_since_start` in it.
    pub(crate) fn restart_heard(&self, agent: &Agent) -> MissionsResult<()> {
        let run = agent.run_id.as_deref().unwrap_or_default();
        self.memory_received(&agent.workspace_id, &agent.agent_id, &format!("{}:{run}", agent.agent_id))
    }

    /// When something is told to the agent: now, but always after what was
    /// told before it, so a receipt that comes late is known for the older one.
    fn account_time(&self, ws: &str, agent_id: &str) -> MissionsResult<i64> {
        let key = format!("agent-memory-at:{agent_id}");
        let last: Option<i64> = self.store.watch_value(ws, &key)?.and_then(|at| at.parse().ok());
        let at = self.ports.now_ms().max(last.map_or(i64::MIN, |last| last + 1));
        self.store.set_watch_value(ws, &key, &at.to_string())?;
        Ok(at)
    }

    fn start_account(&self, ws: &str, agent_id: &str) -> MissionsResult<Value> {
        Ok(self.store.watch_value(ws, &format!("agent-start:{agent_id}"))?.and_then(|v| serde_json::from_str(&v).ok()).unwrap_or(Value::Null))
    }

    fn told(&self, ws: &str, agent_id: &str) -> MissionsResult<Option<Value>> {
        Ok(self.store.watch_value(ws, &format!("agent-told:{agent_id}"))?.and_then(|v| serde_json::from_str(&v).ok()))
    }

    /// What the agent has now: what it was told since its start, else its start.
    fn heard(&self, ws: &str, agent_id: &str) -> MissionsResult<Value> {
        match self.told(ws, agent_id)? {
            Some(sent) => Ok(sent),
            None => self.start_account(ws, agent_id),
        }
    }

    /// The agent's turn took what was sent under `intent`. One confirmed after
    /// a newer one changes nothing: the agent has the newer one.
    pub(crate) fn memory_received(&self, ws: &str, agent_id: &str, intent: &str) -> MissionsResult<()> {
        let Some(account) = self.store.watch_value(ws, &format!("agent-memory-sent:{intent}"))? else { return Ok(()) };
        let sent_at = serde_json::from_str::<Value>(&account).ok().and_then(|sent| sent["atMs"].as_i64());
        if self.told(ws, agent_id)?.is_some_and(|told| told["atMs"].as_i64() >= sent_at) {
            return Ok(());
        }
        self.store.set_watch_value(ws, &format!("agent-told:{agent_id}"), &account)
    }

    /// F08: the owner sends the current instructions and rules to the agents
    /// they chose, each on its own. Only a turn that runs now can take them:
    /// nobody is started or queued for it. The same press repeated asks about
    /// the same delivery; after a definite refusal it is sent again.
    pub fn send_memory(&self, ws: &str, agents: &[String]) -> MissionsResult<Value> {
        let _guard = self.serial(ws);
        let project = self.project_of(ws)?;
        if project.lifecycle == Lifecycle::Archived {
            return Err(MissionsError::refused(409, "projects_archived"));
        }
        let (memory, mut parts) = whole_rules(self.compose_memory(&project, None)?)?;
        parts.retain(|p| STANDING.contains(&p.kind));
        let mut sent = vec![];
        for id in agents {
            let agent = self.store.agent(id)?.filter(|a| a.workspace_id == ws).ok_or_else(|| MissionsError::refused(404, "missions_agent_not_found"))?;
            // One agent's error does not hide what the others received.
            let outcome = self.send_memory_to(&project, &agent, &memory, &parts).unwrap_or("unconfirmed");
            sent.push(json!({"agentId": agent.agent_id, "outcome": outcome}));
        }
        Ok(sent.into())
    }

    fn send_memory_to(&self, project: &Project, agent: &Agent, memory: &str, parts: &[MemoryPart]) -> MissionsResult<&'static str> {
        let ws = project.workspace_id.as_str();
        let heard = self.heard(ws, &agent.agent_id)?;
        if current(&heard, parts) {
            return Ok("received");
        }
        let Some(run) = at_work(agent) else { return Ok("not_working") };
        let account = json!({"atMs": self.account_time(ws, &agent.agent_id)?, "parts": parts_json(parts)}).to_string();
        let versions: Vec<&str> = parts.iter().map(|p| p.version.as_str()).collect();
        let (mut attempt, mut intent) = (0, String::new());
        while attempt == 0 || self.steer_refused(ws, &agent.agent_id, &intent)? {
            attempt += 1;
            intent = hex(&format!("missions-memory\0{ws}\0{}\0{run}\0{heard}\0{versions:?}\0{attempt}", agent.agent_id), 64);
        }
        self.store.keep_agent_value(ws, &format!("agent-memory-sent:{intent}"), &account)?;
        Ok(match self.memory_delivery(project, agent, run, &replaced(memory, parts), &intent)? {
            Delivery::Steered => "received",
            Delivery::Unconfirmed => "unconfirmed",
            _ => "refused",
        })
    }

    /// "What the next agent receives": the same composition, sent to nobody,
    /// who works now with an earlier version (`known` false: nobody knows with
    /// which), and the documents only the Coordinator reads.
    pub fn next_start_view(&self, ws: &str) -> MissionsResult<Value> {
        let project = self.project_of(ws)?;
        let (memory, parts) = self.compose_start_memory(&project, None)?;
        let mut earlier = vec![];
        for agent in self.store.agents(ws)? {
            if !matches!(agent.state, AgentState::Starting | AgentState::Working | AgentState::Waiting) {
                continue;
            }
            let older = older(&self.heard(ws, &agent.agent_id)?, &parts);
            if older.as_ref().is_none_or(|older| !older.is_empty()) {
                earlier.push(json!({"known": older.is_some(), "agentId": agent.agent_id, "conversationId": agent.conversation_id, "title": agent.title, "working": at_work(&agent).is_some()}));
            }
        }
        let mut documents = self.ports.memory_files(&project);
        documents.retain(|name| !matches!(name.as_str(), "rules.md" | "agents-log.md" | crate::memory::INDEX));
        Ok(json!({"text": memory.trim(), "bytes": memory.trim().len(), "parts": parts_json(&parts), "earlier": earlier, "documents": documents}))
    }

    /// Whose choice the model of the agent's run was, kept with the run: the
    /// settings may say something else tomorrow. The model and the effort
    /// themselves are in the run's own launch.
    pub(crate) fn note_model_source(&self, agent: &Agent, run_id: &str) -> MissionsResult<()> {
        if self.store.turn_of_run(run_id)?.is_none_or(|turn| turn.facts.get(SOURCE_FACT).is_some()) {
            return Ok(());
        }
        let settings = self.project_of(&agent.workspace_id)?.settings;
        let source = if settings.agent_targets.contains_key(&agent.agent_id) { "agent" }
            else if settings.agent_default_target.is_some() { "project" }
            else { "coordinator" };
        self.store.add_turn_fact(run_id, SOURCE_FACT, json!(source))
    }

    /// P23: the model and effort asked for at the start of each agent's last
    /// run, in place of those the settings would give it today. One that has
    /// not been launched yet will start with today's.
    pub fn mark_launched(&self, agents: &[Agent], view: &mut Value) {
        let mut journals = 0;
        for task in view["tasks"].as_array_mut().into_iter().flatten() {
            let Some(run) = agents.iter().find(|a| task["assignmentId"] == a.agent_id.as_str()).and_then(|a| a.run_id.as_deref()) else { continue };
            let Ok(Some(turn)) = self.store.turn_of_run(run) else { continue };
            let launched = match turn.facts[LAUNCHED_FACT][0].clone() {
                Value::Null if journals == JOURNALS_A_LOOK => continue,
                Value::Null => {
                    journals += 1;
                    let Some(events) = self.ports.run_events(run) else { continue };
                    let launched = match launched_with(&events) {
                        Some(input) => json!({"model": input["selectedModelId"], "effort": input["reasoningEffort"]}),
                        // It ended before its launch: kept as well, or it would take the others' place at every look.
                        None if turn.ended_at_ms.is_some() => json!({}),
                        None => continue,
                    };
                    // Kept with the run, so the next look does not read the whole journal again.
                    let _ = self.store.add_turn_fact(run, LAUNCHED_FACT, launched.clone());
                    launched
                }
                kept => kept,
            };
            if launched["model"].is_string() {
                task["modelId"] = launched["model"].clone();
                task["effort"] = launched["effort"].clone();
            }
        }
    }

    /// "What it received at the start", of one agent. `older` null: it is not
    /// known whether the owner changed something since. A run from before the
    /// app kept whose choice its model was has no `source`.
    pub fn agent_start_view(&self, ws: &str, agent_id: &str) -> MissionsResult<Value> {
        let project = self.project_of(ws)?;
        let agent = self.store.agent(agent_id)?.filter(|a| a.workspace_id == ws)
            .ok_or_else(|| MissionsError::refused(404, "missions_agent_not_found"))?;
        let account = self.start_account(ws, agent_id)?;
        // What it received is shown even while the memory of now cannot be read.
        let now = self.compose_start_memory(&project, Some(agent_id)).ok();
        let heard = self.heard(ws, agent_id)?;
        let run = agent.run_id.as_deref();
        let source = run.map(|run| self.store.turn_of_run(run)).transpose()?.flatten().map(|turn| turn.facts[SOURCE_FACT][0].clone());
        let events = run.and_then(|run| self.ports.run_events(run)).unwrap_or_default();
        let launched = launched_with(&events);
        let verifier = crate::cross::verifier_of(&project, agent_id);
        Ok(json!({
            // Its task stands after the memory, as it was sent; the app's own directions to the tool are not shown.
            "text": self.store.watch_value(ws, &format!("agent-memory:{agent_id}"))?.map(|t| format!("{}\n\n{}{}", t.trim(), text::TASK_HEAD, agent.instructions.trim()).trim_start().to_owned()),
            "atMs": account["atMs"], "bytes": account["bytes"], "parts": account["parts"],
            "older": now.and_then(|(_, now)| older(&heard, &now)), "working": at_work(&agent).is_some(),
            "model": {"requested": launched.map(|l| &l["selectedModelId"]), "source": source, "effort": launched.map(|l| &l["reasoningEffort"]), "confirmed": confirmed_model(&events)},
            "folders": launched.map(folders_of), "permission": launched.map(|l| &l["nativePermission"]["value"]),
            "readOnly": verifier.is_some_and(|v| v["readOnly"] == true),
        }))
    }
}
