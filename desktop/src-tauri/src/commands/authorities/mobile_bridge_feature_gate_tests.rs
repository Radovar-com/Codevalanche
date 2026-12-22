// The phone companion preview flag in front of the mobile bridge (owner,
// 17 Oct 2026); included from `mobile_bridge.rs`'s test module.
use super::*;

/// The owner's phone companion choice, written the way the sidecar writes it.
fn write_phone_companion_choice(profile: &Path, enabled: bool) {
    std::fs::write(
        crate::feature_flags::feature_flags_path(profile),
        json!({ "schema": "codevalanche.feature-flags@1", "flags": { "phoneCompanion": enabled } }).to_string(),
    )
    .expect("feature flags");
}

fn nodeless_profile_config(profile: &Path) -> MobileBridgeConfig {
    let mut config = profile_config(profile);
    config.in_process_host = None;
    config
}

/// PHONE COMPANION OFF: a standing decision is held dormant at launch. No
/// helper, no listener, every command a typed refusal, and nothing on disk
/// changes; the flag coming back brings the decision back.
#[test]
fn the_phone_companion_flag_off_keeps_a_standing_decision_dormant_at_launch() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    write_paired_device(profile.path());
    let registry_before = std::fs::read(registry_path(profile.path())).expect("registry");
    assert!(write_access_enabled(&settings, true));
    write_phone_companion_choice(profile.path(), false);

    let authority = MobileBridgeAuthorityImpl::create(nodeless_profile_config(profile.path()));
    assert!(!authority.access_enabled(), "the flag was off and the transport came up");
    assert_eq!(authority.host_lease(), None);
    for (path, request) in [
        ("mobileBridge.getState", Value::Null),
        ("mobileBridge.openPairing", Value::Null),
        ("mobileBridge.listDevices", Value::Null),
        ("mobileBridge.enable", Value::Null),
        ("mobileBridge.disable", Value::Null),
        ("mobileBridge.revokeDevice", json!({ "deviceId": "dev_0123456789abcdef" })),
        (
            "mobileBridge.renameDevice",
            json!({ "deviceId": "dev_0123456789abcdef", "name": "Renamed" }),
        ),
        ("mobileBridge.revokeAllDevices", Value::Null),
        ("mobileBridge.approveDevice", json!({ "deviceId": "dev_0123456789abcdef" })),
    ] {
        let refused = authority.invoke(path, &request);
        assert_eq!(refused, json!({ "ok": false, "error": "feature_disabled" }), "{path}");
    }
    assert_eq!(authority.host_lease(), None, "a refused command spawned a helper");
    assert!(read_access_enabled(&settings), "the dormant decision was erased");
    assert_eq!(
        std::fs::read(registry_path(profile.path())).expect("registry"),
        registry_before,
        "the pairings changed while the feature was off"
    );

    // Back on: the durable decision returns through the normal start path.
    write_phone_companion_choice(profile.path(), true);
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_ne!(state["error"], json!("feature_disabled"), "{state}");
    assert!(authority.access_enabled(), "the decision did not come back with the flag");
    assert_eq!(state["deviceCount"], json!(1), "{state}");
    authority.shutdown();
}

/// PHONE COMPANION SWITCHED OFF AT RUNTIME: the transport is suspended
/// without persisting anything, and resumes when the switch comes back.
#[test]
fn switching_the_phone_companion_off_suspends_without_persisting() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    write_paired_device(profile.path());
    let authority = authority_for_test(nodeless_profile_config(profile.path()), free_port());
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);

    let enabled = authority.invoke("mobileBridge.enable", &Value::Null);
    assert_eq!(enabled["ok"], json!(true), "{enabled}");
    assert!(authority.access_enabled());
    assert!(read_access_enabled(&settings), "a paired install's enable is durable");

    write_phone_companion_choice(profile.path(), false);
    let refused = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(refused, json!({ "ok": false, "error": "feature_disabled" }));
    assert!(!authority.access_enabled(), "the transport stayed up behind the flag");
    assert!(matches!(&*authority.core.slot.lock().expect("slot"), Slot::Disabled));
    assert_eq!(authority.host_lease(), None);
    assert!(read_access_enabled(&settings), "suspending persisted an OFF");

    write_phone_companion_choice(profile.path(), true);
    let _ = authority.invoke("mobileBridge.getState", &Value::Null);
    assert!(authority.access_enabled(), "the decision did not resume");
    authority.shutdown();
}

/// A dormant decision does not outlive an account change: it must not
/// wake up for the next account when the flag comes back.
#[test]
fn an_account_change_settles_a_decision_the_phone_companion_flag_holds_dormant() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    assert!(write_access_enabled(&settings, true));
    write_phone_companion_choice(profile.path(), false);
    let authority = MobileBridgeAuthorityImpl::create(nodeless_profile_config(profile.path()));
    assert!(!authority.access_enabled());

    authority.close_for_account_transition();
    assert!(!read_access_enabled(&settings), "the dormant decision survived the account change");
    write_phone_companion_choice(profile.path(), true);
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(state["accessEnabled"], json!(false), "{state}");
    authority.shutdown();
}

/// SEVERAL PCS (18 Dec 2026): `remotePcs` on with `phoneCompanion` off keeps
/// the listener: a standing decision starts at launch, `enable` works, and the
/// bridge accepts PCs while it still refuses phones. Both off: down again.
#[test]
fn remote_pcs_alone_keeps_the_listener_and_phones_stay_refused() {
    let profile = tempfile::tempdir().expect("profile");
    let settings = preferences_path(profile.path());
    write_paired_device(profile.path());
    assert!(write_access_enabled(&settings, true));
    write_phone_companion_choice(profile.path(), false);
    crate::feature_flags::test_seam::set_remote_pcs(profile.path(), true);

    // At launch: not dormant.
    let launched = MobileBridgeAuthorityImpl::create(nodeless_profile_config(profile.path()));
    assert!(launched.access_enabled(), "remotePcs alone left the standing decision dormant");
    launched.shutdown();

    let authority = authority_for_test(nodeless_profile_config(profile.path()), free_port());
    *authority.core.slot.lock().expect("slot") = Slot::Disabled;
    authority.core.access_enabled.store(false, Ordering::SeqCst);
    let enabled = authority.invoke("mobileBridge.enable", &Value::Null);
    assert_eq!(enabled["ok"], json!(true), "{enabled}");
    assert!(authority.access_enabled());
    let state = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_ne!(state["error"], json!("feature_disabled"), "{state}");

    // What the running bridge accepts, per request: PCs yes, phones no.
    let kinds = codevalanche_phone_bridge::pairing::DeviceKindGate::kinds(&rust_host::ProfileDeviceKinds::new(profile.path()));
    assert_eq!(kinds, codevalanche_phone_bridge::pairing::DeviceKinds { phones: false, pcs: true });

    // Both off: suspended without persisting, as for the phone flag alone.
    crate::feature_flags::test_seam::set_remote_pcs(profile.path(), false);
    let refused = authority.invoke("mobileBridge.getState", &Value::Null);
    assert_eq!(refused, json!({ "ok": false, "error": "feature_disabled" }));
    assert!(!authority.access_enabled());
    assert_eq!(authority.host_lease(), None);
    assert!(read_access_enabled(&settings), "suspending persisted an OFF");

    crate::feature_flags::test_seam::set_remote_pcs(profile.path(), true);
    let _ = authority.invoke("mobileBridge.getState", &Value::Null);
    assert!(authority.access_enabled(), "the decision did not resume with remotePcs");
    crate::feature_flags::test_seam::set_remote_pcs(profile.path(), false);
    authority.shutdown();
}
