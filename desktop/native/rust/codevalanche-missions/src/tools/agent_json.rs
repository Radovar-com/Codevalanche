//! The common snapshot returned by Coordinator tools.
use super::*;

fn preview(answer: Option<&str>) -> Value {
    match answer.map(str::trim).filter(|a| !a.is_empty()) {
        Some(a) if a.chars().count() > 300 => json!(format!("{}…", a.chars().take(300).collect::<String>())),
        Some(a) => json!(a),
        None => Value::Null,
    }
}

pub fn agent_json(agent: &Agent) -> Value {
    json!({
        "id": agent.agent_id,
        "title": agent.title,
        "state": agent.state.as_str(),
        "link": text::link(&agent.conversation_id),
        "mention": text::mention(&agent.title, &agent.conversation_id),
        "conversationId": agent.conversation_id,
        "updatedAt": agent.updated_at_ms,
        "waitingReason": agent.waiting_reason,
        "lastAnswer": preview(agent.last_answer.as_deref()),
    })
}
