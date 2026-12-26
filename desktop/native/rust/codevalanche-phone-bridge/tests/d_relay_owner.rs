//! Ports of desktop/bridge/__tests__/companion-relay-host.test.mjs (the owner
//! config, epochs store and lan_relay parts that live in part d).

use codevalanche_phone_bridge::relay::crypto::KeyKind;
use codevalanche_phone_bridge::relay::owner::*;
use codevalanche_phone_bridge::relay::stores::*;
use serde_json::json;
use std::fs;

fn config() -> serde_json::Value {
    json!({"enabled": true, "url": "wss://controlled.invalid/v1/companion-relay/owner-room", "roomId": "owner-room", "hostToken": "h".repeat(43)})
}

#[test]
fn owner_relay_config_is_absent_off_by_default_and_rejects_aliased_or_extra_secret_input() {
    let root = tempfile::tempdir().unwrap();
    let registry = root.path().join("devices.json");
    let file = root.path().join(COMPANION_RELAY_OWNER_CONFIG_FILE);
    assert_eq!(read_companion_relay_owner_config(&registry), Ok(None));
    fs::write(&file, r#"{"enabled":false}"#).unwrap();
    assert_eq!(read_companion_relay_owner_config(&registry), Ok(None));
    let mut extra = config();
    extra["apiKey"] = "forbidden".into();
    fs::write(&file, extra.to_string()).unwrap();
    assert_eq!(read_companion_relay_owner_config(&registry), Err(OWNER_CONFIG_INVALID));
    fs::write(&file, config().to_string()).unwrap();
    let read = read_companion_relay_owner_config(&registry).unwrap().unwrap();
    assert_eq!(read.room_id, "owner-room");
    assert_eq!(read.host_token, "h".repeat(43));
    assert!(!format!("{read:?}").contains(&"h".repeat(43)), "Debug never prints the token");
    fs::hard_link(&file, root.path().join("fixture-alias")).unwrap();
    assert_eq!(read_companion_relay_owner_config(&registry), Err(OWNER_CONFIG_INVALID));
}

#[test]
fn owner_url_is_exact_canonical_phone_spelling_before_public_relay_metadata_can_be_published() {
    let root = tempfile::tempdir().unwrap();
    let registry = root.path().join("devices.json");
    let file = root.path().join(COMPANION_RELAY_OWNER_CONFIG_FILE);
    let base = config()["url"].as_str().unwrap().to_string();
    for url in ["wss://CONTROLLED.example:443/v1/companion-relay/owner-room".to_string(), format!("{base}#"), format!(" {base}"), format!("{base}?token=x")] {
        let mut c = config();
        c["url"] = url.clone().into();
        fs::write(&file, c.to_string()).unwrap();
        assert_eq!(read_companion_relay_owner_config(&registry), Err(OWNER_CONFIG_INVALID), "{url}");
    }
    fs::write(&file, config().to_string()).unwrap();
    assert_eq!(read_companion_relay_owner_config(&registry).unwrap().unwrap().host_token, "h".repeat(43));
}

#[test]
fn first_enable_provisions_a_private_derived_relay_room_once_and_never_rewrites_an_existing_owner_file() {
    let root = tempfile::tempdir().unwrap();
    let registry = root.path().join("devices.json");
    let file = root.path().join(COMPANION_RELAY_OWNER_CONFIG_FILE);
    let origin = "wss://relay.controlled.invalid";
    for bad in ["", "https://relay.controlled.invalid", "wss://relay.controlled.invalid/path", "wss://user:pw@relay.controlled.invalid", "not a url"] {
        assert_eq!(ensure_companion_relay_owner_config(&registry, bad), Ok(false), "{bad}");
    }
    assert!(!file.exists());
    assert_eq!(ensure_with_random(&registry, origin, |b| b.fill(7)), Ok(true));
    let created = read_companion_relay_owner_config(&registry).unwrap().unwrap();
    use base64::Engine as _;
    let token = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([7u8; 32]);
    assert_eq!(created.host_token, token);
    assert_eq!(created.room_id, derive_companion_relay_room_id(&token).unwrap());
    assert_eq!(created.url, format!("{origin}/v1/companion-relay/{}", created.room_id));
    // Same bytes the Node writer produced (key order enabled,url,roomId,hostToken).
    let text = fs::read_to_string(&file).unwrap();
    assert!(text.starts_with(r#"{"enabled":true,"url":"#), "{text}");
    assert_eq!(ensure_companion_relay_owner_config(&registry, "wss://other.controlled.invalid"), Ok(false));
    assert_eq!(read_companion_relay_owner_config(&registry).unwrap().unwrap(), created);
    fs::write(&file, r#"{"enabled":false}"#).unwrap();
    assert_eq!(ensure_companion_relay_owner_config(&registry, origin), Ok(false));
    assert_eq!(fs::read_to_string(&file).unwrap(), r#"{"enabled":false}"#);
}

/// A power cut or a full disk between creating the file and writing it.
#[test]
fn a_first_enable_that_was_cut_short_is_provisioned_again_and_an_owners_own_bytes_are_kept() {
    let root = tempfile::tempdir().unwrap();
    let registry = root.path().join("devices.json");
    let file = root.path().join(COMPANION_RELAY_OWNER_CONFIG_FILE);
    let origin = "wss://relay.controlled.invalid";
    for cut in [&b""[..], &[0u8; 200][..]] {
        fs::write(&file, cut).unwrap();
        assert_eq!(ensure_with_random(&registry, origin, |b| b.fill(9)), Ok(true), "{} bytes", cut.len());
        assert!(read_companion_relay_owner_config(&registry).unwrap().is_some());
        assert_eq!(ensure_companion_relay_owner_config(&registry, origin), Ok(false), "once");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1, "no temporary file stays");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }
    fs::write(&file, "{\"enabled\":tru").unwrap();
    assert_eq!(ensure_companion_relay_owner_config(&registry, origin), Ok(false));
    assert_eq!(fs::read_to_string(&file).unwrap(), "{\"enabled\":tru");
}

#[test]
fn epochs_are_persisted_from_actual_key_fingerprints_with_durable_deletion_tombstones_and_no_secret_storage() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("epochs.sqlite");
    let now = codevalanche_phone_bridge::audit::now_ms();
    let device = EpochDevice { device_id: "dev_owned".into(), secret: "a".repeat(64) };
    let nonce = "b".repeat(64);
    let store = RelayEpochs::open(&file).unwrap();
    let first = store.descriptors("owner-room", &[device.clone()], Some(&EpochPending { nonce: nonce.clone(), expires_at: now + 240_000 })).unwrap();
    assert_eq!(first[0].epoch, 1);
    assert_eq!(first[1].key_kind, KeyKind::Pair);
    assert!(first[1].device_id.starts_with("pair_"));
    let (qr_id, qr_epoch) = (first[1].device_id.clone(), first[1].epoch);
    store.close();
    let restarted = RelayEpochs::open(&file).unwrap();
    let again = restarted.descriptors("owner-room", &[device.clone()], Some(&EpochPending { nonce: nonce.clone(), expires_at: now + 230_000 })).unwrap();
    assert_eq!(again[1].epoch, qr_epoch);
    assert_eq!(again[1].device_id, qr_id);
    restarted.revoke("dev_owned").unwrap();
    assert_eq!(restarted.descriptors("owner-room", &[device.clone()], None).unwrap()[0].epoch, 2);
    assert_eq!(restarted.descriptors("owner-room", &[EpochDevice { secret: "c".repeat(64), ..device.clone() }], None).unwrap()[0].epoch, 3);
    assert_eq!(restarted.descriptors("owner-room", &[], None).unwrap().len(), 0);
    restarted.close();
    for path in [file.clone(), root.path().join("epochs.sqlite-wal")] {
        if let Ok(bytes) = fs::read(&path) {
            assert!(!bytes.windows(64).any(|w| w == device.secret.as_bytes()));
            assert!(!bytes.windows(64).any(|w| w == nonce.as_bytes()));
        }
    }
}

#[test]
fn pair_route_id_matches_the_node_derivation() {
    // sha256(JSON.stringify(['Codevalanche companion QR route v1','owner-room','b'*64])) computed by Node.
    let id = pair_device_id("owner-room", &"b".repeat(64));
    assert!(id.starts_with("pair_") && id.len() == 53);
    let expected = codevalanche_phone_bridge::relay::crypto::sha256_hex(
        format!(r#"["Codevalanche companion QR route v1","owner-room","{}"]"#, "b".repeat(64)).as_bytes(),
    );
    assert_eq!(&id[5..], &expected[..48]);
}

#[test]
fn a_qr_pair_key_is_registered_to_expire_inside_the_relay_300_s_ceiling_even_when_the_pairing_window_is_the_full_300_s() {
    let root = tempfile::tempdir().unwrap();
    let store = RelayEpochs::open(&root.path().join("epochs.sqlite")).unwrap();
    let pairing = EpochPending { nonce: "d".repeat(64), expires_at: codevalanche_phone_bridge::audit::now_ms() + 300_000 };
    let first = store.descriptors("owner-room", &[], Some(&pairing)).unwrap().remove(0);
    let again = store.descriptors("owner-room", &[], Some(&pairing)).unwrap().remove(0);
    assert_eq!(first.key_kind, KeyKind::Pair);
    // The relay refuses expiresAtMs > its own now + 300000.
    assert!(first.expires_at_ms.unwrap() <= pairing.expires_at - 30_000);
    assert_eq!(again.expires_at_ms, first.expires_at_ms, "stable across syncs (a change is an epoch conflict at the relay)");
    assert_eq!(again.epoch, first.epoch);
    store.close();
}
