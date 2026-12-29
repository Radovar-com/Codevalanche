//! One tool call through the host that owns its family, resolved at the call.
use super::{peer, wake, AgentContext, PeerSource, RunScope, ToolCall, ToolEnv};
use serde_json::{json, Value};

impl PeerSource {
    pub fn composed(ctx: &AgentContext) -> Option<Self> {
        Some(Self { runtime: super::super::agents::composed_runtime()?, projects: ctx.projects.clone() })
    }
}

/// One peer call through a host resolved now; `None` when it does not resolve.
pub(super) fn peer_call(env: &ToolEnv, source: &PeerSource, scope: &RunScope, call: &ToolCall) -> Option<Result<Value, String>> {
    let host = peer::resolve(&env.peers, scope, &call.run_id, peer::shell_ports(&source.runtime, &source.projects, scope))?;
    Some(peer::execute(&host, call))
}
/// One wake call through a host resolved now; `None` when it does not resolve.
pub(super) fn wake_call(env: &ToolEnv, source: &PeerSource, scope: &RunScope, call: &ToolCall) -> Option<Result<Value, String>> {
    let host = wake::resolve(env.user_data.as_deref(), &source.projects, source.runtime.store.as_ref(), scope, &call.run_id)?;
    Some(wake::execute(env.user_data.as_deref(), &host, call))
}
/// One automation read through the domain this process owns, for the run's
/// project: Node's `{ ok, result }` / `{ ok: false, error }`; `Err` when the
/// domain or the project does not resolve.
pub(super) fn automation_call(source: &PeerSource, scope: &RunScope, call: &ToolCall) -> Result<Value, String> {
    let unavailable = || "automation_tool_unavailable".to_owned();
    let domain = super::super::agents_automations::domain().ok_or_else(unavailable)?;
    let workspace = super::super::agents_automations::tool_workspace(&source.projects, &scope.workspace_id).ok_or_else(unavailable)?;
    let input = Value::Object(call.arguments.clone());
    let answer = match call.tool.as_str() {
        "codevalanche_list_automations" => domain.tool_list_automations(&workspace, &input),
        "codevalanche_read_automation" => domain.tool_read_automation(&workspace, &input),
        "codevalanche_list_automation_runs" => domain.tool_list_automation_runs(&workspace, &input),
        _ => return Err(unavailable()),
    };
    Ok(match answer {
        Ok(result) => json!({"ok": true, "result": result}),
        Err(error) => json!({"ok": false, "error": error.code}),
    })
}
