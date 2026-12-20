//! Test-only seeder for the installed scheduler. It uses the native writer
//! against the bench's closed, disposable profile and its existing audit key.
use super::{archive_fixture_at_cutoff, file_size, iso, journal_bytes, now_ms, schedule, sha256_hex, DAY_MS};
use crate::{JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::{fs, path::{Path, PathBuf}};

const PRESSURE_RUN: &str = "tipar17_pressure";
const SEALED_PROFILE: &str = ".tipar17-synthetic-profile";
const SEALED_VALUE: &str = "tipar17-journal-fixture-v1";
const MIB: u64 = 1024 * 1024;

fn protected_result() -> String {
    "BENCH-TIPAR17 synthetic authoritative result\n".repeat(16_384)
}

fn open(root: &Path, at: &str) -> std::sync::Arc<RuntimeStore> {
    RuntimeStore::open(JournalConfig {
        root_dir: root.into(),
        owner_id: "codevalanche-desktop-native-runtime".into(),
        external_key: None,
        created_at: at.into(),
    }).unwrap()
}

fn seed_reference_result(store: &RuntimeStore, id: &str, at: &str, result: &str) {
    let tool = json!({"toolCallId":"tipar17-tool","capabilityId":"external_agent.run","providerId":"fixture"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"BENCH-TIPAR17 preserve this signed prompt"});
    request["cancelPolicy"] = json!("reversible");
    let append = |kind, payload| store.append(id, kind, &payload, at).unwrap();
    append("run.started", json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"w-tipar17"},
        "goal":"BENCH-TIPAR17 preserve this signed prompt","permissionSnapshot":[]}));
    append("tool.requested", request);
    append("tool.started", tool.clone());
    let mut answer = tool;
    answer["output"] = json!({"assistantMessage":result});
    append("tool.resolved", answer);
    append("run.finished", json!({"summary":"tipar17 protected result"}));
}

fn seed_archive_pressure(store: &RuntimeStore) -> Value {
    let root = store.journal_root();
    assert_eq!(store.head_sequence(PRESSURE_RUN).unwrap(), 0, "the fixture seeds a profile once");
    let now = now_ms();
    let current = iso(now);
    let past = iso(now - 31 * DAY_MS);
    let body: String = (0..14_000).map(|i| sha256_hex(format!("tipar17-technical:{i}").as_bytes())).collect();
    let tool = json!({"toolCallId":"tipar17-technical","capabilityId":"external_agent.run","providerId":"claude-cli"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"BENCH-TIPAR17 archived prompt"});
    request["cancelPolicy"] = json!("reversible");
    let append = |kind, payload| store.append(PRESSURE_RUN, kind, &payload, &past).unwrap();
    append("run.started", json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"w-tipar17"},
        "goal":"BENCH-TIPAR17 archived prompt","permissionSnapshot":[]}));
    append("tool.requested", request);
    append("tool.started", tool.clone());
    let mut counter = tool.clone();
    counter["kind"] = json!("stream_json");
    for n in 1..=32 {
        counter["content"] = json!(json!({"type":"system","subtype":"status","status":"requesting",
            "session_id":"11111111-1111-4111-8111-111111111111",
            "uuid":uuid::Uuid::from_u128(n).to_string()}).to_string());
        append("evidence.added", counter.clone());
    }
    counter["content"] = json!(r#"{"type":"system","subtype":"status","status":"requesting","message":"Keep archived unknown extension"}"#);
    append("evidence.added", counter);
    let mut diagnostic = tool.clone();
    diagnostic["chunk"] = json!(body);
    for _ in 0..24 {
        append("tool.stderr", diagnostic.clone());
    }
    let mut answer = tool;
    answer["output"] = json!({"assistantMessage":"kept result","stderr":body});
    append("tool.resolved", answer);
    append("run.finished", json!({"summary":"tipar17 archived result"}));
    archive_fixture_at_cutoff(store, now, now - 7 * DAY_MS);
    let archived = gzip_bytes(root);
    assert!((6 * MIB..16 * MIB).contains(&archived), "archive must fit within a default slice: {archived}");

    // Recent, signed results supply the lower bound. A compressible body
    // keeps the cost of derived snapshots from deciding the fixture shape.
    let cap = schedule::SCHEDULE.threshold_bytes;
    let target = cap + archived / 3;
    let result = protected_result();
    let mut count = 0_u32;
    while journal_bytes(root).unwrap() <= target {
        assert!(count < 400, "signed pressure fixture failed to reach its target");
        seed_reference_result(store, &format!("tipar17-protected-{count:03}"), &current, &result);
        count += 1;
    }
    let mut receipt = size_receipt(root);
    assert!(receipt["totalBytes"].as_u64().unwrap() > cap);
    assert!(receipt["activeBytes"].as_u64().unwrap() < cap);
    assert!(receipt["totalBytes"].as_u64().unwrap() - archived < cap);
    receipt["protectedResultCount"] = json!(count);
    receipt["pressureDuplicateCount"] = json!(24);
    receipt["pressureCounterCount"] = json!(32);
    receipt
}

fn gzip_bytes(root: &Path) -> u64 {
    fs::read_dir(root.join("archive")).into_iter().flatten().flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".jsonl.gz"))
        .map(|entry| entry.metadata().unwrap().len()).sum()
}

fn size_receipt(root: &Path) -> Value {
    json!({
        "limitBytes":schedule::SCHEDULE.threshold_bytes,
        "totalBytes":journal_bytes(root).unwrap(),
        "activeBytes":file_size(&root.join("events.jsonl")),
        "auditBytes":file_size(&root.join("events.audit.jsonl")),
        "archiveGzipBytes":gzip_bytes(root),
    })
}

fn reference(store: &RuntimeStore, run: &str) -> Value {
    let rows = store.read_run_full(run).unwrap();
    assert_eq!(rows.first().unwrap()["kind"], "run.started");
    assert_eq!(rows.last().unwrap()["kind"], "run.finished");
    let start = &rows[0]["payload"];
    let prompt = start["studioSendV1"]["prompt"].as_str().or_else(|| start["goal"].as_str()).unwrap();
    let result = rows.iter().rev().find_map(|row| {
        (row["kind"] == "tool.resolved").then(|| row["payload"]["output"]["assistantMessage"].as_str()).flatten()
    }).unwrap();
    assert!(prompt.starts_with("BENCH-"), "the reference is a synthetic Studio prompt");
    assert!(!result.is_empty());
    json!({"runId":run,"promptSha256":sha256_hex(prompt.as_bytes()),"resultSha256":sha256_hex(result.as_bytes())})
}

fn expired_details(store: &RuntimeStore) -> (u64, u64) {
    let history = store.read_run_full(PRESSURE_RUN).unwrap();
    assert_eq!(history.last().unwrap()["kind"], "run.finished");
    assert!(history.iter().any(|row| row["kind"] == "tool.resolved"
        && row["payload"]["output"]["assistantMessage"] == "kept result"
        && row["payload"]["output"]["stderr"].as_str().is_some_and(|body| body.len() > 800_000)));
    assert!(history.iter().any(|row| row["kind"] == "evidence.added"
        && row["payload"]["content"].as_str().is_some_and(|body| body.contains("Keep archived unknown extension"))));
    let duplicates = history.iter().filter(|row| row["kind"] == "tool.stderr" && row["payload"]["chunk"] == "").count() as u64;
    let counters = history.iter().filter(|row| row["kind"] == "evidence.added" && row["payload"]["content"] == "").count() as u64;
    (duplicates, counters)
}

#[test]
#[ignore = "manual, writes and reads a signed synthetic journal above 200 MiB"]
fn tipar17_default_cap_after_synthetic_use_and_restart() {
    let fixture = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let root = fixture.path().join("agent-events-v2");
    let current = iso(now_ms());
    let store = open(&root, &current);
    seed_reference_result(&store, "tipar17-reference", &current, "BENCH-TIPAR17 keep this result");
    let expected = reference(&store, "tipar17-reference");
    let before = seed_archive_pressure(&store);
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    store.drain_for_shutdown().unwrap();
    drop(store);

    for tick in 1..=6 {
        let store = open(&root, &current);
        let actual = std::sync::Mutex::new(Value::Null);
        schedule::run_attempt(&store, &schedule::SCHEDULE, super::CompactionOptions::default(), false, tick, false,
            &|_,_,record| *actual.lock().unwrap() = record);
        println!("TIPAR17 default tick={tick} before={before} result={}", actual.into_inner().unwrap());
        assert_eq!(reference(&store, "tipar17-reference"), expected);
        store.drain_for_shutdown().unwrap();
        drop(store);
        if journal_bytes(&root).unwrap() <= schedule::SCHEDULE.threshold_bytes {
            break;
        }
    }
    let reopened = open(&root, &current);
    let after = size_receipt(&root);
    let (duplicates, counters) = expired_details(&reopened);
    println!("TIPAR17 default proof before={before} after={after} expired_duplicates={duplicates} expired_counters={counters}");
    assert!(after["totalBytes"].as_u64().unwrap() <= schedule::SCHEDULE.threshold_bytes);
    assert!(duplicates > 0 && counters > 0);
    assert_eq!(reference(&reopened, "tipar17-reference"), expected);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);

    // A separate run of the same scheduler against a floor already made
    // too large by signed results. Audit, stubs and indices are extra.
    let cap = schedule::SCHEDULE.threshold_bytes;
    let result = protected_result();
    let mut count = before["protectedResultCount"].as_u64().unwrap();
    while count * (result.len() as u64) <= cap {
        seed_reference_result(&reopened, &format!("tipar17-protected-{count:03}"), &current, &result);
        count += 1;
    }
    let floor = count * result.len() as u64;
    let required_run = format!("tipar17-protected-{:03}", count - 1);
    let expected_required = reference(&reopened, &required_run);
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    reopened.drain_for_shutdown().unwrap();
    drop(reopened);
    let over = open(&root, &current);
    let actual = std::sync::Mutex::new(Value::Null);
    schedule::run_attempt(&over, &schedule::SCHEDULE, super::CompactionOptions::default(), false, 1, false,
        &|_,_,record| *actual.lock().unwrap() = record);
    let actual = actual.into_inner().unwrap();
    assert!(actual["overBudgetBytes"].as_u64().unwrap() > 0, "{actual}");
    assert_eq!(reference(&over, &required_run), expected_required);
    assert_eq!(reference(&over, "tipar17-reference"), expected);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
    println!("TIPAR17 protected floor_bytes={floor} total_after_bytes={} over_budget_bytes={} reason={}",
        actual["totalAfterBytes"], actual["overBudgetBytes"], actual["reason"]);
}

#[test]
#[ignore = "manual, requires closed Windows Sandbox profile and a signed synthetic Studio reference"]
fn tipar17_signed_input_for_installed_scheduler() {
    let env_path = |name| PathBuf::from(std::env::var_os(name).unwrap());
    let bench = fs::canonicalize(env_path("FN3_TEST_ROOT")).unwrap();
    let profile = fs::canonicalize(env_path("TIPAR17_PROFILE")).unwrap();
    assert!(profile.starts_with(&bench) && profile != bench && profile.file_name().unwrap() == "creator-desktop");
    assert_eq!(fs::read_to_string(profile.join(SEALED_PROFILE)).unwrap().trim(), SEALED_VALUE);
    let witness = env_path("TIPAR17_WITNESS");
    let parent = fs::canonicalize(witness.parent().unwrap()).unwrap();
    assert!(parent.starts_with(&bench) && !parent.starts_with(&profile));
    let root = fs::canonicalize(profile.join("agent-events-v2")).unwrap();
    assert_eq!(root, profile.join("agent-events-v2"));
    let reference_run = std::env::var("TIPAR17_REFERENCE_RUN").unwrap();
    let store = open(&root, &iso(now_ms()));
    assert_eq!(store.runtime_truth().unwrap()["truthMode"], "durable");
    let reference = reference(&store, &reference_run);
    let mode = std::env::var("TIPAR17_MODE").unwrap();
    let receipt = match mode.as_str() {
        "seed" => {
            assert!(!witness.exists());
            json!({"reference":reference,"before":seed_archive_pressure(&store)})
        }
        "verify" => {
            let before: Value = serde_json::from_slice(&fs::read(&witness).unwrap()).unwrap();
            assert_eq!(before["reference"], reference);
            let after = size_receipt(&root);
            let (duplicates, counters) = expired_details(&store);
            assert!(after["totalBytes"].as_u64().unwrap() <= schedule::SCHEDULE.threshold_bytes, "{after}");
            assert!(after["archiveGzipBytes"].as_u64().unwrap() < before["before"]["archiveGzipBytes"].as_u64().unwrap());
            assert!(duplicates > 0 && counters > 0);
            json!({"reference":reference,"after":after,"expiredDuplicates":duplicates,"expiredCounters":counters})
        }
        _ => panic!("use seed or verify"),
    };
    store.drain_for_shutdown().unwrap();
    drop(store);
    if mode == "seed" {
        let mut output = fs::OpenOptions::new().create_new(true).write(true).open(&witness).unwrap();
        serde_json::to_writer_pretty(&mut output, &receipt).unwrap();
        output.sync_all().unwrap();
    }
    println!("TIPAR17 {mode} {receipt}");
}
