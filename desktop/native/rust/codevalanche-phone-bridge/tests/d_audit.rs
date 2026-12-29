//! Audit chain: behaviour of the Node bridge as used by
//! long-poll-and-audit.test.mjs and audit-read-revocation.test.mjs (the route
//! parts belong to the listener), plus compatibility with Node-written files.

#[path = "b_support/shell_validators.rs"]
mod shell_validators;

use codevalanche_phone_bridge::audit::ordered_json::OrderedValue;
use codevalanche_phone_bridge::audit::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

fn fields(device: &str, run: Option<&str>, outcome: &str) -> AuditFields {
    AuditFields { device_id: Some(device.into()), route_id: Some("companion-run-start".into()), run_id: run.map(Into::into), outcome: outcome.into(), ..Default::default() }
}

fn clocked(path: &std::path::Path) -> BridgeAuditLog {
    let tick = Arc::new(AtomicU64::new(1_765_000_000_000));
    BridgeAuditLog::with_clock(path, Box::new(move || tick.fetch_add(1, Ordering::SeqCst)))
}

#[test]
fn revocation_never_deletes_or_rewrites_the_audit_history() {
    let dir = tempfile::tempdir().unwrap();
    let log = clocked(&dir.path().join("audit.jsonl"));
    log.append(&AuditFields { decision: Some("synthetic-choice".into()), ..fields("dev_a", Some("run_synthetic_private"), "write_relayed") }).unwrap();
    log.append(&fields("other-synthetic-device", Some("run_other_device"), "write_relayed")).unwrap();
    log.append(&fields("dev_a", None, "device_revoked")).unwrap();
    let read = log.read(None);
    assert!(read.chain_valid && read.ok);
    assert_eq!(read.total, 3);
    assert!(read.entries.iter().any(|e| e["runId"] == "run_synthetic_private"));
    assert_eq!(read.entries[0]["decision"], "synthetic-choice");
    assert!(log.last_append_at().is_some());
}

#[test]
fn appended_entries_chain_and_an_edit_shows_on_read() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("audit.jsonl");
    let log = clocked(&path);
    let a = log.append(&fields("dev_a", Some("run_1"), "write_relayed")).unwrap();
    let b = log.append(&fields("dev_a", Some("run_2"), "write_refused")).unwrap();
    assert_eq!(a["previousHash"], serde_json::Value::Null);
    assert_eq!(b["previousHash"], a["sha256"]);
    let text = std::fs::read_to_string(&path).unwrap();
    std::fs::write(&path, text.replace("run_1", "run_X")).unwrap();
    let read = log.read(Some(10));
    assert!(!read.chain_valid);
    assert_eq!(read.corrupt_index, Some(0));
    assert_eq!(read.error, Some("audit_chain_invalid"));
    assert_eq!(read.entries.len(), 2, "a broken chain still returns its entries");
}

#[test]
fn a_torn_line_is_skipped_on_read_and_append_links_to_the_last_whole_entry() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("audit.jsonl");
    let log = clocked(&path);
    let a = log.append(&fields("dev_a", None, "device_paired")).unwrap();
    let mut text = std::fs::read_to_string(&path).unwrap();
    text.push_str(r#"{"schema":"codevalanche-mobile-bridge-au"#);
    std::fs::write(&path, &text).unwrap();
    let b = log.append(&fields("dev_a", None, "scopes_changed")).unwrap();
    assert_eq!(b["previousHash"], a["sha256"]);
    let read = log.read(None);
    assert!(read.chain_valid, "{read:?}");
    assert_eq!(read.total, 2);
    assert!(std::fs::read_to_string(&path).unwrap().contains("au\n{"), "torn line is closed before the new entry");
}

#[test]
fn unknown_outcomes_and_bad_operation_ids_are_refused_at_append() {
    let dir = tempfile::tempdir().unwrap();
    let log = clocked(&dir.path().join("audit.jsonl"));
    assert!(matches!(log.append(&fields("d", None, "made_up")), Err(AuditError::OutcomeUnknown)));
    assert!(matches!(
        log.append(&AuditFields { operation_id: Some("bad id!".into()), ..fields("d", None, "write_relayed") }),
        Err(AuditError::OperationIdInvalid)
    ));
    let ok = log.append(&AuditFields { operation_id: Some("op_1.2:3-x".into()), ..fields("d", None, "write_relayed") }).unwrap();
    assert_eq!(ok["operationId"], "op_1.2:3-x");
}

#[test]
fn read_is_bounded_to_200_and_a_missing_file_is_an_empty_valid_chain() {
    let dir = tempfile::tempdir().unwrap();
    let log = clocked(&dir.path().join("sub").join("audit.jsonl"));
    let empty = log.read(None);
    assert!(empty.chain_valid && empty.entries.is_empty());
    for _ in 0..205 {
        log.append(&fields("d", None, "write_relayed")).unwrap();
    }
    let read = log.read(Some(500));
    assert_eq!(read.entries.len(), 200);
    assert_eq!(read.total, 205);
    assert_eq!(log.read(Some(5)).entries.len(), 5);
}

/// A line exactly as the Node bridge writes it: JSON.stringify in insertion
/// order, sha256 over the unsigned object. Built here the way the Node bridge does.
#[test]
fn files_written_by_the_node_bridge_stay_readable_and_valid() {
    let unsigned = r#"{"schema":"codevalanche-mobile-bridge-audit-v1","at":1765000000123,"deviceId":"dev_ä","routeId":"companion-run-start","operationId":"op-1","runId":"run_1","decision":"permission:codex:never","outcome":"write_relayed","previousHash":null}"#;
    let sha = codevalanche_phone_bridge::relay::crypto::sha256_hex(unsigned.as_bytes());
    let line = format!("{},\"sha256\":\"{sha}\"}}\r\n", &unsigned[..unsigned.len() - 1]);
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("audit.jsonl");
    std::fs::write(&path, &line).unwrap();
    let log = clocked(&path);
    let read = log.read(None);
    assert!(read.chain_valid, "{read:?}");
    let next = log.append(&fields("dev_b", None, "write_relayed")).unwrap();
    assert_eq!(next["previousHash"], sha.as_str());
    // The order-preserving stringify reproduces the Node bytes exactly.
    assert_eq!(OrderedValue::parse(unsigned).unwrap().stringify(), unsigned);
    assert!(log.read(None).chain_valid);
    assert_eq!(verify_bridge_audit_chain(&parse_audit_lines(&std::fs::read_to_string(&path).unwrap())), ChainCheck::Ok { tail_hash: Some(next["sha256"].as_str().unwrap().to_string()) });
}

#[test]
fn permission_audit_decision_is_bounded() {
    let body = serde_json::json!({"permission": {"contractId": "codex", "value": "x".repeat(60)}});
    assert_eq!(read_permission_audit_decision(&body).unwrap(), format!("permission:codex:{}", "x".repeat(48)));
    assert_eq!(read_permission_audit_decision(&serde_json::json!({})), None);
}

/// One text longer than the shell reads would hide the whole page of activity.
#[test]
fn the_shell_reads_every_entry_the_log_writes() {
    let dir = tempfile::tempdir().unwrap();
    let log = clocked(&dir.path().join("audit.jsonl"));
    let page = || shell_validators::audit_ok(log.read(None).to_json().as_object().unwrap());
    assert!(page(), "an empty log");
    for outcome in BRIDGE_AUDIT_OUTCOMES {
        log.append(&fields("dev_0123456789abcdef", Some("op-1"), outcome)).unwrap();
        assert!(page(), "{outcome}");
    }
    let value = "\u{754c}".repeat(48);
    let body = serde_json::json!({"permission": {"contractId": "codex", "value": value}});
    log.append(&AuditFields {
        route_id: Some("r".repeat(300)),
        run_id: Some("\u{754c}".repeat(100)),
        decision: read_permission_audit_decision(&body),
        ..fields("dev_0123456789abcdef", None, "write_relayed")
    })
    .unwrap();
    assert!(page(), "{:?}", log.read(Some(1)));
}
