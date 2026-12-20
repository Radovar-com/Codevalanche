//! The question one of our own tools puts to the person in the run that
//! called it (`waitForCodevalancheDesktopNativeApproval` +
//! `emit.approvalRequested`), over the run runtime that owns the run
//! (`runtime::tool_approvals`). Every composed runtime registers here; the one
//! that owns the run is asked. Without one, nobody can answer: the question
//! is refused as a cancelled wait (`native_approval_cancelled`), never
//! granted on a guess.
use codevalanche_agent_runtime::{
    runtime::{
        tool_approvals::{ToolApprovalRequest, ToolDecision},
        NativeRuntime,
    },
    AgentContext,
};
use serde_json::Value;
use std::sync::{Arc, RwLock, Weak};

/// What a tool needs to ask: the card goes on the run, the answer comes back.
pub trait ToolApprovals: Send + Sync {
    fn ask(
        &self,
        run_id: &str,
        approval_id: &str,
        scope: &str,
        native_request: Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<ToolDecision, String>;
    /// K7.9 (RV1 round 2, N1): the owner's yes on card `approval_id` was
    /// handed to a tool that cannot see its own result (Computer Use acts on
    /// the screen): the journal row closes as delivered, so the next yes on
    /// the same app is not refused as "outcome unknown".
    fn delivered(&self, run_id: &str, approval_id: &str) {
        codevalanche_agent_runtime::runtime::tool_approvals::report_tool_outcome(
            run_id,
            approval_id,
            true,
            serde_json::json!({"delivered": true, "observed": false}),
        );
    }
}

static RUNTIMES: RwLock<Vec<Weak<NativeRuntime>>> = RwLock::new(Vec::new());

/// Called by `compose_runtime` for every runtime this process composes.
pub fn register(runtime: &Arc<NativeRuntime>) {
    let mut all = RUNTIMES.write().unwrap_or_else(|p| p.into_inner());
    all.retain(|weak| weak.strong_count() > 0);
    all.push(Arc::downgrade(runtime));
}

/// The composed runtime that owns this run now.
pub fn runtime_for(run_id: &str) -> Option<Arc<NativeRuntime>> {
    RUNTIMES
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .filter_map(Weak::upgrade)
        .find(|runtime| runtime.owns_run(run_id))
}

/// Node's `signal.aborted` for a run's own tool call: the run no longer
/// executes in any composed runtime.
pub fn run_stopped(run_id: &str) -> bool {
    !RUNTIMES
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .filter_map(Weak::upgrade)
        .any(|runtime| runtime.run_executing(run_id))
}

/// The production asker: the runtime that owns the run, with the context the
/// run's tool call came in with.
pub struct RuntimeApprovals {
    pub ctx: AgentContext,
}
impl ToolApprovals for RuntimeApprovals {
    fn ask(
        &self,
        run_id: &str,
        approval_id: &str,
        scope: &str,
        native_request: Value,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<ToolDecision, String> {
        let runtime = runtime_for(run_id).ok_or_else(|| "native_approval_cancelled".to_owned())?;
        runtime
            .request_tool_approval(
                &self.ctx,
                ToolApprovalRequest { run_id, approval_id, scope, native_request },
                cancelled,
            )
            .map_err(|error| error.code)
    }
}
