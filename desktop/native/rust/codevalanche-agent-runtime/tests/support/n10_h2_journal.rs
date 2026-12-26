//! n10 H2: one signed journal of 200,000 events, built once per test binary
//! from the frozen Node compaction vectors, then copied for each test.
//!
//! Its shape follows the owner's journal: mostly old finished runs whose raw
//! output (`tool.stdout`, `tool.stderr`, `stream_json` frames) is the bulk,
//! plus runs a pass must leave whole: open ones (never finished) and recent
//! ones (finished inside the 7 days).
#![allow(dead_code)]
use codevalanche_agent_runtime::{journal_compaction::CompactionOptions, JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
};

pub const EVENTS: usize = 200_000;
pub const EVENTS_PER_RUN: usize = 100;
pub const OPEN_RUNS: usize = 40;
pub const RECENT_RUNS: usize = 40;

fn vectors() -> &'static Value {
    static VECTORS: OnceLock<Value> = OnceLock::new();
    VECTORS.get_or_init(|| {
        serde_json::from_str(include_str!("../../../../../../tests/fixtures/fn3-agent-runtime/journal-compaction-node.json")).unwrap()
    })
}
fn first_pass() -> &'static Value {
    vectors()["cases"].as_array().unwrap().iter().find(|c| c["name"] == "first-pass").unwrap()
}
/// The vectors' clock: 2026-10-12T12:00Z. Their old run ended ten days before.
pub fn now_ms() -> i64 {
    first_pass()["nowMs"].as_i64().unwrap()
}
fn template(run: &str) -> Vec<Value> {
    first_pass()["input"]["events.jsonl"]["text"]
        .as_str()
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .filter(|e| e["runId"] == run)
        .collect()
}

/// One run of `EVENTS_PER_RUN` events: the vectors' run (every kind a pass
/// keeps, stubs or masks), with more raw output after its tool started.
fn run_events(template: &[Value], id: &str, n: usize, finished: bool) -> Vec<(String, Value, String)> {
    let from = template[0]["runId"].as_str().unwrap();
    let rename = |payload: &Value| -> Value { serde_json::from_str(&payload.to_string().replace(from, id)).unwrap() };
    let mut events: Vec<(String, Value, String)> = template
        .iter()
        .filter(|e| finished || !matches!(e["kind"].as_str(), Some("run.finished" | "run.failed" | "run.cancelled")))
        .map(|e| (e["kind"].as_str().unwrap().to_owned(), rename(&e["payload"]), e["ts"].as_str().unwrap().to_owned()))
        .collect();
    let ts = events[0].2.clone();
    let tool = format!("{id}_tool");
    let mut extra = Vec::new();
    let mut i = 0;
    while events.len() + extra.len() < EVENTS_PER_RUN {
        let event = if i % 2 == 0 {
            // Plain terminal output: what the owner's journal is mostly made of.
            let chunk = format!("{id} step {n}.{i}: {}\n", "compiling crate ".repeat(60));
            ("tool.stdout".to_owned(), json!({"capabilityId": "external_agent.run", "providerId": "claude-cli", "toolCallId": tool, "chunk": chunk}))
        } else {
            // Claude Code's running counters, archived for a finished run.
            let frame = json!({"type": "system", "subtype": "thinking_tokens", "tokens": i * 7 + n, "session_id": format!("s_{id}")});
            ("evidence.added".to_owned(), json!({"capabilityId": "external_agent.run", "providerId": "claude-cli", "toolCallId": tool, "kind": "stream_json", "content": frame.to_string()}))
        };
        extra.push((event.0, event.1, ts.clone()));
        i += 1;
    }
    // After `run.started`, `tool.requested`, `tool.started`.
    events.splice(3..3, extra);
    events
}

/// The built journal under FN3_TEST_ROOT. Building it appends 200,000
/// signed events (one by one it took about 20 minutes on a fast disk, and longer
/// than a hosted machine is given), so it is written in groups, built once and kept
/// for later runs and the other test binaries; a new `FIXTURE_VERSION`
/// builds it again.
pub struct Fixture {
    pub root: PathBuf,
    pub runs: Vec<String>,
}
const FIXTURE_VERSION: &str = "v2";
/// The most events the store takes in one group.
const GROUP: usize = 64;
const COMPLETE: &str = "n10-h2-fixture-complete";

pub fn fixture() -> &'static Fixture {
    static FIXTURE: OnceLock<Fixture> = OnceLock::new();
    FIXTURE.get_or_init(build)
}

fn owned_dir(prefix: &str) -> tempfile::TempDir {
    let owned = PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"));
    tempfile::Builder::new().prefix(prefix).tempdir_in(owned).unwrap()
}

fn run_ids() -> Vec<String> {
    (0..EVENTS / EVENTS_PER_RUN)
        .map(|n| {
            if n < OPEN_RUNS {
                format!("run_h2_open_{n:05}")
            } else if n < OPEN_RUNS + RECENT_RUNS {
                format!("run_h2_recent_{n:05}")
            } else {
                format!("run_h2_old_{n:05}")
            }
        })
        .collect()
}

fn build() -> Fixture {
    let owned = PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT must name an owned root"));
    let kept = owned.join(format!("n10-h2-fixture-{FIXTURE_VERSION}"));
    if !kept.join(COMPLETE).is_file() {
        let dir = owned_dir("n10-h2-building-");
        write_journal(&dir.path().join("journal"));
        std::fs::write(dir.path().join(COMPLETE), "").unwrap();
        // Another binary may have finished first: its journal is the same.
        if std::fs::rename(dir.path(), &kept).is_ok() {
            std::mem::forget(dir);
        }
    }
    Fixture { root: kept.join("journal").canonicalize().unwrap(), runs: run_ids() }
}

fn write_journal(root: &Path) {
    std::fs::create_dir_all(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let store = open(&root);
    let old = template("run_old");
    let recent = template("run_recent");
    let total_runs = EVENTS / EVENTS_PER_RUN;
    let mut runs = Vec::with_capacity(total_runs);
    let mut written = 0;
    for n in 0..total_runs {
        let (id, template, finished) = if n < OPEN_RUNS {
            (format!("run_h2_open_{n:05}"), &old, false)
        } else if n < OPEN_RUNS + RECENT_RUNS {
            (format!("run_h2_recent_{n:05}"), &recent, true)
        } else {
            (format!("run_h2_old_{n:05}"), &old, true)
        };
        let events = run_events(template, &id, n, finished);
        assert_eq!(events.len(), EVENTS_PER_RUN);
        // The run's raw output goes in groups, as the app writes a streamed answer: one durable commit each.
        let raw = |kind: &str| matches!(kind, "tool.stdout" | "tool.stderr" | "evidence.added");
        for group in events.chunk_by(|a, b| a.2 == b.2 && raw(&a.0) && raw(&b.0)).flat_map(|group| group.chunks(GROUP)) {
            let items: Vec<(String, Value)> = group.iter().map(|(kind, payload, _)| (kind.clone(), payload.clone())).collect();
            let (committed, failure) = store.append_many(&id, &items, &group[0].2);
            assert!(failure.is_none(), "{id}: {failure:?}");
            assert_eq!(committed.len(), items.len(), "{id}");
            written += items.len();
        }
        runs.push(id);
    }
    assert_eq!(written, EVENTS);
    assert_eq!(runs, run_ids());
    store.drain_for_shutdown().unwrap();
}

/// A fresh copy of the built journal, with its anchor where the writer looks.
pub struct Copy {
    pub dir: tempfile::TempDir,
    pub root: PathBuf,
}
pub fn copy() -> Copy {
    let fixture = fixture();
    let dir = owned_dir("n10-h2-copy-");
    let root = dir.path().join("journal");
    copy_dir(&fixture.root, &root);
    let root = root.canonicalize().unwrap();
    let anchor = codevalanche_agent_durable_writer::Journal::anchor_for_root(&root).unwrap();
    std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
    std::fs::copy(root.join("events.head.json"), anchor).unwrap();
    Copy { dir, root }
}
fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        if name.to_string_lossy().ends_with(".lock") {
            continue;
        }
        let target = to.join(&name);
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

pub fn open(root: &Path) -> Arc<RuntimeStore> {
    RuntimeStore::open(JournalConfig {
        root_dir: root.to_owned(),
        owner_id: "n10-h2".into(),
        external_key: None,
        created_at: "2026-09-01T00:00:00.000Z".into(),
    })
    .unwrap()
}

/// The app's settings, with the size threshold and the daily pacing set
/// aside (`force`) and a large free disk.
pub fn options() -> CompactionOptions {
    CompactionOptions {
        now_ms: Some(now_ms()),
        force: true,
        free_bytes: Some(Arc::new(|_| Some(1u64 << 40))),
        ..CompactionOptions::default()
    }
}

pub fn size(root: &Path, name: &str) -> u64 {
    std::fs::metadata(root.join(name)).map(|m| m.len()).unwrap_or(0)
}
