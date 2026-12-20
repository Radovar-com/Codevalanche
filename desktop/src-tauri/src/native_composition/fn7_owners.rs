//! FN-7's Settings ports over the live FN-2 owner.
//!
//! - Settings, while FN-2's connections owner serves the provider routes (so
//!   the runtime inventory the page presents lives in this process): it
//!   presents FN-2's already-held inventory (never observes on a read), warms
//!   it in the background on a cold read, retires FN-2's model answers when the
//!   model authority or provider rows change, and lists the signed catalog's
//!   picker options. The file keeps Node's `settings.json.write.lock`, so
//!   Node's remaining writers (browser consent, local AI, add-project) stay
//!   serialized with it. Node's computer-use runtime re-reads the consent
//!   switch before every action, resume and status read and ends its sessions
//!   there, so a native switch-off is enforced before any further action.
use crate::native_route_extensions::ai_connections::NativeAiConnections;
use codevalanche_ai_connections::Request;
use codevalanche_desktop_domain_api::settings::{RuntimeProviderStatus, SettingsProjection};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

const INVENTORY: &str = "/api/codevalanche-desktop/providers/inventory";

/// The live owners FN-7's remaining domains are composed over.
#[derive(Clone)]
pub struct RuntimeOwners {
    pub connections: Arc<NativeAiConnections>,
}
/// FN-2's own JSON value, as the shell's.
fn host(value: codevalanche_ai_connections::json::Value) -> Option<Value> {
    serde_json::from_str(&codevalanche_ai_connections::json::to_string(&value).ok()?).ok()
}
fn inventory_request() -> Request {
    Request::new("GET", INVENTORY, codevalanche_ai_connections::json::Value::Null)
}

pub struct ConnectionsSettings {
    connections: Arc<NativeAiConnections>,
    warming: Arc<AtomicBool>,
}
impl ConnectionsSettings {
    pub fn new(connections: Arc<NativeAiConnections>) -> Self {
        Self {
            connections,
            warming: Arc::new(AtomicBool::new(false)),
        }
    }
    /// One background observation at a time; a fresh one (after a provider
    /// change) always starts, since the held one describes old settings.
    fn warm(&self, fresh: bool) {
        if self.warming.swap(true, Ordering::AcqRel) && !fresh {
            return;
        }
        let (owner, context) = self.connections.agent_parts();
        let warming = self.warming.clone();
        let spawned = std::thread::Builder::new()
            .name("codevalanche-settings-inventory-warm".into())
            .spawn(move || {
                let mut request = inventory_request();
                if fresh {
                    request.query.insert("fresh".into(), "1".into());
                }
                let _ = owner.handle(&context, &request);
                warming.store(false, Ordering::Release);
            });
        if spawned.is_err() {
            self.warming.store(false, Ordering::Release);
        }
    }
    fn peek(&self) -> Option<Value> {
        let (owner, context) = self.connections.agent_parts();
        owner.peek_runtime_inventory(&context).and_then(host)
    }
}
impl SettingsProjection for ConnectionsSettings {
    fn runtime_statuses(&self) -> Vec<RuntimeProviderStatus> {
        runtime_statuses(self.peek().as_ref())
    }
    fn peek_runtime_inventory(&self) -> Option<Value> {
        self.peek()
    }
    fn warm_runtime_inventory(&self) {
        self.warm(false)
    }
    fn model_options(&self, provider_id: &str) -> Option<Value> {
        let (owner, context) = self.connections.agent_parts();
        owner.catalog_model_options(&context, provider_id).and_then(host)
    }
    fn model_authority_changed(&self, _: &Value, _: &Value) {
        self.connections.agent_parts().0.retire_models();
    }
    fn runtime_provider_settings_changed(&self, _: &Value, _: &Value) {
        self.connections.agent_parts().0.retire_models();
        self.warm(true);
    }
}
/// `inventory.providers[].runtime`, as Node's GET reads them from a peek.
pub fn runtime_statuses(inventory: Option<&Value>) -> Vec<RuntimeProviderStatus> {
    inventory
        .and_then(|inventory| inventory["providers"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|row| serde_json::from_value(row.get("runtime")?.clone()).ok())
        .collect()
}
/// The signed catalog refresh Node starts on every Settings GET.
pub fn warm_catalog(connections: Arc<NativeAiConnections>) -> Arc<dyn Fn() + Send + Sync> {
    Arc::new(move || {
        let (owner, context) = connections.agent_parts();
        owner.ensure_model_catalog(&context);
    })
}

#[cfg(test)]
#[path = "fn7_owners_tests.rs"]
mod tests;
