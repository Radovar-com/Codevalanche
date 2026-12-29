//! The files in `fixtures/written_by_1_1_90` came out of version 1.1.90's own
//! writers (with fixed bytes for its secrets). An update must keep every
//! paired phone, browser and PC, and the activity they left.

#[path = "b_support/shell_validators.rs"]
mod shell_validators;

use std::path::Path;

use codevalanche_phone_bridge::audit::{AuditFields, BridgeAuditLog};
use codevalanche_phone_bridge::push::{resolve_push_tokens_path, PushTokenStore};
use codevalanche_phone_bridge::registry::{BridgeDevices, BridgeDevicesConfig};
use codevalanche_phone_bridge::relay::owner::{ensure_companion_relay_owner_config, read_companion_relay_owner_config};
use serde_json::json;

const PHONE: &str = "dev_0101010101010101";

fn profile() -> tempfile::TempDir {
    let from = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/written_by_1_1_90");
    let profile = tempfile::tempdir().unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        std::fs::copy(entry.path(), profile.path().join(entry.file_name())).unwrap();
    }
    profile
}

#[test]
fn every_paired_device_is_still_paired_with_what_it_may_do() {
    let profile = profile();
    let path = profile.path().join("devices.json");
    let devices = BridgeDevices::new(BridgeDevicesConfig::new(&path));
    assert_eq!(devices.hydrate().unwrap(), 4);
    let rows: Vec<_> = json!(devices.list_devices())
        .as_array()
        .unwrap()
        .iter()
        .map(|row| json!([row["deviceId"], row["name"], row["deviceKind"], devices.awaiting_approval(row["deviceId"].as_str().unwrap())]))
        .collect();
    assert_eq!(
        json!(rows),
        json!([
            [PHONE, "Phone \u{1f4f1}", "phone", false],
            ["dev_0202020202020202", "Old browser", null, false],
            ["dev_0303030303030303", "Second PC", "pc", false],
            ["dev_0404040404040404", "Waiting PC", "pc", true],
        ])
    );
    // A save by this version changes only what was asked for.
    let secret = |id: &str| devices.registry_snapshot().find(id).unwrap().secret.clone();
    let before = secret(PHONE);
    devices.rename_device(PHONE, &json!("Renamed")).unwrap();
    let again = BridgeDevices::new(BridgeDevicesConfig::new(&path));
    assert_eq!(again.hydrate().unwrap(), 4);
    assert_eq!(again.registry_snapshot().find(PHONE).unwrap().secret, before);
}

#[tokio::test]
async fn the_push_token_and_the_relay_room_stay_the_same() {
    let profile = profile();
    let registry = profile.path().join("devices.json");
    let push = PushTokenStore::new(resolve_push_tokens_path(&registry)).list().await.unwrap();
    assert_eq!((push.len(), push[0].device_id.as_str(), push[0].platform.as_str()), (1, PHONE, "ios"));
    let room = read_companion_relay_owner_config(&registry).unwrap().unwrap().room_id;
    assert!(!ensure_companion_relay_owner_config(&registry, "wss://relay.example").unwrap(), "the room phones know was replaced");
    assert_eq!(read_companion_relay_owner_config(&registry).unwrap().unwrap().room_id, room);
}

/// 1.1.90 wrote whole texts; one longer than the shell reads hid the page.
#[test]
fn the_activity_page_opens_and_goes_on_from_the_old_entries() {
    let profile = profile();
    let log = BridgeAuditLog::new(profile.path().join("audit-log.jsonl"));
    let shown = || shell_validators::audit_ok(log.read(None).to_json().as_object().unwrap());
    let read = log.read(None);
    assert_eq!((read.ok, read.chain_valid, read.total), (true, true, 6));
    assert!(shown(), "{:?}", read.entries);
    let next = AuditFields { device_id: Some(PHONE.into()), outcome: "write_relayed".into(), ..Default::default() };
    log.append(&next).unwrap();
    let read = log.read(None);
    assert_eq!((read.ok, read.total), (true, 7));
    assert!(shown());
}
