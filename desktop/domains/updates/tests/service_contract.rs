mod common;
use common::*;
use serde_json::json;
use std::fs;

#[test]
fn shared_check_download_status_and_shell_metadata_agree() {
    let root = Root::new();
    let (service, _) = service(&root, body());
    assert!(service.check().ok);
    assert_eq!(service.snapshot()["status"], "available");
    assert_eq!(service.status_json()["latestVersion"], "1.2.0");
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install");
    let dir = root.0.join("updates/1.2.0");
    assert_eq!(fs::read(dir.join("Creator Setup.exe")).unwrap(), PAYLOAD);
    assert!(!dir.join("installer.part").exists());
    let metadata: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("download.json")).unwrap()).unwrap();
    assert_eq!(
        metadata["schema"],
        "codevalanche-desktop-update-download-v1"
    );
    assert_eq!(metadata["phase"], "ready_to_install");
    assert!(metadata.get("signerPins").is_none());
    assert_eq!(metadata["bytesDownloaded"], PAYLOAD.len());
    assert_eq!(
        service
            .handle_download("POST", &json!({"action":"bogus"}))
            .0,
        400
    );
    assert_eq!(
        service
            .handle_download("POST", &json!({"action":"bogus"}))
            .1["errorInfo"],
        json!({"code":"unsupported_update_action","area":"updates","messageKey":"errors.updates.invalid","retryable":false})
    );
    assert_eq!(
        service.handle_download("GET", &json!(null)).1["state"],
        service.snapshot()
    );
}

#[test]
fn malformed_signed_minimum_never_bypasses_zero_percent_rollout() {
    for minimum in ["1.1.0+", "1.1.0++dev", "1.1.0-a+b", "1.1.0-\u{e9}"] {
        let root = Root::new();
        let mut document = body();
        document["minimumVersion"] = json!(minimum);
        document["rollout"] = json!({"percent":0});
        let (service, _) = service(&root, document);
        assert_eq!(
            service.check().error.as_deref(),
            Some("update_feed_invalid"),
            "{minimum}"
        );
        assert_eq!(service.status_json()["available"], false);
    }
}

#[test]
fn high_water_advances_before_halt_and_replay_never_lifts_halt() {
    let root = Root::new();
    let mut halted = body();
    halted["updatesHalted"] = json!(true);
    let (service, transport) = service(&root, halted);
    assert_eq!(
        service.check().error.as_deref(),
        Some("update_halted_by_publisher")
    );
    assert!(root.0.join("updates/update-publisher-halt.json").exists());
    let high: serde_json::Value =
        serde_json::from_slice(&fs::read(root.0.join("updates/feed-high-water.json")).unwrap())
            .unwrap();
    assert_eq!(high["issuedAt"], "2026-10-28T10:00:00Z");
    let mut old = body();
    old["issuedAt"] = json!("2026-10-27T10:00:00Z");
    *transport.document.lock().unwrap() = sign(old).0;
    assert_eq!(
        service.check().error.as_deref(),
        Some("update_feed_invalid")
    );
    assert!(root.0.join("updates/update-publisher-halt.json").exists());
}

#[test]
fn rollout_gates_status_but_signed_minimum_bypasses_rollout() {
    let root = Root::new();
    let mut restricted = body();
    restricted["rollout"] = json!({"percent":0});
    let (service, transport) = service(&root, restricted.clone());
    assert!(service.check().ok);
    assert_eq!(service.snapshot()["status"], "up-to-date");
    assert_eq!(service.status_json()["available"], false);
    restricted["minimumVersion"] = json!("1.1.0");
    *transport.document.lock().unwrap() = sign(restricted).0;
    assert!(service.check().ok);
    assert_eq!(service.snapshot()["updateRequired"], true);
    assert_eq!(service.status_json()["available"], true);
}

#[test]
fn recovery_rechecks_disk_against_new_signed_candidate_and_clear_removes_staging_only() {
    let root = Root::new();
    let (service, _) = service(&root, body());
    let dir = root.0.join("updates/1.2.0");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("installer.part"), PAYLOAD).unwrap();
    assert!(service.check().ok);
    assert_eq!(service.snapshot()["status"], "ready_to_install");
    fs::write(dir.join("Creator Setup.exe"), b"tampered").unwrap();
    service.recover();
    assert_eq!(service.snapshot()["status"], "recovery-required");
    assert!(service.clear().ok);
    assert_eq!(service.snapshot()["status"], "available");
    assert!(!dir.join("Creator Setup.exe").exists());
    assert!(root.0.join("updates/feed-high-water.json").exists());
}

#[test]
fn unknown_idle_is_preserved_and_disabled_feed_has_no_fake_offer() {
    let root = Root::new();
    let config = creator_native_updates::UpdateConfig::new(root.0.join("updates"), "1.0.0");
    let service = creator_native_updates::NativeUpdateService::new(config);
    assert_eq!(service.idle_json()["status"], "unknown");
    assert!(service.idle_json()["unknownSources"].as_u64().unwrap() > 0);
    assert_eq!(
        service.check().error.as_deref(),
        Some("update_delivery_not_configured")
    );
    assert_eq!(service.snapshot()["enabled"], false);
}

#[test]
fn unreadable_highwater_is_feed_invalid_and_foreign_channel_never_moves_floor() {
    let root = Root::new();
    std::fs::create_dir_all(root.0.join("updates/feed-high-water.json")).unwrap();
    let (service, _) = service(&root, body());
    assert_eq!(
        service.check().error.as_deref(),
        Some("update_feed_invalid")
    );
    let root = Root::new();
    let mut document = body();
    document["channel"] = json!("dev");
    let (service, _) = common::service(&root, document);
    assert_eq!(
        service.check().error.as_deref(),
        Some("update_channel_mismatch")
    );
    assert!(!root.0.join("updates/feed-high-water.json").exists());
}

/// The replay floor is a convenience file in the profile: anyone who could
/// damage it could also delete it, which simply starts a new floor. A floor
/// whose bytes no longer parse (a torn write after a power cut, a disk error,
/// an antivirus quarantine stub) used to fail every check with
/// `update_feed_invalid` forever, so the person never received another update.
/// It is now rebuilt from the next verified feed, and replay protection works
/// again from there.
#[test]
fn a_corrupt_high_water_file_never_blocks_updates_for_good() {
    for damaged in [
        &b""[..],
        &b"\0\0\0\0\0\0\0\0"[..],
        &b"{\"issuedAt\":\"2026-10-2"[..],
        &b"{}"[..],
        &b"{\"issuedAt\":\"not a time\"}"[..],
    ] {
        let root = Root::new();
        fs::create_dir_all(root.0.join("updates")).unwrap();
        fs::write(root.0.join("updates/feed-high-water.json"), damaged).unwrap();
        let (service, transport) = service(&root, body());
        let outcome = service.check();
        assert!(outcome.ok, "{damaged:?}: {:?}", outcome.error);
        assert_eq!(service.snapshot()["status"], "available", "{damaged:?}");
        let high: serde_json::Value = serde_json::from_slice(
            &fs::read(root.0.join("updates/feed-high-water.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(high["issuedAt"], "2026-10-28T10:00:00Z", "{damaged:?}");

        let mut old = body();
        old["issuedAt"] = json!("2026-10-27T10:00:00Z");
        *transport.document.lock().unwrap() = sign(old).0;
        assert_eq!(
            service.check().error.as_deref(),
            Some("update_feed_invalid"),
            "{damaged:?}: the rebuilt floor refuses a replayed older feed again"
        );
    }
}

#[test]
fn unwritable_installation_id_keeps_process_rollout_working_without_widening() {
    let root = Root::new();
    std::fs::create_dir_all(root.0.join("updates/installation-id.json")).unwrap();
    let mut document = body();
    document["rollout"] = json!({"percent":0});
    let (service, _) = service(&root, document);
    assert!(service.check().ok);
    assert_eq!(service.snapshot()["status"], "up-to-date");
    assert!(service.check().ok);
    assert_eq!(service.handle_status().1["status"]["available"], false);
}

/// Update risk 4 (audit 8 Nov 2026): a feed signed with a clock far in the
/// future used to raise the replay floor to that date, after which every
/// honest feed looked "older" and was refused: nobody got an update again.
#[test]
fn a_feed_from_the_future_never_raises_the_replay_floor() {
    let root = Root::new();
    let mut future = body();
    future["issuedAt"] = json!("2099-01-01T00:00:00Z");
    let (service, transport) = service(&root, future);
    assert!(service.check().ok, "the signed feed itself is still usable");
    assert!(
        !root.0.join("updates/feed-high-water.json").exists(),
        "a future issuedAt must not become the floor"
    );
    *transport.document.lock().unwrap() = sign(body()).0;
    let outcome = service.check();
    assert!(outcome.ok, "the next honest feed is accepted: {:?}", outcome.error);
    let high: serde_json::Value =
        serde_json::from_slice(&fs::read(root.0.join("updates/feed-high-water.json")).unwrap()).unwrap();
    assert_eq!(high["issuedAt"], "2026-10-28T10:00:00Z");
}

#[test]
fn a_floor_already_raised_into_the_future_heals_and_still_refuses_replays() {
    let root = Root::new();
    fs::create_dir_all(root.0.join("updates")).unwrap();
    fs::write(root.0.join("updates/feed-high-water.json"), br#"{"issuedAt":"2099-01-01T00:00:00Z"}"#).unwrap();
    let (service, transport) = service(&root, body());
    let outcome = service.check();
    assert!(outcome.ok, "{:?}", outcome.error);
    let high: serde_json::Value =
        serde_json::from_slice(&fs::read(root.0.join("updates/feed-high-water.json")).unwrap()).unwrap();
    assert_eq!(high["issuedAt"], "2026-10-28T10:00:00Z");
    let mut old = body();
    old["issuedAt"] = json!("2026-10-27T10:00:00Z");
    *transport.document.lock().unwrap() = sign(old).0;
    assert_eq!(service.check().error.as_deref(), Some("update_feed_invalid"));
}

#[test]
fn a_signed_expiry_refuses_an_outdated_feed_and_is_optional() {
    let root = Root::new();
    let mut expired = body();
    expired["expiresAt"] = json!("2026-10-29T10:00:00Z");
    let (service, transport) = service(&root, expired);
    assert_eq!(service.check().error.as_deref(), Some("update_feed_expired"));
    assert!(!root.0.join("updates/feed-high-water.json").exists());

    let mut valid = body();
    valid["expiresAt"] = json!("2099-01-01T00:00:00Z");
    *transport.document.lock().unwrap() = sign(valid).0;
    assert!(service.check().ok);

    let mut malformed = body();
    malformed["expiresAt"] = json!("soon");
    *transport.document.lock().unwrap() = sign(malformed).0;
    assert_eq!(service.check().error.as_deref(), Some("update_feed_invalid"));
}
