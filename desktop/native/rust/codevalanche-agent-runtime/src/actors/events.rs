//! Publication boundary over the actual canonical durable writer.
use super::ActorEventSink;
use crate::{kernel::WireEvent, AgentResult, RuntimeClock, RuntimeStore};
use serde_json::Value;
use std::sync::Arc;
pub struct JournalEvent {
    pub kind: String,
    pub payload: Value,
}
/// Application event mapping belongs to the run owner; it grants no process,
/// model, filesystem, consent or provider authority.
pub trait ActorEventMapper: Send + Sync {
    fn result(&self, result: super::ActorResult) -> AgentResult<()>;
    fn map(&self, event: Value) -> AgentResult<Vec<JournalEvent>>;
}
pub trait CommittedEventObserver: Send + Sync {
    fn emit(&self, event: WireEvent) -> AgentResult<()>;
}
pub struct RuntimeEventSink {
    store: Arc<RuntimeStore>,
    run_id: String,
    clock: Arc<dyn RuntimeClock>,
    mapper: Arc<dyn ActorEventMapper>,
    observer: Arc<dyn CommittedEventObserver>,
}
impl RuntimeEventSink {
    pub fn new(
        store: Arc<RuntimeStore>,
        run_id: String,
        clock: Arc<dyn RuntimeClock>,
        mapper: Arc<dyn ActorEventMapper>,
        observer: Arc<dyn CommittedEventObserver>,
    ) -> Self {
        Self {
            store,
            run_id,
            clock,
            mapper,
            observer,
        }
    }
}
impl ActorEventSink for RuntimeEventSink {
    fn turn_start_step(&self, step: &str) {
        crate::runtime::turn_start_trace::run_step(&self.run_id, step);
    }
    fn process_started(&self) {
        crate::runtime::turn_start_trace::process_started(&self.run_id);
    }
    fn result(&self, result: super::ActorResult) -> AgentResult<()> {
        self.mapper.result(result)
    }
    fn commit(&self, event: Value) -> AgentResult<()> {
        for event in self.mapper.map(event)? {
            let committed =
                self.store
                    .append(&self.run_id, &event.kind, &event.payload, &self.clock.now())?;
            // append rejects private legacy handles as new input; fresh events
            // have no shadow strings. Publish only the returned masked commit.
            self.observer
                .emit(WireEvent::new(committed, Arc::new(Default::default())))?;
        }
        Ok(())
    }
}
