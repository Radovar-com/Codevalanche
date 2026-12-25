//! What the project's screens read and ask about the team working together:
//! the plan before it starts, the pause, a takeover, the threads behind an
//! answer, the changes since the last read, and what each agent received.
use super::*;
use codevalanche_missions::{usage_scope::UsageAsked, Missions, MissionsResult};

/// The Overview's own parts, beside the agents.
pub(super) fn complete(missions: &Missions, project: &Project, q: &BTreeMap<String, String>, view: &mut Value) {
    let workspace = project.workspace_id.as_str();
    missions.mark_requests(workspace, view);
    // F04: since when it is on pause, what still runs, what starts again on Resume.
    view["pause"] = missions.pause_view(workspace).unwrap_or_default().unwrap_or(Value::Null);
    let _ = missions.explain_starts_and_stops(workspace, view);
    // F03: which threads each answer of the coordinator was about, as delivered.
    view["answerSources"] = missions.answer_sources(workspace).unwrap_or(Value::Null);
    // F05: what changed since the owner last read (when the screen shows the summary).
    if q.get("visit").is_some_and(|v| v == "1") {
        // Not known is not "nothing new": the screen keeps what it had.
        match missions.visit_changes(workspace, &project.coordinator_conversation_id) {
            Ok(visit) => view["visit"] = visit,
            Err(_) => { view["visit"] = Value::Null; view["visitUnavailable"] = json!(true); }
        }
    }
    // F02: the plan the owner asked to see before anything starts.
    view["startPlan"] = missions.plan_view(workspace).unwrap_or(Value::Null);
}

/// F08: what an agent received at its start (without one, what the next would);
/// F09: each time one agent, or the coordinator, worked.
pub(super) fn read(missions: &Missions, workspace: &str, name: &str, agent: Option<&str>) -> MissionsResult<Value> {
    match (name, agent) {
        ("turns", agent) => missions.turns_view(workspace, agent.unwrap_or(codevalanche_missions::model::COORDINATOR)),
        (_, Some(agent)) => missions.agent_start_view(workspace, agent),
        (_, None) => missions.next_start_view(workspace),
    }
}

pub(super) fn usage_scope(q: &BTreeMap<String, String>) -> UsageAsked {
    UsageAsked {
        since_ms: q.get("since").and_then(|at| at.parse().ok()),
        current_request: q.get("scope").is_some_and(|s| s == "request"),
    }
}

/// n10-I2: the usage screen: the totals with which turns run now, the
/// owner's budget and the plan windows (`planPercent`).
pub(crate) fn usage_view(
    missions: &Missions,
    project: &Project,
    agents: &[codevalanche_missions::model::Agent],
    scope: &UsageAsked,
    titles: &[(String, String)],
) -> MissionsResult<Value> {
    let mut view = missions.usage_scoped(project, agents, titles, scope)?;
    if let Ok(budget) = missions.budget_view(&project.workspace_id) {
        view["budget"] = budget["budget"].clone();
        view["planPercent"] = budget["planPercent"].clone();
        view["planReadings"] = budget["planReadings"].clone();
    }
    Ok(view)
}

/// The agents that stay stopped on Resume; `None` when the list cannot be read.
pub(super) fn left_stopped(body: &Value) -> Option<Vec<String>> {
    match &body["leave"] {
        Value::Null => Some(vec![]),
        Value::Array(ids) if ids.len() <= 1000 => ids.iter().map(|id| id.as_str().map(str::to_owned)).collect(),
        _ => None,
    }
}

/// The owner's actions answered with their own body; `None` for every other one.
pub(super) fn act(missions: &Missions, workspace: &str, action: &str, body: &Value) -> Option<ExtensionResponse> {
    match action {
        // F02: the owner opens the plan for changes, starts it as changed, or drops it.
        "plan_options" => {
            Some(match missions.plan_options(workspace) {
                Ok(options) => ok(json!({"options": options})),
                Err(error) => failure(&error),
            })
        }
        "start_plan" | "cancel_plan" => {
            let Some(id) = body["planId"].as_str().filter(|id| id.len() == 32) else { return Some(invalid()) };
            if action == "cancel_plan" {
                return Some(match missions.cancel_plan(workspace, id) {
                    Ok(()) => ok(json!({})),
                    Err(error) => failure(&error),
                });
            }
            let Ok(choices) = serde_json::from_value::<Vec<codevalanche_missions::plan::PartChosen>>(body["parts"].clone()) else { return Some(invalid()) };
            Some(match missions.start_plan(workspace, id, &choices) {
                Ok(started) => ok(json!({"started": started})),
                Err(error) => failure(&error),
            })
        }
        // F04: the owner gives an agent's work to another one, once the first has stopped.
        "take_over" => {
            let Some(agent) = body["assignmentId"].as_str() else { return Some(invalid()) };
            let words = |key: &str| body[key].as_str().map(str::trim).filter(|v| !v.is_empty());
            let over = |words: Option<&str>, most: usize| words.is_some_and(|v| v.chars().count() > most);
            let (model, effort, note) = (words("model"), words("effort"), words("note"));
            // Nothing the owner chose or wrote is dropped in silence: the takeover is refused instead.
            if over(model, 200) || over(effort, 40) { return Some(invalid()) }
            if over(note, 4_000) { return Some(failure(&MissionsError::refused(400, "missions_takeover_too_long"))) }
            Some(match missions.take_over(workspace, agent, model, effort, note) {
                Ok(takeover) => ok(json!({"takeover": takeover})),
                Err(error) => failure(&error),
            })
        }
        // F08: the project's current instructions and rules to the agents at work the owner chose.
        "send_memory" => {
            let Some(ids) = body["agents"].as_array().filter(|ids| (1..=1000).contains(&ids.len())) else { return Some(invalid()) };
            let Some(ids) = ids.iter().map(|id| id.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>() else { return Some(invalid()) };
            Some(match missions.send_memory(workspace, &ids) {
                Ok(sent) => ok(json!({"sent": sent})),
                Err(error) => failure(&error),
            })
        }
        // F05: the owner read these changes, each in the state the screen showed.
        "visit_read" => {
            let (Some(conversation), Some(seen)) = (body["conversationId"].as_str(), body["seen"].as_object()) else { return Some(invalid()) };
            Some(match missions.visit_read(workspace, conversation, seen) {
                Ok(visit) => ok(json!({"visit": visit})),
                Err(error) => failure(&error),
            })
        }
        _ => None,
    }
}
