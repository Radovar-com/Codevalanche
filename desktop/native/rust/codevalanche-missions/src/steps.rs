//! The steps the coordinator gives an agent (SPEC-SINCRONIZARE S2 "Steps
//! from the coordinator as a checklist that ticks itself"): a short list set
//! when the agent starts (`missions_start_agents` with `steps`), ticked by the
//! agent itself with `codevalanche_step_done` as it finishes each one. Kept in
//! the project's settings beside the coordinator's checks; older builds ignore it.

use serde_json::{json, Map, Value};

use crate::engine::Missions;
use crate::error::{MissionsError, MissionsResult};

/// The agent-side tool: tick (or untick) one of the coordinator's steps.
pub const STEP_TOOL: &str = "codevalanche_step_done";
pub const STEPS_MAX: usize = 12;
pub const STEP_MAX_CHARS: usize = 160;

fn invalid(message: impl Into<String>) -> MissionsError {
    MissionsError::invalid("missions_tool_invalid", message)
}

/// `steps` of one agent in `missions_start_agents`: none, or 1..=12 short texts.
pub fn parse_steps(value: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(value) = value.filter(|v| !v.is_null()) else { return Ok(vec![]) };
    let Some(items) = value.as_array() else { return Err("steps must be a list of short texts.".into()) };
    if items.len() > STEPS_MAX {
        return Err(format!("Give at most {STEPS_MAX} steps."));
    }
    items
        .iter()
        .map(|item| match item.as_str().map(str::trim) {
            Some(text) if !text.is_empty() && text.chars().count() <= STEP_MAX_CHARS => Ok(text.to_owned()),
            _ => Err(format!("Each step is a text of 1 to {STEP_MAX_CHARS} characters.")),
        })
        .collect()
}

/// The steps as the agent's task shows them, with how to tick them.
pub fn steps_for_task(steps: &[String]) -> String {
    steps_for_task_from(steps, 1)
}

/// The same, numbered from `first`: steps added after the ones the agent already has.
pub fn steps_for_task_from(steps: &[String], first: usize) -> String {
    let mut out = String::from("Steps (tick each one with codevalanche_step_done when it is done):");
    for (index, step) in steps.iter().enumerate() {
        out.push_str(&format!("\n{}. {step}", index + first));
    }
    out
}

impl Missions {
    /// Records the coordinator's steps for a new agent (nothing done yet).
    pub fn set_agent_steps(&self, workspace_id: &str, agent_id: &str, steps: &[String]) -> MissionsResult<()> {
        if steps.is_empty() {
            return Ok(());
        }
        let list = Value::Array(steps.iter().map(|text| json!({"text": text, "done": false})).collect());
        let id = agent_id.to_owned();
        let project = self.store.update_project(workspace_id, move |p| {
            p.settings.agent_steps.insert(id, list);
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(())
    }

    /// Plan in chat 5.5 (Maintainer, 7 Dec 2026): a correction of the coordinator
    /// brings a new list for an agent at work. The new list replaces the old
    /// one; a step the old list already had (the same words) keeps its tick,
    /// and a step it did not have is marked `"new": true`, which the agent's
    /// window shows as "new" until the next list.
    pub fn replace_agent_steps(&self, workspace_id: &str, agent_id: &str, steps: &[String]) -> MissionsResult<()> {
        if steps.is_empty() {
            return Ok(());
        }
        let id = agent_id.to_owned();
        let steps = steps.to_vec();
        let project = self.store.update_project(workspace_id, move |p| {
            let old: Vec<(String, bool)> = p.settings.agent_steps.get(&id).and_then(Value::as_array).map(|list| {
                list.iter().filter_map(|entry| Some((entry.get("text")?.as_str()?.to_owned(), entry.get("done").and_then(Value::as_bool).unwrap_or(false)))).collect()
            }).unwrap_or_default();
            let had_list = !old.is_empty();
            let list = steps.iter().map(|text| match old.iter().find(|(before, _)| before == text) {
                Some((_, done)) => json!({"text": text, "done": done}),
                None if had_list => json!({"text": text, "done": false, "new": true}),
                None => json!({"text": text, "done": false}),
            }).collect();
            p.settings.agent_steps.insert(id, Value::Array(list));
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(())
    }

    /// The steps of one more part of work, after the `before` the agent had when they were
    /// numbered for it. What it has stays as it is; steps already added are not added again.
    pub(crate) fn add_agent_steps(&self, workspace_id: &str, agent_id: &str, before: usize, steps: &[String]) -> MissionsResult<()> {
        if steps.is_empty() {
            return Ok(());
        }
        let (id, steps) = (agent_id.to_owned(), steps.to_vec());
        let project = self.store.update_project(workspace_id, move |p| {
            if let Value::Array(list) = p.settings.agent_steps.entry(id).or_insert_with(|| json!([])) {
                if list.len() == before {
                    list.extend(steps.iter().map(|text| if before > 0 { json!({"text": text, "done": false, "new": true}) } else { json!({"text": text, "done": false}) }));
                }
            }
            Ok(())
        })?;
        self.ports.changed(&project);
        Ok(())
    }

    /// The agent in conversation `conversation_id` ticks step `step` (from 1).
    pub fn agent_step_done(&self, workspace_id: &str, conversation_id: &str, step: u64, done: bool) -> MissionsResult<Value> {
        let agent = self
            .store
            .agent_by_conversation(workspace_id, conversation_id)?
            .ok_or_else(|| invalid("This conversation is not an agent of a project, so it has no steps to tick."))?;
        let project = self.project_of(workspace_id)?;
        let Some(list) = project.settings.agent_steps.get(&agent.agent_id).and_then(Value::as_array) else {
            return Err(invalid("The coordinator gave you no steps; just do the task."));
        };
        let total = list.len() as u64;
        if step == 0 || step > total {
            return Err(invalid(format!("step is a number from 1 to {total}.")));
        }
        let (id, index) = (agent.agent_id.clone(), (step - 1) as usize);
        let project = self.store.update_project(workspace_id, move |p| {
            if let Some(Value::Array(steps)) = p.settings.agent_steps.get_mut(&id) {
                if let Some(Value::Object(entry)) = steps.get_mut(index) {
                    entry.insert("done".into(), Value::Bool(done));
                }
            }
            Ok(())
        })?;
        self.ports.changed(&project);
        let steps = project.settings.agent_steps.get(&agent.agent_id).cloned().unwrap_or(Value::Null);
        Ok(steps)
    }
}

/// One call of the agent-side tool: `{ok:true, steps}` or `{ok:false, error}`.
pub fn agent_call(missions: &Missions, workspace_id: &str, conversation_id: &str, arguments: &Map<String, Value>) -> Value {
    let Some(step) = arguments.get("step").and_then(Value::as_u64) else {
        return json!({"ok": false, "error": "Give step: the number of the step you finished (from 1)."});
    };
    let done = match arguments.get("done") {
        None | Some(Value::Null) => true,
        Some(Value::Bool(done)) => *done,
        Some(_) => return json!({"ok": false, "error": "done must be true or false."}),
    };
    match missions.agent_step_done(workspace_id, conversation_id, step, done) {
        Ok(steps) => json!({"ok": true, "steps": steps}),
        Err(error) => json!({"ok": false, "error": error.message}),
    }
}
