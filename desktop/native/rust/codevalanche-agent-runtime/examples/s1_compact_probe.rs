//! Ș1 (28 nov): runs the journal compaction on a COPY of a real journal, pass
//! after pass, and prints each outcome. Never point it at a live profile.
//!   s1_compact_probe <copy-of-agent-events-v2> [passes]
use codevalanche_agent_runtime::{journal_compaction, JournalConfig, RuntimeStore};
use std::time::Instant;

fn main() {
    let root = std::env::args().nth(1).expect("journal copy");
    let passes: usize = std::env::args().nth(2).and_then(|n| n.parse().ok()).unwrap_or(10);
    assert!(!root.to_lowercase().contains("roaming"), "refusing a live profile");
    // A copy at a new path has no anchor of its own (the anchor is named after
    // the journal's path, beside it); it is the copied events.head.json.
    let anchor = codevalanche_agent_durable_writer::Journal::anchor_for_root(std::path::Path::new(&root)).expect("anchor path");
    if !anchor.exists() {
        std::fs::create_dir_all(anchor.parent().unwrap()).unwrap();
        codevalanche_fs_journal::atomic::copy_file_atomic(&std::path::Path::new(&root).join("events.head.json"), &anchor).expect("anchor copy");
    }
    let opened = Instant::now();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: root.clone().into(),
        owner_id: "codevalanche-desktop-native-runtime".into(),
        external_key: None,
        created_at: "2026-07-19T08:08:27.537Z".into(),
    })
    .expect("open");
    println!("{{\"open_ms\":{}}}", opened.elapsed().as_millis());
    if passes == 0 {
        // Open only: how long the journal takes to come back at startup.
        return;
    }
    // Every conversation, read whole before the passes and again after.
    let fingerprint = |store: &RuntimeStore| -> std::collections::BTreeMap<String, (usize, u64)> {
        use std::hash::{Hash, Hasher};
        let mut all = std::collections::BTreeMap::new();
        // The wire forms: a run may hold an exact UTF-16 tail no Value can carry.
        for run in store.list_runs_for_wire().expect("list") {
            let text = run.json_stringify();
            let key = ["\"runId\":\"", "\"id\":\""].iter().find_map(|k| text.find(k).map(|at| at + k.len())).expect("run id");
            let id = text[key..key + text[key..].find('"').expect("id end")].to_owned();
            let full = store.read_run_full_for_wire(&id).expect("read run");
            let text: String = full.iter().map(|event| event.json_stringify()).collect::<Vec<_>>().join("
");
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            text.hash(&mut hasher);
            all.insert(id, (text.len(), hasher.finish()));
        }
        all
    };
    let read = Instant::now();
    let before_runs = fingerprint(&store);
    println!("runs_before {} read_ms {}", before_runs.len(), read.elapsed().as_millis());
    for pass in 1..=passes {
        let started = Instant::now();
        let outcome = journal_compaction::compact(&store, journal_compaction::CompactionOptions::default());
        let ms = started.elapsed().as_millis();
        match outcome {
            Ok(result) => {
                println!("pass {pass} ms {ms} outcome {} reason {} events {} total {} -> {} eligible {} archived {} est_saved {:?} min_saved {:?} held {:?}", result.outcome, result.reason, result.before_bytes, result.total_before_bytes, result.total_after_bytes, result.eligible_runs, result.archived_events, result.estimated_saved_bytes, result.minimum_saved_bytes, result.held_runs);
                // Keep going while passes still commit or save a checkpoint;
                // stop at the first that finds nothing more to do.
                let progressing = result.outcome == "committed" || result.reason == "archive_checkpoint_saved" || (pass == 1 && result.outcome == "aborted");
                if !progressing { break; }
            }
            Err(error) => {
                println!("{{\"pass\":{pass},\"ms\":{ms},\"error\":{:?}}}", error);
                break;
            }
        }
    }
    let read = Instant::now();
    let after_runs = fingerprint(&store);
    let lost: Vec<_> = before_runs.keys().filter(|id| !after_runs.contains_key(*id)).collect();
    let changed: Vec<_> = before_runs.iter().filter(|(id, v)| after_runs.get(*id).is_some_and(|a| a != *v)).map(|(id, _)| id).collect();
    println!("runs_after {} read_ms {} lost {} changed {} lost_ids {:?} changed_ids {:?}", after_runs.len(), read.elapsed().as_millis(), lost.len(), changed.len(), lost, changed);
    drop(store);
    let reopened = RuntimeStore::open(JournalConfig {
        root_dir: root.clone().into(),
        owner_id: "codevalanche-desktop-native-runtime".into(),
        external_key: None,
        created_at: "2026-07-19T08:08:27.537Z".into(),
    })
    .expect("reopen");
    let reread = fingerprint(&reopened);
    println!("runs_after_reopen {} same_as_before {}", reread.len(), reread == before_runs);
    let size = |name: &str| std::fs::metadata(std::path::Path::new(&root).join(name)).map(|m| m.len()).unwrap_or(0);
    println!("{{\"eventsBytes\":{},\"auditBytes\":{}}}", size("events.jsonl"), size("events.audit.jsonl"));
}
