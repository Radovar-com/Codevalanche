//! V14: what a run's history leaves on disk. A synthetic history is written by
//! this version and the same one laid out as an older version wrote it, clear;
//! then every byte of every file of the journal (archives unpacked) is searched
//! for the invented keys. Only the kind of field and the count are printed.
#[path = "support/journal_compaction.rs"]
mod support;
use codevalanche_agent_durable_writer::Journal;
use codevalanche_agent_runtime::{journal_compaction::CompactionOptions, JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    io::Read,
    path::{Path, PathBuf},
    sync::Arc,
};

const NOW: &str = "2026-10-28T13:00:00.000Z";
const RUN: &str = "run_keys";
/// Fields the journal masks, and those it keeps as they are because the run is
/// read, resumed or undone from them.
const MASKED: [&str; 10] = ["stdout", "stderr", "stream_json", "summary", "diff", "artifact", "native_event", "diagnostic", "answer", "transcript"];
const STRUCTURE: [&str; 2] = ["tool input", "diff artifact"];

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}
/// Two invented keys of a field: one the journal has always masked, one of a
/// vendor only the shared list knows.
fn keys(field: &str) -> [String; 2] {
    let body = sha(field.as_bytes());
    [format!("{}{body}", "sk-"), format!("{}{body}", "xai-")]
}
fn says(field: &str) -> String {
    let [always, vendor] = keys(field);
    format!("before {always} between {vendor} after {field}")
}
fn history() -> Vec<(&'static str, Value)> {
    let tool = |more: Value| {
        let mut payload = json!({"toolCallId":"tool_1","capabilityId":"external_agent.run","providerId":"external-agent"});
        payload.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        payload
    };
    vec![
        ("run.started", json!({"goal":"g","actor":{"id":"a","kind":"local_user"},"workspace":{"id":"w","rootRef":"local:/w"},"permissionSnapshot":[]})),
        ("tool.requested", tool(json!({"input":{"prompt":says("tool input")},"cancelPolicy":"boundary_only"}))),
        ("tool.started", tool(json!({}))),
        ("tool.stdout", tool(json!({"chunk":says("stdout")}))),
        ("tool.stderr", tool(json!({"chunk":says("stderr")}))),
        ("evidence.added", tool(json!({"kind":"stream_json","content":json!({"type":"x","text":says("stream_json")}).to_string()}))),
        ("evidence.added", tool(json!({"kind":"summary","content":says("summary")}))),
        ("evidence.added", tool(json!({"kind":"diff","content":says("diff")}))),
        ("evidence.added", tool(json!({"kind":"artifact","content":says("artifact")}))),
        ("evidence.added", tool(json!({"kind":"native_event","content":says("native_event")}))),
        ("evidence.added", tool(json!({"kind":"diagnostic","content":says("diagnostic")}))),
        ("tool.exited", tool(json!({"exitCode":0}))),
        ("tool.resolved", tool(json!({"output":{"assistantMessage":says("answer"),"assistantTranscript":says("transcript"),"diffArtifact":{"artifactId":"d","format":"unified_diff","content":says("diff artifact")}}}))),
        ("run.finished", json!({})),
    ]
}
fn event(seq: usize, kind: &str, payload: &Value) -> Value {
    json!({"v":1,"runId":RUN,"seq":seq,"ts":NOW,"kind":kind,"payloadV":1,"payload":payload})
}
fn root(dir: &tempfile::TempDir) -> PathBuf {
    let root = dir.path().join("journal");
    std::fs::create_dir_all(&root).unwrap();
    root.canonicalize().unwrap()
}
fn temporary() -> tempfile::TempDir {
    let owned = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root");
    tempfile::Builder::new().prefix("secrets-on-disk-").tempdir_in(owned).unwrap()
}
fn write(root: &Path) {
    let mut journal = Journal::open(root, NOW, "owner").unwrap();
    for (n, (kind, payload)) in history().iter().enumerate() {
        journal.append(&event(n + 1, kind, payload), NOW).unwrap();
    }
}
fn open(root: &Path) -> Arc<RuntimeStore> {
    RuntimeStore::open(JournalConfig { root_dir: root.to_owned(), owner_id: "owner".into(), external_key: None, created_at: NOW.into() }).unwrap()
}

/// The same history as a version without the mask left it: clear lines, signed.
fn write_as_an_older_version(root: &Path) {
    write(root);
    let secret = std::fs::read_to_string(root.join("events.audit.key")).unwrap().trim().to_owned();
    let hmac = |data: &str| {
        let mut key = [0u8; 64];
        key[..secret.len().min(64)].copy_from_slice(&secret.as_bytes()[..secret.len().min(64)]);
        assert!(secret.len() <= 64);
        let inner = Sha256::new().chain_update(key.map(|b| b ^ 0x36)).chain_update(data).finalize();
        Sha256::new().chain_update(key.map(|b| b ^ 0x5c)).chain_update(inner).finalize().iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    // Flat ASCII records: signed over their keys in order, without `mac`.
    let sign = |record: &mut Value| {
        record.as_object_mut().unwrap().remove("mac");
        let sorted: BTreeMap<&String, &Value> = record.as_object().unwrap().iter().collect();
        let mac = hmac(&serde_json::to_string(&sorted).unwrap());
        record["mac"] = json!(mac);
    };
    let clear: String = history().iter().enumerate().map(|(n, (kind, payload))| format!("{}\n", event(n + 1, kind, payload))).collect();
    let mut last = Value::Null;
    let audit: String = std::fs::read_to_string(root.join("events.audit.jsonl")).unwrap().lines().zip(clear.lines()).map(|(entry, line)| {
        let mut entry: Value = serde_json::from_str(entry).unwrap();
        entry["eventHash"] = json!(format!("sha256:{}", sha(line.as_bytes())));
        entry["previousMac"] = last.clone();
        sign(&mut entry);
        last = entry["mac"].clone();
        format!("{entry}\n")
    }).collect();
    let mut head: Value = serde_json::from_str(&std::fs::read_to_string(root.join("events.head.json")).unwrap()).unwrap();
    head["lastMac"] = last;
    head["eventsBytes"] = json!(clear.len());
    head["auditBytes"] = json!(audit.len());
    sign(&mut head);
    std::fs::write(root.join("events.jsonl"), clear).unwrap();
    std::fs::write(root.join("events.audit.jsonl"), audit).unwrap();
    for path in [root.join("events.head.json"), Journal::anchor_for_root(root).unwrap()] {
        std::fs::write(path, format!("{head}\n")).unwrap();
    }
}

/// Every key found, as `file: field (always | vendor)`, with its count.
fn found(dir: &Path) -> BTreeMap<String, usize> {
    fn walk(dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(&path, out);
                continue;
            }
            let bytes = std::fs::read(&path).unwrap();
            let mut name = path.file_name().unwrap().to_string_lossy().into_owned();
            if bytes.starts_with(&[0x1f, 0x8b]) {
                let mut plain = Vec::new();
                flate2::read::MultiGzDecoder::new(&bytes[..]).read_to_end(&mut plain).unwrap();
                name = "archive".into();
                out.push((name.clone(), plain));
            }
            if path.components().any(|part| part.as_os_str() == "backups") {
                name = "backup".into();
            }
            out.push((name, bytes));
        }
    }
    let mut files = Vec::new();
    walk(dir, &mut files);
    assert!(files.iter().any(|(name, bytes)| name == "events.jsonl" && !bytes.is_empty()));
    let mut counts = BTreeMap::new();
    for (name, bytes) in files {
        for field in MASKED.iter().chain(&STRUCTURE) {
            for (key, which) in keys(field).iter().zip(["always", "vendor"]) {
                let count = bytes.windows(key.len()).filter(|window| *window == key.as_bytes()).count();
                if count > 0 {
                    *counts.entry(format!("{name}: {field} ({which})")).or_default() += count;
                }
            }
        }
    }
    counts
}
fn say(what: &str, counts: &BTreeMap<String, usize>) {
    println!("{what}: {} keys", counts.values().sum::<usize>());
    for (which, count) in counts {
        println!("    {which}: {count}");
    }
}
fn holds(counts: &BTreeMap<String, usize>, file: &str, field: &str, which: &str) -> bool {
    counts.contains_key(&format!("{file}: {field} ({which})"))
}
fn compact(store: &RuntimeStore, fault: Option<&'static str>) -> String {
    let result = store.compact_journal(CompactionOptions {
        now_ms: Some(chrono::DateTime::parse_from_rfc3339("2026-12-20T00:00:00.000Z").unwrap().timestamp_millis()),
        force: true,
        free_bytes: Some(Arc::new(|_| Some(1 << 40))),
        fault: fault.map(|at| Arc::new(move |step: &str| step == at) as _),
        ..CompactionOptions::default()
    });
    result.map_or_else(|error| error.message, |result| result.outcome.to_owned())
}

#[test]
fn what_is_written_now_holds_no_key_in_the_agents_output() {
    let dir = temporary();
    let root = root(&dir);
    write(&root);
    let counts = found(dir.path());
    say("written now", &counts);
    for field in MASKED {
        for which in ["always", "vendor"] {
            assert!(!counts.keys().any(|key| key.contains(&format!(": {field} ({which})"))), "{field}, {which}");
        }
    }
    // Known and kept: these records are what the run is resumed, undone or explained from.
    for field in STRUCTURE {
        assert!(holds(&counts, "events.jsonl", field, "always"), "{field}: the search finds what is there");
    }
    // The words around a masked key are complete, after opening again too.
    let store = open(&root);
    let events = store.read_run(RUN).unwrap();
    assert_eq!(events.len(), history().len());
    let chunk = events[3]["payload"]["chunk"].as_str().unwrap();
    assert!(chunk.starts_with("before sk-…[masked·") && chunk.ends_with(" after stdout") && chunk.contains(" between xai-…[masked·"), "{chunk}");
    assert_eq!(events[7]["payload"]["contentMasked"], true);
    // Opening and a compaction write no new clear copy.
    assert_eq!(compact(&store, None), "committed");
    drop(store);
    let after = found(dir.path());
    say("written now, compacted", &after);
    assert!(after.keys().all(|key| STRUCTURE.iter().any(|field| key.contains(&format!(": {field} (")))), "{after:?}");
}

#[test]
fn an_older_clear_history_opens_as_it_was_and_a_compaction_masks_what_it_knows() {
    let dir = temporary();
    let root = root(&dir);
    write_as_an_older_version(&root);
    let before = std::fs::read(root.join("events.jsonl")).unwrap();
    let store = open(&root);
    assert_eq!(store.read_run(RUN).unwrap().len(), history().len());
    let counts = found(dir.path());
    say("older history, opened", &counts);
    for field in MASKED.iter().chain(&STRUCTURE) {
        assert!(holds(&counts, "events.jsonl", field, "always") && holds(&counts, "events.jsonl", field, "vendor"), "{field}");
    }
    assert_eq!(std::fs::read(root.join("events.jsonl")).unwrap(), before, "opening rewrites nothing");
    // Killed right after its backup: the clear copy is there until the journal is opened again.
    assert!(compact(&store, Some("backup-written")).contains("backup-written"));
    drop(store);
    let killed = found(dir.path());
    say("older history, compaction killed after its backup", &killed);
    let store = open(&root);
    assert_eq!(compact(&store, None), "committed");
    drop(store);
    let after = found(dir.path());
    say("older history, compacted", &after);
    assert!(!after.keys().any(|key| key.starts_with("backup")), "{after:?}");
    for field in &MASKED[..6] {
        assert!(!after.keys().any(|key| key.contains(&format!(": {field} (always)"))), "{field}: {after:?}");
    }
}

#[test]
fn the_order_of_operations_leaves_no_clear_line() {
    let dir = temporary();
    let root = root(&dir);
    let history = history();
    let mut journal = Journal::open(&root, NOW, "owner").unwrap();
    // A chunk before its run: refused, with nothing of it on disk.
    let (kind, payload) = &history[3];
    assert!(journal.append(&event(1, kind, payload), NOW).is_err() || journal.append(&event(4, kind, payload), NOW).is_err());
    let counts = found_any(dir.path());
    println!("a chunk before its run: {counts} keys");
    assert_eq!(counts, 0);
    // The writer closed and opened again before every record.
    for (n, (kind, payload)) in history.iter().enumerate().take(11) {
        drop(journal);
        journal = Journal::open(&root, NOW, "owner").unwrap();
        journal.append(&event(n + 1, kind, payload), NOW).unwrap();
    }
    drop(journal);
    let counts = found(dir.path());
    say("opened again before every record", &counts);
    for field in MASKED {
        assert!(!counts.keys().any(|key| key.contains(&format!(": {field} ("))), "{field}");
    }
    // A key cut between two records is not a key to this mask: what cuts it is
    // held back before, in each agent (`a_key_an_agent_says_is_in_no_view_and_in_no_file`).
    let mut journal = Journal::open(&root, NOW, "owner").unwrap();
    let key = keys("cut")[1].clone();
    for (n, part) in [&key[..12], &key[12..]].into_iter().enumerate() {
        journal.append(&event(12 + n, "tool.stdout", &json!({"toolCallId":"tool_1","capabilityId":"external_agent.run","providerId":"external-agent","chunk":part})), NOW).unwrap();
    }
    drop(journal);
    let disk = std::fs::read_to_string(root.join("events.jsonl")).unwrap();
    assert!(disk.contains(&key[12..]), "if this mask learns to join records, say so here");
}
fn found_any(dir: &Path) -> usize {
    let bytes = std::fs::read(dir.join("journal/events.jsonl")).unwrap();
    let text = String::from_utf8_lossy(&bytes);
    MASKED.iter().chain(&STRUCTURE).flat_map(|field| keys(field)).filter(|key| text.contains(key.as_str())).count()
}
