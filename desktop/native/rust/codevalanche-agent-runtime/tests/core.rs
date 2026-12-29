use codevalanche_agent_durable_writer::Journal;
use codevalanche_agent_runtime::{kernel, JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Arc,
};

// Observe allocations on the actual append caller only. The existing durable
// writer runs on another thread and is intentionally outside this admission/index
// regression; no wall-clock or scheduler assumptions are involved.
struct CoreAllocationObserver;
thread_local! { static APPEND_ALLOCATED:std::cell::Cell<Option<usize>>=const{std::cell::Cell::new(None)}; }
fn observe_allocation(bytes: usize) {
    let _ = APPEND_ALLOCATED.try_with(|count| {
        if let Some(total) = count.get() {
            count.set(Some(total.saturating_add(bytes)));
        }
    });
}
// SAFETY: all allocation/deallocation is delegated unchanged to System. The
// observer only updates a non-allocating thread-local Cell.
unsafe impl std::alloc::GlobalAlloc for CoreAllocationObserver {
    unsafe fn alloc(&self, layout: std::alloc::Layout) -> *mut u8 {
        let pointer = unsafe { std::alloc::System.alloc(layout) };
        observe_allocation(layout.size());
        pointer
    }
    unsafe fn alloc_zeroed(&self, layout: std::alloc::Layout) -> *mut u8 {
        let pointer = unsafe { std::alloc::System.alloc_zeroed(layout) };
        observe_allocation(layout.size());
        pointer
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: std::alloc::Layout, size: usize) -> *mut u8 {
        let pointer = unsafe { std::alloc::System.realloc(pointer, layout, size) };
        observe_allocation(size);
        pointer
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: std::alloc::Layout) {
        unsafe { std::alloc::System.dealloc(pointer, layout) }
    }
}
#[global_allocator]
static CORE_ALLOCATION_OBSERVER: CoreAllocationObserver = CoreAllocationObserver;
fn allocated_by_append(store: &RuntimeStore, run: &str, kind: &str, payload: &Value) -> usize {
    APPEND_ALLOCATED.with(|count| count.set(Some(0)));
    let result = store.append(run, kind, payload, NOW);
    let allocated = APPEND_ALLOCATED.with(|count| count.replace(None).unwrap());
    result.unwrap();
    allocated
}

const NOW: &str = "2026-10-28T13:00:00.000Z";
fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/core-node.json"
    ))
    .unwrap()
}
fn temporary() -> tempfile::TempDir {
    let root = std::env::var_os("FN3_TEST_ROOT")
        .expect("FN3_TEST_ROOT must name an explicitly owned temporary directory");
    tempfile::tempdir_in(PathBuf::from(root)).unwrap()
}
fn config(root: &Path) -> JournalConfig {
    JournalConfig {
        root_dir: root.to_owned(),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: NOW.into(),
    }
}
fn install(root: &Path, snapshot: &Value) {
    let journal = Journal::open(root, NOW, "fixture-owner").unwrap();
    let anchor = journal.anchor_path().to_owned();
    drop(journal);
    for (name, bytes) in snapshot["files"].as_object().unwrap() {
        fs::write(root.join(name), bytes.as_str().unwrap()).unwrap();
    }
    fs::write(anchor, snapshot["anchor"].as_str().unwrap()).unwrap();
    fs::create_dir_all(root.join("leases")).unwrap();
    for (name, bytes) in snapshot["leases"].as_object().unwrap() {
        fs::write(root.join("leases").join(name), bytes.as_str().unwrap()).unwrap();
    }
    if let Some(files) = snapshot["binaryFiles"].as_object() {
        use base64::Engine;
        for (name, bytes) in files {
            let file = root.join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(
                file,
                base64::engine::general_purpose::STANDARD
                    .decode(bytes.as_str().unwrap())
                    .unwrap(),
            )
            .unwrap();
        }
    }
}
fn started() -> Value {
    json!({"actor":{"id":"fixture-user","kind":"local_user"},"workspace":{"id":"fixture-workspace"},"permissionSnapshot":[]})
}

#[test]
fn run_status_wire_spelling_survives_native_replay() {
    let event = |kind: &str, payload: Value| {
        json!({"kind": kind, "payload": payload, "payloadV": 1, "runId": "run_a", "ts": NOW})
    };
    let start = event("run.started", started());
    let status = |events: &[Value], expected: &str| {
        let projection = kernel::replay_for_wire(events).unwrap();
        let wire: Value = serde_json::from_str(&projection.json_stringify()).unwrap();
        assert_eq!(wire["status"], expected);
    };

    status(&[], "idle");
    status(std::slice::from_ref(&start), "running");
    for (kind, payload, expected) in [
        ("approval.requested", json!({"approvalId": "a1"}), "waiting_approval"),
        ("user_question.requested", json!({"requestId": "q1"}), "waiting_user_input"),
        ("tool.failed", json!({"toolCallId": "t1", "error": {"code": "external_agent_interrupted_by_runtime_restart"}}), "interrupted"),
        ("run.cancel.requested", json!({}), "cancel_requested"),
        ("run.cancelled", json!({}), "cancelled"),
        ("run.finished", json!({}), "finished"),
        ("run.failed", json!({}), "failed"),
    ] {
        status(&[start.clone(), event(kind, payload)], expected);
    }
}

/// Allow on a card still on the screen after Stop does not set the run going again (TR-11).
#[test]
fn an_approval_answered_after_stop_keeps_the_run_cancelling() {
    let event = |kind: &str, payload: Value| {
        json!({"kind": kind, "payload": payload, "payloadV": 1, "runId": "run_a", "ts": NOW})
    };
    let approval = |grant: &str| json!({"approvalId": "a1", "scope": "terminal.exec", "grant": grant, "boundary": "provider"});
    let projection = kernel::replay_for_wire(&[
        event("run.started", started()),
        event("approval.requested", approval("ask")),
        event("run.cancel.requested", json!({"reason": "user"})),
        event("approval.granted", approval("auto")),
    ])
    .unwrap();
    let wire: Value = serde_json::from_str(&projection.json_stringify()).unwrap();
    assert_eq!(wire["status"], "cancel_requested");
    assert_eq!(wire["cancelRequested"], true);
    assert_eq!(wire["pendingApprovalIds"], json!([]));
}

#[test]
fn legacy_verified_history_is_preserved_and_continued() {
    let t = temporary();
    let root = t.path().join("journal");
    let f = fixture();
    install(&root, &f["journal"]);
    let old = fs::read(root.join("events.jsonl")).unwrap();
    let store = RuntimeStore::open(config(&root)).unwrap();
    let run = f["journalEvents"][0]["runId"].as_str().unwrap();
    assert_eq!(store.read_run(run).unwrap().len(), 3);
    assert_eq!(store.read_run(run).unwrap()[2]["payloadV"], 0);
    assert_eq!(store.list_runs().unwrap().len(), 2);
    assert_eq!(store.allocate_id(" tool ").unwrap(), "tool_13");
    assert_eq!(store.allocate_id("nested").unwrap(), "nested_42");
    assert_eq!(store.allocate_id("9 invalid").unwrap(), "id_1");
    assert!(store.allocate_id("run").unwrap().starts_with("run_8_"));
    let end = store.append(run, "run.finished", &json!({}), NOW).unwrap();
    assert_eq!(end["seq"], 4);
    assert!(fs::read(root.join("events.jsonl"))
        .unwrap()
        .starts_with(&old));
    drop(store);
    let store = RuntimeStore::open(config(&root)).unwrap();
    assert_eq!(store.read_run(run).unwrap().len(), 4);
}
#[test]
fn corruption_and_signed_sequence_gaps_refuse_without_rewriting() {
    for bad in ["mac", "head", "sequence"] {
        let t = temporary();
        let root = t.path().join("journal");
        let f = fixture();
        install(
            &root,
            &f[if bad == "sequence" {
                "signedBadSequence"
            } else {
                "journal"
            }],
        );
        if bad == "mac" {
            let p = root.join("events.audit.jsonl");
            let s = fs::read_to_string(&p)
                .unwrap()
                .replace("\"mac\":\"", "\"mac\":\"0");
            fs::write(p, s).unwrap();
        }
        if bad == "head" {
            fs::write(root.join("events.head.json"), "{}").unwrap();
        }
        let before = fs::read(root.join("events.jsonl")).unwrap();
        assert!(RuntimeStore::open(config(&root)).is_err(), "{bad}");
        assert_eq!(fs::read(root.join("events.jsonl")).unwrap(), before);
    }
}
#[test]
fn concurrent_committed_order_and_rejected_transition_do_not_publish() {
    let t = temporary();
    let root = t.path().join("journal");
    let store = RuntimeStore::open(config(&root)).unwrap();
    store
        .append("run_a", "run.started", &started(), NOW)
        .unwrap();
    store
        .append("run_b", "run.started", &started(), NOW)
        .unwrap();
    let handles: Vec<_> = (0..16)
        .map(|i| {
            let s = Arc::clone(&store);
            std::thread::spawn(move || {
                s.append(
                    if i % 2 == 0 { "run_a" } else { "run_b" },
                    "run.checkpointed",
                    &json!({"i":i}),
                    NOW,
                )
                .unwrap()
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    for run in ["run_a", "run_b"] {
        let e = store.read_run(run).unwrap();
        assert_eq!(e.len(), 9);
        for (i, v) in e.iter().enumerate() {
            assert_eq!(v["seq"], i + 1);
        }
    }
    assert!(store
        .append("run_a", "run.cancelled", &json!({}), NOW)
        .is_err());
    assert_eq!(store.read_run("run_a").unwrap().len(), 9);
    assert!(store
        .append("run_a", "future.event", &json!({}), NOW)
        .is_err());
    assert_eq!(store.read_run("run_a").unwrap().len(), 9);
    drop(store);
    let reopened = RuntimeStore::open(config(&root)).unwrap();
    assert_eq!(reopened.read_run("run_a").unwrap().len(), 9);
}
#[test]
fn persisted_masked_event_is_the_only_published_event() {
    let t = temporary();
    let root = t.path().join("journal");
    let s = RuntimeStore::open(config(&root)).unwrap();
    s.append("run_a", "run.started", &started(), NOW).unwrap();
    s.append("run_a","tool.requested",&json!({"toolCallId":"tool_1","capabilityId":"fixture.echo","providerId":"fixture","input":{},"cancelPolicy":"boundary_only"}),NOW).unwrap();
    let e=s.append("run_a","tool.stdout",&json!({"toolCallId":"tool_1","capabilityId":"fixture.echo","providerId":"fixture","chunk":"password=never-publish-this"}),NOW).unwrap();
    assert!(!e.to_string().contains("never-publish-this"));
    assert_eq!(s.read_run("run_a").unwrap()[2], e);
}

#[test]
fn signed_crash_transactions_recover_to_the_anchor_without_losing_legacy_bytes() {
    let f = fixture();
    let run = f["journalEvents"][0]["runId"].as_str().unwrap();
    for (name, count) in [("crashRollback", 3), ("crashCommitted", 4)] {
        let t = temporary();
        let root = t.path().join("journal");
        install(&root, &f[name]);
        let s = RuntimeStore::open(config(&root)).unwrap();
        assert_eq!(s.read_run(run).unwrap().len(), count);
        assert!(!root.join("events.transaction.json").exists());
        if count == 3 {
            assert_eq!(
                fs::read_to_string(root.join("events.jsonl")).unwrap(),
                f["journal"]["files"]["events.jsonl"].as_str().unwrap()
            );
        }
        assert_eq!(s.read_run(run).unwrap()[2]["payloadV"], 0);
    }
}

#[test]
fn explicit_foreign_lease_takeover_and_one_canonical_profile_owner() {
    let t = temporary();
    let root = t.path().join("journal");
    let s = RuntimeStore::open(config(&root)).unwrap();
    s.append("run_a", "run.started", &started(), NOW).unwrap();
    let same = RuntimeStore::open(config(&root)).unwrap();
    assert!(Arc::ptr_eq(&s, &same));
    drop(same);
    let mut other = config(&root);
    other.owner_id = "replacement-owner".into();
    assert!(RuntimeStore::open(other.clone()).is_err());
    drop(s);
    let previous: Value =
        serde_json::from_slice(&fs::read(root.join("leases").join("run_a.lease.json")).unwrap())
            .unwrap();
    let later = "2026-10-28T13:01:00.000Z";
    let s = RuntimeStore::open(other).unwrap();
    assert!(s
        .append("run_a", "run.checkpointed", &json!({}), later)
        .unwrap_err()
        .code
        .contains("takeover"));
    assert_eq!(s.read_run("run_a").unwrap().len(), 1);
    let grant = json!({"ownerId":"replacement-owner","previousOwnerId":"fixture-owner","acquiredAt":later,"heartbeatAt":later,"expiresAt":"2026-10-28T13:01:30.000Z","previousHeartbeatAt":previous["heartbeatAt"],"previousExpiresAt":previous["expiresAt"],"reason":"takeover"});
    assert_eq!(
        s.append("run_a", "lease.takeover", &grant, later).unwrap()["seq"],
        2
    );
    s.append("run_a", "run.finished", &json!({}), later)
        .unwrap();
    assert!(!root.join("leases").join("run_a.lease.json").exists());
}

#[test]
fn writer_backpressure_means_unsubmitted_and_tickets_preserve_event_order() {
    use codevalanche_agent_durable_writer::{Admission, WriterClient};
    let t = temporary();
    let root = t.path().join("journal");
    let (writer, history) =
        WriterClient::open_with_replay(&root, NOW, "fixture-owner", None).unwrap();
    assert!(history.is_empty());
    let mut tickets = Vec::new();
    let mut saw_backpressure = false;
    for seq in 1..=110 {
        let event = json!({"v":1,"runId":"run_a","seq":seq,"ts":NOW,"kind":if seq==1{"run.started"}else{"run.checkpointed"},"payloadV":1,"payload":{"padding":"x".repeat(16000)}});
        loop {
            match writer.append(event.clone(), NOW.into()) {
                Admission::Admitted(ticket) => {
                    tickets.push(ticket);
                    break;
                }
                Admission::Backpressure => {
                    saw_backpressure = true;
                    writer.wait_ready(std::time::Duration::from_millis(20));
                }
                Admission::Refused(r) => panic!("{r}"),
            }
        }
    }
    for (i, ticket) in tickets.into_iter().enumerate() {
        assert_eq!(ticket.wait_event().unwrap()["seq"], i + 1);
    }
    assert!(saw_backpressure);
    writer.close().unwrap();
    let (writer, events) =
        WriterClient::open_with_replay(&root, NOW, "fixture-owner", None).unwrap();
    assert_eq!(events.len(), 110);
    writer.close().unwrap();
}

#[test]
fn forward_payloads_are_readable_with_degradation_but_never_mutable() {
    let f = fixture();
    let t = temporary();
    let root = t.path().join("journal");
    install(&root, &f["signedForward"]);
    let s = RuntimeStore::open(config(&root)).unwrap();
    let id = f["forwardEvents"][0]["runId"].as_str().unwrap();
    assert_eq!(
        s.read_run(id).unwrap(),
        f["forwardEvents"].as_array().unwrap().clone()
    );
    let state = kernel::replay(&s.read_run(id).unwrap()).unwrap();
    assert_eq!(state["degradedEvents"].as_array().unwrap().len(), 2);
    assert_eq!(
        s.append(id, "run.checkpointed", &json!({}), NOW)
            .unwrap_err()
            .code,
        "run_state_degraded"
    );
    assert_eq!(
        fs::read_to_string(root.join("events.jsonl")).unwrap(),
        f["signedForward"]["files"]["events.jsonl"]
            .as_str()
            .unwrap()
    );
}

#[test]
fn external_audit_key_config_and_unknown_commit_truth_fail_closed() {
    let t = temporary();
    let root = t.path().join("journal");
    let key = t.path().join("keys").join("audit.key");
    let mut cfg = config(&root);
    cfg.external_key = Some(key.clone());
    let s = RuntimeStore::open(cfg.clone()).unwrap();
    s.append("run_a", "run.started", &started(), NOW).unwrap();
    assert!(key.is_file());
    assert!(!root.join("events.audit.key").exists());
    let head = root.join("events.head.json");
    fs::write(&head, "{}").unwrap();
    assert!(s
        .append("run_a", "run.checkpointed", &json!({}), NOW)
        .is_err());
    assert_eq!(
        s.read_run("run_a").unwrap_err().code,
        "runtime_truth_unknown"
    );
    drop(s);
    assert!(RuntimeStore::open(cfg).is_err());
}

#[test]
fn actual_typescript_compacted_history_and_retired_runs_remain_readable() {
    let f = fixture();
    let t = temporary();
    let root = t.path().join("journal");
    install(&root, &f["compacted"]);
    let s = RuntimeStore::open(config(&root)).unwrap();
    assert_eq!(
        s.read_run("run_archived").unwrap(),
        f["compactLive"].as_array().unwrap().clone()
    );
    assert_eq!(
        s.read_run_full("run_archived").unwrap(),
        f["archiveFull"].as_array().unwrap().clone()
    );
    let before = fs::read(root.join("events.audit.jsonl")).unwrap();
    s.append("run_new", "run.started", &started(), NOW).unwrap();
    assert!(fs::read(root.join("events.audit.jsonl"))
        .unwrap()
        .starts_with(&before));
    drop(s);
    assert_eq!(
        RuntimeStore::open(config(&root))
            .unwrap()
            .read_run_full("run_archived")
            .unwrap(),
        f["archiveFull"].as_array().unwrap().clone()
    );
    let root = t.path().join("retired");
    install(&root, &f["retired"]);
    let s = RuntimeStore::open(config(&root)).unwrap();
    assert_eq!(s.list_runs().unwrap().len(), 1);
    assert_eq!(s.read_run("run_other").unwrap().len(), 2);
    s.append("run_other", "run.checkpointed", &json!({}), NOW)
        .unwrap();
    assert_eq!(s.list_runs().unwrap().len(), 2);
    fs::write(root.join("retired-runs.json"), "{}").unwrap();
    assert_eq!(s.list_runs().unwrap().len(), 2);
}

#[test]
fn lost_ticket_after_commit_reopens_from_durable_history_without_reusing_sequence() {
    use codevalanche_agent_durable_writer::{Admission, WriterClient};
    let t = temporary();
    let root = t.path().join("journal");
    let writer = WriterClient::open(&root, NOW, "fixture-owner").unwrap();
    let e = json!({"v":1,"runId":"run_a","seq":1,"ts":NOW,"kind":"run.started","payloadV":1,"payload":started()});
    match writer.append(e, NOW.into()) {
        Admission::Admitted(ticket) => drop(ticket),
        _ => panic!("start must be submitted"),
    };
    writer.close().unwrap();
    let s = RuntimeStore::open(config(&root)).unwrap();
    assert_eq!(s.read_run("run_a").unwrap().len(), 1);
    assert_eq!(
        s.append("run_a", "run.checkpointed", &json!({}), NOW)
            .unwrap()["seq"],
        2
    );
}

#[test]
fn actual_typescript_unsigned_history_is_read_only_and_not_silently_resigned() {
    let f = fixture();
    let t = temporary();
    let root = t.path().join("journal");
    fs::create_dir(&root).unwrap();
    for (name, bytes) in f["unsigned"]["files"].as_object().unwrap() {
        fs::write(root.join(name), bytes.as_str().unwrap()).unwrap();
    }
    let before = fs::read(root.join("events.jsonl")).unwrap();
    let s = RuntimeStore::open(config(&root)).unwrap();
    let run = f["unsigned"]["events"][0]["runId"].as_str().unwrap();
    assert_eq!(
        s.read_run(run).unwrap(),
        f["unsigned"]["events"].as_array().unwrap().clone()
    );
    assert_eq!(
        s.append(run, "run.checkpointed", &json!({}), NOW)
            .unwrap_err()
            .code,
        "invalid-for-mutation"
    );
    assert!(s.allocate_id("run").is_err());
    assert_eq!(fs::read(root.join("events.jsonl")).unwrap(), before);
    assert!(!root.join("events.audit.key").exists());
}

#[test]
fn ledger_stub_and_archive_corruption_never_restore_unverified_history() {
    let f = fixture();
    for bad in ["ledger", "stub", "archive"] {
        let t = temporary();
        let root = t.path().join("journal");
        install(&root, &f["compacted"]);
        if bad == "ledger" {
            let p = root.join("events.archive-ledger.json");
            let mut v: Value = serde_json::from_slice(&fs::read(&p).unwrap()).unwrap();
            v["mac"] = json!("0".repeat(64));
            fs::write(p, serde_json::to_vec(&v).unwrap()).unwrap();
            assert!(RuntimeStore::open(config(&root)).is_err());
        }
        if bad == "stub" {
            let p = root.join("events.jsonl");
            let data = fs::read_to_string(&p)
                .unwrap()
                .replace("\"chunk\":\"\"", "\"chunk\":\"!\"");
            fs::write(p, data).unwrap();
            assert!(RuntimeStore::open(config(&root)).is_err());
        }
        if bad == "archive" {
            let s = RuntimeStore::open(config(&root)).unwrap();
            let archive = fs::read_dir(root.join("archive"))
                .unwrap()
                .map(|e| e.unwrap().path())
                .find(|p| p.extension().is_some_and(|e| e == "gz"))
                .unwrap();
            let mut bytes = fs::read(&archive).unwrap();
            let last = bytes.len() - 1;
            bytes[last] ^= 1;
            fs::write(archive, bytes).unwrap();
            assert!(s.read_run_full("run_archived").is_err());
        }
    }
}

#[test]
fn masked_archive_records_and_retired_domain_invalid_legacy_history_are_preserved() {
    let f = fixture();
    let t = temporary();
    let root = t.path().join("masked");
    install(&root, &f["maskedCompacted"]);
    let s = RuntimeStore::open(config(&root)).unwrap();
    assert_eq!(
        s.read_run("run_archived").unwrap(),
        f["maskedLive"].as_array().unwrap().clone()
    );
    assert_eq!(
        s.read_run_full("run_archived").unwrap(),
        f["maskedFull"].as_array().unwrap().clone()
    );
    assert!(
        !serde_json::to_string(&s.read_run_full("run_archived").unwrap())
            .unwrap()
            .contains("fixture-old-secret")
    );
    drop(s);
    let root = t.path().join("unusable");
    install(&root, &f["retiredUnusable"]);
    let s = RuntimeStore::open(config(&root)).unwrap();
    let id = f["unusableEvents"][0]["runId"].as_str().unwrap();
    assert_eq!(
        s.read_run(id).unwrap(),
        f["unusableEvents"].as_array().unwrap().clone()
    );
    assert!(s.list_runs().unwrap().is_empty());
    assert!(s.append(id, "run.checkpointed", &json!({}), NOW).is_err());
}

#[test]
fn exact_utf16_wire_tail_matches_typescript_and_does_not_block_subsequent_appends() {
    let f = fixture();
    for case in f["wireCases"].as_array().unwrap() {
        let events = case["events"].as_array().unwrap();
        let wire = kernel::replay_for_wire(events).unwrap();
        assert_eq!(
            wire.json_stringify().as_bytes(),
            case["encodedState"].as_str().unwrap().as_bytes()
        );
        assert_eq!(
            wire.in_envelope(json!({"ok":true}), "state").unwrap(),
            case["encodedEnvelope"]
        );
        assert_eq!(
            kernel::replay(events).is_err(),
            case["requiresWire"] == true
        );
    }
    let t = temporary();
    let root = t.path().join("journal");
    let s = RuntimeStore::open(config(&root)).unwrap();
    let cases = f["wireCases"].as_array().unwrap();
    let events = cases[0]["events"].as_array().unwrap();
    let id = events[0]["runId"].as_str().unwrap();
    for event in events {
        s.append(id, event["kind"].as_str().unwrap(), &event["payload"], NOW)
            .unwrap();
    }
    assert_eq!(
        s.list_runs().unwrap_err().code,
        "run_state_requires_utf16_wire"
    );
    assert_eq!(
        s.list_runs_for_wire().unwrap()[0].json_stringify(),
        cases[0]["encodedState"]
    );
    s.append(id, "run.checkpointed", &json!({}), NOW).unwrap();
    assert_eq!(
        s.list_runs_for_wire().unwrap()[0].json_stringify(),
        cases[1]["encodedState"]
    );
    drop(s);
    let s = RuntimeStore::open(config(&root)).unwrap();
    assert_eq!(
        s.list_runs_for_wire().unwrap()[0].json_stringify(),
        cases[1]["encodedState"]
    );
    let tail = &cases[2]["events"].as_array().unwrap().last().unwrap()["payload"];
    s.append(id, "tool.stdout", tail, NOW).unwrap();
    assert_eq!(s.list_runs().unwrap().len(), 1);
    assert_eq!(
        s.list_runs_for_wire().unwrap()[0].json_stringify(),
        cases[2]["encodedState"]
    );
    drop(s);
    assert_eq!(
        RuntimeStore::open(config(&root))
            .unwrap()
            .list_runs_for_wire()
            .unwrap()[0]
            .json_stringify(),
        cases[2]["encodedState"]
    );
}

#[test]
fn stored_lone_surrogate_uses_exact_wire_access_without_rewriting_bytes() {
    let f = fixture();
    let t = temporary();
    let root = t.path().join("journal");
    install(&root, &f["signedStoredSurrogate"]);
    let before = fs::read(root.join("events.jsonl")).unwrap();
    let s = RuntimeStore::open(config(&root)).unwrap();
    let id = f["journalEvents"][0]["runId"].as_str().unwrap();
    assert_eq!(
        s.read_run(id).unwrap_err().code,
        "event_requires_utf16_wire"
    );
    let events = s.read_run_for_wire(id).unwrap();
    assert_eq!(
        events[0].json_stringify(),
        f["signedStoredSurrogate"]["files"]["events.jsonl"]
            .as_str()
            .unwrap()
            .trim()
    );
    assert!(kernel::replay_wire_events(&events)
        .unwrap()
        .try_value()
        .is_ok());
    assert_eq!(fs::read(root.join("events.jsonl")).unwrap(), before);
}

#[test]
fn stored_legacy_payload_strings_are_readable_without_rewriting_and_cannot_grant_authority() {
    let f = fixture();
    let t = temporary();
    let root = t.path().join("journal");
    install(&root, &f["legacyStrings"]);
    let before = fs::read(root.join("events.jsonl")).unwrap();
    let s = RuntimeStore::open(config(&root))
        .expect("actual TS-authored legacy string rows must open readably");
    assert_eq!(fs::read(root.join("events.jsonl")).unwrap(), before);
    assert!(s.read_run("run_strings").is_err());
    for (id, offset, count) in [
        ("run_strings", 0, 3),
        ("run_policy", 3, 1),
        ("run_header_ts", 4, 1),
        ("run_header_kind", 5, 2),
        ("run_opaque_tool", 7, 4),
        ("run_derived", 11, 4),
        ("run_trimmed", 15, 1),
    ] {
        let events = s.read_run_for_wire(id).unwrap();
        assert_eq!(events.len(), count);
        for (i, event) in events.iter().enumerate() {
            assert_eq!(
                event.json_stringify(),
                f["legacyStringWires"]["events"][offset + i]
            );
        }
        assert_eq!(
            kernel::replay_wire_events(&events)
                .unwrap()
                .json_stringify(),
            f["legacyStringWires"]["states"][id]
        );
    }
    assert_eq!(
        f["legacyStringWires"]["headerRunIdResult"]["accepted"],
        false
    );
    assert_eq!(
        f["legacyStringWires"]["headerRunIdResult"]["error"],
        "URI malformed"
    );
    assert!(s
        .append("run_policy", "run.checkpointed", &json!({}), NOW)
        .is_err());
    assert!(s
        .append("run_header_ts", "run.checkpointed", &json!({}), NOW)
        .is_err());
    assert!(s
        .append("run_header_kind", "run.checkpointed", &json!({}), NOW)
        .is_err());
    assert!(s
        .append("run_opaque_tool", "run.checkpointed", &json!({}), NOW)
        .is_err());
    s.append(
        "run_strings",
        "run.checkpointed",
        &json!({"continued":true}),
        NOW,
    )
    .unwrap();
    drop(s);
    RuntimeStore::open(config(&root)).unwrap();
    let corrupt = t.path().join("corrupt");
    install(&corrupt, &f["legacyStrings"]);
    let event_path = corrupt.join("events.jsonl");
    let altered = fs::read_to_string(&event_path)
        .unwrap()
        .replacen("\\udc00", "\\udc01", 1);
    fs::write(&event_path, &altered).unwrap();
    let error = RuntimeStore::open(config(&corrupt)).err().unwrap();
    assert_eq!(error.code, "journal_chain_mismatch");
    assert_eq!(fs::read_to_string(event_path).unwrap(), altered);
}

#[test]
fn native_http_response_preserves_legacy_wire_state_and_binary_bodies() {
    use codevalanche_agent_runtime::http::{metadata::service::MetadataResponse, response::AgentResponse};
    let fixture = fixture();
    let temp = temporary();
    let root = temp.path().join("journal");
    install(&root, &fixture["legacyStrings"]);
    let before = fs::read(root.join("events.jsonl")).unwrap();
    let store = RuntimeStore::open(config(&root)).unwrap();
    let state = kernel::replay_wire_events(&store.read_run_for_wire("run_strings").unwrap()).unwrap();
    assert!(state.try_value().is_err());
    let response = AgentResponse::state(200, json!({"requestId":"req_fixture","ok":true,"runId":"run_strings"}), &state).unwrap();
    let encoded = String::from_utf8(response.body).unwrap();
    let expected = fixture["legacyStringWires"]["states"]["run_strings"].as_str().unwrap();
    assert!(encoded.contains(&format!("\"state\":{expected}")));
    assert_eq!(response.status, 200);
    assert_eq!(response.headers["content-type"], "application/json");
    assert_eq!(fs::read(root.join("events.jsonl")).unwrap(), before);
    let bytes = vec![0, 255, 13, 10];
    let binary = AgentResponse::from(MetadataResponse {
        status: 200,
        headers: std::collections::BTreeMap::from([("content-type".into(), "application/octet-stream".into())]),
        body: bytes.clone(),
    });
    assert_eq!(binary.body, bytes);
    assert_eq!(binary.headers["content-type"], "application/octet-stream");
    assert!(binary.suppress_body().body.is_empty());
}

#[test]
fn wire_replay_interns_equal_legacy_ids_across_reopen_tables() {
    let f = fixture();
    let t = temporary();
    let root = t.path().join("journal");
    install(&root, &f["legacyStrings"]);
    let s = RuntimeStore::open(config(&root)).unwrap();
    let old = s.read_run_for_wire("run_opaque_tool").unwrap();
    drop(s);
    let s = RuntimeStore::open(config(&root)).unwrap();
    let new = s.read_run_for_wire("run_opaque_tool").unwrap();
    let mixed = vec![
        old[0].clone(),
        old[1].clone(),
        new[2].clone(),
        new[3].clone(),
    ];
    assert_eq!(
        kernel::replay_wire_events(&mixed).unwrap().json_stringify(),
        f["legacyStringWires"]["states"]["run_opaque_tool"]
    );
}

#[test]
fn small_appends_do_not_copy_accumulated_tool_inputs_evidence_or_plans() {
    for legacy in [false, true] {
        let t = temporary();
        let root = t.path().join("journal");
        let run = if legacy {
            "run_strings"
        } else {
            "run_allocation"
        };
        if legacy {
            install(&root, &fixture()["legacyStrings"]);
        }
        let store = RuntimeStore::open(config(&root)).unwrap();
        if !legacy {
            store.append(run, "run.started", &started(), NOW).unwrap();
        }
        let identity = |id: &str| json!({"toolCallId":id,"capabilityId":"fixture.echo","providerId":"fixture"});
        let mut requested = identity("tool_small");
        requested["input"] = json!({});
        requested["cancelPolicy"] = json!("boundary_only");
        store
            .append(run, "tool.requested", &requested, NOW)
            .unwrap();
        let checkpoint = json!({"tick":true});
        let mut small_output = identity("tool_small");
        small_output["chunk"] = json!("tick");
        let baseline_checkpoint = allocated_by_append(&store, run, "run.checkpointed", &checkpoint);
        let baseline_stdout = allocated_by_append(&store, run, "tool.stdout", &small_output);
        let large = "history".repeat(16 * 1024);
        for i in 0..4 {
            let id = format!("tool_history_{i}");
            let mut request = identity(&id);
            request["input"] = json!({"body":large});
            request["cancelPolicy"] = json!("boundary_only");
            store.append(run, "tool.requested", &request, NOW).unwrap();
            let mut evidence = identity(&id);
            evidence["kind"] = json!("artifact");
            evidence["content"] = json!(large);
            store.append(run, "evidence.added", &evidence, NOW).unwrap();
            store.append(run,"plan.proposed",&json!({"id":format!("plan_{i}"),"steps":[{"id":format!("step_{i}"),"text":large}]}),NOW).unwrap();
            let mut resolved = identity(&id);
            resolved["output"] = json!({"body":large});
            store.append(run, "tool.resolved", &resolved, NOW).unwrap();
        }
        let mut heavy = identity("tool_heavy");
        heavy["input"] = json!({"body":large.repeat(2)});
        heavy["cancelPolicy"] = json!("boundary_only");
        store.append(run, "tool.requested", &heavy, NOW).unwrap();
        let mut output = identity("tool_heavy");
        output["chunk"] = json!("tick");
        let grown_checkpoint = allocated_by_append(&store, run, "run.checkpointed", &checkpoint);
        let grown_stdout = allocated_by_append(&store, run, "tool.stdout", &output);
        eprintln!("append caller bytes ({run}): checkpoint {baseline_checkpoint}->{grown_checkpoint}; stdout {baseline_stdout}->{grown_stdout}");
        assert!(
            grown_checkpoint <= baseline_checkpoint + 64 * 1024,
            "checkpoint copied history: baseline={baseline_checkpoint}, grown={grown_checkpoint}"
        );
        assert!(grown_stdout<=baseline_stdout+64*1024,"stdout copied history or its retained input: baseline={baseline_stdout}, grown={grown_stdout}");
        let events: Vec<_> = store
            .read_run_for_wire(run)
            .unwrap()
            .iter()
            .filter_map(|event| event.try_value().ok())
            .collect();
        assert_eq!(
            events
                .iter()
                .filter(|event| event["kind"] == "evidence.added")
                .count(),
            4
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event["kind"] == "plan.proposed")
                .count(),
            4
        );
        assert_eq!(
            events
                .iter()
                .find(|event| event["kind"] == "tool.requested"
                    && event["payload"]["toolCallId"] == "tool_heavy")
                .unwrap()["payload"]["input"]["body"]
                .as_str()
                .unwrap()
                .len(),
            large.len() * 2
        );
    }
}

#[test]
fn projection_preflight_refuses_before_commit_and_trial_rejections_leave_next_sequence_available() {
    let t = temporary();
    let root = t.path().join("journal");
    let store = RuntimeStore::open(config(&root)).unwrap();
    let before = fs::read(root.join("events.jsonl")).unwrap();
    let mut bad = started();
    bad["parentRunId"] = json!("bad parent id");
    assert_eq!(
        store
            .append("run_preflight", "run.started", &bad, NOW)
            .unwrap_err()
            .code,
        "run_parent_id_invalid"
    );
    bad.as_object_mut().unwrap().shift_remove("parentRunId");
    bad.as_object_mut()
        .unwrap()
        .shift_remove("permissionSnapshot");
    assert_eq!(
        store
            .append("run_preflight", "run.started", &bad, NOW)
            .unwrap_err()
            .code,
        "run_permission_snapshot_invalid"
    );
    assert_eq!(fs::read(root.join("events.jsonl")).unwrap(), before);
    assert_eq!(
        store
            .append("run_preflight", "run.started", &started(), NOW)
            .unwrap()["seq"],
        1
    );
    assert!(store
        .append("run_preflight", "run.cancelled", &json!({}), NOW)
        .is_err());
    assert_eq!(
        store
            .append("run_preflight", "run.checkpointed", &json!({}), NOW)
            .unwrap()["seq"],
        2
    );
    assert_eq!(
        store
            .append("run_preflight", "run.cancel.requested", &json!({}), NOW)
            .unwrap()["seq"],
        3
    );
    assert!(store
        .append("run_preflight", "run.finished", &json!({}), NOW)
        .is_err());
    assert_eq!(
        store
            .append("run_preflight", "run.cancelled", &json!({}), NOW)
            .unwrap()["seq"],
        4
    );
}
