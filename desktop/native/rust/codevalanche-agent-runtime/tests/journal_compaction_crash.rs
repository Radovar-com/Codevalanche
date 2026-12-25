//! L3b: the native journal compaction killed at every step, and racing the
//! runs that keep working. Data safety above all: after a kill anywhere and a
//! reopen, every record of every run is there, in order, either as written or
//! as the pass rewrote it (never a mix inside the journal), and the next pass
//! finishes the same native compaction. Lines other runs append during a
//! pass are carried into the new journal in order.
#[path = "support/journal_compaction.rs"]
mod support;
use codevalanche_agent_runtime::journal_compaction::{reclaim, reclaimable_bytes, KILLED};
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use support::*;

const STEPS: [&str; 10] = [
    "backup-written",
    "rewrite-midway",
    "verified",
    "caught-up",
    "transaction-written",
    "events-renamed",
    "ledger-written",
    "head-written",
    "published",
    "swapped",
];

fn lines(text: &str) -> Vec<Value> {
    text.lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

// Use an uninterrupted native pass as the crash/retry baseline.
fn compacted_baseline(case: &Value) -> (String, String) {
    let laid = lay(case);
    let store = open(&laid.root);
    assert_eq!(store.compact_journal(options(case)).unwrap().outcome, "committed");
    (read(&laid.root, "events.jsonl"), read(&laid.root, "events.head.json"))
}

#[test]
fn a_kill_at_any_step_loses_nothing_and_the_next_pass_finishes() {
    let case = case("first-pass");
    let original = case["input"]["events.jsonl"]["text"].as_str().unwrap();
    let (compacted, compacted_head) = compacted_baseline(case);
    for step in STEPS {
        let laid = lay(case);
        let root = &laid.root;
        let store = open(root);
        let mut options = options(case);
        let at = step.to_owned();
        options.fault = Some(Arc::new(move |s: &str| s == at));
        let error = store.compact_journal(options).unwrap_err();
        assert!(error.message.contains(&format!("{KILLED}{step}")), "{step}: {}", error.message);
        // The process dies here: nothing of it cleans up.
        drop(store);
        let store = open(root);
        let live = read(root, "events.jsonl");
        assert!(live == original || live == compacted, "{step}: the journal is the original or the compacted one, whole");
        let expected = lines(&live);
        let mut total = 0;
        for run in vectors()["runs"].as_array().unwrap() {
            let run = run.as_str().unwrap();
            let wanted: Vec<&Value> = expected.iter().filter(|e| e["runId"] == run).collect();
            let got = store.read_run(run).unwrap();
            assert_eq!(got.iter().collect::<Vec<_>>(), wanted, "{step}: {run}");
            assert!(got.iter().enumerate().all(|(i, e)| e["seq"] == i as u64 + 1), "{step}: {run} in order");
            total += got.len();
        }
        assert_eq!(total, lines(original).len(), "{step}: no record lost");
        // The next pass finishes the native baseline and leaves no backup behind.
        let result = store.compact_journal(support::options(case)).unwrap();
        assert!(matches!(result.outcome, "committed" | "skipped"), "{step}: {result:?}");
        assert_eq!(read(root, "events.jsonl"), compacted, "{step}: native baseline after the retry");
        assert_eq!(read(root, "events.head.json"), compacted_head, "{step}: head");
        // n10 H2.5: the new-journal temp a pass killed before its swap left
        // holds masked data only; it stays for the owner's Delete on Disk
        // space, which frees it. Backups (unmasked, #182) went on their own.
        let left = |root: &std::path::Path| -> Vec<String> {
            leftovers(root).into_iter().filter(|n| n.starts_with("events.jsonl.") || n == "events.compaction.json" || n == "backups").collect()
        };
        assert!(!left(root).iter().any(|n| n == "backups" || n.starts_with("events.jsonl.restoring-")), "{step}: no unmasked copy: {:?}", left(root));
        if !left(root).is_empty() {
            assert!(reclaimable_bytes(root) > 0, "{step}: Disk space lists {:?}", left(root));
            reclaim(root);
        }
        let leftover = left(root);
        assert!(leftover.is_empty(), "{step}: {leftover:?}");
        drop(store);
    }
}

/// The same with more text than the staged index may keep beside the old one:
/// the swap then drops the old index first and rebuilds it from the files.
#[test]
fn a_kill_at_any_step_of_a_large_pass_loses_nothing_and_the_next_pass_finishes() {
    let case = case("first-pass");
    let grown = lay(case);
    {
        let store = open(&grown.root);
        let at = "2026-10-01T10:00:00.000Z";
        let tool = json!({"toolCallId": "big_tool", "capabilityId": "external_agent.run", "providerId": "claude-cli"});
        let with = |fields: Value| {
            let mut payload = tool.clone();
            payload.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
            payload
        };
        store.append("run_big", "run.started", &started("run_big"), at).unwrap();
        store.append("run_big", "tool.requested", &with(json!({"input": {"prompt": "test"}, "cancelPolicy": "reversible"})), at).unwrap();
        store.append("run_big", "tool.started", &tool, at).unwrap();
        for n in 0..48 {
            // Kept in the journal: only raw output moves to the archive.
            store.append("run_big", "evidence.added", &with(json!({"kind": "note", "content": format!("note {n} {}", "kept text ".repeat(12_000))})), at).unwrap();
            store.append("run_big", "tool.stdout", &with(json!({"chunk": format!("step {n} {}\n", "raw output ".repeat(4_000))})), at).unwrap();
        }
        store.append("run_big", "tool.failed", &with(json!({"error": {"code": "fixture_error"}})), at).unwrap();
        store.append("run_big", "run.failed", &json!({"reason": "fixture", "error": {"code": "fixture_error"}}), at).unwrap();
        store.drain_for_shutdown().unwrap();
    }
    let copied = || {
        let laid = lay(case);
        for name in ["events.jsonl", "events.audit.jsonl", "events.head.json"] {
            std::fs::copy(grown.root.join(name), laid.root.join(name)).unwrap();
        }
        let anchor = codevalanche_agent_durable_writer::Journal::anchor_for_root(&laid.root).unwrap();
        std::fs::copy(grown.root.join("events.head.json"), anchor).unwrap();
        laid
    };
    let original = read(&grown.root, "events.jsonl");
    let full = open(&copied().root).read_run_full("run_big").unwrap();
    let whole = copied();
    assert_eq!(open(&whole.root).compact_journal(options(case)).unwrap().outcome, "committed");
    let (compacted, head) = (read(&whole.root, "events.jsonl"), read(&whole.root, "events.head.json"));
    assert!(compacted.len() > 5 << 20 && compacted.len() < original.len(), "{} of {}", compacted.len(), original.len());
    for step in STEPS {
        let laid = copied();
        let root = &laid.root;
        let mut stopped = options(case);
        stopped.fault = Some(Arc::new(move |s: &str| s == step));
        let error = open(root).compact_journal(stopped).unwrap_err();
        assert!(error.message.contains(&format!("{KILLED}{step}")), "{step}: {}", error.message);
        let store = open(root);
        let live = read(root, "events.jsonl");
        assert!(live == original || live == compacted, "{step}: the journal is the original or the compacted one, whole");
        assert_eq!(store.read_run_full("run_big").unwrap(), full, "{step}: the whole history reads back");
        let mut result = store.compact_journal(options(case)).unwrap();
        // A stopped pass spent its reads for this head: nothing changes until the next event.
        let waited = result.reason == "read_budget_infeasible";
        if waited {
            assert!(read(root, "events.jsonl") == original, "{step}: a pass that waits changes nothing");
            store.append("late", "run.started", &started("late"), "2026-10-12T11:59:00.000Z").unwrap();
            result = store.compact_journal(options(case)).unwrap();
        }
        assert!(matches!(result.outcome, "committed" | "skipped"), "{step}: {result:?}");
        assert_eq!(store.read_run_full("run_big").unwrap(), full, "{step}: the index after the swap");
        let end = read(root, "events.jsonl");
        assert!(end.starts_with(&compacted), "{step}: the same end");
        assert!(waited || end == compacted && read(root, "events.head.json") == head, "{step}: the same end");
        assert!(!root.join("backups").exists(), "{step}");
    }
}

#[test]
fn a_second_interruption_cannot_mint_another_retry_for_the_same_generation() {
    let case = case("first-pass");
    let laid = lay(case);
    let root = &laid.root;
    let original = read(root, "events.jsonl");
    let audit = read(root, "events.audit.jsonl");
    for _ in 0..2 {
        let store = open(root);
        let mut opts = options(case);
        opts.fault = Some(Arc::new(|step| step == "verified"));
        assert!(store.compact_journal(opts).unwrap_err().message.contains(&format!("{KILLED}verified")));
    }
    for _ in 0..2 {
        let store = open(root);
        let result = store.compact_journal(options(case)).unwrap();
        assert_eq!((result.outcome, result.reason.as_str()), ("deferred", "read_budget_infeasible"));
        assert_eq!(read(root, "events.jsonl"), original);
        assert_eq!(read(root, "events.audit.jsonl"), audit);
        assert_eq!(std::fs::read_dir(root.join("backups")).unwrap().count(), 1);
    }
}

#[test]
fn a_completed_retry_retires_its_reservation_before_the_next_cold_open() {
    let case = case("first-pass");
    let laid = lay(case);
    let root = &laid.root;
    let mut opts = options(case);
    opts.fault = Some(Arc::new(|step| step == "backup-written"));
    assert!(open(root).compact_journal(opts).unwrap_err().message.contains(&format!("{KILLED}backup-written")));
    assert_eq!(open(root).compact_journal(options(case)).unwrap().outcome, "committed");
    assert!(!leftovers(root).iter().any(|name| name.starts_with("events.compaction-live-debit.")));
    assert_eq!(read(root, "events.jsonl"), compacted_baseline(case).0);
}

#[test]
fn a_valid_append_cannot_hide_a_changed_prefix_from_forced_catch_up() {
    for name in ["events.jsonl", "events.audit.jsonl"] {
        let case = case("first-pass");
        let laid = lay(case);
        let root = &laid.root;
        let store = open(root);
        let appender = Arc::downgrade(&store);
        let source = root.join(name);
        let mut opts = options(case);
        opts.fault = Some(Arc::new(move |step| {
            if step == "verified" {
                appender.upgrade().unwrap().append("late", "run.started", &started("late"), "2026-10-12T11:59:00.000Z").unwrap();
                // Corrupt only our synthetic original, after a real signed append.
                let mut bytes = std::fs::read(&source).unwrap();
                bytes[5] ^= 1;
                std::fs::write(&source, bytes).unwrap();
            }
            false
        }));
        let result = store.compact_journal(opts).unwrap();
        assert_eq!((result.outcome, result.reason.as_str()), ("aborted", "journal_changed"), "{name}");
        assert!(!root.join("events.compaction.json").exists());
        assert_eq!(std::fs::read_dir(root.join("backups")).unwrap().count(), 1);
    }
}

fn started(run: &str) -> Value {
    json!({"actor": {"id": "local-user", "kind": "local_user"}, "workspace": {"id": format!("workspace_{run}"), "rootRef": "local:C:/repo"}, "permissionSnapshot": []})
}

#[test]
fn lines_appended_during_the_pass_are_carried_over_in_order() {
    let case = case("first-pass");
    let laid = lay(case);
    let root = laid.root.clone();
    let store = open(&root);
    let appender = Arc::downgrade(&store);
    let mut options = options(case);
    options.fault = Some(Arc::new(move |step: &str| {
        if step == "verified" || step == "backup-written" {
            let store = appender.upgrade().unwrap();
            let run = format!("run_live_{}", step.replace('-', "_"));
            store.append(&run, "run.started", &started(&run), "2026-10-12T11:59:00.000Z").unwrap();
        }
        false
    }));
    let result = store.compact_journal(options).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("committed", "archived"), "{result:?}");
    assert_eq!(result.caught_up_events, 2);
    let live = read(&root, "events.jsonl");
    let (compacted, _) = compacted_baseline(case);
    assert!(live.starts_with(&compacted), "the rewritten prefix matches an uninterrupted native pass");
    let tail: Vec<Value> = lines(&live[compacted.len()..]);
    assert_eq!(tail.iter().map(|e| e["runId"].clone()).collect::<Vec<_>>(), vec![json!("run_live_backup_written"), json!("run_live_verified")]);
    for run in ["run_live_backup_written", "run_live_verified"] {
        assert_eq!(store.read_run(run).unwrap().len(), 1, "{run} is in the index after the swap");
    }
    store.append("run_live_verified", "run.finished", &json!({"summary": "done"}), "2026-10-12T12:01:00.000Z").ok();
    drop(store);
    let store = open(&root);
    assert_eq!(store.read_run("run_live_backup_written").unwrap().len(), 1);
    assert!(!root.join("backups").exists());
}

#[test]
fn a_lease_taken_on_an_archived_run_mid_pass_stops_the_swap_and_the_next_pass_reuses_the_backup() {
    let case = case("first-pass");
    let laid = lay(case);
    let root = laid.root.clone();
    let store = open(&root);
    let lease_root = root.clone();
    let backups = Arc::new(Mutex::new(Vec::new()));
    let seen = backups.clone();
    let mut options = options(case);
    options.fault = Some(Arc::new(move |step: &str| {
        if step == "verified" {
            std::fs::create_dir_all(lease_root.join("leases")).unwrap();
            std::fs::write(lease_root.join("leases/run_old.lease.json"), "{\"expiresAt\":\"2099-01-01T00:00:00.000Z\"}").unwrap();
            *seen.lock().unwrap() = std::fs::read_dir(lease_root.join("backups")).unwrap().map(|e| e.unwrap().file_name()).collect();
        }
        false
    }));
    let result = store.compact_journal(options).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("aborted", "run_held"));
    assert_eq!(read(&root, "events.jsonl"), case["input"]["events.jsonl"]["text"].as_str().unwrap(), "nothing live changed");
    assert!(leftovers(&root).iter().all(|n| !n.starts_with("events.jsonl.")), "the temp journal went");
    assert!(std::fs::read_dir(root.join("archive")).map(|mut d| d.next().is_none()).unwrap_or(true), "the archive temp went");
    let prepared: Vec<_> = std::fs::read_dir(root.join("backups")).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(prepared, *backups.lock().unwrap(), "a prepared backup is kept");
    std::fs::remove_file(root.join("leases/run_old.lease.json")).unwrap();
    let mut next = support::options(case);
    let reused = Arc::new(Mutex::new(false));
    let flag = reused.clone();
    let watch = root.clone();
    let expected = prepared.clone();
    next.fault = Some(Arc::new(move |step: &str| {
        if step == "backup-written" {
            let now: Vec<_> = std::fs::read_dir(watch.join("backups")).unwrap().map(|e| e.unwrap().file_name()).collect();
            *flag.lock().unwrap() = now == expected;
        }
        false
    }));
    let result = store.compact_journal(next).unwrap();
    assert_eq!(result.outcome, "committed");
    assert!(*reused.lock().unwrap(), "the next pass extended the backup it already made");
    assert_eq!(read(&root, "events.jsonl"), compacted_baseline(case).0);
    assert!(!root.join("backups").exists());
}

#[test]
fn a_second_compaction_while_one_runs_is_skipped() {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let lock = codevalanche_agent_durable_writer::FileLock::take(laid.root.join("compaction.lock")).unwrap();
    let result = store.compact_journal(options(case)).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("skipped", "already_running"));
    drop(lock);
}

/// People go on as soon as the files are swapped; the new journal is read
/// back whole beside them. What that finds stops everything and keeps the
/// backup, as when it was read before anyone could go on.
#[test]
fn damage_found_after_the_swap_stops_the_store_and_keeps_the_backup() {
    for name in ["events.jsonl", "events.audit.jsonl"] {
        let case = case("first-pass");
        let laid = lay(case);
        let root = &laid.root;
        let store = open(root);
        let sender = Arc::downgrade(&store);
        let damaged = root.join(name);
        let mut opts = options(case);
        opts.fault = Some(Arc::new(move |step| {
            if step == "published" {
                let store = sender.upgrade().unwrap();
                store.append("late", "run.started", &started("late"), "2026-10-12T11:59:00.000Z").unwrap();
                assert_eq!(store.read_run("late").unwrap().len(), 1, "a message goes through before the check ends");
                let mut bytes = std::fs::read(&damaged).unwrap();
                bytes[5] ^= 1;
                std::fs::write(&damaged, bytes).unwrap();
            }
            false
        }));
        let result = store.compact_journal(opts).unwrap();
        assert!(!result.backup_removed, "{name}");
        let backups: Vec<_> = std::fs::read_dir(root.join("backups")).unwrap().map(|e| e.unwrap().path()).collect();
        assert_eq!(backups.len(), 1, "{name}");
        assert_eq!(read(&backups[0], "events.jsonl"), case["input"]["events.jsonl"]["text"].as_str().unwrap(), "{name}");
        let label: Value = serde_json::from_str(&read(&backups[0], "backup.json")).unwrap();
        assert!(label["retained"].as_str().unwrap().starts_with("post_swap_walk_unclean:"), "{name}: {label}");
        assert!(store.read_run("late").is_err(), "{name}");
        assert!(store.append("late", "run.finished", &json!({"summary": "done"}), "2026-10-12T12:01:00.000Z").is_err(), "{name}");
    }
}
