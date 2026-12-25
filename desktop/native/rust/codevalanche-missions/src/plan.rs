//! F02: the plan the owner asked to see before anything starts
//! (`missions_start_agents` with `proposal: true`).
//!
//! The call is read and resolved exactly as a start would be, then kept
//! instead of started: who does each part, the expected result, what waits
//! for what, and how it is checked. The owner changes the model, the effort,
//! the order or who does a part, leaves a part out, starts it or drops it.
//!
//! One plan per project waits at a time: a newer one takes its place. A start
//! first freezes what it will do, so a second press, a second window or a
//! restart in the middle finishes the same start and never makes another one.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::dependencies::AfterRef;
use crate::engine::{hex, Missions, MESSAGE_MAX};
use crate::model::{Agent, AgentState, EventKind, COORDINATOR};
use crate::steps::STEPS_MAX;
use crate::tools::start;
use crate::{MissionsError, MissionsResult};

/// The expected result and the way it is checked: one short line each.
pub const LINE_MAX_CHARS: usize = 300;
const KEY: &str = "start-plan";
/// The inbox kind of what the owner did with a plan: `plan:<id>`.
pub const KIND_PREFIX: &str = "plan:";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PlanStage {
    Open,
    /// The owner started it and what starts is frozen; not all of it is out yet.
    Starting,
    Started,
    Cancelled,
}

/// What a part waits for: another part of the plan, or an agent that exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum After {
    Part(usize),
    Agent(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Part {
    /// The member as the Coordinator gave it, without `after`.
    item: Value,
    after: Vec<After>,
    /// Its model's name as the app shows it, when the Coordinator chose one.
    #[serde(default)]
    model_name: Option<String>,
}

/// A part given to an agent that exists: a message, sent once.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Handed {
    agent: String,
    message: String,
    sent: bool,
    /// The part's title.
    #[serde(default)]
    title: String,
    /// Kept for the agent once the message is out, after the `steps_before` it had.
    #[serde(default)]
    steps: Vec<String>,
    #[serde(default)]
    steps_before: usize,
    #[serde(default)]
    files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Frozen {
    items: Vec<Value>,
    handed: Vec<Handed>,
    /// What the owner chose, for a screen that opens before all of it is out.
    #[serde(default)]
    choices: Vec<PartChosen>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    id: String,
    run_id: Option<String>,
    at_ms: i64,
    state: PlanStage,
    parts: Vec<Part>,
    /// The owner's words as they were when the plan was made (`attach_owner_message`).
    owner: Option<String>,
    frozen: Option<Frozen>,
}

/// The owner's choice for one part; the parts left out of the list do not start.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PartChosen {
    pub part: usize,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// An agent of this project that does it, instead of a new one.
    #[serde(default)]
    pub agent: Option<String>,
    #[serde(default)]
    pub after: Vec<After>,
}

fn read(c: &rusqlite::Connection, workspace: &str) -> MissionsResult<Option<Plan>> {
    use rusqlite::OptionalExtension;
    let raw: Option<String> = c
        .query_row("SELECT value FROM missions_watch_state WHERE workspace_id = ?1 AND key = ?2", [workspace, KEY], |r| r.get(0))
        .optional()?;
    // A plan another version wrote and this one cannot read is not offered.
    Ok(raw.and_then(|raw| serde_json::from_str(&raw).ok()))
}

fn write(c: &rusqlite::Connection, workspace: &str, plan: &Plan, now: i64) -> MissionsResult<()> {
    let value = serde_json::to_string(plan).map_err(crate::routines::json_error)?;
    c.execute(
        "INSERT OR REPLACE INTO missions_watch_state (workspace_id, key, value, updated_at_ms) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![workspace, KEY, value, now],
    )?;
    crate::store::mark_view_changed(c, workspace, now)
}

fn changed() -> MissionsError {
    MissionsError::refused(409, "missions_plan_changed")
}

fn text<'a>(item: &'a Value, key: &str) -> Option<&'a str> {
    item[key].as_str().map(str::trim).filter(|t| !t.is_empty())
}

/// The Coordinator's call, kept for the owner instead of started.
pub(crate) fn propose(missions: &Missions, workspace: &str, run: Option<&str>, items: &[Value], owner: Option<&str>) -> Value {
    let refuse = |error: String| json!({"ok": false, "error": error});
    let checked = match start::check(missions, workspace, items, owner) {
        Ok(checked) => checked,
        Err(answer) => return answer,
    };
    // A plan the owner cannot start is not shown: the Coordinator mends it first.
    let refused = start::refusals(&checked);
    if !refused.is_empty() {
        return refuse(crate::text::agents_not_started(0, &refused));
    }
    if let Some(item) = items.iter().find(|item| text(item, "result").is_none() || text(item, "check").is_none()) {
        return refuse(format!("\"{}\" needs result and check, one short sentence each: the owner decides on them.", text(item, "title").unwrap_or_default()));
    }
    let models = missions.models(workspace).unwrap_or_default();
    let parts: Vec<Part> = items
        .iter()
        .zip(&checked.after)
        .map(|(item, after)| {
            let mut item = item.clone();
            if let Some(fields) = item.as_object_mut() {
                fields.remove("after");
            }
            let after = after.iter().map(|a| match a { AfterRef::InCall(i) => After::Part(*i), AfterRef::Existing(id) => After::Agent(id.clone()) }).collect();
            let model_name = text(&item, "model").and_then(|wanted| models.iter().find(|m| m["model"] == wanted || m["name"] == wanted))
                .and_then(|m| m["name"].as_str()).map(str::to_owned);
            Part { item, after, model_name }
        })
        .collect();
    let identity = serde_json::to_string(&(workspace, run, &parts)).unwrap_or_default();
    let plan = Plan {
        id: hex(&identity, 32), run_id: run.map(str::to_owned), at_ms: missions.ports.now_ms(), state: PlanStage::Open,
        parts, owner: owner.map(str::to_owned), frozen: None,
    };
    let (ws, id) = (workspace.to_owned(), plan.id.clone());
    let kept = missions.store.transaction(move |c, now| match read(c, &ws)? {
        // The same call again is the same plan, also after the owner answered it.
        Some(there) if there.id == plan.id => Ok(there.state),
        Some(there) if there.state == PlanStage::Starting => Err(MissionsError::conflict(
            "missions_plan_starting", "The owner has just started the plan before this one and it is still going out. Give this one again in your next turn.")),
        _ => write(c, &ws, &plan, now).map(|()| PlanStage::Open),
    });
    match kept {
        Ok(state) => {
            missions.tell_plan_changed(workspace);
            json!({"ok": true, "planId": id, "state": state, "started": 0,
                "note": "The owner sees this plan and can change it. Nothing started. End your turn: what they start or drop is told to you."})
        }
        Err(error) => json!({"ok": false, "code": error.code, "error": error.message}),
    }
}

impl Missions {
    fn tell_plan_changed(&self, workspace: &str) {
        if let Ok(project) = self.project_of(workspace) {
            self.ports.changed(&project);
        }
        self.ports.owner_cards_changed(workspace);
    }

    fn plan(&self, workspace: &str) -> MissionsResult<Option<Plan>> {
        let ws = workspace.to_owned();
        self.store.transaction(move |c, _| read(c, &ws))
    }

    /// The agents a part can be given to instead of a new one: idle ones and
    /// working ones (it reaches them with their next turn), never a verifier.
    fn can_take_a_part(&self, workspace: &str, agent: &Agent) -> bool {
        matches!(agent.state, AgentState::Idle | AgentState::Working | AgentState::Waiting)
            && !self.is_verifier(workspace, &agent.agent_id).unwrap_or(true)
    }

    /// The plan that waits for the owner, for the Overview; `null` when none does.
    pub fn plan_view(&self, workspace: &str) -> MissionsResult<Value> {
        let Some(plan) = self.plan(workspace)?.filter(|p| matches!(p.state, PlanStage::Open | PlanStage::Starting)) else { return Ok(Value::Null) };
        let agents = self.store.agents(workspace)?;
        let title = |id: &str| agents.iter().find(|a| a.agent_id == id).map(|a| a.title.clone());
        let waits = |after: &[After]| after.iter().map(|a| match a {
            After::Part(index) => json!({"part": index}),
            After::Agent(id) => json!({"agent": id, "title": title(id)}),
        }).collect::<Vec<_>>();
        let parts: Vec<Value> = plan.parts.iter().map(|part| json!({
            "title": text(&part.item, "title"), "instructions": text(&part.item, "instructions"),
            "result": text(&part.item, "result"), "check": text(&part.item, "check"),
            "model": text(&part.item, "model"), "modelName": part.model_name, "effort": text(&part.item, "effort"),
            "steps": part.item["steps"],
            "after": waits(&part.after),
        })).collect();
        let chosen = plan.frozen.as_ref().map(|f| &f.choices).filter(|c| !c.is_empty()).map(|choices| choices.iter().map(|c| json!({
            "part": c.part, "model": c.model, "effort": c.effort, "agent": c.agent, "agentTitle": c.agent.as_deref().and_then(title), "after": waits(&c.after),
        })).collect::<Vec<_>>());
        Ok(json!({"planId": plan.id, "state": plan.state, "atMs": plan.at_ms, "parts": parts, "chosen": chosen}))
    }

    /// What the owner can choose from while changing a plan. Read when the
    /// plan is opened for changes, not with every Overview.
    pub fn plan_options(&self, workspace: &str) -> MissionsResult<Value> {
        let agents: Vec<Value> = self.store.agents(workspace)?.iter()
            .filter(|a| self.can_take_a_part(workspace, a))
            .map(|a| json!({"agentId": a.agent_id, "title": a.title}))
            .collect();
        let models: Vec<Value> = self.models(workspace)?.iter()
            .map(|m| json!({"model": m["model"], "name": m["name"], "tool": m["tool"], "efforts": m["efforts"]}))
            .collect();
        Ok(json!({"agents": agents, "models": models}))
    }

    /// The owner starts the plan, as changed: `choices` in the order shown.
    /// `Err` with everything still waiting when a choice cannot start (a
    /// model that is gone, a circle, an agent of another project).
    pub fn start_plan(&self, workspace: &str, id: &str, choices: &[PartChosen]) -> MissionsResult<Value> {
        let plan = self.plan(workspace)?.filter(|p| p.id == id).ok_or_else(changed)?;
        let plan = match plan.state {
            PlanStage::Starting => plan,
            PlanStage::Open => {
                let frozen = self.freeze(workspace, &plan, choices)?;
                let (ws, plan_id) = (workspace.to_owned(), id.to_owned());
                self.store.transaction(move |c, now| {
                    let mut there = read(c, &ws)?.filter(|p| p.id == plan_id).ok_or_else(changed)?;
                    match there.state {
                        PlanStage::Open => {
                            there.state = PlanStage::Starting;
                            there.frozen = Some(frozen);
                            write(c, &ws, &there, now)?;
                            Ok(there)
                        }
                        // The other window was first: its choices are the ones that start.
                        PlanStage::Starting => Ok(there),
                        _ => Err(changed()),
                    }
                })?
            }
            _ => return Err(changed()),
        };
        self.send_plan(workspace, plan)
    }

    /// What `choices` start, checked in full before anything is written.
    fn freeze(&self, workspace: &str, plan: &Plan, choices: &[PartChosen]) -> MissionsResult<Frozen> {
        let invalid = |why| MissionsError::refused(400, "missions_plan_invalid").because(why);
        let mut taken = std::collections::HashMap::<usize, Option<String>>::new();
        for choice in choices {
            if choice.part >= plan.parts.len() || taken.contains_key(&choice.part) {
                return Err(invalid("part_missing_or_twice"));
            }
            let agent = match choice.agent.as_deref() {
                None => None,
                Some(id) => {
                    let agent = self.store.agent(id)?.filter(|a| a.workspace_id == workspace && self.can_take_a_part(workspace, a))
                        .ok_or_else(|| MissionsError::refused(409, "missions_plan_agent_gone"))?;
                    if !choice.after.is_empty() {
                        return Err(invalid("existing_agent_cannot_wait"));
                    }
                    Some(agent.agent_id)
                }
            };
            taken.insert(choice.part, agent);
        }
        if choices.is_empty() {
            return Err(invalid("no_part_kept"));
        }
        let title = |part: usize| text(&plan.parts[part].item, "title").unwrap_or_default().to_owned();
        let (mut items, mut handed) = (Vec::new(), Vec::new());
        // Which part each of `items` is, so a refusal names it to the card.
        let mut parts = Vec::new();
        for choice in choices {
            let mut item = plan.parts[choice.part].item.clone();
            for (key, value) in [("model", &choice.model), ("effort", &choice.effort)] {
                match value {
                    Some(value) => item[key] = json!(value),
                    None => { item.as_object_mut().map(|fields| fields.remove(key)); }
                }
            }
            if let Some(Some(agent)) = taken.get(&choice.part) {
                // The same text a new agent would get; its steps go on after the ones the agent has.
                let given = |h: &&Handed| h.agent == *agent;
                let (has, open) = self.steps_of(workspace, agent)?;
                let more: usize = handed.iter().filter(given).map(|h: &Handed| h.steps.len()).sum();
                let composed = start::compose(&item, text(&item, "instructions").unwrap_or_default(), plan.owner.as_deref(), has + more + 1).map_err(|answer| refusal(&answer))?;
                let too_many = (!composed.steps.is_empty() && open + more + composed.steps.len() > STEPS_MAX).then(|| format!(
                    "Its agent still has {} step(s) to do, and with these it would have more than {STEPS_MAX}. Give the part to a new agent.", open + more));
                let too_long = start::text_refusal(&composed.text, MESSAGE_MAX).map(|reason| (reason, "too_long"));
                if let Some((reason, why)) = too_long.or(too_many.map(|reason| (reason, "too_many_steps"))) {
                    return Err(part_refused(choice.part, &title(choice.part), &reason, Some(why)));
                }
                handed.push(Handed {
                    agent: agent.clone(), message: composed.text, sent: false, title: title(choice.part),
                    steps: composed.steps, steps_before: has + more, files: composed.files,
                });
                continue;
            }
            let after = choice.after.iter().map(|after| match after {
                After::Agent(id) => Ok(id.clone()),
                After::Part(part) => match taken.get(part) {
                    Some(Some(agent)) => Ok(agent.clone()),
                    Some(None) => Ok(title(*part)),
                    None => Err(MissionsError::refused(400, "dependency_invalid")),
                },
            }).collect::<MissionsResult<Vec<_>>>()?;
            if !after.is_empty() {
                item["after"] = json!(after);
            }
            items.push(item);
            parts.push(choice.part);
        }
        if !items.is_empty() {
            let checked = start::check(self, workspace, &items, plan.owner.as_deref()).map_err(|answer| refusal(&answer))?;
            if let Some((index, title, reason, why)) = checked.refused.first() {
                return Err(part_refused(parts[*index], title, reason, *why));
            }
        }
        Ok(Frozen { items, handed, choices: choices.to_vec() })
    }

    /// Sends what is frozen. Each step can run again after an interruption:
    /// a message is marked sent in its own transaction, and the agents of a
    /// plan are the same ones however many times it starts.
    fn send_plan(&self, workspace: &str, plan: Plan) -> MissionsResult<Value> {
        // One window sends or drops a plan at a time: what is told as out is out, and the rest never follows.
        let _sending = self.serial(&format!("{KIND_PREFIX}{workspace}"));
        let plan = self.plan(workspace)?.filter(|p| p.id == plan.id).ok_or_else(changed)?;
        match plan.state {
            PlanStage::Starting => {}
            // The other window sent it meanwhile.
            PlanStage::Started => {
                let items = plan.frozen.as_ref().map_or(0, |f| f.items.len());
                let agents: Vec<Value> = self.agents_of_plan(workspace, &plan, items)?.iter().map(crate::tools::agent_json).collect();
                return Ok(json!({"agents": agents, "refused": []}));
            }
            _ => return Err(changed()),
        }
        let frozen = plan.frozen.clone().unwrap_or(Frozen { items: vec![], handed: vec![], choices: vec![] });
        let mut refused: Vec<(String, String)> = Vec::new();
        for (index, handed) in frozen.handed.iter().enumerate().filter(|(_, h)| !h.sent) {
            let (ws, id, agent) = (workspace.to_owned(), plan.id.clone(), handed.agent.clone());
            // The part belongs to the request the plan answers, also for an agent of an earlier one.
            let request = match plan.run_id.as_deref() {
                Some(run) => self.request_of_run(workspace, run)?,
                None => None,
            };
            let mark: crate::store::InTransaction = Box::new(move |c, now| {
                let mut there = read(c, &ws)?.filter(|p| p.id == id).ok_or_else(changed)?;
                if let Some(handed) = there.frozen.as_mut().and_then(|f| f.handed.get_mut(index)) {
                    if handed.sent {
                        return Err(MissionsError::refused(409, "missions_plan_already_sent"));
                    }
                    handed.sent = true;
                }
                if let Some(request) = request {
                    crate::requests::works_for(c, now, &ws, &agent, &request)?;
                }
                write(c, &ws, &there, now)
            });
            let name = || self.name_of_handed(handed);
            let sent = self.message_agent_claiming_with(workspace, &handed.agent, &handed.message, false, None, None, Some(mark), false);
            match sent {
                Ok((_, crate::engine::Delivery::Failed(reason))) => refused.push((name(), reason.to_owned())),
                Ok(_) => {}
                Err(error) if error.code == "missions_plan_already_sent" => {}
                // Not a refusal of this message: the same start goes on from here when tried again.
                Err(error) if error.status >= 500 => return Err(error),
                Err(error) => refused.push((name(), error.message)),
            }
        }
        // Also for a message an earlier try sent: each is added once.
        for handed in self.plan(workspace)?.and_then(|p| p.frozen).iter().flat_map(|f| &f.handed).filter(|h| h.sent) {
            let _ = self.add_agent_steps(workspace, &handed.agent, handed.steps_before, &handed.steps);
            let _ = self.add_files(workspace, &handed.agent, &handed.files);
        }
        let mut agents = Vec::new();
        if !frozen.items.is_empty() {
            let answer = start::start(self, workspace, plan.run_id.as_deref(), &format!("plan:{}", plan.id), &frozen.items, plan.owner.as_deref());
            let there = self.agents_of_plan(workspace, &plan, frozen.items.len())?;
            // One row for each part, in their order. A part an earlier try already made has its
            // agent, whatever this try says of it; an agent that could not begin is still named.
            let mut named: Vec<(String, String)> = answer["results"].as_array().into_iter().flatten().enumerate()
                .filter(|(index, row)| row["status"] == "error" && (row["id"].is_string() || !there.iter().any(|a| a.agent_id == plan_agent_id(workspace, &plan, *index))))
                .map(|(_, row)| (row["title"].as_str().unwrap_or_default().to_owned(), row["error"].as_str().unwrap_or_default().to_owned()))
                .collect();
            if answer["ok"] != true {
                let given = self.plan(workspace)?.and_then(|p| p.frozen).is_some_and(|f| f.handed.iter().any(|h| h.sent));
                // Nothing of it is out: the owner can change the plan again.
                if !given && there.is_empty() {
                    let (ws, id) = (workspace.to_owned(), plan.id.clone());
                    self.store.transaction(move |c, now| match read(c, &ws)? {
                        Some(mut there) if there.id == id && there.state == PlanStage::Starting => {
                            there.state = PlanStage::Open;
                            there.frozen = None;
                            write(c, &ws, &there, now)
                        }
                        _ => Ok(()),
                    })?;
                    self.tell_plan_changed(workspace);
                    return Err(refusal(&answer));
                }
                // A part is out and the rest was refused one by one: the plan ends with what
                // did not start named. So it does when the call itself is refused as a whole. Any
                // other failure is tried again as it was frozen.
                if !answer["results"].as_array().is_some_and(|rows| rows.iter().any(|r| r["status"] == "error")) {
                    let refused_whole = match start::check(self, workspace, &frozen.items, plan.owner.as_deref()) {
                        Err(again) => again["code"] != "missions_store_failed",
                        Ok(_) => false,
                    };
                    if !refused_whole {
                        return Err(refusal(&answer));
                    }
                    let why = answer["error"].as_str().unwrap_or_default();
                    named = self.items_not_out(workspace, &plan, &there).into_iter().map(|title| (title, why.to_owned())).collect();
                }
            } else {
                agents = answer["agents"].as_array().cloned().unwrap_or_default();
            }
            refused.extend(named);
            let missing: Vec<Value> = there.iter().filter(|a| !agents.iter().any(|row| row["id"] == a.agent_id.as_str())).map(crate::tools::agent_json).collect();
            agents.extend(missing);
        }
        let mut words = format!("The owner started the plan you showed them, as they changed it. {} new agent(s) started:", agents.len());
        for row in &agents {
            words.push_str(&format!(" \"{}\" ({}).", row["title"].as_str().unwrap_or_default(), row["id"].as_str().unwrap_or_default()));
        }
        let handed = self.plan(workspace)?.and_then(|p| p.frozen).map(|f| f.handed).unwrap_or_default();
        for handed in handed.iter().filter(|h| h.sent) {
            words.push_str(&format!(" One part went as a message to the agent {}.", handed.agent));
        }
        let left_out = plan.parts.len().saturating_sub(frozen.items.len() + frozen.handed.len());
        if left_out > 0 {
            words.push_str(&format!(" The owner left out {left_out} part(s): do not start them yourself."));
        }
        for (title, reason) in &refused {
            words.push_str(&format!(" \"{title}\" did not start: {reason}"));
        }
        // What did not start needs the Coordinator; the rest waits for its next turn.
        let event = if refused.is_empty() { EventKind::OwnerAction } else { EventKind::OwnerAnswered };
        self.end_plan(workspace, &plan.id, PlanStage::Started, words, event)?;
        Ok(json!({"agents": agents, "refused": refused.iter().map(|(title, error)| json!({"title": title, "error": error})).collect::<Vec<_>>()}))
    }

    /// The new agents an earlier try of this start already made.
    fn agents_of_plan(&self, workspace: &str, plan: &Plan, items: usize) -> MissionsResult<Vec<Agent>> {
        let ids: Vec<String> = (0..items).map(|index| plan_agent_id(workspace, plan, index)).collect();
        Ok(self.store.agents(workspace)?.into_iter().filter(|a| ids.contains(&a.agent_id)).collect())
    }

    /// The titles of the new parts with no agent yet.
    fn items_not_out(&self, workspace: &str, plan: &Plan, there: &[Agent]) -> Vec<String> {
        plan.frozen.iter().flat_map(|f| f.items.iter().enumerate())
            .filter(|(index, _)| !there.iter().any(|a| a.agent_id == plan_agent_id(workspace, plan, *index)))
            .map(|(_, item)| text(item, "title").unwrap_or_default().to_owned()).collect()
    }

    /// How many steps the agent has, and how many of them are not done.
    fn steps_of(&self, workspace: &str, agent: &str) -> MissionsResult<(usize, usize)> {
        let project = self.project_of(workspace)?;
        let steps = project.settings.agent_steps.get(agent).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        Ok((steps.len(), steps.iter().filter(|step| step["done"] != true).count()))
    }

    /// The part's title, or its agent's when an earlier version froze it.
    fn name_of_handed(&self, handed: &Handed) -> String {
        if !handed.title.is_empty() {
            return handed.title.clone();
        }
        self.store.agent(&handed.agent).ok().flatten().map(|a| a.title).unwrap_or_default()
    }

    /// The owner drops the plan: nothing of it starts, or nothing more when a part of it is out already.
    pub fn cancel_plan(&self, workspace: &str, id: &str) -> MissionsResult<()> {
        let _sending = self.serial(&format!("{KIND_PREFIX}{workspace}"));
        let plan = self.plan(workspace)?.filter(|p| p.id == id).ok_or_else(changed)?;
        let (mut out, mut rest) = (Vec::new(), Vec::new());
        if let Some(frozen) = plan.frozen.as_ref().filter(|_| plan.state == PlanStage::Starting) {
            let there = self.agents_of_plan(workspace, &plan, frozen.items.len())?;
            out.extend(there.iter().map(|a| format!("\"{}\" ({})", a.title, a.agent_id)));
            rest = self.items_not_out(workspace, &plan, &there);
            for handed in &frozen.handed {
                let name = self.name_of_handed(handed);
                if handed.sent { out.push(format!("\"{name}\" (a message to the agent {})", handed.agent)) } else { rest.push(name) }
            }
        }
        let words = if out.is_empty() {
            "The owner dropped the plan you showed them: nothing of it starts. Do not start it yourself unless they ask again.".to_owned()
        } else {
            let rest = if rest.is_empty() { "Nothing was left.".to_owned() } else {
                format!("Not started: {}. Do not start that yourself unless they ask again.", rest.iter().map(|t| format!("\"{t}\"")).collect::<Vec<_>>().join(", "))
            };
            format!("The owner dropped the rest of the plan you showed them. Already out, and it goes on: {}. {rest}", out.join(", "))
        };
        self.end_plan(workspace, id, PlanStage::Cancelled, words, EventKind::OwnerAction)
    }

    /// Ends the plan and tells the Coordinator, once, in one transaction.
    fn end_plan(&self, workspace: &str, id: &str, state: PlanStage, words: String, event: EventKind) -> MissionsResult<()> {
        let (ws, id) = (workspace.to_owned(), id.to_owned());
        self.store.transaction(move |c, now| {
            let mut there = read(c, &ws)?.filter(|p| p.id == id).ok_or_else(changed)?;
            match (there.state, state) {
                (from, to) if from == to => return Ok(()),
                (PlanStage::Open | PlanStage::Starting, PlanStage::Cancelled) | (PlanStage::Starting, PlanStage::Started) => {}
                _ => return Err(changed()),
            }
            there.state = state;
            write(c, &ws, &there, now)?;
            crate::store::insert_event_row(c, &ws, COORDINATOR, &format!("{KIND_PREFIX}{id}"), &words, Some(event), now)?;
            Ok(())
        })?;
        self.tell_plan_changed(workspace);
        Ok(())
    }
}

/// A start's own refusal, as the owner's route answers it.
/// One part that cannot start: in words for a reader of the answer, and as its place and a word for the card.
fn part_refused(part: usize, title: &str, reason: &str, why: Option<&'static str>) -> MissionsError {
    MissionsError::conflict("missions_plan_cannot_start", format!("\"{title}\": {reason}")).with_current(json!({"part": part, "why": why}))
}

fn refusal(answer: &Value) -> MissionsError {
    let code = match answer["code"].as_str() {
        Some("dependency_cycle") => "dependency_cycle",
        Some("dependency_invalid") => "dependency_invalid",
        _ => "missions_plan_cannot_start",
    };
    MissionsError::conflict(code, answer["error"].as_str().unwrap_or(code))
}

/// The agent a new part becomes, the same one however many times its plan starts.
fn plan_agent_id(workspace: &str, plan: &Plan, index: usize) -> String {
    let call = crate::tools::made_by(plan.run_id.as_deref(), &format!("{KIND_PREFIX}{}", plan.id));
    crate::models::agent_id_of(workspace, &call, index)
}
