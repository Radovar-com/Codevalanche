//! Ports of the registry tests: bridge.test.mjs (enrolment, names, revoke,
//! malformed records, last-seen, failed durable revocation), device-platform
//! .test.mjs, and device-management.test.mjs from opus/dispozitive-17d
//! (rename, revoke all, deviceKind in the list, old files stay readable).
mod b_support;

use std::sync::{atomic::AtomicUsize, Arc, Mutex};

use b_support::*;
use codevalanche_phone_bridge::compose::components::RegistryAdapter;
use codevalanche_phone_bridge::listener::components::PairingRegistry as _;
use codevalanche_phone_bridge::pairing::{DeviceKinds, PairEnvironment, PairRequest};
use codevalanche_phone_bridge::registry::host::*;
use codevalanche_phone_bridge::registry::*;
use serde_json::{json, Value};

fn enrol(name: &str, platform: Option<DevicePlatform>) -> Enrolment {
    enrol_device(&create_empty_device_registry(), Some(&json!(name)), platform, None, 5, &FixedEntropy { byte: 7, integer: 0 })
}

// ── enrolment (bridge.test.mjs) ─────────────────────────────────────────────

#[test]
fn enrolling_a_device_yields_a_high_entropy_secret_and_never_mutates_the_input() {
    let registry = create_empty_device_registry();
    let enrolment = enrol_device(&registry, Some(&json!("iPhone")), None, None, 5, &OsEntropy);
    assert!(registry.devices.is_empty(), "the original registry must be untouched");
    assert_eq!(enrolment.registry.devices.len(), 1);
    assert!(enrolment.device_id.starts_with("dev_") && enrolment.device_id.len() == 20);
    assert_eq!(enrolment.device_secret.len(), 64);
    let device = &enrolment.registry.devices[0];
    assert_eq!((device.created_at.as_i64(), device.last_seen_at.as_i64()), (Some(5), Some(5)));
    assert_eq!(device.device_kind, DeviceKind::Legacy);
}

#[derive(serde::Deserialize)]
struct Segment {
    text: String,
    repeat: usize,
}

#[derive(serde::Deserialize)]
struct NameCase {
    label: String,
    input: Vec<Segment>,
    expected: Vec<Segment>,
}

#[test]
fn enrolled_device_names_stay_inside_the_shared_utf16_contract() {
    let corpus: Value =
        serde_json::from_str(include_str!("../../../../src-tauri/tests/mobile-bridge-result-parity.json")).unwrap();
    let cases: Vec<NameCase> = serde_json::from_value(corpus["deviceNameCases"].clone()).unwrap();
    assert!(cases.len() >= 10);
    let build = |segments: &[Segment]| segments.iter().map(|segment| segment.text.repeat(segment.repeat)).collect::<String>();
    for case in cases {
        let produced = normalize_device_name(Some(&json!(build(&case.input))));
        assert_eq!(produced, build(&case.expected), "{}", case.label);
        assert!(produced.encode_utf16().count() <= 64, "{}", case.label);
    }
}

#[test]
fn enrolment_normalizes_unpaired_utf16_instead_of_persisting_it() {
    // A lone surrogate reaches Rust as NUL (see registry::text); both refuse.
    for hostile in [r#""\uD83D""#, r#""\uDE00""#, &format!(r#""{}\uD83D""#, "a".repeat(63)), &format!(r#""\uDE00{}""#, "a".repeat(63))] {
        let body = format!(r#"{{"name":{hostile}}}"#);
        let parsed = codevalanche_phone_bridge::registry::text::parse_js_json(body.as_bytes()).unwrap();
        assert_eq!(normalize_device_name(parsed.get("name")), UNNAMED_DEVICE, "{hostile}");
    }
    assert_eq!(normalize_device_name(Some(&json!(42))), UNNAMED_DEVICE);
    assert_eq!(normalize_device_name(None), UNNAMED_DEVICE);
    assert_eq!(normalize_device_name(Some(&json!("   "))), UNNAMED_DEVICE);
}

#[test]
fn a_revoked_device_is_gone_immediately() {
    let enrolment = enrol("old", None);
    assert!(revoke_device(&enrolment.registry, &enrolment.device_id).devices.is_empty());
}

#[test]
fn n91_pairing_enrols_with_full_rights_the_qr_pairing_is_the_authorization() {
    let enrolment = enrol("phone", None);
    let written = registry_to_json(&enrolment.registry);
    assert!(!written.contains("scopes"), "there is no rights list to narrow");
}

// ── the file (bridge.test.mjs, device-management.test.mjs) ──────────────────

fn persisted_device(overrides: Value) -> Value {
    let mut device = json!({
        "deviceId": format!("dev_{}", "a".repeat(16)),
        "name": "persisted phone",
        "secret": "b".repeat(64),
        "createdAt": 1_000,
        "lastSeenAt": 2_000,
    });
    for (key, value) in overrides.as_object().unwrap() {
        device[key] = value.clone();
    }
    device
}

#[test]
fn a_malformed_device_record_is_skipped_on_load_and_the_file_is_never_rewritten() {
    let dir = temp_dir("shape");
    let path = dir.path().join("devices.json");
    let good = persisted_device(json!({}));
    let legacy = persisted_device(json!({ "deviceId": format!("dev_{}", "c".repeat(16)), "secret": "d".repeat(64), "scopes": ["mirror"] }));
    let id = |c: &str| format!("dev_{}", c.repeat(16));
    let mut malformed: Vec<String> = [
        persisted_device(json!({ "deviceId": id("e"), "secret": 12345 })),
        persisted_device(json!({ "deviceId": id("f"), "secret": null })),
        persisted_device(json!({ "deviceId": "dev_NOTHEXATALL01" })),
        persisted_device(json!({ "deviceId": format!("dev_{}", "a".repeat(15)) })),
        persisted_device(json!({ "deviceId": id("1"), "secret": "b".repeat(63) })),
        persisted_device(json!({ "deviceId": id("2"), "name": 7 })),
        persisted_device(json!({ "deviceId": id("3"), "createdAt": "yesterday" })),
        persisted_device(json!({ "deviceId": id("4"), "lastSeenAt": null })),
        persisted_device(json!({ "deviceId": id("5"), "deviceKind": "tablet" })),
        persisted_device(json!({ "deviceId": id("6"), "secret": "B".repeat(64) })),
        Value::Null,
        json!("dev_not_even_an_object"),
        json!(["dev_not_an_object_either"]),
    ]
    .iter()
    .map(Value::to_string)
    .collect();
    // Lone surrogates, as JSON.stringify would have written them.
    for (digit, name) in [("7", r"\uD83D"), ("8", r"\uDE00"), ("9", &format!(r"{}\uD83D", "a".repeat(63)))] {
        malformed.push(format!(
            r#"{{"deviceId":"{}","name":"{name}","secret":"{}","createdAt":1000,"lastSeenAt":2000}}"#,
            id(digit),
            "b".repeat(64)
        ));
    }
    malformed.push(good.to_string());
    malformed.push(legacy.to_string());
    let raw = format!(r#"{{"version":1,"devices":[{}]}}"#, malformed.join(",\n"));
    std::fs::write(&path, &raw).unwrap();

    let loaded = load_device_registry(&path);
    let ids: Vec<&str> = loaded.devices.iter().map(|device| device.device_id.as_str()).collect();
    assert_eq!(ids, [good["deviceId"].as_str().unwrap(), legacy["deviceId"].as_str().unwrap()], "only usable records survive");
    assert_eq!(std::fs::read_to_string(&path).unwrap(), raw, "the load must not rewrite the registry");
    // The retired field is kept, never required, never trusted.
    assert_eq!(loaded.devices[1].extra.get("scopes"), Some(&json!(["mirror"])));
}

#[test]
fn a_missing_or_corrupt_registry_loads_as_no_devices() {
    let dir = temp_dir("corrupt");
    let path = dir.path().join("devices.json");
    assert!(load_device_registry(&path).devices.is_empty());
    for junk in ["", "not json", "null", "[]", r#"{"devices":{}}"#, r#"{"version":1}"#, "\u{FEFF}{}"] {
        std::fs::write(&path, junk).unwrap();
        assert!(load_device_registry(&path).devices.is_empty(), "{junk:?}");
    }
}

/// A registry file as builds before deviceKind wrote it (device-management.test.mjs).
const OLD_DEVICE_ID: &str = "dev_0123456789abcdef";
const OTHER_DEVICE_ID: &str = "dev_fedcba9876543210";

fn old_registry_file() -> String {
    json!({
        "version": 1,
        "devices": [
            { "deviceId": OLD_DEVICE_ID, "name": "Pixel 8", "secret": "a".repeat(64), "createdAt": 1000, "lastSeenAt": 2000, "platform": "android" },
            { "deviceId": OTHER_DEVICE_ID, "name": "unnamed device", "secret": "b".repeat(64), "createdAt": 1100, "lastSeenAt": 2100, "scopes": ["read"] },
        ],
    })
    .to_string()
}

struct StateFixture {
    _dir: tempfile::TempDir,
    path: std::path::PathBuf,
    devices: Arc<BridgeDevices>,
    observer: Arc<RecordingObserver>,
    audit: Arc<RecordingAudit>,
    relay: Arc<FakeRelayEpochs>,
    ended: Arc<Mutex<Vec<String>>>,
}

struct EndRecorder(Arc<Mutex<Vec<String>>>);
impl DeviceConnections for EndRecorder {
    fn end_device_connections(&self, device_id: &str) {
        self.0.lock().unwrap().push(device_id.to_owned());
    }
}

fn state_fixture(file: Option<String>) -> StateFixture {
    let dir = temp_dir("devices");
    let path = dir.path().join("devices.json");
    if let Some(file) = file {
        std::fs::write(&path, file).unwrap();
    }
    let audit = Arc::new(RecordingAudit::default());
    let relay = Arc::new(FakeRelayEpochs::default());
    let ended = Arc::new(Mutex::new(Vec::new()));
    let mut config = config(path.clone(), ManualClock::new(10_000).clock());
    config.audit = Some(audit.clone());
    config.relay_epochs = Some(relay.clone());
    config.connections = Some(Arc::new(EndRecorder(ended.clone())));
    let devices = BridgeDevices::new(config);
    let observer = Arc::new(RecordingObserver::default());
    devices.subscribe(observer.clone());
    devices.hydrate().unwrap();
    StateFixture { _dir: dir, path, devices, observer, audit, relay, ended }
}

#[test]
fn an_old_registry_file_stays_readable_and_a_rename_persists_without_unpairing_anyone() {
    let f = state_fixture(Some(old_registry_file()));
    let listed: Vec<String> = f.devices.list_devices().iter().map(|device| device.device_id.clone()).collect();
    assert_eq!(listed, [OLD_DEVICE_ID, OTHER_DEVICE_ID]);
    assert_eq!(f.devices.rename_device(OLD_DEVICE_ID, &json!("Studio's Pixel")).unwrap(), RenameOutcome::Renamed { name: "Studio's Pixel".into() });
    let reloaded = load_device_registry(&f.path);
    assert_eq!(reloaded.devices.len(), 2, "nobody was unpaired by the rename");
    assert_eq!(reloaded.devices[0].name, "Studio's Pixel");
    assert_eq!(reloaded.devices[0].secret, "a".repeat(64));
    assert_eq!(reloaded.devices[1].name, "unnamed device");
    assert_eq!(reloaded.devices[1].extra.get("scopes"), Some(&json!(["read"])), "an old field is written back unchanged");
    assert_eq!(f.devices.list_devices()[0].name, "Studio's Pixel");
    // The file Node reads: version 1, two-space JSON, the load migration applied.
    let written: Value = serde_json::from_str(&std::fs::read_to_string(&f.path).unwrap()).unwrap();
    assert_eq!(written["version"], 1);
    assert_eq!(written["devices"][0]["deviceKind"], "phone");
    assert_eq!(written["devices"][1]["deviceKind"], "legacy");
    assert!(std::fs::read_to_string(&f.path).unwrap().starts_with("{\n  \"version\": 1,\n  \"devices\": [\n    {\n      \"deviceId\""));
}

#[test]
fn a_rename_refuses_an_invalid_name_or_an_unknown_device_and_writes_nothing() {
    let f = state_fixture(Some(old_registry_file()));
    let before = std::fs::read_to_string(&f.path).unwrap();
    assert_eq!(f.devices.rename_device(OLD_DEVICE_ID, &json!("bad\u{202E}name")).unwrap(), RenameOutcome::NameInvalid);
    assert_eq!(f.devices.rename_device("dev_0000000000000000", &json!("Fine")).unwrap(), RenameOutcome::NotFound);
    assert_eq!(std::fs::read_to_string(&f.path).unwrap(), before);
}

#[test]
fn a_rename_is_trimmed_and_refused_when_empty_too_long_or_carrying_control_or_direction_characters() {
    assert_eq!(normalize_device_rename(&json!("  Telefonul de birou  ")), Ok("Telefonul de birou".to_owned()));
    assert_eq!(normalize_device_rename(&json!("📱".repeat(32))), Ok("📱".repeat(32)));
    for hostile in [
        json!(""), json!("   "), json!("a".repeat(65)), json!("📱".repeat(33)), json!("tab\there"), json!("line\nbreak"),
        json!("nul\0"), json!("del\u{7f}"), json!("c1\u{85}"), json!("rtl\u{202E}override"), json!("isolate\u{2066}x"),
        json!(42), Value::Null, json!({}),
    ] {
        assert_eq!(normalize_device_rename(&hostile), Err("device_name_invalid"), "{hostile}");
    }
}

#[test]
fn rename_device_changes_only_the_name_and_leaves_the_secret_and_every_other_field_alone() {
    let enrolment = enrol("phone", Some(DevicePlatform::Ios));
    let renamed = rename_device(&enrolment.registry, &enrolment.device_id, "Kitchen iPad").unwrap();
    assert_eq!(enrolment.registry.devices[0].name, "phone");
    let mut expected = enrolment.registry.devices[0].clone();
    expected.name = "Kitchen iPad".into();
    assert_eq!(renamed.devices[0], expected);
    assert!(rename_device(&enrolment.registry, "dev_0000000000000000", "x").is_none(), "an unknown id changes nothing");
}

#[test]
fn the_device_list_says_whether_a_device_is_a_phone_or_a_browser_and_never_guesses_for_an_old_record() {
    let f = state_fixture(Some(old_registry_file()));
    let listed = serde_json::to_value(f.devices.list_devices()).unwrap();
    assert_eq!(listed[0]["deviceKind"], "phone", "a recorded platform makes it a phone");
    assert!(listed[1].get("deviceKind").is_none(), "an unclassified old record stays unclassified");
    assert!(listed.as_array().unwrap().iter().all(|device| device.get("secret").is_none()), "NEVER the secret");
}

#[test]
fn revoking_every_device_is_one_durable_write_and_tells_the_relay_about_each_device() {
    let f = state_fixture(Some(old_registry_file()));
    let outcome = f.devices.revoke_all_devices().unwrap();
    assert_eq!(outcome, RevokeAllOutcome { device_count: 0, revoked_device_ids: vec![OLD_DEVICE_ID.into(), OTHER_DEVICE_ID.into()] });
    assert!(load_device_registry(&f.path).devices.is_empty());
    let revoked: Vec<RegistryEvent> = f.observer.0.lock().unwrap().clone();
    assert_eq!(
        revoked,
        [RegistryEvent::Revoked { device_id: OLD_DEVICE_ID.into() }, RegistryEvent::Revoked { device_id: OTHER_DEVICE_ID.into() }]
    );
    assert_eq!(*f.relay.revoked.lock().unwrap(), [OLD_DEVICE_ID, OTHER_DEVICE_ID]);
    assert_eq!(*f.ended.lock().unwrap(), [OLD_DEVICE_ID, OTHER_DEVICE_ID], "each device's open connections end");
    assert_eq!(f.audit.0.lock().unwrap().len(), 2);
    assert_eq!(f.devices.revoke_all_devices().unwrap(), RevokeAllOutcome { device_count: 0, revoked_device_ids: vec![] });
}

#[test]
fn revocation_through_the_bridge_state_is_immediate_and_persisted() {
    let f = state_fixture(Some(old_registry_file()));
    assert!(f.devices.is_paired(OLD_DEVICE_ID));
    assert_eq!(f.devices.revoke_device(OLD_DEVICE_ID).unwrap(), RevokeOutcome::Revoked { device_count: 1 });
    assert!(!f.devices.is_paired(OLD_DEVICE_ID), "the very next signed request fails");
    let signed = Signed::new(OLD_DEVICE_ID, &"a".repeat(64), "GET", "/mirror/runs", 10_000, "");
    let verdict = f.devices.with_registry(|registry| {
        codevalanche_phone_bridge::pairing::verify_signed_request(registry, "GET", "/mirror/runs", "", &signed.headers(), 10_000).map(|_| ())
    });
    assert_eq!(verdict.unwrap_err().as_str(), "unknown_device");
    assert_eq!(f.devices.revoke_device(OLD_DEVICE_ID).unwrap(), RevokeOutcome::NotFound);
    assert_eq!(load_device_registry(&f.path).devices.len(), 1);
    assert_eq!(*f.relay.revoked.lock().unwrap(), [OLD_DEVICE_ID]);
    assert_eq!(*f.ended.lock().unwrap(), [OLD_DEVICE_ID]);
    let audit = f.audit.0.lock().unwrap();
    assert_eq!((audit[0].route_id, audit[0].outcome), ("device-management", "device_revoked"));
}

#[test]
fn a_failed_durable_revocation_leaves_live_and_restarted_authorization_intact() {
    let dir = temp_dir("revoke-fail");
    let path = dir.path().join("devices.json");
    std::fs::write(&path, old_registry_file()).unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let mut config = config(path.clone(), ManualClock::new(0).clock());
    let counter = attempts.clone();
    config.saver = Some(Arc::new(move |_, _| {
        counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Err(std::io::Error::other("injected registry write failure"))
    }));
    let devices = BridgeDevices::new(config);
    devices.hydrate().unwrap();
    let error = devices.revoke_device(OLD_DEVICE_ID).unwrap_err();
    assert!(error.to_string().contains("injected registry write failure"));
    assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(devices.is_paired(OLD_DEVICE_ID), "memory must not claim revocation when the durable write failed");
    assert!(load_device_registry(&path).contains(OLD_DEVICE_ID), "restart agrees with memory");
    assert_eq!(host_revoke_device(Some(&devices), &json!(OLD_DEVICE_ID), None), json!({ "ok": false, "error": "device_registry_revoke_failed" }));
}

// ── last seen (bridge.test.mjs) ─────────────────────────────────────────────

#[test]
fn an_active_devices_last_seen_is_persisted_once_the_stamp_has_drifted() {
    let dir = temp_dir("last-seen");
    let path = dir.path().join("devices.json");
    std::fs::write(&path, old_registry_file()).unwrap();
    let clock = ManualClock::new(1_000_000);
    let saves = Arc::new(AtomicUsize::new(0));
    let fail = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let logs = Arc::new(Logs::default());
    let mut config = config(path.clone(), clock.clock());
    config.log = logs.logger();
    let (count, failing) = (saves.clone(), fail.clone());
    config.saver = Some(Arc::new(move |path, registry| {
        count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if failing.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(std::io::Error::other("injected last-seen write failure"));
        }
        save_device_registry(path, registry)
    }));
    let devices = BridgeDevices::new(config);
    devices.hydrate().unwrap();
    let saves_now = || saves.load(std::sync::atomic::Ordering::SeqCst);
    let persisted = || load_device_registry(&path).find(OLD_DEVICE_ID).unwrap().last_seen_at.as_i64().unwrap();

    // The file says 2000; the first stamp is far past it and is saved once.
    devices.touch_device(OLD_DEVICE_ID);
    devices.touch_device(OLD_DEVICE_ID);
    devices.wait_for_background_saves();
    assert_eq!(saves_now(), 1, "a burst schedules one save");
    assert_eq!(persisted(), clock.now());

    // Inside the interval: memory only.
    clock.advance(5_000);
    devices.touch_device(OLD_DEVICE_ID);
    devices.wait_for_background_saves();
    assert_eq!(saves_now(), 1, "a stamp inside the interval must not touch the disk");
    assert_eq!(devices.list_devices()[0].last_seen_at.as_i64(), Some(clock.now()), "memory always holds the live stamp");

    // Past the interval: exactly one save carries the drift.
    let drifted = clock.advance(61_000);
    devices.touch_device(OLD_DEVICE_ID);
    devices.wait_for_background_saves();
    assert_eq!(saves_now(), 2);
    assert_eq!(persisted(), drifted, "a restart sees the last-seen the operator was shown");

    // The interval restarts from what the FILE holds.
    devices.touch_device(OLD_DEVICE_ID);
    devices.wait_for_background_saves();
    assert_eq!(saves_now(), 2, "the persisted value is the new baseline");

    // A failed opportunistic save is logged bookkeeping only.
    fail.store(true, std::sync::atomic::Ordering::SeqCst);
    clock.advance(61_000);
    devices.touch_device(OLD_DEVICE_ID);
    devices.wait_for_background_saves();
    assert_eq!(saves_now(), 3, "the save was attempted");
    assert_eq!(persisted(), drifted, "the file keeps the last value that actually committed");
    assert!(logs.messages().contains(&"device_last_seen_persist_failed".to_owned()));

    // An unknown device touches nothing.
    devices.touch_device("dev_0000000000000000");
    devices.wait_for_background_saves();
    assert_eq!(saves_now(), 3);
}

// ── platform (device-platform.test.mjs) ─────────────────────────────────────

const OKHTTP: &str = "okhttp/4.12.0";
const CFNETWORK: &str = "Codevalanche/1 CFNetwork/1494.0.7 Darwin/23.4.0";

#[test]
fn the_platform_is_read_from_the_phones_http_client_and_a_client_that_says_both_or_neither_says_nothing() {
    use DevicePlatform::*;
    let long = format!("{OKHTTP} {}", "x".repeat(1100));
    for (user_agent, platform) in [
        (Some(OKHTTP), Some(Android)),
        (Some("Dalvik/2.1.0 (Linux; U; Android 14; Pixel 8 Build/AP1A.240305.019)"), Some(Android)),
        (Some("Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 Mobile Safari/537.36"), Some(Android)),
        (Some(CFNETWORK), Some(Ios)),
        (Some("Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"), Some(Ios)),
        (Some("Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X)"), Some(Ios)),
        (Some("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 CFNetwork/1494 Darwin/23.4.0"), None),
        (Some("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), None),
        (Some("node"), None),
        (Some("okhttp/4.12.0 (iPhone)"), None),
        (Some(""), None),
        (None, None),
        (Some(long.as_str()), None),
        (Some("OKHTTP/4"), Some(Android)),
        (Some("xokhttp/4"), None),
        (Some("iphone"), None),
    ] {
        assert_eq!(read_companion_device_platform_from_user_agent(user_agent), platform, "{user_agent:?}");
    }
}

#[test]
fn a_pairing_keeps_a_known_platform_only_the_phones_own_word_wins_over_its_client_and_nothing_changed_is_no_write() {
    let enrolled = enrol("Phone", Some(DevicePlatform::Android));
    assert_eq!(enrolled.registry.devices[0].platform, Some(DevicePlatform::Android));
    assert_eq!(enrolled.registry.devices[0].device_kind, DeviceKind::Phone);
    let unknown = enrol("Phone", None);
    assert_eq!(unknown.registry.devices[0].platform, None);
    let id = &unknown.device_id;
    let from_client = stamp_device_platform(&unknown.registry, id, Some(DevicePlatform::Ios), false).unwrap();
    assert_eq!(from_client.devices[0].platform, Some(DevicePlatform::Ios), "a client fills an unknown platform");
    assert!(stamp_device_platform(&from_client, id, Some(DevicePlatform::Android), false).is_none(), "a client never overrides");
    let from_push = stamp_device_platform(&from_client, id, Some(DevicePlatform::Android), true).unwrap();
    assert_eq!(from_push.devices[0].platform, Some(DevicePlatform::Android), "the push registration wins");
    assert!(stamp_device_platform(&from_push, id, Some(DevicePlatform::Android), true).is_none(), "the same platform is no change");
    assert!(stamp_device_platform(&unknown.registry, id, None, true).is_none());
    assert!(stamp_device_platform(&unknown.registry, "dev_ffffffffffffffff", Some(DevicePlatform::Ios), false).is_none());
    assert_eq!(unknown.registry.devices[0].platform, None, "copied, never mutated");
}

#[test]
fn the_bridge_lists_the_platform_it_learned_saves_it_and_never_the_user_agent() {
    let f = state_fixture(Some(old_registry_file()));
    // OTHER has no platform: a client fills it once, the phone's own word wins.
    f.devices.remember_device_platform(OTHER_DEVICE_ID, read_companion_device_platform_from_user_agent(Some(CFNETWORK)), false);
    f.devices.wait_for_background_saves();
    assert_eq!(f.devices.list_devices()[1].platform, Some(DevicePlatform::Ios));
    f.devices.remember_device_platform(OTHER_DEVICE_ID, Some(DevicePlatform::Android), true);
    f.devices.wait_for_background_saves();
    f.devices.remember_device_platform(OTHER_DEVICE_ID, Some(DevicePlatform::Ios), false);
    f.devices.wait_for_background_saves();
    assert_eq!(f.devices.list_devices()[1].platform, Some(DevicePlatform::Android), "a client never overrides the phone");
    let file = std::fs::read_to_string(&f.path).unwrap();
    assert!(!file.to_lowercase().contains("cfnetwork") && !file.to_lowercase().contains("user"), "the User-Agent is never stored");
    let reloaded = load_device_registry(&f.path);
    assert_eq!(reloaded.devices.iter().map(|device| device.platform).collect::<Vec<_>>(), [Some(DevicePlatform::Android); 2]);
    let listed: Value = serde_json::to_value(&f.devices.list_devices()[1]).unwrap();
    assert_eq!(listed.as_object().unwrap().keys().cloned().collect::<Vec<_>>().len(), 5);
}

// ── the host methods the shell calls (device-management.test.mjs) ───────────

struct Push(Mutex<Vec<String>>);
impl PushTokenRevoker for Push {
    fn revoke(&self, device_id: &str) -> Result<bool, String> {
        self.0.lock().unwrap().push(device_id.to_owned());
        Ok(device_id == OLD_DEVICE_ID)
    }
}

#[test]
fn the_host_answers_rename_device_and_revoke_all_devices_on_the_registry() {
    let f = state_fixture(Some(old_registry_file()));
    let d = Some(f.devices.as_ref());
    assert_eq!(host_rename_device(d, &json!(OLD_DEVICE_ID), &json!("Work phone")), json!({ "ok": true, "name": "Work phone" }));
    assert_eq!(host_rename_device(d, &json!(OLD_DEVICE_ID), &json!("")), json!({ "ok": false, "error": "device_name_invalid" }));
    assert_eq!(host_rename_device(d, &json!("nope"), &json!("x")), json!({ "ok": false, "error": "device_id_invalid" }));
    assert_eq!(host_rename_device(d, &json!("dev_0000000000000000"), &json!("x")), json!({ "ok": false, "error": "device_not_found" }));
    assert_eq!(host_list_devices(d)["devices"][0]["name"], "Work phone");
    let push = Push(Mutex::new(Vec::new()));
    assert_eq!(
        host_revoke_all_devices(d, Some(&push)),
        json!({ "ok": true, "deviceCount": 0, "revokedCount": 2, "pushTokensRemoved": 1 })
    );
    assert_eq!(host_list_devices(d), json!({ "ok": true, "devices": [] }));
    assert_eq!(host_list_devices(None), json!({ "ok": false, "error": "bridge_not_ready" }));
}

#[test]
fn the_host_revocation_drops_the_push_token_and_answers_an_already_revoked_device() {
    let f = state_fixture(Some(old_registry_file()));
    let d = Some(f.devices.as_ref());
    let push = Push(Mutex::new(Vec::new()));
    assert_eq!(host_revoke_device(d, &json!(""), Some(&push)), json!({ "ok": false, "error": "device_id_invalid" }));
    assert_eq!(host_revoke_device(d, &json!(OLD_DEVICE_ID), Some(&push)), json!({ "ok": true, "deviceCount": 1, "pushTokenRemoved": true }));
    assert_eq!(
        host_revoke_device(d, &json!(OLD_DEVICE_ID), Some(&push)),
        json!({ "ok": true, "deviceCount": 1, "accessAlreadyRevoked": true, "pushTokenRemoved": true })
    );
    assert_eq!(host_revoke_device(d, &json!(OTHER_DEVICE_ID), None), json!({ "ok": true, "deviceCount": 0, "pushTokenRemoved": false }));
}

#[test]
fn every_host_device_answer_is_accepted_by_the_shell_validators() {
    use b_support::shell_validators::{device_list_ok, rename_ok, revocation_ok, revoke_all_ok};
    let f = state_fixture(Some(old_registry_file()));
    let d = Some(f.devices.as_ref());
    let object = |value: Value| value.as_object().unwrap().clone();
    assert!(device_list_ok(&object(host_list_devices(d))));
    assert!(rename_ok(&object(host_rename_device(d, &json!(OLD_DEVICE_ID), &json!("Work phone")))));
    assert!(rename_ok(&object(host_rename_device(d, &json!(OLD_DEVICE_ID), &json!(" ")))));
    assert!(revocation_ok(&object(host_revoke_device(d, &json!(OLD_DEVICE_ID), None))));
    assert!(revocation_ok(&object(host_revoke_device(d, &json!(OLD_DEVICE_ID), None))));
    assert!(revoke_all_ok(&object(host_revoke_all_devices(d, None))));
    assert!(device_list_ok(&object(host_list_devices(None))));
}

// ── a registry that cannot be read right now ────────────────────────────────

/// What the listener does before it opens the socket (`registry.hydrate()`).
fn start_reads(devices: &Arc<BridgeDevices>) -> Result<usize, &'static str> {
    let registry = RegistryAdapter { devices: devices.clone(), host_name: None, device_kinds: Arc::new(DeviceKinds::PHONES_ONLY) };
    tokio::runtime::Builder::new_multi_thread().build().unwrap().block_on(registry.hydrate())
}

/// Another program (a backup, a virus scan) holds the file for a moment while
/// the bridge starts. The phones are still paired; the next save must not
/// replace the file with an empty list.
#[cfg(windows)]
#[test]
fn a_registry_held_by_another_program_at_start_never_loses_the_paired_devices() {
    use std::os::windows::fs::OpenOptionsExt;
    let dir = temp_dir("held");
    let path = dir.path().join("devices.json");
    std::fs::write(&path, old_registry_file()).unwrap();
    let held = std::fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
    let devices = BridgeDevices::new(config(path.clone(), ManualClock::new(10_000).clock()));
    let loaded = start_reads(&devices);
    drop(held);
    // The owner pairs one more phone, exactly as after a normal start.
    if loaded.is_ok() {
        let code = devices.open_pairing();
        let body = json!({ "code": code, "name": "New phone" }).to_string();
        devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent: None }, &PairEnvironment { host_name: "DESK-PC", relay_public: None, legacy_browser: None, device_kinds: DeviceKinds::PHONES_ONLY });
    }
    let after = load_device_registry(&path);
    assert!(after.contains(OLD_DEVICE_ID) && after.contains(OTHER_DEVICE_ID), "paired devices were lost: {} left", after.devices.len());
    assert!(loaded.is_err(), "an unreadable registry is not an empty one");
    assert_eq!(start_reads(&devices), Ok(2), "the next start reads them again");
}

#[test]
fn a_registry_that_does_not_exist_yet_starts_empty() {
    let dir = temp_dir("fresh");
    let devices = BridgeDevices::new(config(dir.path().join("mobile-bridge").join("devices.json"), ManualClock::new(0).clock()));
    assert_eq!(start_reads(&devices), Ok(0));
}

/// A registry that reads but is not a registry still starts empty, and stays as
/// it is on disk until something is saved. The first save must not destroy it.
#[test]
fn a_registry_that_is_damaged_is_kept_aside_before_the_first_save() {
    let dir = temp_dir("damaged");
    let path = dir.path().join("devices.json");
    let whole = old_registry_file();
    let damaged = &whole[..whole.len() / 2];
    std::fs::write(&path, damaged).unwrap();
    let devices = BridgeDevices::new(config(path.clone(), ManualClock::new(10_000).clock()));
    assert_eq!(start_reads(&devices), Ok(0));
    assert_eq!(std::fs::read_to_string(&path).unwrap(), damaged, "a read must not touch the file");
    let pair = |name: &str| {
        let code = devices.open_pairing();
        let body = json!({ "code": code, "name": name }).to_string();
        devices.handle_pair(&PairRequest { body: body.as_bytes(), body_too_large: false, user_agent: None }, &PairEnvironment { host_name: "DESK-PC", relay_public: None, legacy_browser: None, device_kinds: DeviceKinds::PHONES_ONLY });
    };
    pair("First phone");
    pair("Second phone");
    assert_eq!(load_device_registry(&path).devices.len(), 2);
    let kept: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|other| *other != path)
        .map(|other| std::fs::read_to_string(other).unwrap())
        .collect();
    assert_eq!(kept, [damaged], "exactly one copy of the damaged file is left");
}
