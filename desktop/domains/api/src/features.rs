//! Shared service bindings: no alternate runtime or file snapshot is created.
use codevalanche_computer_use_domain::ComputerUseRuntime;
use codevalanche_desktop_host_domain::cleanup::CleanupSignals;
use codevalanche_settings_domain::{
    LosslessValue, ProviderDefinition, RuntimeProviderStatus, SettingsProjection,
};
use creator_native_updates::{NativeUpdateService, Subscription};
use serde_json::Value;
use std::sync::Arc;

pub struct SharedSettingsProjection {
    evidence: Arc<dyn SettingsProjection>,
    computer_use: Arc<ComputerUseRuntime>,
}
impl SharedSettingsProjection {
    pub fn new(
        evidence: Arc<dyn SettingsProjection>,
        computer_use: Arc<ComputerUseRuntime>,
    ) -> Self {
        Self {
            evidence,
            computer_use,
        }
    }
}
impl SettingsProjection for SharedSettingsProjection {
    fn provider_definitions(&self) -> Vec<ProviderDefinition> {
        self.evidence.provider_definitions()
    }
    fn runtime_statuses(&self) -> Vec<RuntimeProviderStatus> {
        self.evidence.runtime_statuses()
    }
    fn peek_runtime_inventory(&self) -> Option<Value> {
        self.evidence.peek_runtime_inventory()
    }
    fn warm_runtime_inventory(&self) {
        self.evidence.warm_runtime_inventory()
    }
    fn model_options(&self, id: &str) -> Option<Value> {
        self.evidence.model_options(id)
    }
    fn model_authority_changed(&self, previous: &Value, next: &Value) {
        self.evidence.model_authority_changed(previous, next)
    }
    fn runtime_provider_settings_changed(&self, previous: &Value, next: &Value) {
        self.evidence
            .runtime_provider_settings_changed(previous, next)
    }
    fn model_authority_changed_lossless(&self, previous: &LosslessValue, next: &LosslessValue) {
        self.evidence
            .model_authority_changed_lossless(previous, next)
    }
    fn runtime_provider_settings_changed_lossless(
        &self,
        previous: &LosslessValue,
        next: &LosslessValue,
    ) {
        self.evidence
            .runtime_provider_settings_changed_lossless(previous, next)
    }
    fn computer_use_enabled_changed(&self, enabled: bool) {
        self.computer_use.computer_use_enabled_changed(enabled)
    }
}

/// Retain the returned subscription with the host lifecycle. The listener uses
/// a weak reference so the updates service cannot keep a withdrawn runtime alive.
pub fn connect_updates_to_computer_use(
    updates: &Arc<NativeUpdateService>,
    runtime: &Arc<ComputerUseRuntime>,
) -> Subscription {
    let weak = Arc::downgrade(runtime);
    let subscription = updates.subscribe_remote_features(Arc::new(move |_| {
        if let Some(runtime) = weak.upgrade() {
            runtime.remote_features_changed();
        }
    }));
    runtime.remote_features_changed();
    subscription
}

pub struct NativeCleanupSignals {
    local_enabled: bool,
    updates: Arc<NativeUpdateService>,
    interactive: Arc<dyn Fn() -> bool + Send + Sync>,
    requests: Arc<dyn Fn() -> u64 + Send + Sync>,
}
impl NativeCleanupSignals {
    /// These two observations come from the shell's live request counter and
    /// Studio-ready signal. No fallback counter or sidecar request is used.
    pub fn new(
        local_override: Option<&str>,
        updates: Arc<NativeUpdateService>,
        interactive: Arc<dyn Fn() -> bool + Send + Sync>,
        requests: Arc<dyn Fn() -> u64 + Send + Sync>,
    ) -> Self {
        let whitespace = |ch: char| matches!(ch,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}');
        Self {
            local_enabled: !local_override
                .is_some_and(|value| value.trim_matches(whitespace) == "0"),
            updates,
            interactive,
            requests,
        }
    }
}
impl CleanupSignals for NativeCleanupSignals {
    fn enabled(&self) -> bool {
        self.local_enabled && !self.updates.is_feature_disabled("diskCleanup")
    }
    fn interactive(&self) -> bool {
        (self.interactive)()
    }
    fn requests_in_flight(&self) -> u64 {
        (self.requests)()
    }
}
