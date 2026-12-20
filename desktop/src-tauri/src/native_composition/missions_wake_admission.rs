//! The shell's in-process start boundary, shared with native regressions.
use codevalanche_agent_runtime::{runtime::{hosted_runs::HostedStartError, NativeRuntime}, AgentContext};
use codevalanche_missions::Role;
use serde_json::Value;
use std::sync::Arc;

pub(super) fn start(runtime: &Arc<NativeRuntime>, ctx: &AgentContext, role: Role, payload: &Value, tool: &Value) -> Result<String, HostedStartError> {
    match role {
        Role::Coordinator => runtime.start_hosted_run_if_idle(ctx, payload, tool),
        Role::Agent => runtime.start_hosted_run(ctx, payload, tool),
    }
}
