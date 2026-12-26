//! F10: verified work merges by itself, unless the request says that nothing
//! is merged before the owner agrees. Then its candidate waits, "ready", for
//! the owner's "Merge" on the card. Only the owner's own action releases it:
//! no tool of the Coordinator does. The project's switch "Ask me before
//! merging" says it for all of its work, with no word to the Coordinator.
use crate::engine::Missions;
use crate::error::MissionsResult;
use crate::model::{Agent, Project};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::Path;

/// The one value of the tools' `merge` argument.
pub(crate) const ASK_OWNER: &str = "ask_owner";
/// `<prefix><agent>` = the request that said so; `merged:<request>` once the owner agreed and its work was merged.
const HELD: &str = "merge-asks:";
const MERGED: &str = "merged:";
/// `<prefix><request>`: its later agents wait too.
const HELD_REQUEST: &str = "merge-asks-request:";
/// `<prefix><agent>` = the content the owner agreed to merge (`content_of`).
const APPROVED: &str = "merge-approved:";
/// The owner agreed to what their own choice makes now: bound to it when it is made.
const OPEN: &str = "being-made";

/// The owner's standing rules that say so, `[[where, words], ...]`: each holds
/// every agent's work while the owner still has those words there.
const RULES: &str = "merge-asks-rules";

/// Where a standing rule of the owner is written.
#[derive(Clone, Copy, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RuleIn { Rules, Instructions }

/// Whether these arguments of a tool say so.
pub(crate) fn asks_owner(arguments: &Map<String, Value>) -> Result<bool, String> {
    match arguments.get("merge") {
        None | Some(Value::Null) => Ok(false),
        Some(Value::String(who)) if who == ASK_OWNER => Ok(true),
        Some(_) => Err(format!("merge is \"{ASK_OWNER}\" or left out (verified work merges by itself).")),
    }
}

/// Holds the work of `agent` when the call that brings its check says so; the refusal, if any.
pub(crate) fn hold_when_asked(missions: &Missions, workspace_id: &str, agent: &str, arguments: &Map<String, Value>) -> Option<Value> {
    match asks_owner(arguments) {
        Ok(false) => None,
        Ok(true) => missions.resolve(workspace_id, agent).and_then(|agent| missions.hold_merge(&agent)).err()
            .map(|error| json!({"ok": false, "error": error.message, "code": error.code})),
        Err(message) => Some(json!({"ok": false, "error": message})),
    }
}

/// What `candidate` puts in the project's branch: each file it changes, as it
/// will be. The owner's own commits elsewhere leave it as it was; one more
/// line of the agent, or a file made of both, does not.
pub(super) fn content_of(candidate: &Value) -> String {
    let (folder, target, commit) = (candidate["folder"].as_str().unwrap_or_default(), candidate["target"].as_str(), candidate["commit"].as_str().unwrap_or_default());
    let raw = target.filter(|_| !folder.is_empty() && !commit.is_empty())
        .and_then(|target| super::read(Path::new(folder), &["diff", "--raw", "--no-abbrev", "--no-renames", "-z", target, commit]).ok());
    let Some(raw) = raw else { return format!("commit:{commit}") };
    // ":<old mode> <new mode> <old blob> <new blob> <status>", then the path.
    let mut parts = raw.split('\0').filter(|p| !p.is_empty());
    let mut lines = vec![];
    while let (Some(head), Some(path)) = (parts.next(), parts.next()) {
        let head: Vec<&str> = head.split(' ').collect();
        lines.push(format!("{} {} {path}", head.get(1).unwrap_or(&""), head.get(3).unwrap_or(&"")));
    }
    lines.sort();
    format!("{:x}", Sha256::digest(lines.join("\0").as_bytes()))
}

impl Missions {
    /// Agents just started, each with what its call said. When the call said it
    /// of all of them, the request itself did: its later agents wait too.
    pub(crate) fn hold_started(&self, workspace_id: &str, agents: &[(&Agent, bool)]) -> MissionsResult<()> {
        let requests = self.store.requests_by_agent(workspace_id)?;
        let whole = !agents.is_empty() && agents.iter().all(|(_, asks)| *asks);
        for (agent, asks) in agents {
            let request = requests.get(&agent.agent_id).map(String::as_str).unwrap_or_default();
            let key = format!("{HELD_REQUEST}{request}");
            if whole && !request.is_empty() {
                self.store.set_watch_value(workspace_id, &key, "1")?;
            }
            if *asks || (!request.is_empty() && self.store.watch_value(workspace_id, &key)?.is_some()) {
                self.store.set_watch_value(workspace_id, &format!("{HELD}{}", agent.agent_id), request)?;
            }
        }
        Ok(())
    }

    /// The same for an agent already at work, said with its check.
    pub(crate) fn hold_merge(&self, agent: &Agent) -> MissionsResult<()> {
        let request = self.store.requests_by_agent(&agent.workspace_id)?.remove(&agent.agent_id).unwrap_or_default();
        self.store.set_watch_value(&agent.workspace_id, &format!("{HELD}{}", agent.agent_id), &request)
    }

    /// The owner's actions on the merge cards (U1a.2 b, c, d, j).
    /// `shown`: the version the card had (`shown_version`); another one now is
    /// not what the owner answered about (N02).
    pub fn merge_owner(&self, workspace_id: &str, agent: &Agent, action: &str, shown: Option<&str>) -> MissionsResult<Agent> {
        let agrees = matches!(action, "merge_deliver" | "merge_with" | "merge_without" | "merge_again");
        if let (true, Some(shown)) = (agrees, shown) {
            let project = self.project_of(workspace_id)?;
            if project.settings.agent_merges.get(&agent.agent_id).and_then(super::shown_version) != Some(shown) {
                return Err(crate::MissionsError::conflict("projects_merge_changed",
                    "This work changed since the card was shown, so nothing was merged. Read the new one first."));
            }
            // Changed after the app last read it: the card is made again, and the click is refused, never told as done.
            let merge = project.settings.agent_merges.get(&agent.agent_id).cloned().unwrap_or_default();
            if merge["state"] == "held" && matches!(action, "merge_with" | "merge_without") && !merge["team"].is_array() && !self.still_shown(agent, &merge) {
                self.show_again(&project, agent, merge)?;
            }
        }
        let done = self.merge_owner_choice(workspace_id, agent, action);
        // A refused "Merge", or one that led to another question, is no
        // agreement to a version made later.
        if agrees {
            self.end_open_agreement(agent, done.is_err())?;
        }
        done
    }

    /// A rule of the owner's for every agent, now and later.
    pub(crate) fn hold_by_rule(&self, workspace_id: &str, place: RuleIn, words: &str) -> MissionsResult<()> {
        let mut rules = self.merge_rules(workspace_id)?;
        let rule = (place, crate::remember::comparable(words));
        if !rules.contains(&rule) {
            rules.push(rule);
            self.store.set_watch_value(workspace_id, RULES, &json!(rules).to_string())?;
        }
        Ok(())
    }

    fn merge_rules(&self, workspace_id: &str) -> MissionsResult<Vec<(RuleIn, String)>> {
        match self.store.watch_value(workspace_id, RULES)? {
            Some(kept) => serde_json::from_str(&kept).map_err(|e| crate::MissionsError::conflict("projects_merge_rule_unreadable", e.to_string())),
            None => Ok(vec![]),
        }
    }

    /// Whether the project's switch is on, or a rule still stands: the owner
    /// did not remove or replace it. What cannot be read now removes nothing.
    pub(crate) fn rule_holds(&self, workspace_id: &str) -> MissionsResult<bool> {
        let project = self.project_of(workspace_id)?;
        if project.settings.ask_before_merge {
            return Ok(true);
        }
        let rules = self.merge_rules(workspace_id)?;
        if rules.is_empty() {
            return Ok(false);
        }
        Ok(rules.iter().any(|(place, words)| match place {
            RuleIn::Rules => self.ports.memory_text(&project, "rules.md").ok().flatten().is_none_or(|text| crate::remember::comparable(&text).contains(words.as_str())),
            RuleIn::Instructions => self.ports.owner_instructions(&project).ok().flatten().is_none_or(|text| crate::remember::comparable(&text).contains(words.as_str())),
        }))
    }

    /// `to` took over the work of `from`: what the owner asked of it still stands.
    pub(crate) fn hold_taken_over(&self, workspace_id: &str, from: &str, to: &str) -> MissionsResult<()> {
        match self.store.watch_value(workspace_id, &format!("{HELD}{from}"))? {
            Some(held) => self.store.set_watch_value(workspace_id, &format!("{HELD}{to}"), &held),
            None => Ok(()),
        }
    }

    /// The owner said "Merge" of `candidate`, or chose on a list from which
    /// the version to merge is made in this very call (`None`).
    pub(super) fn owner_agrees_to_merge(&self, agent: &Agent, candidate: Option<&Value>) -> MissionsResult<()> {
        let content = candidate.map_or_else(|| OPEN.to_owned(), content_of);
        self.store.set_watch_value(&agent.workspace_id, &format!("{APPROVED}{}", agent.agent_id), &content)
    }

    /// The owner's call ended: an agreement no version took stands for nothing.
    pub(super) fn end_open_agreement(&self, agent: &Agent, refused: bool) -> MissionsResult<()> {
        let open = self.store.watch_value(&agent.workspace_id, &format!("{APPROVED}{}", agent.agent_id))?.as_deref() == Some(OPEN);
        if refused || open { self.forget_merge_agreement(agent) } else { Ok(()) }
    }

    pub(super) fn forget_merge_agreement(&self, agent: &Agent) -> MissionsResult<()> {
        let key = format!("{APPROVED}{}", agent.agent_id);
        if self.store.watch_value(&agent.workspace_id, &key)?.is_some_and(|v| !v.is_empty()) {
            self.store.set_watch_value(&agent.workspace_id, &key, "")?;
        }
        Ok(())
    }

    /// Whether the owner agreed to a version that waits, or waited, for them.
    pub(super) fn owner_agreed(&self, agent: &Agent) -> MissionsResult<bool> {
        Ok(self.store.watch_value(&agent.workspace_id, &format!("{APPROVED}{}", agent.agent_id))?.is_some_and(|agreed| !agreed.is_empty()))
    }

    /// Whether `candidate` may not be merged before the owner agrees to it.
    fn merge_needs_owner(&self, agent: &Agent, candidate: &Value) -> MissionsResult<bool> {
        let ws = &agent.workspace_id;
        let now = self.store.requests_by_agent(ws)?.remove(&agent.agent_id);
        // What it said was done with that request's work: another request merges by itself again.
        let held = self.store.watch_value(ws, &format!("{HELD}{}", agent.agent_id))?
            .is_some_and(|held| held.strip_prefix(MERGED).is_none_or(|request| now.as_deref().is_none_or(|now| now == request)));
        // An agent used again for a request that waits as a whole waits too.
        let whole = match &now {
            Some(now) => self.store.watch_value(ws, &format!("{HELD_REQUEST}{now}"))?.is_some(),
            None => false,
        };
        if !held && !whole && !self.rule_holds(ws)? {
            return Ok(false);
        }
        match self.store.watch_value(ws, &format!("{APPROVED}{}", agent.agent_id))?.as_deref() {
            Some(OPEN) => self.owner_agrees_to_merge(agent, Some(candidate)).map(|()| false),
            Some(agreed) => Ok(agreed != content_of(candidate)),
            None => Ok(true),
        }
    }

    /// A checked candidate that waits for the owner, stored and told once; `None` when it may be merged now.
    pub(super) fn wait_for_owner(&self, project: &Project, agent: &Agent, previous: Option<&Value>, candidate: &Value, branch: &str) -> MissionsResult<Option<Value>> {
        if !self.merge_needs_owner(agent, candidate)? {
            return Ok(None);
        }
        let mut state = previous.filter(|p| p.is_object()).cloned().unwrap_or_else(|| json!({}));
        if state["state"] == "ready" && state["asksOwner"] == true && state["candidate"] == *candidate {
            return Ok(Some(state));
        }
        if let Some(fields) = state.as_object_mut() {
            for old in ["reason", "remade", "stuckCard", "stage"] {
                fields.remove(old);
            }
        }
        state["state"] = json!("ready");
        state["asksOwner"] = json!(true);
        state["branch"] = json!(branch);
        state["target"] = candidate["baseBranch"].as_str().map_or_else(|| state["target"].clone(), |t| json!(t));
        state["candidate"] = candidate.clone();
        state["atMs"] = json!(self.ports.now_ms());
        self.store_merge(project, agent, None, state, true).map(Some)
    }

    /// The owner's agreement was used.
    pub(super) fn held_merge_done(&self, agent: &Agent) -> MissionsResult<()> {
        let key = format!("{HELD}{}", agent.agent_id);
        match self.store.watch_value(&agent.workspace_id, &key)? {
            Some(request) if !request.starts_with(MERGED) => self.store.set_watch_value(&agent.workspace_id, &key, &format!("{MERGED}{request}")),
            _ => Ok(()),
        }
    }
}
