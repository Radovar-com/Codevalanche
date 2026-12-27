//! `parseCodevalancheAgentPlanEnvelope` for the running list, and the plan's
//! progress on a live row (split out of history_running.rs).
use super::{
    bounded, iso, js_trim, projection_text, record, text, AGENT_PLAN_ACTIVITY_TARGET_UTF16,
    AGENT_PLAN_ACTIVITY_TOOL_NAME_UTF16, AGENT_PLAN_MAX_STEPS, AGENT_PLAN_STEP_TITLE_UTF16,
};
use serde_json::{json, Map, Value};

const PLAN_KINDS: [&str; 13] = [
    "read", "edit", "write", "run", "check", "stop", "search", "fetch", "web_search", "tool",
    "thinking", "compact", "guard",
];

pub(super) struct Plan {
    /// id, presented title, state ("pending" | "in_progress" | "done").
    pub(super) steps: Vec<(String, String, &'static str)>,
    pub(super) current: Option<String>,
    pub(super) activity: Value,
    updated_at: String,
    /// Since when `current` is the step the run says it is on.
    pub(super) current_at: Option<String>,
}

impl Plan {
    /// The run repeats its plan; a step that was already the current one keeps the time it was declared.
    pub(super) fn after(mut self, before: Option<&Plan>) -> Plan {
        self.current_at = self.current.is_some().then(|| match before {
            Some(before) if before.current == self.current => before.current_at.clone(),
            _ => None,
        }.unwrap_or_else(|| self.updated_at.clone()));
        self
    }
}

/// `parseCodevalancheAgentPlanEnvelope`, with the presentation's redaction.
pub(super) fn plan_envelope(wire: &Value) -> Option<Plan> {
    let p = record(wire)?;
    if p["format"] != "codevalanche.agent_plan.v1"
        || !matches!(text(&p["source"]), "claude_cli" | "codex_app_server" | "acp_agent")
    {
        return None;
    }
    bounded(&p["planId"], 200)?;
    let raw_steps = p["steps"].as_array()?;
    if raw_steps.len() > AGENT_PLAN_MAX_STEPS {
        return None;
    }
    let mut steps: Vec<(String, String, &'static str)> = vec![];
    for step in raw_steps {
        if !step.is_object() {
            return None;
        }
        let id = js_trim(bounded(&step["id"], 160)?).to_owned();
        let title = js_trim(bounded(&step["title"], AGENT_PLAN_STEP_TITLE_UTF16)?);
        let state = match text(&step["state"]) {
            "pending" => "pending",
            "in_progress" => "in_progress",
            "done" => "done",
            _ => return None,
        };
        if steps.iter().any(|(seen, ..)| seen == &id) {
            return None;
        }
        steps.push((id, projection_text(title), state));
    }
    let current = &p["currentStepId"];
    let current = if current.is_null() {
        None
    } else {
        let id = js_trim(bounded(current, 160)?).to_owned();
        if !steps.iter().any(|(seen, ..)| seen == &id) {
            return None;
        }
        Some(id)
    };
    let raw = &p["activity"];
    let activity = if raw.is_null() {
        Value::Null
    } else {
        let a = raw.as_object()?;
        let kind = a.get("kind").and_then(Value::as_str)?;
        if !PLAN_KINDS.contains(&kind) {
            return None;
        }
        let mut out = Map::new();
        out.insert("kind".into(), json!(kind));
        for (key, max) in [
            ("target", AGENT_PLAN_ACTIVITY_TARGET_UTF16),
            ("toolName", AGENT_PLAN_ACTIVITY_TOOL_NAME_UTF16),
        ] {
            match a.get(key) {
                None => {}
                Some(v) => {
                    let s = bounded(v, max)?;
                    out.insert(key.into(), json!(projection_text(js_trim(s))));
                }
            }
        }
        Value::Object(out)
    };
    if !iso(&p["updatedAt"]) {
        return None;
    }
    Some(Plan {
        steps,
        current,
        activity,
        updated_at: text(&p["updatedAt"]).to_owned(),
        current_at: None,
    })
}

/// `planStepsDone` / `planStepsTotal` right after `currentStepTitle`, only
/// when the run published a plan with steps; `currentStepAt` before them when
/// a step is current.
pub(super) fn with_progress(plan: Option<&Plan>, row: Value) -> Value {
    let Some(plan) = plan.filter(|p| !p.steps.is_empty()) else { return row };
    let Value::Object(fields) = row else { return row };
    let mut out = Map::new();
    for (key, value) in fields {
        let after = key == "currentStepTitle";
        let named = after && value.is_string();
        out.insert(key, value);
        if named {
            out.insert("currentStepAt".into(), json!(plan.current_at));
        }
        if after {
            out.insert("planStepsDone".into(), json!(plan.steps.iter().filter(|s| s.2 == "done").count()));
            out.insert("planStepsTotal".into(), json!(plan.steps.len()));
        }
    }
    Value::Object(out)
}

/// f64 (21 Nov 2026): the run's task list -- the last plan it
/// published with steps (Claude Code's TodoWrite, Codex's plan item) -- as
/// `{id, title, state}` rows. Null when the run published none.
pub(super) fn tasks(plan: Option<&Plan>) -> Value {
    match plan.filter(|p| !p.steps.is_empty()) {
        Some(plan) => Value::Array(
            plan.steps.iter().map(|(id, title, state)| json!({"id": id, "title": title, "state": state})).collect(),
        ),
        None => Value::Null,
    }
}
