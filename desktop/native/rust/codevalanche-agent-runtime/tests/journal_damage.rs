//! What a damaged journal file does at the next start or read: it is refused and left as it was.
#[path = "support/journal_compaction.rs"]
mod compaction;
use codevalanche_agent_durable_writer::Journal;
use codevalanche_agent_runtime::{kernel, JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::{fs, path::Path};

const NOW: &str = "2026-10-28T13:00:00.000Z";

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/core-node.json")).unwrap()
}
fn open(root: &Path) -> codevalanche_agent_runtime::AgentResult<std::sync::Arc<RuntimeStore>> {
    RuntimeStore::open(JournalConfig {
        root_dir: root.to_owned(),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: NOW.into(),
    })
}
fn install(root: &Path, snapshot: &Value) -> std::path::PathBuf {
    let journal = Journal::open(root, NOW, "fixture-owner").unwrap();
    let anchor = journal.anchor_path().to_owned();
    drop(journal);
    for (name, text) in snapshot["files"].as_object().unwrap() {
        fs::write(root.join(name), text.as_str().unwrap()).unwrap();
    }
    fs::write(&anchor, snapshot["anchor"].as_str().unwrap()).unwrap();
    for (name, bytes) in snapshot["binaryFiles"].as_object().into_iter().flatten() {
        use base64::Engine;
        let file = root.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, base64::engine::general_purpose::STANDARD.decode(bytes.as_str().unwrap()).unwrap()).unwrap();
    }
    anchor
}

fn unsigned(root: &Path, text: &str) {
    fs::create_dir(root).unwrap();
    let manifest = json!({"schemaVersion": 1, "storageEngine": "jsonl", "createdAt": NOW});
    fs::write(root.join("manifest.json"), manifest.to_string()).unwrap();
    fs::write(root.join("events.jsonl"), text).unwrap();
}
fn changed(base: &Value, change: &Value) -> Value {
    let mut next = base.clone();
    for (key, value) in change.as_object().unwrap() {
        next[key] = value.clone();
    }
    next
}

#[test]
fn a_journal_line_that_is_not_an_event_is_refused_and_one_from_a_newer_version_is_kept() {
    let started = json!({"v": 1, "runId": "r1", "seq": 1, "ts": NOW, "kind": "run.started", "payloadV": 1,
        "payload": {"actor": {"id": "fixture", "kind": "local_user"}, "workspace": {"id": "fixture"}, "permissionSnapshot": []}});
    let future = json!({"v": 1, "runId": "r1", "seq": 2, "ts": NOW, "kind": "future.extension", "payloadV": 2, "payload": null, "extra": [1, null]});
    let read = |line: &str| {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("journal");
        let text = format!("{started}\n{line}\n");
        unsigned(&root, &text);
        let events = open(&root).and_then(|store| store.read_run("r1"));
        assert_eq!(fs::read_to_string(root.join("events.jsonl")).unwrap(), text, "{line}");
        events
    };
    for payload in [json!(null), json!(0), json!(false), json!(["future"])] {
        let row = changed(&future, &json!({"payload": payload}));
        assert_eq!(read(&row.to_string()).unwrap(), [started.clone(), row]);
    }
    assert_eq!(read("{").unwrap_err().message, "invalid_codevalanche_agent_event_jsonl_line:2");
    for line in ["null", "[]", "false"] {
        assert!(read(line).is_err(), "{line}");
    }
    for change in [
        json!({"v": 0}), json!({"runId": ""}), json!({"runId": 7}), json!({"seq": 0}), json!({"seq": "2"}), json!({"seq": 1.5}),
        json!({"seq": 9007199254740992u64}), json!({"ts": ""}),
    ] {
        assert!(read(&changed(&future, &change).to_string()).is_err(), "{change}");
    }
    // What the engine cannot place is kept on the run and named; the run takes no new event.
    let mut bare = future.clone();
    bare.as_object_mut().unwrap().remove("payload");
    let odd = [json!({"kind": []}), json!({"kind": ""}), json!({"payloadV": -1}), json!({"payloadV": "1"})];
    for row in odd.iter().map(|change| changed(&future, change)).chain([bare]) {
        let state = kernel::replay(&read(&row.to_string()).unwrap()).unwrap();
        assert_eq!(state["degradedEvents"][0]["seq"], 2, "{row}");
        assert_eq!(kernel::assert_mutation_allowed(&state).unwrap_err().code, "run_state_degraded", "{row}");
    }
}

/// Every file here is signed or names the key, so a changed field is never read as a value.
#[test]
fn a_signed_journal_with_a_damaged_manifest_head_or_audit_line_does_not_open() {
    let snapshot = &fixture()["journal"];
    let refused = |damage: &dyn Fn(&Path, &Path)| {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("journal");
        let anchor = install(&root, snapshot);
        damage(&root, &anchor);
        let events = fs::read(root.join("events.jsonl")).unwrap();
        let code = open(&root).err().map(|error| error.code);
        assert_eq!(fs::read(root.join("events.jsonl")).unwrap(), events);
        code
    };
    assert_eq!(refused(&|_, _| {}), None);

    let audit = json!({"mode": "local_hmac_sha256", "algorithm": "hmac-sha256", "keyId": "k", "logId": "l", "createdAt": "x"});
    let manifest = |audit: Value| json!({"schemaVersion": 2, "storageEngine": "jsonl", "createdAt": "x", "audit": audit});
    for (value, code) in [
        (Value::Null, "journal_manifest_invalid"),
        (manifest(changed(&audit, &json!({"keyId": {"a": 1}}))), "journal_key_invalid"),
        (manifest(changed(&audit, &json!({"keyStorage": "external_file", "keyPath": 7}))), "journal_external_key_missing"),
    ] {
        let found = refused(&|root, _| fs::write(root.join("manifest.json"), value.to_string()).unwrap());
        assert_eq!(found.as_deref(), Some(code), "{value}");
    }

    for change in [
        json!({"runId": {}}), json!({"keyId": []}), json!({"eventHash": 1}), json!({"mac": {}}), json!({"previousMac": false}),
        json!({"seq": 1.5}), json!({"line": "1"}), json!({"v": 2}), json!({"algorithm": "missing"}),
    ] {
        let found = refused(&|root, _| {
            let file = root.join("events.audit.jsonl");
            let text = fs::read_to_string(&file).unwrap();
            let (first, rest) = text.split_once('\n').unwrap();
            let first = changed(&serde_json::from_str(first).unwrap(), &change);
            fs::write(file, format!("{first}\n{rest}")).unwrap();
        });
        assert!(found.is_some(), "audit {change}");
    }

    let head: Value = serde_json::from_str(snapshot["files"]["events.head.json"].as_str().unwrap()).unwrap();
    let mut damaged = vec!["{".to_owned(), "{}".into(), "null".into(), "[]".into()];
    for change in [
        json!({"logId": null}), json!({"eventCount": "0"}), json!({"lastMac": []}), json!({"auditBytes": -1}),
        json!({"eventsBytes": 9007199254740992u64}), json!({"extra": true}), json!({"mac": null}),
    ] {
        damaged.push(changed(&head, &change).to_string());
    }
    for text in &damaged {
        // Damaged the same way, the two copies agree with each other. That proves nothing.
        assert!(refused(&|root, anchor| {
            fs::write(root.join("events.head.json"), text).unwrap();
            fs::write(anchor, text).unwrap();
        }).is_some(), "{text}");
    }
}

#[test]
fn an_empty_journal_opens_again_and_one_put_back_to_an_earlier_state_does_not() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("journal");
    for _ in 0..2 {
        drop(open(&root).unwrap());
    }
    let names = ["events.jsonl", "events.audit.jsonl", "events.head.json"];
    let earlier = names.map(|name| fs::read(root.join(name)).unwrap());
    let store = open(&root).unwrap();
    let started = json!({"actor": {"id": "fixture", "kind": "local_user"}, "workspace": {"id": "fixture"}, "permissionSnapshot": []});
    store.append("r1", "run.started", &started, NOW).unwrap();
    store.drain_for_shutdown().unwrap();
    drop(store);
    for (name, bytes) in names.iter().zip(&earlier) {
        fs::write(root.join(name), bytes).unwrap();
    }
    assert!(open(&root).is_err());
}

#[test]
fn an_unreadable_note_of_the_last_check_only_means_another_check() {
    let case = compaction::case("first-pass");
    let laid = compaction::lay(case);
    let store = compaction::open(&laid.root);
    let mut paced = compaction::options(case);
    paced.force = false;
    paced.threshold_bytes = 1;
    let note = json!({"format": "codevalanche.journal-compaction-state.v1", "checkedAtMs": case["nowMs"].as_i64().unwrap() - 1000,
        "eventsBytes": 1, "outcome": "skipped", "reason": "nothing_to_archive"});
    let check = |note: String| {
        fs::write(laid.root.join("events.compaction-state.json"), note).unwrap();
        store.compact_journal(paced.clone()).unwrap().reason
    };
    assert_eq!(check(note.to_string()), "recently_checked");
    for damaged in ["{".to_owned(), "null".into(), changed(&note, &json!({"checkedAtMs": "1"})).to_string(), changed(&note, &json!({"eventsBytes": "1"})).to_string()] {
        assert_ne!(check(damaged.clone()), "recently_checked", "{damaged}");
    }
}

#[test]
fn a_backup_whose_label_cannot_be_trusted_is_neither_used_nor_removed() {
    let case = compaction::case("first-pass");
    for change in [
        json!({"format": "future"}), json!({"state": "pending"}), json!({"eventCount": -1}), json!({"eventsBytes": "0"}),
        json!({"eventsSha256": null}), json!({"logId": []}), json!({"state": "committed", "retained": false}),
    ] {
        let laid = compaction::lay(case);
        let events = fs::read(laid.root.join("events.jsonl")).unwrap();
        let head: Value = serde_json::from_slice(&fs::read(laid.root.join("events.head.json")).unwrap()).unwrap();
        let label = json!({"format": "codevalanche.journal-compaction-backup.v1", "createdAt": NOW, "updatedAt": NOW, "state": "prepared",
            "logId": head["logId"], "eventCount": head["eventCount"], "eventsBytes": head["eventsBytes"], "auditBytes": head["auditBytes"],
            "eventsSha256": "0".repeat(64), "anchorPath": "fixture", "hadLedger": false, "restore": "fixture only"});
        let label = changed(&label, &change).to_string();
        let kept = laid.root.join("backups").join("journal-zz-other");
        fs::create_dir_all(&kept).unwrap();
        fs::write(kept.join("backup.json"), &label).unwrap();
        fs::write(kept.join("events.jsonl"), &events).unwrap();
        let store = compaction::open(&laid.root);
        let result = store.compact_journal(compaction::options(case)).unwrap();
        assert_eq!(result.outcome, "committed", "{change}: {}", result.reason);
        assert_eq!(fs::read_to_string(kept.join("backup.json")).unwrap(), label, "{change}");
        assert_eq!(fs::read(kept.join("events.jsonl")).unwrap(), events, "{change}");
    }
}
