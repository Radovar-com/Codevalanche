#[path = "../../updates/tests/common/mod.rs"]
mod common;
use codevalanche_computer_use_domain::*;
use codevalanche_desktop_domain_api::*;
use codevalanche_desktop_host_domain::{cleanup::CleanupSignals, feature_flags::FeatureFlagsOwner};
use codevalanche_settings_domain::{NoRuntimeEvidence, SettingsProjection};
use creator_native_updates::NativeUpdateService;
use serde_json::json;
use std::sync::Arc;
#[test]
fn settings_and_verified_feature_changes_reach_the_same_runtime_and_cleanup_owner() {
    let root = common::Root::new();
    let mut document = common::body();
    document["remoteFeatures"] = json!({"computerUse":"disabled","phoneCompanion":"disabled","diskCleanup":"disabled","issuedAt":"2026-10-28T11:00:00Z"});
    document.sort_all_objects();
    let (document, key) = common::sign(document);
    let updates = NativeUpdateService::new_for_test(
        common::config(&root),
        vec![key],
        common::MemoryTransport::new(document),
    );
    let remote = updates.clone();
    let host =
        NativeHost::with_backend::<codevalanche_computer_use_host::UnavailableBackend>(|| {
            panic!("disabled host cannot start")
        });
    let runtime = ComputerUseRuntime::new(
        host,
        Arc::new(|| Ok(false)),
        Arc::new(move || Ok(remote.is_feature_disabled("computerUse"))),
        Collaborators::default(),
    );
    let projection = SharedSettingsProjection::new(Arc::new(NoRuntimeEvidence), runtime.clone());
    projection.computer_use_enabled_changed(true);
    assert_eq!(
        runtime.read_snapshot().authority.preference_enabled,
        Some(true)
    );
    let _subscription = connect_updates_to_computer_use(&updates, &runtime);
    let cleanup =
        NativeCleanupSignals::new(None, updates.clone(), Arc::new(|| true), Arc::new(|| 0));
    assert!(cleanup.enabled());
    assert!(updates.check().ok);
    assert_eq!(
        runtime.read_snapshot().authority.preference_enabled,
        Some(false)
    );
    assert!(!cleanup.enabled());
    let flags = FeatureFlagsOwner::new(
        Some(root.0.join("feature-flags.json")),
        None,
        Arc::new(UpdateFeatureSignals(updates)),
    );
    assert_eq!(
        flags.handle("GET", "").unwrap().body["flags"]["phoneCompanion"]["remotelyDisabled"],
        true
    );
}
