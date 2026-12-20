mod common;
use common::*;
use serde_json::{json, Value};
use std::fs;

#[test]
fn verified_remote_switch_survives_halt_and_equal_timestamp_cannot_enable() {
    let root = Root::new();
    let mut document = body();
    document["updatesHalted"] = json!(true);
    document["remoteFeatures"] = json!({"computerUse":"disabled","installOnClose":"disabled","issuedAt":"2026-10-28T10:00:00Z"});
    let (service, transport) = service(&root, document.clone());
    service.check();
    let file = root.0.join("remote-kill-switch.json");
    let value: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(value["schema"], "codevalanche.remote-kill-switch@1");
    assert_eq!(value["computerUseDisabled"], true);
    document["remoteFeatures"]["computerUse"] = json!("enabled");
    *transport.document.lock().unwrap() = sign(document).0;
    service.check();
    let value: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
    assert_eq!(value["computerUseDisabled"], true);
}

#[test]
fn every_settled_check_appends_compatible_hash_chain_and_sets_a_corrupt_one_aside() {
    let root = Root::new();
    let (service, transport) = service(&root, body());
    service.check();
    let mut invalid = sign(body()).0;
    invalid["version"] = json!("9.0.0");
    *transport.document.lock().unwrap() = invalid;
    service.check();
    let path = root.0.join("updates/update-check-audit.jsonl");
    let text = fs::read_to_string(&path).unwrap();
    let records: Vec<Value> = text
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0]["outcome"], "update_available");
    assert_eq!(records[1]["outcome"], "update_feed_signature_invalid");
    assert_eq!(records[1]["previousHash"], records[0]["hash"]);
    let workspace = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap()
        .to_path_buf();
    let validated =
        std::process::Command::new(std::env::var_os("FN7_NODE_EXE").unwrap_or_else(|| "node".into()))
            .arg(workspace.join("tests/updates/fn7-verify-native-update-records.mjs"))
            .arg(&path)
            .output()
            .unwrap();
    assert!(
        validated.status.success(),
        "{}",
        String::from_utf8_lossy(&validated.stderr)
    );
    // A torn or edited file never stops the record: it is set aside and a
    // new chain starts.
    fs::write(&path, b"corrupt\n").unwrap();
    service.check();
    assert_eq!(fs::read(root.0.join("updates/update-check-audit.jsonl.1")).unwrap(), b"corrupt\n");
    let fresh: Vec<Value> = fs::read_to_string(&path)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect();
    assert_eq!(fresh.len(), 1);
    assert_eq!(fresh[0]["sequence"], 1);
    assert_eq!(fresh[0]["previousHash"], Value::Null);
}

#[test]
fn hardlinked_partial_never_changes_outside_bytes() {
    let root = Root::new();
    let (service, _) = service(&root, body());
    assert!(service.check().ok);
    let dir = root.0.join("updates/1.2.0");
    fs::create_dir_all(&dir).unwrap();
    let outside = root.0.join("outside.exe");
    fs::write(&outside, b"keep me").unwrap();
    fs::hard_link(&outside, dir.join("installer.part")).unwrap();
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "recovery-required");
    assert_eq!(fs::read(outside).unwrap(), b"keep me");
}
