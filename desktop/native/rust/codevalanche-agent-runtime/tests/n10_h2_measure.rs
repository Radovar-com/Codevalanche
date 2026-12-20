//! n10 H2 step 1 (MANDAT-FINAL, H2.1): the measurement on a COPY of the
//! owner's journal. Never the live profile: the folder must be a copy whose
//! name holds `n10-h2-copy`, and never under AppData. Prints numbers and
//! fixed codes only (event kinds, outcome codes), never event content, ids
//! or paths of the owner's work.
//!
//! Run on the PC, on the copy only:
//!   set N10_H2_COPY=C:\temp\n10-h2-copy-<date>\<journal folder>
//!   set N10_H2_OUT=C:\temp\n10-h2-out
//!   cargo test -p codevalanche-agent-runtime --test n10_h2_measure -- --ignored --nocapture --test-threads=1
//!
//! What it answers (H2 step 1): what the journal holds (kinds, bytes, ages),
//! what the compaction could move, why it skips (its own outcome code on the
//! copy, at the app's settings and forced), what the state snapshot costs in
//! memory (the jump while it is written) and what the store holds after open.
use codevalanche_agent_runtime::journal_compaction::CompactionOptions;
use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const DAY_MS: i64 = 24 * 60 * 60 * 1000;
const MB: f64 = 1024.0 * 1024.0;

fn copy_root() -> PathBuf {
    let root = PathBuf::from(std::env::var_os("N10_H2_COPY").expect("N10_H2_COPY: the copy of the journal folder"));
    let root = root.canonicalize().expect("the copy exists");
    let text = root.to_string_lossy().to_ascii_lowercase();
    assert!(text.contains("n10-h2-copy"), "only a folder named as the H2 copy is accepted");
    assert!(!text.contains("appdata"), "never the live profile");
    assert!(root.join("events.jsonl").is_file(), "the copy holds events.jsonl");
    // A copy taken while the app runs carries the app's lock files, which
    // name its live process: opening the copy would find the journal held
    // (`journal_lock_held`). They are the copy's, never the original's; they
    // are moved aside (not deleted) next to the copy.
    let aside = root.parent().unwrap().join("n10-h2-copied-locks");
    for entry in std::fs::read_dir(&root).unwrap().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.ends_with(".lock") && entry.file_type().is_ok_and(|t| t.is_file()) {
            std::fs::create_dir_all(&aside).unwrap();
            std::fs::rename(entry.path(), aside.join(&name)).unwrap();
            println!("n10_h2 copy: moved the copied lock file {name} aside");
        }
    }
    // The writer keeps its rollback anchor beside the folder, named by the
    // folder's path; a copy at a new path gets the head it was copied with.
    let anchor = codevalanche_agent_durable_writer::Journal::anchor_for_root(&root).unwrap();
    if !anchor.exists() {
        let head = std::fs::read(root.join("events.head.json")).expect("the copy holds events.head.json");
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        std::fs::write(&anchor, head).unwrap();
    }
    root
}

fn out(name: &str, value: &Value) {
    let line = serde_json::to_string_pretty(value).unwrap();
    println!("n10_h2 {name}: {line}");
    if let Some(dir) = std::env::var_os("N10_H2_OUT") {
        let dir = PathBuf::from(dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::File::create(dir.join(format!("{name}.json"))).unwrap().write_all(line.as_bytes()).unwrap();
    }
}

/// This process's memory now: private bytes on Windows, resident on Linux.
fn memory_now() -> Option<u64> {
    #[cfg(windows)]
    {
        #[repr(C)]
        #[derive(Default)]
        struct Counters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
            private_usage: usize,
        }
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn GetCurrentProcess() -> isize;
            fn K32GetProcessMemoryInfo(process: isize, counters: *mut Counters, cb: u32) -> i32;
        }
        let mut counters = Counters { cb: std::mem::size_of::<Counters>() as u32, ..Default::default() };
        // SAFETY: the pseudo handle needs no closing; `counters` is a
        // PROCESS_MEMORY_COUNTERS_EX of the size `cb` names.
        let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) };
        (ok != 0).then_some(counters.private_usage as u64)
    }
    #[cfg(not(windows))]
    {
        let status = std::fs::read_to_string("/proc/self/status").ok()?;
        let kb: u64 = status.lines().find(|l| l.starts_with("VmRSS:"))?.split_whitespace().nth(1)?.parse().ok()?;
        Some(kb * 1024)
    }
}

/// Samples memory every 10 ms while `work` runs: start, peak, end.
fn measured<R>(work: impl FnOnce() -> R) -> (R, Value) {
    let start = memory_now().unwrap_or(0);
    let peak = Arc::new(AtomicU64::new(start));
    let stop = Arc::new(AtomicBool::new(false));
    let sampler = {
        let (peak, stop) = (peak.clone(), stop.clone());
        std::thread::spawn(move || {
            while !stop.load(Ordering::Relaxed) {
                if let Some(now) = memory_now() {
                    peak.fetch_max(now, Ordering::Relaxed);
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        })
    };
    let began = Instant::now();
    let result = work();
    let took = began.elapsed();
    stop.store(true, Ordering::Relaxed);
    sampler.join().unwrap();
    let end = memory_now().unwrap_or(0);
    let peak = peak.load(Ordering::Relaxed).max(end);
    let mb = |b: u64| (b as f64 / MB).round();
    (result, json!({"ms": took.as_millis() as u64, "startMb": mb(start), "peakMb": mb(peak), "endMb": mb(end), "jumpMb": mb(peak.saturating_sub(start))}))
}

fn config(root: &Path) -> JournalConfig {
    JournalConfig { root_dir: root.to_path_buf(), owner_id: "n10-h2-measure-copy".into(), external_key: None, created_at: "2026-11-15T00:00:00.000Z".into() }
}

/// Every file of the journal folder, by top-level name, with its size.
fn inventory(root: &Path) -> Value {
    fn size(path: &Path) -> (u64, u64) {
        let Ok(meta) = std::fs::symlink_metadata(path) else { return (0, 0) };
        if meta.is_file() {
            return (meta.len(), 1);
        }
        if !meta.is_dir() {
            return (0, 0);
        }
        std::fs::read_dir(path).into_iter().flatten().flatten().fold((0, 0), |(b, n), e| {
            let (eb, en) = size(&e.path());
            (b + eb, n + en)
        })
    }
    let mut rows = BTreeMap::new();
    for entry in std::fs::read_dir(root).unwrap().flatten() {
        let (bytes, files) = size(&entry.path());
        // A name, not a path; numbered backups fold into one row.
        let name = entry.file_name().to_string_lossy().chars().map(|c| if c.is_ascii_digit() { '#' } else { c }).collect::<String>();
        let row = rows.entry(name).or_insert((0u64, 0u64));
        row.0 += bytes;
        row.1 += files;
    }
    let total: u64 = rows.values().map(|r| r.0).sum();
    json!({"totalMb": (total as f64 / MB).round(), "entries": rows.into_iter().map(|(name, (bytes, files))| json!({"name": name, "mb": (bytes as f64 / MB * 10.0).round() / 10.0, "files": files})).collect::<Vec<_>>()})
}

/// Why leftovers stay: each backup's state and keep mark, the pacing record,
/// and whether a swap transaction is open. Fields only, no history content.
fn leftovers_why(root: &Path) -> Value {
    let read = |path: &Path| std::fs::read_to_string(path).ok().and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    let backups = std::fs::read_dir(root.join("backups")).into_iter().flatten().flatten().map(|entry| {
        let manifest = read(&entry.path().join("backup.json"));
        json!({
            "state": manifest.as_ref().map(|m| m["state"].clone()),
            "retained": manifest.as_ref().map(|m| !m.get("retained").is_none_or(Value::is_null)),
            "eventsMb": manifest.as_ref().and_then(|m| m["eventsBytes"].as_u64()).map(|b| (b as f64 / MB).round()),
        })
    }).collect::<Vec<_>>();
    json!({
        "backups": backups,
        "compactionState": read(&root.join("events.compaction-state.json")),
        "transactionOpen": root.join("events.compaction.json").exists(),
    })
}

#[derive(Default)]
struct RunTally {
    last_ts: i64,
    raw_bytes: u64,
    terminal: bool,
}

/// One streaming pass over events.jsonl: what kinds, how many bytes, how old
/// the runs are, and how much raw output sits in runs past the compaction's
/// age (7 days), which is what a pass can move.
fn journal_shape(root: &Path, now_ms: i64) -> Value {
    let file = std::fs::File::open(root.join("events.jsonl")).unwrap();
    let mut by_kind: BTreeMap<String, (u64, u64)> = BTreeMap::new();
    let mut runs: BTreeMap<String, RunTally> = BTreeMap::new();
    let (mut lines, mut bytes, mut unreadable) = (0u64, 0u64, 0u64);
    for line in BufReader::with_capacity(1 << 20, file).split(b'\n') {
        let line = line.unwrap();
        if line.is_empty() {
            continue;
        }
        lines += 1;
        bytes += line.len() as u64 + 1;
        let Ok(event) = serde_json::from_slice::<Value>(&line) else {
            unreadable += 1;
            continue;
        };
        let kind = event["kind"].as_str().unwrap_or("(none)");
        // Kinds are fixed codes; anything else is folded so no content prints.
        let kind = if kind.len() <= 48 && kind.bytes().all(|b| b.is_ascii_lowercase() || b == b'.' || b == b'_') { kind } else { "(other)" };
        let row = by_kind.entry(kind.to_owned()).or_default();
        row.0 += 1;
        row.1 += line.len() as u64 + 1;
        if let Some(run) = event["runId"].as_str() {
            let tally = runs.entry(run.to_owned()).or_default();
            if let Some(ts) = event["ts"].as_str().and_then(|t| chrono::DateTime::parse_from_rfc3339(t).ok()) {
                tally.last_ts = tally.last_ts.max(ts.timestamp_millis());
            }
            let raw = kind == "tool.stdout" || kind == "tool.stderr" || (kind == "evidence.added" && event["payload"]["kind"] == "stream_json");
            if raw {
                tally.raw_bytes += line.len() as u64 + 1;
            }
            if matches!(kind, "run.finished" | "run.failed" | "run.cancelled") {
                tally.terminal = true;
            }
        }
    }
    let mut ages: BTreeMap<&str, (u64, u64, u64)> = BTreeMap::new();
    for tally in runs.values() {
        let age = now_ms - tally.last_ts;
        let bucket = if tally.last_ts == 0 {
            "no_time"
        } else if age <= DAY_MS {
            "a_day"
        } else if age <= 7 * DAY_MS {
            "a_week"
        } else if age <= 30 * DAY_MS {
            "a_month"
        } else {
            "older"
        };
        let row = ages.entry(bucket).or_default();
        row.0 += 1;
        row.1 += tally.raw_bytes;
        row.2 += u64::from(tally.terminal);
    }
    let mut kinds: Vec<_> = by_kind.into_iter().collect();
    kinds.sort_by(|a, b| b.1 .1.cmp(&a.1 .1));
    json!({
        "events": lines, "mb": (bytes as f64 / MB).round(), "unreadableLines": unreadable, "runs": runs.len(),
        "byKind": kinds.into_iter().map(|(k, (n, b))| json!({"kind": k, "events": n, "mb": (b as f64 / MB * 10.0).round() / 10.0})).collect::<Vec<_>>(),
        "runsByAge": ages.into_iter().map(|(bucket, (n, raw, ended))| json!({"lastEvent": bucket, "runs": n, "ended": ended, "rawOutputMb": (raw as f64 / MB).round()})).collect::<Vec<_>>(),
    })
}

#[test]
#[ignore = "manual: the H2 measurement on a copy of the owner's journal (N10_H2_COPY)"]
fn n10_h2_step1_measure_the_copy() {
    let root = copy_root();
    let now_ms = chrono::Utc::now().timestamp_millis();
    out("1-inventory-before", &inventory(&root));
    out("1b-leftovers-why", &leftovers_why(&root));
    out("2-journal-shape", &journal_shape(&root, now_ms));

    // The store as the app opens it: memory after opening, and the jump of
    // the state snapshot written at the end (the same write the app makes
    // every 10 minutes while it runs, here with every run encoded).
    let (store, open) = measured(|| RuntimeStore::open(config(&root)).expect("the copy opens"));
    let truth = store.runtime_truth().map(|t| t["snapshotCache"].clone()).unwrap_or(Value::Null);
    let opening = store.opening_cost();
    let ((), snapshot) = measured(|| {
        let _ = store.drain_for_shutdown();
    });
    let snapshot_file = root.join("events.state-snapshot.json").metadata().map(|m| m.len()).unwrap_or(0);
    drop(store);
    out("3-open-and-snapshot", &json!({"open": open, "openingCost": opening, "snapshotCacheAfterOpen": truth, "snapshotWrite": snapshot, "snapshotFileMb": (snapshot_file as f64 / MB).round()}));

    // Why the app's pass skips, on the copy: its own outcome at the app's
    // settings; then the same pass without its pacing (H2 step 2: the
    // estimate the app compares with its minimum, or the pass itself when
    // it is worth it); then forced (thresholds and pacing ignored). One
    // opening for the three (each opening of the real copy costs minutes).
    let store = RuntimeStore::open(config(&root)).expect("the copy opens");
    for (name, options) in [
        ("4-compaction-as-the-app", CompactionOptions::default()),
        ("4b-compaction-unpaced", CompactionOptions { recheck_after_ms: 0, recheck_growth_bytes: 0, ..CompactionOptions::default() }),
        ("5-compaction-forced", CompactionOptions { force: true, ..CompactionOptions::default() }),
    ] {
        let (result, cost) = measured(|| store.compact_journal(options));
        let result = match result {
            Ok(result) => {
                let full = result.to_json();
                let mut row = serde_json::Map::new();
                for key in ["outcome", "reason", "beforeBytes", "afterBytes", "backupRemoved", "archiveBytes", "eligibleRuns", "archivedEvents", "maskedEvents", "requiredBytes", "freeBytes", "durationMs", "estimatedSavedBytes", "minimumSavedBytes", "heldRuns"] {
                    row.insert(key.into(), full[key].clone());
                }
                Value::Object(row)
            }
            Err(error) => json!({"failed": error.code}),
        };
        out(name, &json!({"result": result, "memory": cost}));
    }
    let _ = store.drain_for_shutdown();
    drop(store);
    out("6-inventory-after", &inventory(&root));
    out("6b-leftovers-why-after", &leftovers_why(&root));
}
