//! P11 (execution 36): the installed-app probe's late-event hook. The shell
//! routes it only in `--test-mode` (`native_route_extensions/agents_test_events.rs`);
//! nothing in the product calls it.
use super::transitions::fail;
use crate::{AgentContext, AgentResult};
use serde_json::Value;

impl super::NativeRuntime {
    /// Commits one event to a run exactly as a running actor's event is
    /// committed: authorized as every run route, under the run's conversation
    /// gate, through the same commit (tool events through the operation
    /// cursor). The store's validator and the kernel's apply decide; a refusal
    /// returns the engine's own error and leaves the journal unchanged.
    pub fn append_actor_event_for_probe(
        &self,
        ctx: &AgentContext,
        id: &str,
        kind: &str,
        payload: &Value,
    ) -> AgentResult<Value> {
        self.authorize_run(ctx, id)?;
        let transition = self.transition_for_run(id)?;
        let _serial = transition.lock().map_err(|_| fail("run_owner_poisoned"))?;
        let now = self.clock.now();
        if kind.starts_with("tool.") {
            self.commit_tool(id, kind, payload, &now)
        } else {
            self.commit(id, kind, payload, &now)
        }
    }
}
