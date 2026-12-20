//! HTTP liveness does not replace the process-owned agent-journal preparation.
use serde_json::{json, Value};
pub fn handle(now: &str, agent_journal: &str) -> Value {
    let body = format!("{{\"ok\":true,\"status\":\"pass\",\"timestamp\":{},\"readiness\":{{\"agentJournal\":{}}},\"checks\":[{{\"name\":\"process\",\"status\":\"pass\"}}]}}", json!(now), json!(agent_journal));
    json!({"bodyJson": body})
}
