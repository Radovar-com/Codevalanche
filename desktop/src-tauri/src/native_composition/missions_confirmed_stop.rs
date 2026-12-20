//! A successful native Stop advances only its own Missions task.
use codevalanche_agent_runtime::{
    http::response::AgentResponse,
    runtime::{NativeRuntime, RunScope},
    AgentContext,
};
use codevalanche_missions::{Missions, MissionsResult};
use serde_json::Value;

pub(crate) fn apply(
    missions: &Missions,
    runtime: &NativeRuntime,
    ctx: &AgentContext,
    run_id: &str,
    response: &AgentResponse,
    answer_of: impl FnOnce(&Value) -> String,
) -> MissionsResult<()> {
    if !(200..300).contains(&response.status) {
        return Ok(());
    }
    let Ok(body) = serde_json::from_slice::<Value>(&response.body) else {
        return Ok(());
    };
    let state = &body["state"];
    if body["ok"] != true
        || body["stoppedRunId"] != run_id
        || body["runId"] != run_id
        || body["answerKept"] == true
        || state["runId"] != run_id
        || state["status"] != "cancelled"
    {
        return Ok(());
    }
    let workspace = &state["workspace"];
    let (Some(workspace_id), Some(conversation_id), Some(root)) = (
        workspace["id"].as_str(),
        workspace["conversationId"].as_str(),
        workspace["rootRef"]
            .as_str()
            .and_then(|root| root.strip_prefix("local:")),
    ) else {
        return Ok(());
    };
    let scope = RunScope {
        tenant_id: ctx.projects.tenant_id.clone(),
        actor_id: ctx.projects.owner_id.clone(),
        workspace_id: workspace_id.into(),
        workspace_root: root.into(),
        conversation_id: conversation_id.into(),
    };
    // The next prompt may have been admitted already but not reached the
    // Missions start hook yet. A currently occupied conversation vetoes this
    // earlier Stop, and the engine rechecks the exact run once it holds its lock.
    if !matches!(runtime.occupied(&scope), Ok(false)) {
        return Ok(());
    }
    missions.on_confirmed_agent_stop(workspace_id, conversation_id, run_id, &answer_of(state))
}
