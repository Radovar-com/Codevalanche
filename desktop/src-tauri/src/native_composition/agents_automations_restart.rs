//! A run that ended because the app closed under it.
use super::agents_automations::{hosted_run_in_custody, Settled};
use codevalanche_agent_runtime::{runtime::{hosted_runs::HostedRunView, NativeRuntime}, AgentContext, AgentResult};
use codevalanche_desktop_domain_api::automations::delivery::CompletionOutcomeV1;
use serde_json::{json, Map, Value};

/// The run as it is now. When its app closed and nobody has read it since, its
/// end is written first.
pub fn observed(runtime: &NativeRuntime, context: impl FnOnce() -> AgentContext, id: &str) -> AgentResult<Option<HostedRunView>> {
    let view = runtime.hosted_run_view(id)?;
    if view.as_ref().is_some_and(|view| view.state["status"] == "running" && !hosted_run_in_custody(view.running, &view.state)) {
        runtime.reconcile(&context(), id)?;
        return runtime.hosted_run_view(id);
    }
    Ok(view)
}

/// The app closed under this run. Its work goes on in a new run, which closes
/// this one as cancelled: the history must not read as if the owner stopped it.
pub fn cut_by_restart(state: &Value) -> bool {
    state["toolCalls"].as_array().is_some_and(|calls| {
        calls.iter().any(|c| c["capabilityId"] == "external_agent.run" && c["error"]["code"] == "external_agent_interrupted_by_runtime_restart")
    })
}

/// The restart left the run interrupted: the row says so in words, not by the
/// status code, and the run's own turn in the conversation offers what is next.
pub fn left_interrupted(state: &Value) -> bool {
    state["status"] == "interrupted" && cut_by_restart(state)
}

/// What the terminal row keeps besides its outcome.
pub fn row_fields(settled: &mut Settled, state: &Value) -> Map<String, Value> {
    let mut fields = Map::new();
    if left_interrupted(state) {
        settled.error = None;
    } else if settled.outcome != CompletionOutcomeV1::Canceled || !cut_by_restart(state) {
        return fields;
    }
    fields.insert("interruptedByRestart".into(), json!(true));
    fields
}
