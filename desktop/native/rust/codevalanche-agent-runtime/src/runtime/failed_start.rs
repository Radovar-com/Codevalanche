//! What a turn whose drive failed leaves tidy, before its failure is recorded.
use super::{owners::RunScope, provider_notice::ProviderEntry, turn_start_trace, NativeRuntime};
use crate::AgentContext;

impl NativeRuntime {
    pub(super) fn close_failed_start(&self, ctx: &AgentContext, scope: &RunScope, id: &str, entered: &ProviderEntry) {
        if !entered.launched.get() {
            // No actor read the prepared turn: what it took goes back.
            self.services.plans.give_back_request(ctx, scope, id);
        }
        // n10 H3.1: a start that failed before its process says so.
        turn_start_trace::abandon(id, "failed_before_process");
    }
}
