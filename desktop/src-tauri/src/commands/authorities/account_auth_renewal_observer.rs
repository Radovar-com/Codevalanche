//! Bind periodic renewal outcomes to the account state that started them.

use super::{
    local_capabilities, read_entry_choice, state_value, AccountAuthAuthorityImpl,
    AccountAuthCapabilities, AccountAuthConfig, Machine, PublicationQueue, StatePublisher,
};
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// A periodic refusal belongs only to the frame current when the lease began.
#[derive(Clone)]
pub struct RenewalObserver {
    publisher: std::sync::Weak<StatePublisher>,
    generation: Arc<AtomicU64>,
    capabilities: AccountAuthCapabilities,
}

impl RenewalObserver {
    pub(in super::super) fn watch(&self, identity: &Value) -> Option<u64> {
        let machine = self.publisher.upgrade()?.machine.upgrade()?;
        let current = machine.lock().ok()?;
        let user = &current.state["user"];
        (current.operation.is_none() && current.state["phase"] == "success"
            && user["userId"].is_string() && user["tenantId"].is_string()
            && user["userId"] == identity["userId"] && user["tenantId"] == identity["tenantId"])
            .then_some(current.state_generation)
    }

    pub(in super::super) fn refused(&self, generation: u64, reason: &str) {
        let Some(publisher) = self.publisher.upgrade() else { return; };
        let Some(machine) = publisher.machine.upgrade() else { return; };
        let frame = state_value("error", Some("restore"), Some(reason), Value::Null, &self.capabilities);
        {
            let Ok(mut current) = machine.lock() else { return; };
            if current.operation.is_some() || current.state_generation != generation
                || current.state["phase"] != "success" { return; }
            current.state_generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
            current.state = frame.clone();
        }
        publisher.publish(frame);
    }
}

impl AccountAuthAuthorityImpl {
    pub fn new(config: AccountAuthConfig) -> Self {
        let capabilities = config
            .backend
            .as_ref()
            .map(|backend| backend.capabilities())
            .unwrap_or_else(local_capabilities);
        let entry_choice = read_entry_choice(&config.binding);
        let state = state_value("idle", (entry_choice == Some("guest")).then_some("skip"), None, Value::Null, &capabilities);
        let machine = Arc::new(Mutex::new(Machine { state, state_generation: 0, operation: None, entry_choice,
            guest_this_launch: false, logout_settled: false, deferred_cancel: None }));
        let publisher = Arc::new(StatePublisher { machine: Arc::downgrade(&machine), sink: Arc::clone(&config.state_sink), queue: Mutex::new(PublicationQueue::default()) });
        let next_generation = Arc::new(AtomicU64::new(0));
        if let Some(backend) = &config.backend {
            backend.observe_renewals(RenewalObserver {
                publisher: Arc::downgrade(&publisher),
                generation: next_generation.clone(),
                capabilities: capabilities.clone(),
            });
        }
        Self {
            config,
            capabilities,
            machine,
            publisher,
            next_generation,
        }
    }
}
