//! Native producers keep their queued business state while the journal's
//! provisional snapshot is being verified. A cached opening head is no permit.
use codevalanche_agent_runtime::RuntimeStore;

pub fn with_verified_journal<R>(store: &RuntimeStore, effect: impl FnOnce() -> R) -> Option<R> {
    store.last_committed_head().ok()?;
    Some(effect())
}
