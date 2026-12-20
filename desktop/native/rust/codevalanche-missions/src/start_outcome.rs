//! Launch receipts for the coordinator. An allocated id is durable even
//! when the runtime immediately fails. Never infer the final task outcome
//! from a launch, or turn a recorded failure into permission to repeat it.
use super::{dispatch, normal_title, text, Map, Missions, Value};
use serde_json::json;

pub(super) fn has_failure(answer: &Value) -> bool {
    answer["agents"]
        .as_array()
        .is_some_and(|rows| rows.iter().any(|a| a["state"] == "failed"))
}

fn pending(row: &Value) -> bool {
    matches!(row["state"].as_str(), Some("queued" | "starting"))
}

fn has_pending(answer: &Value) -> bool {
    answer["agents"].as_array().is_some_and(|rows| rows.iter().any(pending))
}

/// The desktop queues before dispatch. Only a refusal before a run was
/// recorded can resolve a pending receipt as a launch failure.
pub(super) fn resolve_pending(answer: &mut Value, agents: &[crate::Agent]) {
    let Some(rows) = answer.get_mut("agents").and_then(Value::as_array_mut) else {
        return;
    };
    for row in rows.iter_mut().filter(|row| pending(row)) {
        if let Some(agent) = agents.iter().find(|a| Some(a.agent_id.as_str()) == row["id"].as_str()) {
            match (agent.state, agent.run_id.as_ref()) {
                (crate::AgentState::Failed, None) | (crate::AgentState::Working, Some(_)) => {
                    let current = super::agent_json(agent);
                    for field in ["state", "lastAnswer", "waitingReason", "updatedAt"] {
                        row[field] = current[field].clone();
                    }
                }
                _ => {}
            }
        }
    }
}

/// A partially created group can be scheduled between the original
/// response and the wake. Use the same evidence as an exact replay.
pub(crate) fn family_history(missions: &Missions, ws: &str, families: &[String]) -> crate::MissionsResult<Vec<String>> {
    if families.is_empty() {
        return Ok(Vec::new());
    }
    let mut calls = missions.store.family_tool_calls(ws, families)?;
    if calls
        .iter()
        .any(|(name, answer)| name == "missions_start_agents" && has_pending(answer))
    {
        let agents = missions.store.agents(ws)?;
        for (name, answer) in &mut calls {
            if name == "missions_start_agents" {
                resolve_pending(answer, &agents);
            }
        }
    }
    Ok(calls.iter().flat_map(|(name, answer)| super::done_lines(name, answer)).collect())
}

pub(super) fn replay(missions: &Missions, workspace_id: &str, tool: &str, mut answer: Value) -> Value {
    if tool == "missions_start_agents" && has_pending(&answer) {
        match missions.store.agents(workspace_id) {
            Ok(agents) => {
                resolve_pending(&mut answer, &agents);
                return render(answer);
            }
            Err(error) => return super::failure(error.message),
        }
    }
    receipt(tool, answer)
}

pub(super) fn result(row: &Value) -> Value {
    if row["state"] == "failed" {
        let reason = row["lastAnswer"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(text::AGENT_LAUNCH_FAILURE);
        json!({"title": row["title"], "status": "error", "id": row["id"], "error": reason})
    } else if pending(row) {
        json!({"title": row["title"], "status": row["state"], "id": row["id"]})
    } else {
        json!({"title": row["title"], "status": "started", "id": row["id"]})
    }
}

/// Apply to a newly recorded launch and to older saved receipts. Read the
/// launch snapshot, including a refusal resolved before admission.
pub(super) fn receipt(tool: &str, answer: Value) -> Value {
    if tool == "missions_start_agents" && (has_failure(&answer) || has_pending(&answer)) {
        render(answer)
    } else {
        answer
    }
}

fn render(mut answer: Value) -> Value {
    let mut results = answer["results"].as_array().cloned().unwrap_or_default();
    for agent in answer["agents"].as_array().into_iter().flatten() {
        // Preserve the original order and preflight errors without ids.
        if let Some(row) = results.iter_mut().find(|r| r["id"] == agent["id"]) {
            *row = result(agent);
        } else {
            results.push(result(agent));
        }
    }
    answer["results"] = Value::Array(results);
    if !has_failure(&answer) {
        if has_pending(&answer) {
            let refused: Vec<_> = answer["results"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|r| r["status"] == "error")
                .filter_map(|r| r["title"].as_str())
                .collect();
            answer["note"] = json!(text::pending_launch_note(&refused));
        }
        return answer;
    }
    answer["ok"] = json!(false);
    answer["error"] = json!(text::AGENT_LAUNCH_FAILURE);
    // Generic replay notes say "Already done" or suggest launching again.
    if let Some(object) = answer.as_object_mut() {
        object.remove("note");
    }
    answer
}

pub(super) fn history_line(row: &Value) -> String {
    let title = row["title"].as_str().unwrap_or_default();
    let link = row["link"].as_str().unwrap_or_default();
    if row["state"] == "failed" {
        format!(
            "missions_start_agents: agent \"{title}\" ({link}) failed. {}",
            text::AGENT_LAUNCH_FAILURE
        )
    } else if pending(row) {
        format!(
            "missions_start_agents: queued agent \"{title}\" ({link}). {}",
            text::AGENT_LAUNCH_PENDING
        )
    } else {
        format!("missions_start_agents: started agent \"{title}\" ({link})")
    }
}

/// RV2 K6: `missions_start_agents` with the agents already started by the
/// family left out (their rows come back as they were). Returns the answer
/// and the titles left out.
pub(super) fn start_new_agents_only(
    missions: &Missions,
    workspace_id: &str,
    run_id: &str,
    call_id: &str,
    arguments: &Map<String, Value>,
    started: &[(String, Value)],
) -> (Value, Vec<String>) {
    let items = arguments.get("agents").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut rest = Vec::new();
    let mut kept_rows = Vec::new();
    let mut skipped = Vec::new();
    for item in items {
        let title = item["title"].as_str().map(normal_title);
        match title.and_then(|t| started.iter().find(|(s, _)| *s == t)) {
            Some((_, row)) => {
                skipped.push(item["title"].as_str().unwrap_or_default().to_owned());
                kept_rows.push(row.clone());
            }
            None => rest.push(item),
        }
    }
    if rest.is_empty() {
        return (json!({"ok": true, "agents": kept_rows, "replayed": true}), skipped);
    }
    let mut arguments = arguments.clone();
    arguments.insert("agents".into(), Value::Array(rest));
    let mut answer = dispatch(missions, workspace_id, Some(run_id), call_id, "missions_start_agents", &arguments);
    // n10 F1.1: the agents left out were started before: their results say so.
    if let Some(results) = answer["results"].as_array_mut() {
        let earlier: Vec<Value> = kept_rows.iter().map(result).collect();
        results.splice(0..0, earlier);
    }
    if let Some(rows) = answer["agents"].as_array_mut() {
        rows.splice(0..0, kept_rows);
    }
    (answer, skipped)
}
