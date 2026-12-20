#[path = "idle_tests.rs"]
mod idle_tests;
#[cfg(windows)]
#[path = "../../tests/support/journal_cost.rs"]
pub(crate) mod journal_cost;
use super::{expiry_policy::COMPLETE_VISITS, parse_iso, schedule, CompactionOptions, DAY_MS};
use crate::{JournalConfig, RuntimeStore};
use serde_json::{json, Value};
use std::{fs, sync::Mutex};

fn seed(store: &RuntimeStore, run: &str, at: &str) {
    seed_with_diagnostic(store,run,at,false);
}

fn seed_with_diagnostic(store:&RuntimeStore,run:&str,at:&str,extra:bool) {
    let append = |kind, payload| {
        store.append(run, kind, &payload, at).unwrap();
    };
    let tool = json!({"toolCallId":"fixture","capabilityId":"external_agent.run","providerId":"fixture"});
    append(
        "run.started",
        json!({"actor":{"id":"local-user","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[]}),
    );
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"synthetic"});
    request["cancelPolicy"] = json!("reversible");
    append("tool.requested", request);
    append("tool.started", tool.clone());
    let chunk: String = (0..800).map(|n| format!("diagnostic {n}\n")).collect();
    let mut event = tool.clone();
    event["chunk"] = if extra {json!(format!("{chunk}{}", "auxiliary stderr diagnostics\n".repeat(4096)))} else {json!(chunk)};
    append("tool.stderr", event);
    let mut result = tool;
    result["output"] = json!({"stderr":chunk,"assistantMessage":"synthetic result"});
    append("tool.resolved", result);
    append("run.finished", json!({"summary":"synthetic"}));
}

#[test]
fn unchanged_over_budget_ticks_do_not_scan_archives_and_changed_inputs_wake_them_m10() {
    exercise_pacing(false)
}

#[test]
fn m10_disk_refusal_sleeps_until_space_returns() {
    exercise_pacing(true)
}

fn exercise_pacing(low_space: bool) {
    let temp = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let root = temp.path().join("journal");
    let config = JournalConfig {
        root_dir: root.clone(),
        owner_id: "fixture".into(),
        external_key: None,
        created_at: "2026-01-01T00:00:00Z".into(),
    };
    let mut store = RuntimeStore::open(config.clone()).unwrap();
    let now = parse_iso("2026-01-09T00:00:00Z").unwrap();
    for (id, at) in [
        ("old", "2026-01-01T00:00:00Z"),
        ("also-old", "2026-01-01T00:00:00Z"),
        ("leased", "2026-01-01T00:00:00Z"),
        ("young", "2026-01-05T00:00:00Z"),
    ] {
        seed(&store, id, at);
    }
    let seed_options = CompactionOptions {
        force: true,
        retain_ms: 0,
        now_ms: Some(now),
        ..Default::default()
    };
    store.compact_journal(seed_options).unwrap();
    let lease = root.join("leases/leased.lease.json");
    fs::write(&lease, br#"{"expiresAt":"2099-01-01T00:00:00Z"}"#).unwrap();
    // A settled old run with a positive saving below the minimum live batch.
    seed(&store, "small", "2026-01-01T00:00:00Z");
    let free = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let tick = |store: &RuntimeStore, at, why: &str| {
        super::walk::WALK_BYTES.with(|n| n.set((0, 0)));
        super::plan::SCAN_BYTES.with(|n| n.set(0));
        COMPLETE_VISITS.with(|n| n.set(0));
        let record = Mutex::new(Value::Null);
        schedule::run_attempt(
            store,
            &schedule::Schedule {
                threshold_bytes: 1,
                ..schedule::SCHEDULE
            },
            CompactionOptions {
                now_ms: Some(at),
                free_bytes: Some(std::sync::Arc::new({
                    let free = free.clone();
                    move |_| Some(free.load(std::sync::atomic::Ordering::Relaxed))
                })),
                threshold_bytes: 1,
                ..Default::default()
            },
            true,
            1,
            false,
            &|_, _, line| *record.lock().unwrap() = line,
        );
        let log = record.into_inner().unwrap();
        assert!(log["overBudgetBytes"].as_u64().unwrap() > 0);
        let scans = COMPLETE_VISITS.with(|n| n.get());
        println!(
            "tick={why} complete_archive_visits={scans} outcome={} reason={}",
            log["outcome"], log["reason"]
        );
        let (events, audit) = super::walk::WALK_BYTES.with(|n| n.get());
        let plan = super::plan::SCAN_BYTES.with(|n| n.get());
        println!("tick={why} walk_events_bytes={events} walk_audit_bytes={audit} plan_bytes={plan} saved={} minimum={}", log["estimatedSavedBytes"], log["minimumSavedBytes"]);
        if why == "cold_owner" { assert_eq!(log["reason"], "insufficient_savings"); }
        if why == "first" {
            let saved = log["estimatedSavedBytes"].as_u64().unwrap();
            assert!(saved > 0 && saved < log["minimumSavedBytes"].as_u64().unwrap());
        }
        if why.starts_with("unchanged") || why == "unrelated_active_append" {
            assert_eq!((events, audit, plan), (0, 0, 0), "{why}");
        }
        scans
    };
    if low_space {
        assert!(tick(&store, now, "disk_full") > 0);
        assert_eq!(tick(&store, now, "unchanged_disk_full"), 0);
    }
    free.store(u64::MAX, std::sync::atomic::Ordering::Relaxed);
    assert!(tick(&store, now, "first") > 0);
    assert_eq!(tick(&store, now + 3_600_000, "unchanged"), 0);
    assert_eq!(tick(&store, now + 2 * DAY_MS, "unchanged_after_24h"), 0);
    store
        .append(
            "unrelated",
            "run.started",
            &json!({"actor":{"id":"local-user","kind":"local_user"},"workspace":{"id":"fixture"},"permissionSnapshot":[]}),
            "2026-01-10T00:00:00Z",
        )
        .unwrap();
    assert_eq!(tick(&store, now + 2 * DAY_MS, "unrelated_active_append"), 0);
    fs::remove_file(lease).unwrap();
    assert!(tick(&store, now + 2 * DAY_MS, "lease_released") > 0);
    assert_eq!(store.read_run_full("leased").unwrap()[3]["payload"]["chunk"], "");
    assert_ne!(store.read_run_full("young").unwrap()[3]["payload"]["chunk"], "");
    assert!(tick(&store, now + 3 * DAY_MS, "seven_day_deadline") > 0);
    assert_eq!(store.read_run_full("young").unwrap()[3]["payload"]["chunk"], "");
    store.drain_for_shutdown().unwrap();
    drop(store);
    store = RuntimeStore::open(config).unwrap();
    tick(&store, now + 3 * DAY_MS, "cold_owner");
    tick(&store, now + 3 * DAY_MS + 3_600_000, "unchanged_reopened");
    tick(&store, now + 3 * DAY_MS + 7_200_000, "unchanged_reopened_again");
    seed(&store, "another", "2026-01-01T00:00:00Z");
    store
        .compact_journal(CompactionOptions {
            force: true,
            now_ms: Some(now + 3 * DAY_MS),
            ..Default::default()
        })
        .unwrap();
    assert!(tick(&store, now + 3 * DAY_MS, "new_generation") > 0);
    assert_eq!(store.read_run_full("another").unwrap()[3]["payload"]["chunk"], "");
}

pub(super) fn paced_store() -> (tempfile::TempDir, std::sync::Arc<RuntimeStore>) {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let store = RuntimeStore::open(JournalConfig {
        root_dir: dir.path().join("journal"), owner_id: "fixture".into(), external_key: None,
        created_at: "2026-01-01T00:00:00Z".into(),
    }).unwrap();
    (dir, store)
}

pub(super) fn attempt(store: &RuntimeStore, at: i64, free: u64, label: &str) -> (Value, (u64, u64, u64, u32), u32) {
    attempt_at_budget(store, at, free, label, 1)
}

pub(super) fn attempt_at_budget(store: &RuntimeStore, at: i64, free: u64, label: &str, threshold_bytes: u64) -> (Value, (u64, u64, u64, u32), u32) {
    attempt_at_budget_with_hook(store, at, free, label, threshold_bytes, None)
}

pub(super) fn attempt_at_budget_with_hook(
    store: &RuntimeStore, at: i64, free: u64, label: &str, threshold_bytes: u64, fault: Option<super::FaultHook>,
) -> (Value, (u64, u64, u64, u32), u32) {
    super::walk::WALK_BYTES.with(|n| n.set((0, 0)));
    super::plan::SCAN_BYTES.with(|n| n.set(0));
    COMPLETE_VISITS.with(|n| n.set(0));
    super::expiry::REWRITES.with(|n| n.set(0));
    super::expiry_stream::TRIAL_ENCODINGS.with(|n| n.set(0));
    let record = Mutex::new(Value::Null);
    let opt = CompactionOptions {
        min_archivable_bytes: 1, margin_bytes: 0, threshold_bytes, now_ms: Some(at), fault,
        free_bytes: Some(std::sync::Arc::new(move |_| Some(free))), ..Default::default()
    };
    #[cfg(windows)]
    let process = journal_cost::Cost::get().unwrap();
    schedule::run_attempt(store, &schedule::Schedule { threshold_bytes, ..schedule::SCHEDULE },
        opt, true, 1, false, &|_,_,line| *record.lock().unwrap() = line);
    #[cfg(windows)]
    println!("m12_execution_cost case={label} trial_encodings={} process={}", super::expiry_stream::TRIAL_ENCODINGS.with(|n| n.get()),
        journal_cost::Cost::get().unwrap().since(&process));
    let log = record.into_inner().unwrap();
    let (events, audit) = super::walk::WALK_BYTES.with(|n| n.get());
    let plan = super::plan::SCAN_BYTES.with(|n| n.get());
    let visits = COMPLETE_VISITS.with(|n| n.get());
    let rewrites = super::expiry::REWRITES.with(|n| n.get());
    println!("case={label} events={events} audit={audit} plan={plan} visits={visits} rewrites={rewrites} reason={} required={} saved={} minimum={} total_before={} total_after={}",
        log["reason"],log["requiredBytes"],log["estimatedSavedBytes"],log["minimumSavedBytes"],log["totalBeforeBytes"],log["totalAfterBytes"]);
    (log, (events, audit, plan, visits), rewrites)
}

fn archive_seeds(store: &RuntimeStore, ids: &[&str], at: i64) {
    for id in ids { seed(store, id, "2026-01-01T00:00:00Z"); }
    assert_eq!(store.compact_journal(CompactionOptions {
        force: true, now_ms: Some(at), ..Default::default()
    }).unwrap().outcome, "committed");
}

#[test]
fn m10_recently_terminal_sleeps_until_its_own_deadline() {
    let (_dir, store) = paced_store();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    archive_seeds(&store, &["old"], now);
    attempt(&store, now, u64::MAX, "prime_old");
    seed(&store, "new", "2026-01-10T00:00:00Z");
    let (_, first, _) = attempt(&store, now, u64::MAX, "recently_terminal");
    let (_, second, _) = attempt(&store, now + DAY_MS, u64::MAX, "recently_terminal_repeat");
    let (_, due, _) = attempt(&store, now + 7 * DAY_MS, u64::MAX, "recently_terminal_due");
    assert_eq!((first, second), ((0,0,0,0),(0,0,0,0)));
    assert!(due.0 > 0);
    assert_eq!(store.read_run("new").unwrap()[3]["payload"]["chunk"], "");
}

#[test]
fn m10_live_space_refusal_skips_stable_ticks_and_wakes() {
    let (_dir, store) = paced_store();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    seed(&store, "old", "2026-01-01T00:00:00Z");
    let (refusal, _, _) = attempt(&store, now, 0, "live_disk_full");
    assert_eq!(refusal["reason"], "insufficient_space");
    assert!(refusal["estimatedSavedBytes"].as_u64().unwrap() >= refusal["minimumSavedBytes"].as_u64().unwrap());
    assert!(refusal["requiredBytes"].as_u64().unwrap() > 0);
    let (_, second, _) = attempt(&store, now + 1, 0, "live_disk_full_repeat");
    let (ready, _, _) = attempt(&store, now + 2, u64::MAX, "live_space_back");
    assert_eq!(ready["outcome"], "committed");
    assert_eq!(store.read_run("old").unwrap()[3]["payload"]["chunk"], "");
    assert_eq!(second, (0,0,0,0));
}

#[test]
fn m10_archive_fits_while_live_rewrite_lacks_space() {
    let (_dir, store) = paced_store();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    archive_seeds(&store, &["archived"], now);
    let ledger: Value = serde_json::from_slice(&fs::read(store.journal_root().join(super::ledger::LEDGER)).unwrap()).unwrap();
    let free = ledger["passes"][0]["archiveBytes"].as_u64().unwrap() + 16;
    seed(&store, "live", "2026-01-01T00:00:00Z");
    let (log, _, _) = attempt(&store, now, free, "only_archive_fits");
    assert!(log["requiredBytes"].as_u64().unwrap() > free);
    let (_, second, _) = attempt(&store, now + 1, free, "only_archive_fits_repeat");
    assert_eq!(store.read_run_full("archived").unwrap()[3]["payload"]["chunk"], "");
    assert_ne!(store.read_run("live").unwrap()[3]["payload"]["chunk"], "");
    assert_eq!(second, (0,0,0,0));
    assert_eq!(attempt(&store, now + 2, u64::MAX, "both_fit").0["outcome"], "committed");
}

#[test]
fn m10_multiple_necessary_groups_share_one_archive_rewrite() {
    let (_dir, store) = paced_store();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    let runs = ["a", "b", "c"];
    archive_seeds(&store, &runs, now);
    let config = JournalConfig { root_dir: store.journal_root().to_owned(), owner_id:"fixture".into(),
        external_key:None, created_at:"2026-01-01T00:00:00Z".into() };
    store.drain_for_shutdown().unwrap();
    drop(store);
    #[cfg(windows)]
    let opening = journal_cost::Cost::get().unwrap();
    let store = RuntimeStore::open(config.clone()).unwrap();
    #[cfg(windows)]
    println!("group_open_cost={}", journal_cost::Cost::get().unwrap().since(&opening));
    let histories = runs.map(|id| store.read_run_full(id).unwrap());
    let compare = |store: &RuntimeStore| {
        for (id, before) in runs.iter().zip(&histories) {
            let after = store.read_run_full(id).unwrap();
            assert_eq!(after[3]["payload"]["chunk"], "");
            assert_eq!(&after[..3], &before[..3]);
            assert_eq!(&after[4..], &before[4..]);
            assert_eq!(after[1]["payload"]["input"]["prompt"], "synthetic");
            assert_eq!(after[4]["payload"]["output"]["stderr"], before[3]["payload"]["chunk"]);
        }
    };
    super::expiry_policy::metrics::GENERATIONS.with_borrow_mut(|g| g.clear());
    #[cfg(windows)]
    let productive = journal_cost::Cost::get().unwrap();
    let (log, _, rewrites) = attempt(&store, now, u64::MAX, "necessary_groups_one_archive");
    #[cfg(windows)]
    println!("group_productive_cost={}", journal_cost::Cost::get().unwrap().since(&productive));
    let publications = super::expiry_policy::metrics::GENERATIONS.with_borrow(|all| {
        for (id,g) in all { println!("generation={id} read_bytes={} written_bytes={} publications={}",g.read,g.written,g.publications); }
        all.values().map(|g| g.publications).sum::<u32>()
    });
    compare(&store);
    drop(store);
    compare(&RuntimeStore::open(config).unwrap());
    println!("group_histories=3 before_after_restart=true publications={publications}");
    assert!(log["totalAfterBytes"].as_u64().unwrap() < log["totalBeforeBytes"].as_u64().unwrap());
    assert_eq!((rewrites, publications), (1, 1));
}

#[test]
fn m10_transient_hint_read_failure_uses_locked_snapshot() {
    use std::time::{Duration, Instant};
    let (_dir, store) = paced_store();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    archive_seeds(&store, &["old"], now);
    attempt(&store, now, u64::MAX, "prime_head");
    let root = store.journal_root();
    let gate = super::take_lock(root.join("initialize.lock"), Duration::ZERO, "held").unwrap();
    let path = root.join("events.head.json");
    let bytes = fs::read(&path).unwrap();
    fs::remove_file(&path).unwrap();
    let (locked, (log, scans, _)) = std::thread::scope(|scope| {
        let restore = scope.spawn(move || {
            let until = Instant::now() + Duration::from_secs(2);
            while !root.join(super::swap::COMPACTION_LOCK).exists() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(2));
            }
            let locked = root.join(super::swap::COMPACTION_LOCK).exists();
            fs::write(path, bytes).unwrap();
            drop(gate);
            locked
        });
        let result = attempt(&store, now + 1, u64::MAX, "transient_head");
        (restore.join().unwrap(), result)
    });
    assert!(locked && scans.0 > 0 && log["outcome"] != "failed", "lock={locked} scans={scans:?} log={log}");
}

#[test]
fn m10_active_append_during_live_space_refusal() {
    let (_dir, store) = paced_store();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    seed(&store, "old", "2026-01-01T00:00:00Z");
    let (refused, _, _) = attempt(&store, now, 0, "blocked_before_appends");
    assert_eq!(refused["reason"], "insufficient_space");
    let mut reads = Vec::new();
    for (n, id) in ["active-a", "active-b"].iter().enumerate() {
        store.append(id,"run.started",&json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),"2026-01-10T00:00:00Z").unwrap();
        let (_, scans, _) = attempt(&store, now + n as i64 + 1, 0, &format!("blocked_after_append_{n}"));
        reads.push(scans);
    }
    let tool = json!({"toolCallId":"live","capabilityId":"shell.run","providerId":"fixture"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"active"});
    request["cancelPolicy"] = json!("reversible");
    for (n, (kind, payload)) in [("tool.requested", request), ("tool.started", tool)].into_iter().enumerate() {
        store.append("active-a", kind, &payload, "2026-01-10T00:00:01Z").unwrap();
        let (_, scans, _) = attempt(&store, now + n as i64 + 3, 0, &format!("blocked_same_active_run_{n}"));
        reads.push(scans);
    }
    let (ready, _, _) = attempt(&store, now + 5, u64::MAX, "blocked_appends_space_back");
    assert_eq!(ready["outcome"], "committed");
    assert_eq!(store.read_run_full("old").unwrap()[4]["payload"]["output"]["assistantMessage"], "synthetic result");
    assert_eq!(reads, [(0,0,0,0); 4]);
}

#[test]
fn m12_unchanged_source_needs_one_authenticated_event_and_audit_walk() {
    let (_dir, store) = paced_store();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    seed(&store,"old","2026-01-01T00:00:00Z");
    super::expiry::stream_tests::archive_all(&store);
    let root = store.journal_root();
    let head: Value = serde_json::from_slice(&fs::read(root.join("events.head.json")).unwrap()).unwrap();
    let expected = (head["eventsBytes"].as_u64().unwrap(), head["auditBytes"].as_u64().unwrap());
    let (result, (events, audit, plan, _), _) = attempt(&store, now, u64::MAX, "source_walk");
    assert_eq!(result["reason"], "archive_details_expired");
    assert_eq!(store.read_run_full("old").unwrap()[3]["payload"]["chunk"], "");
    println!("m12_source_walk expected_events={} actual_events={events} expected_audit={} actual_audit={audit} plan={plan}", expected.0, expected.1);
    assert_eq!((events, audit), expected, "reuse the authenticated prefix only for the same head, anchor, manifest and signed ledger");
}

#[test]
fn m12_live_original_mandatory_writes_refuse_before_backup() {
    crate::journal_compaction::cost::NARROW_LIVE.with(|n| n.set(true));
    let (_dir,store)=paced_store();
    seed(&store,"journal-cost","2026-01-01T00:00:00Z");
    let history=store.read_run_full("journal-cost").unwrap();
    let (log,_,_)=attempt(&store,parse_iso("2026-01-10T00:00:00Z").unwrap(),u64::MAX,"full_active_original");
    assert_eq!(log["reason"],"write_budget_infeasible");
    assert_eq!(store.read_run_full("journal-cost").unwrap(),history);
    assert!(fs::read_dir(store.journal_root().join(super::swap::BACKUPS_DIR)).map_or(true,|mut d|d.next().is_none()));
}

fn payable_large_source(store:&RuntimeStore)->(u64,u64,i64,usize) {
    let root=store.journal_root();
    for n in 0..24 {feasible_first_backup(store,&format!("large-active-{n:02}"));}
    let e0=fs::metadata(root.join("events.jsonl")).unwrap().len();
    assert!(e0>4*1024*1024);
    // These checkpoints are real signed events on an open run, retained by the
    // writer. Measure the actual extra protected bytes as well as the audit.
    let at="2026-01-10T00:00:00Z";
    store.append("x","run.started",&json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),at).unwrap();
    let mut count=0;
    let (events,audit_len,margin)=loop {
        let events=super::file_size(&root.join("events.jsonl"));
        let audit=super::file_size(&root.join("events.audit.jsonl"));
        let margin=audit as i64-2*(34_272+events-e0) as i64;
        if audit>=160_000 && margin>=80_000 {break (events,audit,margin);}
        assert!(count<3200,"infeasible fixture: {events} {audit} {margin}");
        for _ in 0..32 {store.append("x","run.checkpointed",&json!({}),at).unwrap();count+=1;}
    };
    (events,audit_len,margin,count)
}

#[test]
fn committed_archival_keeps_the_projection_fold_off_the_writer_thread() {
    let (_dir, store) = paced_store();
    let (events, _, _, _) = payable_large_source(&store);
    let before = store.run_summary_scopes().unwrap();
    let history = store.read_run_full("large-active-23").unwrap();
    let folds = || store.compaction_exclusive(|_| crate::store::REPLAYED.with(|n| n.replace(0))).unwrap();
    let _ = folds();
    let at = parse_iso("2026-01-10T00:00:00Z").unwrap();
    let (line, _, _) = attempt_at_budget(&store, at, u64::MAX, "staged_index", events / 2);
    assert_eq!(line["reason"], "archived");
    assert!(store.run_summary_scopes().unwrap() == before);
    assert!(store.read_run_full("large-active-23").unwrap() == history);
    assert_eq!(folds(), 0, "events projected while holding the publication lock");
}

#[test]
fn m12_large_active_shared_scan_commits_and_restores_full_history() {
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    let at="2026-01-10T00:00:00Z";
    let (events,audit_len,margin,count)=payable_large_source(&store);
    let history=store.read_run_full("large-active-23").unwrap();
    let active=store.read_run_full("x").unwrap();
    let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let threshold=events/2;
    #[cfg(windows)]
    let start=journal_cost::Cost::get().unwrap();
    let (line,_,_)=attempt_at_budget(&store,parse_iso(at).unwrap(),u64::MAX,"large_active_committed",threshold);
    #[cfg(windows)]
    let tick_end=journal_cost::Cost::get().unwrap();
    let c=&line["cost"];
    println!("m12_large_active_commit E={events} A={audit_len} checkpoints={count} margin={margin} reason={} D={} io={} limits={} phases={}",
        line["reason"],c["input"]["uniqueBytes"],c["io"]["total"],c["confirmedLimits"],c["io"]["byPhase"]);
    assert_eq!(line["reason"],"archived","{line}");
    assert_eq!(line["outcome"],"committed");
    let by_file=c["io"]["byFile"].as_object().unwrap();
    let copied=by_file.iter().find(|(k,_)|k.starts_with("backups/") && k.contains("/events.jsonl")).unwrap().1;
    assert_eq!(copied["readBytes"],events);
    assert_eq!(copied["writtenBytes"],events);
    assert_eq!(by_file["events.jsonl"]["readBytes"],events*2);
    for k in ["readBytes","writtenBytes"] {assert!(c["io"]["total"][k].as_u64().unwrap()<=c["confirmedLimits"][k].as_u64().unwrap());}
    drop(store);
    #[cfg(windows)]
    let before_open=journal_cost::Cost::get().unwrap();
    let cold=RuntimeStore::open(JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,
        created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
    #[cfg(windows)]
    let after_open=journal_cost::Cost::get().unwrap();
    let (second,_,_)=attempt_at_budget(&cold,parse_iso(at).unwrap()+1,u64::MAX,"large_positive_tick2",threshold);
    #[cfg(windows)]
    let end=journal_cost::Cost::get().unwrap();
    #[cfg(windows)]
    println!("m14_process_windows case=large_positive process={}",json!({
        "tick1":tick_end.since(&start),"betweenTicks":before_open.since(&tick_end),
        "open":after_open.since(&before_open),"tick2":end.since(&after_open),"whole":end.since(&start)}));
    println!("m14_large_positive_receipts first={} second={} secondReason={}",line["cost"],second["cost"],second["reason"]);
    let restored=cold.read_run_full("large-active-23").unwrap();
    assert_eq!(restored,history);
    assert_eq!(restored[4]["payload"]["chunk"],r#"{"type":"assistant","text":"first backup witness"}"#);
    assert_eq!(restored[5]["payload"]["output"]["assistantMessage"],"unique synthetic result");
    assert_eq!(cold.read_run_full("x").unwrap(),active);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
    println!("m14_cold_history case=large_positive completed_events={} open_events={} assistant_message={} protected_result={} audit_bytes={} audit_sha256={}",
        restored.len(),active.len(),restored[4]["payload"]["chunk"],restored[5]["payload"]["output"]["assistantMessage"],
        audit.len(),super::sha256_hex(&audit));
}

#[test]
/// Ș1 (28 Nov 2026): this journal used to be refused for ever under 3x
/// (`read_budget_infeasible`, the state of the owner's real 904 MB journal).
/// The live rewrite now fits its proven 5x / 2x ceiling and finishes: no
/// conversation is lost, the audit is untouched, and the pass stays inside
/// the ceiling it declares.
fn s1_large_active_journal_finishes_within_the_live_ceiling() {
    let (_dir,store)=paced_store();
    for n in 0..24 {feasible_first_backup(&store,&format!("large-active-{n:02}"));}
    let root=store.journal_root().to_owned();
    let live=fs::metadata(root.join("events.jsonl")).unwrap().len();
    assert!(live>4*1024*1024);
    let expected:Vec<_>=(0..24).map(|n|store.read_run_full(&format!("large-active-{n:02}")).unwrap()).collect();
    let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    let (first,_,_)=attempt(&store,now,u64::MAX,"s1_large_live");
    assert_ne!(first["reason"],"read_budget_infeasible","{first}");
    assert_ne!(first["reason"],"write_budget_infeasible","{first}");
    assert_eq!(first["outcome"],"committed","{first}");
    for k in ["readBytes","writtenBytes"] {
        assert!(first["cost"]["io"]["total"][k].as_u64().unwrap()<=first["cost"]["limits"][k].as_u64().unwrap(),"{first}");
    }
    let d=first["cost"]["confirmedInput"]["uniqueBytes"].as_u64().unwrap();
    assert!(first["cost"]["limits"]["readBytes"].as_u64().unwrap()<=d*5+4*1024*1024,"{first}");
    drop(store);
    let reopened=RuntimeStore::open(JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,
        created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
    for n in 0..24 {
        assert_eq!(reopened.read_run_full(&format!("large-active-{n:02}")).unwrap(),expected[n],"run {n}");
    }
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
    println!("s1_large_active E={live} D={d} io={} limits={}",first["cost"]["io"]["total"],first["cost"]["limits"]);
}

fn hold_count(root:&std::path::Path)->usize {
    fs::read_dir(root).unwrap().filter_map(Result::ok)
        .filter(|e|e.file_name().to_string_lossy().starts_with("events.compaction-read-hold.")).count()
}

#[test]
fn m12_infeasible_live_source_still_expires_payable_archive() {
    crate::journal_compaction::cost::NARROW_LIVE.with(|n| n.set(true));
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    seed(&store,"old-archive","2026-01-01T00:00:00Z");
    let mut archived=store.read_run_full("old-archive").unwrap();
    super::expiry::stream_tests::archive_all(&store);
    for n in 0..24 {feasible_first_backup(&store,&format!("active-{n:02}"));}
    let active=store.read_run_full("active-23").unwrap();
    let threshold=super::journal_bytes(&root).unwrap()-128;
    let (line,_,_)=attempt_at_budget(&store,now,u64::MAX,"mixed_live_and_archive",threshold);
    println!("m12_mixed_before_reopen reason={} D={} io={} holds={}",line["reason"],line["cost"]["input"]["uniqueBytes"],
        line["cost"]["io"]["total"],hold_count(&root));
    assert_eq!(line["reason"],"archive_details_expired");
    archived[3]["payload"]["chunk"]=json!("");
    assert_eq!(store.read_run_full("old-archive").unwrap(),archived);
    assert_eq!(store.read_run_full("active-23").unwrap(),active);
    drop(store);
    let cold=RuntimeStore::open(JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,
        created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
    let (again,reads,_)=attempt_at_budget(&cold,now+1,u64::MAX,"mixed_cold",threshold);
    assert_eq!((reads.0,reads.1),(0,0),"idle cold owner must not rewalk an unchanged source: {}",again["reason"]);
    assert_eq!(cold.read_run_full("old-archive").unwrap(),archived);
    assert_eq!(cold.read_run_full("active-23").unwrap(),active);
    assert!(hold_count(&root)<=1);
}

#[test]
fn m12_live_holds_are_bounded_as_the_signed_head_advances() {
    crate::journal_compaction::cost::NARROW_LIVE.with(|n| n.set(true));
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    for n in 0..24 {feasible_first_backup(&store,&format!("bounded-{n:02}"));}
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    for tick in 0..3 {
        store.append(&format!("append-{tick}"),"run.started",&json!({"actor":{"id":"u","kind":"local_user"},
            "workspace":{"id":"w"},"permissionSnapshot":[]}),"2026-01-10T00:00:00Z").unwrap();
        let (log,_,_)=attempt(&store,now+tick,u64::MAX,"bounded_holds");
        println!("m12_bounded_holds tick={tick} count={} ops={}",hold_count(&root),log["cost"]["io"]["operations"]);
        assert_eq!(log["reason"],"read_budget_infeasible");
        assert_eq!(hold_count(&root),1);
    }
}

#[test]
fn m12_legacy_prepared_generation_never_reissues_payload_after_restart() {
    use std::sync::Arc;
    let (_dir,store)=paced_store();
    feasible_first_backup(&store,"previous");
    let root=store.journal_root().to_owned();
    let expected=store.read_run_full("previous").unwrap();
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    let (first,_,_)=attempt_at_budget_with_hook(&store,now,u64::MAX,"legacy_prepared",1,Some(Arc::new(|s|s=="backup-written")));
    assert!(first["reason"].as_str().unwrap().contains("backup-written"));
    let backup=fs::read_dir(root.join(super::swap::BACKUPS_DIR)).unwrap().next().unwrap().unwrap().path();
    let label=fs::read(backup.join(super::swap::BACKUP_MANIFEST)).unwrap();
    let config=||JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:"2026-01-01T00:00:00Z".into()};
    drop(store);
    for tick in 1..=2 {
        let cold=RuntimeStore::open(config()).unwrap();
        let (r,_,_)=attempt(&cold,now+tick,u64::MAX,"legacy_read_hold");
        assert_eq!(r["reason"],"read_budget_infeasible","{r}");
        let files=r["cost"]["io"]["byFile"].as_object().unwrap();
        assert!(files.iter().all(|(id,v)|!id.ends_with("events.jsonl") || v["readBytes"]==0));
        assert_eq!(fs::read(backup.join(super::swap::BACKUP_MANIFEST)).unwrap(),label);
        assert_eq!(cold.read_run_full("previous").unwrap(),expected);
        if tick==2 {assert_eq!(r["cost"]["io"]["total"],json!({"readBytes":0,"writtenBytes":0}));}
        println!("m12_legacy_prepared_hold tick={tick} io={} reason={}",r["cost"]["io"]["total"],r["reason"]);
    }
}

#[test]
fn m12_new_head_reuses_one_physically_verified_backup() {
    use std::sync::Arc;
    let (_dir,store)=paced_store();
    feasible_first_backup(&store,"archivable");
    let old=store.read_run_full("archivable").unwrap();
    let root=store.journal_root().to_owned();
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    let (first,_,_)=attempt_at_budget_with_hook(&store,now,u64::MAX,"prior_work",1,Some(Arc::new(|s|s=="backup-written")));
    assert!(first["reason"].as_str().unwrap().contains("backup-written"));
    let old_len=fs::metadata(root.join("events.jsonl")).unwrap().len();
    store.append("later","run.started",&json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),
        "2026-01-10T00:00:00Z").unwrap();
    let later=store.read_run_full("later").unwrap();
    let new_len=fs::metadata(root.join("events.jsonl")).unwrap().len();
    let (line,_,_)=attempt(&store,now+1,u64::MAX,"new_head_reuse");
    assert_eq!(line["outcome"],"committed","{line}");
    assert_eq!(line["cost"]["io"]["byPhase"]["backup"]["readBytes"],new_len);
    let transfer=line["cost"]["io"]["transfers"].as_array().unwrap().iter().filter(|t|t["phase"]=="backup"
        && t["fileId"].as_str().unwrap().starts_with("backups/") && t["fileId"].as_str().unwrap().contains("/events.jsonl"))
        .map(|t|t["writtenBytes"].as_u64().unwrap()).sum::<u64>();
    assert_eq!(transfer,new_len-old_len);
    assert_eq!(store.read_run_full("archivable").unwrap(),old);
    assert_eq!(store.read_run_full("later").unwrap(),later);
    println!("m12_new_head_backup old={old_len} new={new_len} copied={transfer} io={}",line["cost"]["io"]["total"]);
}

#[test]
fn m12_rejected_backup_stays_intact_and_cold_owner_uses_healthy_copy() {
    use std::sync::Arc;
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    feasible_first_backup(&store,"original");
    let expected=store.read_run_full("original").unwrap();
    let (prepared,_,_)=attempt_at_budget_with_hook(&store,now,u64::MAX,"prepare_original",1,Some(Arc::new(|s|s=="backup-written")));
    assert!(prepared["reason"].as_str().unwrap().contains("backup-written"));
    let base=root.join(super::swap::BACKUPS_DIR);
    let good=fs::read_dir(&base).unwrap().next().unwrap().unwrap().path();
    let bad=base.join("journal-zz-rejected");
    fs::create_dir(&bad).unwrap();
    for entry in fs::read_dir(&good).unwrap().map(Result::unwrap) {fs::copy(entry.path(),bad.join(entry.file_name())).unwrap();}
    let file=bad.join("events.jsonl");
    let mut damaged=fs::read(&file).unwrap();damaged[12]^=1;fs::write(&file,&damaged).unwrap();
    let label=fs::read(bad.join(super::swap::BACKUP_MANIFEST)).unwrap();
    store.append("new","run.started",&json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),
        "2026-01-10T00:00:00Z").unwrap();
    let (rejected,_,_)=attempt_at_budget_with_hook(&store,now+1,u64::MAX,"reject_real_copy",1,
        Some(Arc::new(|s|s=="backup-candidate-rejected")));
    assert!(rejected["reason"].as_str().unwrap().contains("backup-candidate-rejected"),"{rejected}");
    assert_eq!(fs::read(&file).unwrap(),damaged);
    assert_eq!(fs::read(bad.join(super::swap::BACKUP_MANIFEST)).unwrap(),label);
    let config=||JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:"2026-01-01T00:00:00Z".into()};
    let backup_audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    drop(store);
    let cold=RuntimeStore::open(config()).unwrap();
    let (hold,_,_)=attempt(&cold,now+2,u64::MAX,"rejected_same_head");
    assert_eq!(hold["reason"],"read_budget_infeasible");
    assert_eq!(hold["cost"]["io"]["total"],json!({"readBytes":0,"writtenBytes":0}));
    assert_eq!(cold.read_run_full("original").unwrap(),expected);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),backup_audit);
    for k in ["readBytes","writtenBytes"] {assert!(rejected["cost"]["io"]["total"][k].as_u64().unwrap()
        <=rejected["cost"]["confirmedLimits"][k].as_u64().unwrap());}
    cold.append("new","run.checkpointed",&json!({}),"2026-01-10T00:00:01Z").unwrap();
    let later=cold.read_run_full("new").unwrap();
    let final_audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let (done,_,_)=attempt(&cold,now+3,u64::MAX,"healthy_after_rejection");
    assert_eq!(done["reason"],"archived","{done}");
    assert!(done["backupDir"].as_str().unwrap().ends_with(good.file_name().unwrap().to_str().unwrap()));
    let bad_suffix=format!("{}/events.jsonl",bad.file_name().unwrap().to_string_lossy());
    assert!(!done["cost"]["io"]["byFile"].as_object().unwrap().keys().any(|k|k.contains(&bad_suffix)));
    assert_eq!(fs::read(file).unwrap(),damaged);
    assert_eq!(fs::read(bad.join(super::swap::BACKUP_MANIFEST)).unwrap(),label);
    println!("m12_bad_backup_progress rejected={} cold={} new_head={} limits={} reason={}",rejected["cost"]["io"]["total"],
        hold["cost"]["io"]["total"],done["cost"]["io"]["total"],done["cost"]["confirmedLimits"],done["reason"]);
    drop(cold);
    let final_store=RuntimeStore::open(config()).unwrap();
    assert_eq!(final_store.read_run_full("original").unwrap(),expected);
    assert_eq!(final_store.read_run_full("new").unwrap(),later);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),final_audit);
    println!("m14_rejected_backup_receipts first={} cold={} newHead={}",rejected["cost"],hold["cost"],done["cost"]);
}

#[test]
fn m12_cold_refusal_survives_interrupt_before_explanatory_record() {
    crate::journal_compaction::cost::NARROW_LIVE.with(|n| n.set(true));
    use std::sync::Arc;
    let (_dir,store)=paced_store();
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    for n in 0..24 {feasible_first_backup(&store,&format!("large-active-{n:02}"));}
    let root=store.journal_root().to_owned();
    let (first,_,_)=attempt_at_budget_with_hook(&store,now,u64::MAX,"sealed_before_explanation",1,
        Some(Arc::new(|s|s=="live-refusal-marker-durable")));
    assert!(first["reason"].as_str().unwrap().contains("live-refusal-marker-durable"));
    assert!(!root.join("events.compaction-cost.json").exists());
    assert_eq!(hold_count(&root),1);
    drop(store);
    let cold=RuntimeStore::open(JournalConfig{root_dir:root,owner_id:"fixture".into(),external_key:None,
        created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
    let (again,_,_)=attempt(&cold,now+1,u64::MAX,"sealed_cold");
    assert_eq!(again["reason"],"read_budget_infeasible");
    assert_eq!(again["cost"]["io"]["total"],json!({"readBytes":0,"writtenBytes":0}));
    idle_tests::check_repeated_refusal(&cold, now, &again);
}

#[test]
fn m12_same_head_debit_survives_changed_policy_and_cold_reopen() {
    crate::journal_compaction::cost::NARROW_LIVE.with(|n| n.set(true));
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    for n in 0..24 {feasible_first_backup(&store,&format!("large-active-{n:02}"));}
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    let expected=store.read_run_full("large-active-23").unwrap();
    let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let config=||JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:"2026-01-01T00:00:00Z".into()};
    let mut previous=[0u64;2];
    let mut owner=store;
    for n in 0..4 {
        let threshold=[1,2,3,3][n];
        let (line,_,_)=attempt_at_budget(&owner,now+n as i64,u64::MAX,"same_head_policy",threshold);
        assert_eq!(line["reason"],"read_budget_infeasible","{line}");
        for (index,k) in ["readBytes","writtenBytes"].into_iter().enumerate() {
            previous[index]+=line["cost"]["io"]["total"][k].as_u64().unwrap();
            assert_eq!(line["cost"]["io"]["cumulative"][k],previous[index],"{line}");
            assert!(previous[index]<=line["cost"]["confirmedLimits"][k].as_u64().unwrap());
        }
        assert_eq!(hold_count(&root),1);
        println!("m14_same_head_debit tick={n} process_tick={} cumulative={} caps={}",line["cost"]["io"]["total"],
            line["cost"]["io"]["cumulative"],line["cost"]["confirmedLimits"]);
        if n==3 {assert_eq!(line["cost"]["io"]["total"],json!({"readBytes":0,"writtenBytes":0}));}
        drop(owner);owner=RuntimeStore::open(config()).unwrap();
    }
    assert_eq!(owner.read_run_full("large-active-23").unwrap(),expected);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
}

#[test]
fn m12_lease_expiry_wakes_cold_archive_without_rewriting_lease() {
    mixed_lease_expiry(true);
}

#[test]
fn m12_lease_expiry_after_live_commit_keeps_held_archive_intact() {
    mixed_lease_expiry(false);
}

fn mixed_lease_expiry(narrow: bool) {
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    for id in ["old-a","old-b"] {seed(&store,id,"2026-01-01T00:00:00Z");}
    super::expiry::stream_tests::archive_all(&store);
    for n in 0..24 {feasible_first_backup(&store,&format!("active-{n:02}"));}
    let original=store.read_run_full("old-b").unwrap();
    let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let expiry=super::now_ms()+6500;
    let lease=root.join("leases/old-b.lease.json");
    fs::create_dir_all(lease.parent().unwrap()).unwrap();
    fs::write(&lease,serde_json::to_vec(&json!({"expiresAt":super::iso(expiry-3_600_000)})).unwrap()).unwrap();
    // Exercise the refusal route at the stricter 3x/1.5x budget. The
    // normal live budget now admits these 24 terminal runs on this tick.
    super::cost::NARROW_LIVE.with(|n| n.set(narrow));
    let lease_bytes=fs::read(&lease).unwrap();
    if !narrow {
        let (live,_,_)=attempt(&store,now,u64::MAX,"mixed_live_first");
        assert_eq!(live["reason"],"archived","{live}");
        assert_eq!(store.read_run_full("old-b").unwrap(),original);
        assert_eq!(fs::read(&lease).unwrap(),lease_bytes);
        for k in ["readBytes","writtenBytes"] {
            assert!(live["cost"]["io"]["total"][k].as_u64().unwrap()<=live["cost"]["confirmedLimits"][k].as_u64().unwrap());
        }
    }
    let (first,_,_)=attempt(&store,now,u64::MAX,"mixed_held_then_expires");
    assert_eq!(first["reason"],"archive_details_expired","{first}");
    assert_eq!(store.read_run_full("old-a").unwrap()[3]["payload"]["chunk"],"");
    assert_eq!(store.read_run_full("old-b").unwrap(),original);
    drop(store);
    let cold=RuntimeStore::open(JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
    let remaining=expiry-super::now_ms();
    if remaining>0 {std::thread::sleep(std::time::Duration::from_millis(remaining as u64+15));}
    let (second,_,_)=attempt(&cold,now+1,u64::MAX,"mixed_lease_elapsed");
    assert_eq!(fs::read(&lease).unwrap(),lease_bytes);
    assert_eq!(second["reason"],"archive_details_expired","{second}");
    for k in ["readBytes","writtenBytes"] {
        if narrow {
            // Same held generation. Both ticks, including the snapshot
            // refresh, must be charged to the original allowance.
            let r=first["cost"]["io"]["total"][k].as_u64().unwrap()+second["cost"]["io"]["total"][k].as_u64().unwrap();
            assert_eq!(second["cost"]["io"]["cumulative"][k],r);
            assert!(r<=second["cost"]["confirmedLimits"][k].as_u64().unwrap());
        } else {
            // Independent, fully committed jobs have no live debit.
            for line in [&first, &second] {
                assert_eq!(line["cost"]["io"]["cumulative"][k],line["cost"]["io"]["total"][k]);
                assert!(line["cost"]["io"]["total"][k].as_u64().unwrap()<=line["cost"]["confirmedLimits"][k].as_u64().unwrap());
            }
        }
    }
    let mut expected=original;expected[3]["payload"]["chunk"]=json!("");
    assert_eq!(cold.read_run_full("old-b").unwrap(),expected);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
    assert_eq!(hold_count(&root),usize::from(narrow));
    println!("m14_lease_wake first={} second={} cumulative={} limits={}",first["cost"]["io"]["total"],second["cost"]["io"]["total"],
        second["cost"]["io"]["cumulative"],second["cost"]["confirmedLimits"]);
}

#[test]
fn live_rewrite_over_archive_budget_defers_expiry_and_preserves_a_lease_after_restart() {
    // Same inputs at production limits. The live rewrite now fits, but it
    // spends more than the archive allowance. Expiry needs a separate pass.
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    for id in ["old-a", "old-b"] { seed(&store, id, "2026-01-01T00:00:00Z"); }
    super::expiry::stream_tests::archive_all(&store);
    for n in 0..24 { feasible_first_backup(&store, &format!("active-{n:02}")); }
    let mut unleased = store.read_run_full("old-a").unwrap();
    let protected = store.read_run_full("old-b").unwrap();
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    fs::create_dir_all(root.join("leases")).unwrap();
    fs::write(root.join("leases/old-b.lease.json"), br#"{"expiresAt":"2099-01-01T00:00:00Z"}"#).unwrap();
    let (first, _, _) = attempt(&store, now, u64::MAX, "live_first");
    assert_eq!(first["reason"], "archived");
    let cost = &first["cost"];
    let input = cost["confirmedInput"]["uniqueBytes"].as_u64().unwrap();
    let read = cost["io"]["total"]["readBytes"].as_u64().unwrap();
    assert!(read > super::cost::normal_caps(input).0);
    assert!(read <= cost["confirmedLimits"]["readBytes"].as_u64().unwrap());
    assert_eq!(store.read_run_full("old-a").unwrap(), unleased);
    assert_eq!(store.read_run_full("old-b").unwrap(), protected);
    drop(store);
    let cold = RuntimeStore::open(JournalConfig {
        root_dir: root.clone(), owner_id: "fixture".into(), external_key: None,
        created_at: "2026-01-01T00:00:00Z".into(),
    }).unwrap();
    let (second, _, _) = attempt(&cold, now + 1, u64::MAX, "archive_next");
    assert_eq!(second["reason"], "archive_details_expired");
    assert_eq!(second["snapshotRefreshed"], true);
    unleased[3]["payload"]["chunk"] = json!("");
    assert_eq!(cold.read_run_full("old-a").unwrap(), unleased);
    assert_eq!(cold.read_run_full("old-b").unwrap(), protected);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
}

#[test]
fn m12_exhausted_live_allows_independent_archive_when_lease_ends() {
    crate::journal_compaction::cost::NARROW_LIVE.with(|n| n.set(true));
    exhausted_live_with_later_archive(true);
}

#[test]
fn m12_exhausted_live_allows_independent_archive_at_retention_boundary() {
    crate::journal_compaction::cost::NARROW_LIVE.with(|n| n.set(true));
    exhausted_live_with_later_archive(false);
}

fn exhausted_live_with_later_archive(lease_case:bool) {
    use std::sync::Arc;
    use super::expiry::{seed_command,stream_tests::noise};
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    let archived_at=if lease_case {"2026-01-01T00:00:00Z"}else{"2026-01-05T00:00:00Z"};
    seed_command(&store,"archived",archived_at,1,&noise(22,1600));
    // A historical v1 fixture can predate the current seven-day cutoff.
    // The scheduler must independently enforce the current retention.
    super::expiry::stream_tests::archive_fixture_at_cutoff(&store,now,now);
    for n in 0..24 {feasible_first_backup(&store,&format!("active-{n:02}"));}
    let active=store.read_run_full("active-23").unwrap();
    let archived=store.read_run_full("archived").unwrap();
    let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let expiry=super::now_ms()+2500;
    let lease=root.join("leases/archived.lease.json");
    if lease_case {
        fs::create_dir_all(lease.parent().unwrap()).unwrap();
        fs::write(&lease,serde_json::to_vec(&json!({"expiresAt":super::iso(expiry-3_600_000)})).unwrap()).unwrap();
    }
    #[cfg(windows)] let start=journal_cost::Cost::get().unwrap();
    let (interrupted,_,_)=attempt_at_budget_with_hook(&store,now,u64::MAX,"independent_archive_live_crash",1,
        Some(Arc::new(|point|point=="live-refusal-marker-durable")));
    #[cfg(windows)] let tick_end=journal_cost::Cost::get().unwrap();
    assert!(interrupted["reason"].as_str().unwrap().contains("live-refusal-marker-durable"));
    drop(store);
    let config=||JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:"2026-01-01T00:00:00Z".into()};
    let remain=expiry-super::now_ms();
    if lease_case && remain>0 {std::thread::sleep(std::time::Duration::from_millis(remain as u64+15));}
    #[cfg(windows)] let before_open=journal_cost::Cost::get().unwrap();
    let cold=RuntimeStore::open(config()).unwrap();
    #[cfg(windows)] let after_open=journal_cost::Cost::get().unwrap();
    let at=if lease_case {now+1}else{now+3*DAY_MS};
    let (done,walk,_)=attempt(&cold,at,u64::MAX,"independent_archive_after_eligibility");
    #[cfg(windows)] let end=journal_cost::Cost::get().unwrap();
    #[cfg(windows)] println!("m14_process_windows case=independent_{} process={}",if lease_case {"lease"}else{"age"},json!({
        "tick1":tick_end.since(&start),"betweenTicks":before_open.since(&tick_end),"open":after_open.since(&before_open),
        "tick2":end.since(&after_open),"whole":end.since(&start)}));
    assert_eq!(done["reason"],"archive_details_expired","{done}");
    assert_eq!((walk.0,walk.1),(0,0));
    let cost=&done["cost"];
    let d=cost["confirmedInput"]["uniqueBytes"].as_u64().unwrap();
    assert!(d>0 && d<interrupted["cost"]["input"]["uniqueBytes"].as_u64().unwrap());
    assert!(cost["input"]["intervals"].as_array().unwrap().iter().all(|v|v["fileId"]!="events.jsonl" && v["fileId"]!="events.audit.jsonl"));
    assert!(cost["io"]["total"]["readBytes"].as_u64().unwrap()<=3*d);
    assert!(cost["io"]["total"]["writtenBytes"].as_u64().unwrap()<=d+d/2);
    let previous=&cost["io"]["priorLiveJob"];
    assert_eq!(previous["generation"],interrupted["cost"]["input"]["generation"]);
    assert_eq!(previous["unconfirmedUpperBound"]["readBytes"],interrupted["cost"]["limits"]["readBytes"]);
    println!("m14_independent_archive case={} first={} archive={}",if lease_case {"lease"}else{"age"},interrupted["cost"],cost);
    drop(cold);
    let reopened=RuntimeStore::open(config()).unwrap();
    let mut expected=archived;expected[3]["payload"]["chunk"]=json!("");
    assert_eq!(reopened.read_run_full("archived").unwrap(),expected);
    assert_eq!(reopened.read_run_full("active-23").unwrap(),active);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
}

#[test]
fn m12_live_append_invalidates_cached_generation_before_swap() {
    use std::sync::Arc;
    let (_dir,store)=paced_store();
    feasible_first_backup(&store,"history");
    let history=store.read_run_full("history").unwrap();
    let root=store.journal_root().to_owned();
    let owner=Arc::downgrade(&store);
    let (log,_,_)=attempt_at_budget_with_hook(&store,parse_iso("2026-01-10T00:00:00Z").unwrap(),u64::MAX,"changed_generation",1,
        Some(Arc::new(move|step| {
            if step=="verified" {
                owner.upgrade().unwrap().append("concurrent","run.started",&json!({"actor":{"id":"u","kind":"local_user"},
                    "workspace":{"id":"w"},"permissionSnapshot":[]}),"2026-01-10T00:00:00Z").unwrap();
            }
            false
        })));
    assert_eq!(log["reason"],"journal_changed");
    assert!(!root.join(super::swap::TRANSACTION).exists());
    let appended=store.read_run_full("concurrent").unwrap();
    assert_eq!(appended.len(),1);
    drop(store);
    let cold=RuntimeStore::open(JournalConfig{root_dir:root,owner_id:"fixture".into(),external_key:None,
        created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
    assert_eq!(cold.read_run_full("history").unwrap(),history);
    assert_eq!(cold.read_run_full("concurrent").unwrap(),appended);
}

#[test]
fn m12_live_same_head_change_is_caught_before_renaming() {
    use std::sync::{Arc,atomic::{AtomicBool,Ordering}};
    for name in ["events.jsonl","events.audit.jsonl"] {
        let (_dir,store)=paced_store();
        feasible_first_backup(&store,"immutable");
        let root=store.journal_root().to_owned();
        let head=fs::read(root.join("events.head.json")).unwrap();
        let path=root.join(name);
        let original=fs::read(&path).unwrap();
        let changed=Arc::new(AtomicBool::new(false));
        let witness=changed.clone();
        let (log,_,_)=attempt_at_budget_with_hook(&store,parse_iso("2026-01-10T00:00:00Z").unwrap(),u64::MAX,name,1,
            Some(Arc::new(move|at|{
                if at=="verified" {
                    let mut bytes=fs::read(&path).unwrap();bytes[5]^=1;fs::write(&path,bytes).unwrap();
                    witness.store(true,Ordering::SeqCst);
                }
                false
            })));
        assert!(changed.load(Ordering::SeqCst));
        assert_eq!(log["reason"],"journal_changed","{name}");
        assert_eq!(fs::read(root.join("events.head.json")).unwrap(),head);
        assert!(!root.join(super::swap::TRANSACTION).exists());
        fs::write(root.join(name),original).unwrap();
    }
}

#[test]
fn m12_physical_large_source_rechecks_file_version_before_swap() {
    use std::sync::{Arc,atomic::{AtomicBool,Ordering}};
    let (_dir,store)=paced_store();
    let root=store.journal_root().to_owned();
    let (events,_,_,_)=payable_large_source(&store);
    let original=fs::read(root.join("events.jsonl")).unwrap();
    let head=fs::read(root.join("events.head.json")).unwrap();
    let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
    let history=store.read_run_full("large-active-23").unwrap();
    let path=root.join("events.jsonl");
    let changed=Arc::new(AtomicBool::new(false));let flag=changed.clone();
    let (line,_,_)=attempt_at_budget_with_hook(&store,parse_iso("2026-01-10T00:00:00Z").unwrap(),u64::MAX,"large_version_change",events/2,
        Some(Arc::new(move|at|{
            if at=="verified" {
                use std::io::{Read,Seek,SeekFrom,Write};
                let mut f=fs::OpenOptions::new().read(true).write(true).open(&path).unwrap();
                f.seek(SeekFrom::Start(5)).unwrap();let mut b=[0];f.read_exact(&mut b).unwrap();b[0]^=1;
                f.seek(SeekFrom::Start(5)).unwrap();f.write_all(&b).unwrap();f.sync_all().unwrap();
                flag.store(true,Ordering::SeqCst);
            }
            false
        })));
    assert!(changed.load(Ordering::SeqCst));
    assert_eq!(line["reason"],"journal_changed","{line}");
    assert_eq!(fs::read(root.join("events.head.json")).unwrap(),head);
    assert!(!root.join(super::swap::TRANSACTION).exists());
    fs::write(root.join("events.jsonl"),original).unwrap();
    drop(store);
    let cold=RuntimeStore::open(JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
    assert_eq!(cold.read_run_full("large-active-23").unwrap(),history);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
}

#[test]
fn m12_backup_interrupt_restores_previous_files_and_never_reissues_live_debit() {
    use std::sync::Arc;
    use std::collections::BTreeMap;
    let inventory=|dir:&std::path::Path|->BTreeMap<String,Vec<u8>> {
        fs::read_dir(dir).unwrap().map(|e|{let e=e.unwrap();(e.file_name().to_string_lossy().into_owned(),fs::read(e.path()).unwrap())}).collect()
    };
    for seam in ["backup-chunk-written","backup-copy-synced","backup-control-part-written","backup-head-published","backup-label-published","backup-rejected-before-debit"] {
        let (_dir,store)=paced_store();
        let root=store.journal_root().to_owned();
        let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
        feasible_first_backup(&store,"original");
        let original=store.read_run_full("original").unwrap();
        let (prepared,_,_)=attempt_at_budget_with_hook(&store,now,u64::MAX,"old_backup",1,Some(Arc::new(|s|s=="backup-written")));
        assert!(prepared["reason"].as_str().unwrap().contains("backup-written"));
        let backups=root.join(super::swap::BACKUPS_DIR);
        let dir=fs::read_dir(&backups).unwrap().next().unwrap().unwrap().path();
        if seam=="backup-rejected-before-debit" {
            let path=dir.join("events.jsonl");let mut copy=fs::read(&path).unwrap();copy[12]^=1;fs::write(path,copy).unwrap();
        }
        let files=inventory(&dir);
        store.append("open","run.started",&json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),"2026-01-10T00:00:00Z").unwrap();
        let live=store.read_run_full("open").unwrap();
        let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
        let config=||JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,created_at:"2026-01-01T00:00:00Z".into()};
        #[cfg(windows)] let start=journal_cost::Cost::get().unwrap();
        let (first,_,_)=attempt_at_budget_with_hook(&store,now+1,u64::MAX,seam,1,Some(Arc::new(move|s|s==seam)));
        #[cfg(windows)] let tick_end=journal_cost::Cost::get().unwrap();
        assert!(first["reason"].as_str().unwrap().contains(seam),"{first}");
        assert!(fs::read_dir(&dir).unwrap().any(|e|e.unwrap().file_name().to_string_lossy().starts_with(".backup-undo.")));
        drop(store);
        #[cfg(windows)] let before_open=journal_cost::Cost::get().unwrap();
        let cold=RuntimeStore::open(config()).unwrap();
        #[cfg(windows)] let after_open=journal_cost::Cost::get().unwrap();
        let (second,walk,_)=attempt(&cold,now+2,u64::MAX,"cold_restore_backup");
        #[cfg(windows)] let end=journal_cost::Cost::get().unwrap();
        #[cfg(windows)] println!("m14_process_windows case=backup_{} process={}",seam,json!({
            "tick1":tick_end.since(&start),"betweenTicks":before_open.since(&tick_end),"open":after_open.since(&before_open),
            "tick2":end.since(&after_open),"whole":end.since(&start)}));
        assert_eq!(second["reason"],"read_budget_infeasible","{second}");assert_eq!((walk.0,walk.1),(0,0));
        assert_eq!(second["cost"]["io"]["total"],json!({"readBytes":0,"writtenBytes":0}));
        for k in ["readBytes","writtenBytes"] {
            let bound=second["cost"]["io"]["unconfirmedUpperBound"][k].as_u64().unwrap();
            assert!(bound<=first["cost"]["confirmedLimits"][k].as_u64().unwrap());
        }
        assert_eq!(inventory(&dir),files);
        assert_eq!(cold.read_run_full("original").unwrap(),original);
        assert_eq!(cold.read_run_full("open").unwrap(),live);
        assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
        println!("m14_backup_recovery case={seam} before={} cold={} liveUpper={} originalCaps={} files={}",
            first["cost"]["io"]["total"],second["cost"]["io"]["total"],second["cost"]["io"]["unconfirmedUpperBound"],
            first["cost"]["confirmedLimits"],files.len());
    }
}
#[test]
fn m12_scheduled_cost_includes_worker_and_all_transfers() {
    let (_dir, store) = paced_store();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    seed_with_diagnostic(&store, "journal-cost", "2026-01-01T00:00:00Z",true);
    let (log, _, _) = attempt(&store, now, u64::MAX, "full_active_pass");
    assert_eq!(log["outcome"], "committed");
    assert_eq!(store.read_run_full("journal-cost").unwrap()[4]["payload"]["output"]["assistantMessage"], "synthetic result");
    let receipt = &log["cost"];
    let d = receipt["input"]["uniqueBytes"].as_u64().expect("scheduled attempt must publish the complete cost receipt");
    assert!(d > 0);
    println!("m12_active_accounting D={d} total={} by_category={} by_phase={} limits={} process={}", receipt["io"]["total"], receipt["io"]["byCategory"], receipt["io"]["byPhase"], receipt["limits"], receipt["process"]);
    let by_phase = receipt["io"]["byPhase"].as_object().unwrap();
    assert!(by_phase.iter().any(|(phase, v)| phase.starts_with("writer") && v["readBytes"].as_u64().unwrap() > 0));
    for field in ["readBytes", "writtenBytes"] {
        let total = receipt["io"]["total"][field].as_u64().unwrap();
        for key in ["byPhase", "byCategory", "byFile"] {
            let sum: u64 = receipt["io"][key].as_object().unwrap().values().map(|v| v[field].as_u64().unwrap()).sum();
            assert_eq!(sum, total, "{key}.{field}");
        }
        let traced: u64 = receipt["io"]["transfers"].as_array().unwrap().iter().map(|v| v[field].as_u64().unwrap()).sum();
        assert_eq!(traced, total);
        assert_eq!(receipt["io"]["cumulative"][field], total);
    }
    let total = &receipt["io"]["total"];
    assert!(total["readBytes"].as_u64().unwrap() <= 3*d && 2*total["writtenBytes"].as_u64().unwrap() <= 3*d);
}

#[test]
fn a_committed_rewrite_releases_the_completed_debit_index() {
    let (_dir, store) = paced_store();
    for n in 0..24 {
        feasible_first_backup(&store, &format!("old-{n:02}"));
    }
    let before = store.read_run_full("old-00").unwrap();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    let (line, _, _) = attempt(&store, now, u64::MAX, "retired_debit");
    assert_eq!(line["reason"], "archived");
    assert_eq!(line["backupRemoved"], true);
    let root = store.journal_root();
    assert!(!super::has_live_debit(root));
    let stamp = super::debit_stamp(root).unwrap();
    let facts = store.archive_facts(&stamp);
    let runs = facts.as_ref().map_or(0, |f| f.walked.runs.len());
    eprintln!("retained archive runs after debit retirement={runs}");
    assert!(facts.is_none());
    assert_eq!(store.read_run_full("old-00").unwrap(), before);
}

fn feasible_first_backup(store: &RuntimeStore, id: &str) {
    let at = "2026-01-01T00:00:00Z";
    let tool = json!({"toolCallId":"fixture","capabilityId":"shell.run","providerId":"fixture"});
    let append = |kind, payload| store.append(id, kind, &payload, at).unwrap();
    append(
        "run.started",
        json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),
    );
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"synthetic"});
    request["cancelPolicy"] = json!("reversible");
    append("tool.requested", request);
    append("tool.started", tool.clone());
    let mut output = tool.clone();
    output["chunk"] = json!("repeatable diagnostic\n".repeat(8192));
    append("tool.stderr", output);
    let mut message = tool.clone();
    message["chunk"] = json!(r#"{"type":"assistant","text":"first backup witness"}"#);
    append("tool.stdout", message);
    let mut result = tool;
    result["output"] = json!({"assistantMessage":"unique synthetic result"});
    append("tool.resolved", result);
    append("run.finished", json!({"summary":"complete"}));
}

#[test]
fn streamed_retry_charges_the_interrupted_mirror_and_reauthenticates() {
    let (_dir, store) = paced_store();
    let at = "2026-01-01T00:00:00Z";
    // Put the large outputs late in the stream. At the interruption the
    // mirrored prefix fits inside the window even with reader prefetch.
    store.append("small", "run.started", &json!({
        "actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]
    }), at).unwrap();
    for _ in 0..210 {
        store.append("small", "run.checkpointed", &json!({}), at).unwrap();
    }
    for i in 0..26 {
        feasible_first_backup(&store, &format!("mirror-{i}"));
    }
    let root = store.journal_root().to_owned();
    assert!(fs::metadata(root.join("events.jsonl")).unwrap().len() > 4 * 1024 * 1024);
    let history = store.read_run_full("mirror-25").unwrap();
    let pass = |store: &RuntimeStore, interrupt: bool| {
        let options = CompactionOptions {
            force: true, min_archivable_bytes: 1, now_ms: parse_iso("2026-01-10T00:00:00Z"),
            free_bytes: Some(std::sync::Arc::new(|_| Some(u64::MAX))),
            fault: Some(std::sync::Arc::new(move |step| interrupt && step == "rewrite-midway")),
            ..Default::default()
        };
        let meter = super::cost::Cost::begin(&root).unwrap();
        let outcome = meter.run(|| super::compact::compact_measured(store, options, meter.before_bytes));
        if interrupt {
            assert!(outcome.unwrap_err().contains("rewrite-midway"));
        } else {
            assert_eq!(outcome.unwrap().outcome, "committed");
        }
        meter.receipt()
    };
    let first = pass(&store, true);
    drop(store);
    let cold = RuntimeStore::open(JournalConfig {
        root_dir: root.clone(), owner_id: "fixture".into(), external_key: None, created_at: at.into(),
    }).unwrap();
    let second = pass(&cold, false);
    assert_eq!(first["input"]["generation"], second["input"]["generation"]);
    assert_eq!(second["coverageComplete"], true);
    assert!(second["io"]["total"]["readBytes"].as_u64().unwrap() >= first["input"]["uniqueBytes"].as_u64().unwrap());
    for key in ["readBytes", "writtenBytes"] {
        let charged = second["io"]["conservativeCumulative"][key].as_u64().unwrap();
        let bound = second["io"]["unconfirmedUpperBound"][key].as_u64().unwrap();
        let spent = first["io"]["total"][key].as_u64().unwrap();
        let retry = second["io"]["total"][key].as_u64().unwrap();
        let cap = first["confirmedLimits"][key].as_u64().unwrap();
        assert_eq!(charged, bound + retry);
        assert!(spent <= bound && charged <= cap);
        println!("mirror {key} spent={spent} bound={bound} retry={retry} charged={charged} cap={cap}");
    }
    assert_eq!(cold.read_run_full("mirror-25").unwrap(), history);
    assert!(!super::cost_pacing::has_live_debit(&root));
}

#[test]
fn explicit_retry_pays_for_both_physical_walks_from_one_original_budget() {
    let (_dir, store) = paced_store();
    feasible_first_backup(&store, "retry-history");
    let original = store.read_run_full("retry-history").unwrap();
    let root = store.journal_root().to_owned();
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    let pass = |store: &RuntimeStore, interrupt: bool| {
        let options = CompactionOptions {
            force: true, min_archivable_bytes: 1, now_ms: parse_iso("2026-01-10T00:00:00Z"),
            free_bytes: Some(std::sync::Arc::new(|_| Some(u64::MAX))),
            fault: Some(std::sync::Arc::new(move |step| interrupt && step == "verified")),
            ..Default::default()
        };
        let meter = super::cost::Cost::begin(&root).unwrap();
        let outcome = meter.run(|| super::compact::compact_measured(store, options, meter.before_bytes));
        if interrupt {
            assert!(outcome.unwrap_err().contains("verified"));
        } else {
            assert_eq!(outcome.unwrap().outcome, "committed");
        }
        let receipt = meter.receipt();
        assert_eq!(receipt["coverageComplete"], true);
        assert!(receipt["io"]["byPhase"]["backup"]["readBytes"].as_u64().unwrap() > 0);
        receipt
    };
    let first = pass(&store, true);
    drop(store);
    let cold = RuntimeStore::open(JournalConfig {
        root_dir: root.clone(), owner_id: "fixture".into(), external_key: None,
        created_at: "2026-01-01T00:00:00Z".into(),
    }).unwrap();
    let second = pass(&cold, false);
    assert_eq!(first["input"]["generation"], second["input"]["generation"]);
    for key in ["readBytes", "writtenBytes"] {
        let cap = first["confirmedLimits"][key].as_u64().unwrap();
        let initial = first["io"]["total"][key].as_u64().unwrap();
        let retry = second["io"]["total"][key].as_u64().unwrap();
        let charged = second["io"]["conservativeCumulative"][key].as_u64().unwrap();
        assert_eq!(second["io"]["unconfirmedUpperBound"][key], cap / 2);
        assert_eq!(charged, cap / 2 + retry);
        assert!(initial + retry <= charged && charged <= cap);
        println!("replay {key} initial={initial} retry={retry} charged={charged} cap={cap}");
    }
    assert_eq!(cold.read_run_full("retry-history").unwrap(), original);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
}

#[test]
fn m12_feasible_active_backup_and_writer_rebuild_stay_under_both_limits() {
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    let (_dir, store) = paced_store();
    let id = "feasible-active";
    feasible_first_backup(&store, id);
    let root = store.journal_root().to_owned();
    let history = store.read_run_full(id).unwrap();
    let events = fs::read(root.join("events.jsonl")).unwrap();
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    let head = fs::read(root.join("events.head.json")).unwrap();
    assert!(!root.join(super::swap::BACKUPS_DIR).exists());
    let observed = Arc::new(AtomicBool::new(false));
    let witness = observed.clone();
    let dir = root.clone();
    let (line, _, _) = attempt_at_budget_with_hook(
        &store,
        parse_iso("2026-01-10T00:00:00Z").unwrap(),
        u64::MAX,
        "feasible_active_full_cost",
        1,
        Some(Arc::new(move |step| {
            if step == "backup-written" {
                let children: Vec<_> = fs::read_dir(dir.join(super::swap::BACKUPS_DIR))
                    .unwrap()
                    .collect::<Result<_, _>>()
                    .unwrap();
                assert_eq!(children.len(), 1);
                let backup = children[0].path();
                assert_eq!(fs::read(backup.join("events.jsonl")).unwrap(), events);
                assert_eq!(fs::read(dir.join("events.jsonl")).unwrap(), events);
                assert_eq!(fs::read(backup.join("events.head.json")).unwrap(), head);
                assert_eq!(fs::read(backup.join("anchor.head.json")).unwrap(), head);
                assert!(backup.join(super::swap::BACKUP_MANIFEST).is_file());
                witness.store(true, Ordering::SeqCst);
            }
            false
        })),
    );
    assert!(observed.load(Ordering::SeqCst));
    assert_eq!(line["outcome"], "committed","{}",line["reason"]);
    let backup=&line["cost"]["io"]["byPhase"]["backup"];
    assert_eq!(backup["readBytes"].as_u64(),Some(line["beforeBytes"].as_u64().unwrap()),
        "one complete independent physical read of the stored backup");
    assert_eq!(store.read_run_full(id).unwrap(), history);
    assert!(line["cost"]["io"]["byPhase"]
        .as_object()
        .unwrap()
        .iter()
        .any(|(phase, n)| phase.starts_with("writer") && n["readBytes"].as_u64().unwrap() > 0));
    for key in ["readBytes", "writtenBytes"] {
        assert!(
            line["cost"]["io"]["cumulative"][key].as_u64().unwrap()
                <= line["cost"]["confirmedLimits"][key].as_u64().unwrap()
        );
    }
    println!("m12_feasible_active_receipt {}", line["cost"]);
    drop(store);
    let reopened = RuntimeStore::open(JournalConfig {
        root_dir: root.clone(),
        owner_id: "fixture".into(),
        external_key: None,
        created_at: "2026-01-01T00:00:00Z".into(),
    })
    .unwrap();
    assert_eq!(reopened.read_run_full(id).unwrap(), history);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
}

#[test]
fn m12_first_backup_recovers_history_after_events_renamed() {
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    let id = "first-backup-rename";
    feasible_first_backup(&store, id);
    let expected = store.read_run_full(id).unwrap();
    let audit = fs::read(root.join("events.audit.jsonl")).unwrap();
    assert!(!root.join(super::swap::BACKUPS_DIR).exists());
    let (line, _, _) = attempt_at_budget_with_hook(
        &store,
        parse_iso("2026-01-10T00:00:00Z").unwrap(),
        u64::MAX,
        "first_backup_rename",
        1,
        Some(std::sync::Arc::new(|step| step == "events-renamed")),
    );
    assert!(
        line["reason"].as_str().unwrap().contains("events-renamed"),
        "{line}"
    );
    drop(store);
    let reopened = RuntimeStore::open(JournalConfig {
        root_dir: root.clone(),
        owner_id: "fixture".into(),
        external_key: None,
        created_at: "2026-01-01T00:00:00Z".into(),
    })
    .unwrap();
    assert_eq!(reopened.read_run_full(id).unwrap(), expected);
    assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(), audit);
    assert!(!root.join(super::swap::TRANSACTION).exists());
}


#[test]
fn m12_new_backup_recovers_its_control_temporary_and_empty_directory_across_two_reopens() {
    use std::sync::Arc;
    let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
    for seam in ["backup-birth-durable","backup-directory-created","backup-control-part-written"] {
        let (_dir,store)=paced_store();
        let root=store.journal_root().to_owned();
        feasible_first_backup(&store,"protected");
        let original=store.read_run_full("protected").unwrap();
        let audit=fs::read(root.join("events.audit.jsonl")).unwrap();
        let (stopped,_,_)=attempt_at_budget_with_hook(&store,now,u64::MAX,"fresh_backup_interrupt",1,
            Some(Arc::new(move|p|p==seam)));
        assert!(stopped["reason"].as_str().unwrap().contains(seam),"{stopped}");
        drop(store);
        for tick in 1..=2 {
            let cold=RuntimeStore::open(JournalConfig{root_dir:root.clone(),owner_id:"fixture".into(),external_key:None,
                created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
            let (result,_,_)=attempt_at_budget(&cold,now+tick,u64::MAX,"cold_recover_new_backup",1);
            assert_eq!(result["reason"],"read_budget_infeasible","{result}");
            assert!(!root.join(super::swap::BACKUPS_DIR).exists());
            assert_eq!(cold.read_run_full("protected").unwrap(),original);
            assert_eq!(fs::read(root.join("events.audit.jsonl")).unwrap(),audit);
        }
    }
}

#[test]
/// Ș1 (28 Nov 2026, variant A): above the pressure size only the last two
/// days stay whole in the live journal. A finished run three days old moves
/// to the archive, a run one day old stays, and both read back unchanged.
/// Below the pressure size the 7-day rule holds and neither moves.
fn s1_above_pressure_only_the_last_two_days_stay_live() {
    assert_eq!(CompactionOptions::default().effective_retain_ms(256 * 1024 * 1024), 7 * super::DAY_MS);
    assert_eq!(CompactionOptions::default().effective_retain_ms(256 * 1024 * 1024 + 1), 2 * super::DAY_MS);
    for pressure in [u64::MAX, 1] {
        let (_dir,store)=paced_store();
        seed(&store,"three-days","2026-01-07T00:00:00Z");
        seed(&store,"one-day","2026-01-09T00:00:00Z");
        let old=store.read_run_full("three-days").unwrap();
        let young=store.read_run_full("one-day").unwrap();
        let lines=|run:&str|fs::read_to_string(store.journal_root().join("events.jsonl")).unwrap()
            .lines().filter(|l|l.contains(&format!("\"{run}\""))).map(str::len).sum::<usize>();
        let (old_lines,young_lines)=(lines("three-days"),lines("one-day"));
        assert!(old_lines>1000 && young_lines>1000);
        let now=parse_iso("2026-01-10T00:00:00Z").unwrap();
        let result=store.compact_journal(CompactionOptions {
            force: true, now_ms: Some(now), min_archivable_bytes: 1, margin_bytes: 0, pressure_bytes: pressure,
            free_bytes: Some(std::sync::Arc::new(|_| Some(1u64 << 40))), ..Default::default()
        }).unwrap();
        println!("s1_pressure={pressure} old_bytes={old_lines}->{} young_bytes={young_lines}->{} result={result:?}",lines("three-days"),lines("one-day"));
        assert_eq!(lines("one-day"),young_lines);
        if pressure == 1 {
            assert_eq!(result.outcome,"committed","{result:?}");
            assert!(result.archived_events>0,"{result:?}");
            assert!(lines("three-days")<old_lines,"{result:?}");
        } else {
            assert_ne!(result.outcome,"committed","{result:?}");
            assert_eq!(lines("three-days"),old_lines);
        }
        let root=store.journal_root().to_owned();
        drop(store);
        let reopened=RuntimeStore::open(JournalConfig{root_dir:root,owner_id:"fixture".into(),external_key:None,
            created_at:"2026-01-01T00:00:00Z".into()}).unwrap();
        assert_eq!(reopened.read_run_full("three-days").unwrap(),old);
        assert_eq!(reopened.read_run_full("one-day").unwrap(),young);
    }
}

#[test]
fn ledger_expiry_reports_one_measured_result_even_when_snapshot_write_fails() {
    for blocked in [false, true] {
        let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
        let config = JournalConfig {
            root_dir: dir.path().join("journal"), owner_id: "fixture".into(), external_key: None,
            created_at: "2026-01-01T00:00:00Z".into(),
        };
        if blocked {
            fs::create_dir_all(config.root_dir.join("events.state-snapshot.json")).unwrap();
        }
        let store = RuntimeStore::open(config.clone()).unwrap();
        let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
        archive_seeds(&store, &["old"], now);
        let entries = Mutex::new(Vec::new());
        let options = CompactionOptions {
            threshold_bytes: 1, min_archivable_bytes: 1, margin_bytes: 0, now_ms: Some(now),
            free_bytes: Some(std::sync::Arc::new(|_| Some(u64::MAX))), ..Default::default()
        };
        schedule::run_attempt(&store, &schedule::Schedule { threshold_bytes: 1, ..schedule::SCHEDULE },
            options, true, 1, false, &|warn, _, line| entries.lock().unwrap().push((warn, line)));
        let entries = entries.into_inner().unwrap();
        assert_eq!(entries.len(), 1, "one cost receipt per scheduled attempt");
        let (warning, line) = &entries[0];
        assert_eq!(line["outcome"], "committed");
        assert_eq!(line["reason"], "archive_details_expired");
        assert!(line["totalAfterBytes"].is_u64() && line["cost"]["io"]["total"].is_object());
        assert_eq!(*warning, blocked);
        assert_eq!(line["snapshotRefreshed"], !blocked);
        if blocked {
            assert_eq!(store.runtime_truth().unwrap()["snapshotCache"]["state"], "write_failed");
        }
        let expected = store.read_run_full("old").unwrap();
        assert_eq!(expected[3]["payload"]["chunk"], "");
        drop(store);
        assert_eq!(RuntimeStore::open(config).unwrap().read_run_full("old").unwrap(), expected);
    }
}

/// 1.1.85.2 lab (archive probe, Defect 4): a live check that found a saving too
/// small to rewrite for (`insufficient_savings`) is as settled as one that found
/// none; the in-memory pacing already treats it so. The completed archive
/// review must then be signed, or after every restart the whole archive plan
/// was walked again from its first tick, pass after pass, without end.
#[test]
fn insufficient_live_savings_still_sign_the_completed_archive_review() {
    let (_dir, store) = paced_store();
    let root = store.journal_root().to_owned();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    archive_seeds(&store, &["old"], now);
    seed(&store, "small", "2026-01-01T00:00:00Z");
    for n in 0..8 { seed(&store, &format!("recent-{n}"), "2026-01-09T23:00:00Z"); }
    let run = |store: &RuntimeStore, at: i64| {
        let line = Mutex::new(Value::Null);
        let options = CompactionOptions {
            // The single-pass route (large archives on the reference system) is the one that signs reviews.
            threshold_bytes: 1, min_archivable_bytes: 64 * 1024 * 1024, margin_bytes: 0, now_ms: Some(at), archive_slice_bytes: 1,
            free_bytes: Some(std::sync::Arc::new(|_| Some(u64::MAX))), ..Default::default()
        };
        schedule::run_attempt(store, &schedule::Schedule { threshold_bytes: 1, ..schedule::SCHEDULE },
            options, true, 1, false, &|_, _, l| *line.lock().unwrap() = l);
        line.into_inner().unwrap()
    };
    let first = run(&store, now);
    assert_eq!(first["reason"], "archive_details_expired", "{first}");
    let saved = first["estimatedSavedBytes"].as_u64().unwrap();
    assert!(saved > 0 && saved < first["minimumSavedBytes"].as_u64().unwrap(), "{first}");
    let config = JournalConfig { root_dir: root, owner_id: "fixture".into(), external_key: None,
        created_at: "2026-01-01T00:00:00Z".into() };
    drop(store);
    let cold = RuntimeStore::open(config).unwrap();
    let second = run(&cold, now + 1);
    assert_eq!(second["reason"], "over_budget_nothing_more_allowed", "{second}");
    // A new chat turn is a run the review did not need to judge yet: it stays.
    seed(&cold, "later", "2026-01-09T23:30:00Z");
    let third = run(&cold, now + 2);
    assert_eq!(third["reason"], "over_budget_nothing_more_allowed", "{third}");
    // One already past its archive line is looked at again.
    seed(&cold, "imported", "2026-01-01T00:00:00Z");
    let fourth = run(&cold, now + 3);
    assert_ne!(fourth["reason"], "over_budget_nothing_more_allowed", "{fourth}");
    assert!(fourth["outcome"].is_string(), "{fourth}");
}

/// 1.1.85.2 lab (archive probe, Defect 1): the ledger-only pass that expires
/// archived details reads little, so its I/O allowance is small, while the
/// state cache it must refresh is as large as the whole calculated state
/// (~22 MB on the owner's copy). The refresh was refused
/// (`compaction_io_budget_exhausted`), the pass warned, and the stale cache
/// cost the next start a full replay.
#[test]
fn ledger_expiry_refreshes_a_cache_larger_than_its_spent_allowance() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let config = JournalConfig {
        root_dir: dir.path().join("journal"), owner_id: "fixture".into(), external_key: None,
        created_at: "2026-01-01T00:00:00Z".into(),
    };
    let store = RuntimeStore::open(config.clone()).unwrap();
    let now = parse_iso("2026-01-10T00:00:00Z").unwrap();
    archive_seeds(&store, &["old"], now);
    let expected = store.read_run_full("old").unwrap();
    store.drain_for_shutdown().unwrap();
    drop(store);
    let store = RuntimeStore::open_for_desktop(config.clone()).unwrap();
    store.start_background_verification().unwrap();
    let start = std::time::Instant::now();
    while store.last_committed_head().is_err() {
        assert!(start.elapsed().as_secs() < 10, "fixture verification did not finish");
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    // A current-format cache as large as the owner's, relative to this pass.
    let path = config.root_dir.join("events.state-snapshot.json");
    let large = json!({"payload":{"schema":"codevalanche-runtime-state@3","pad":"0".repeat(24 << 20)}});
    fs::write(&path, large.to_string()).unwrap();
    let entries = Mutex::new(Vec::new());
    let options = CompactionOptions {
        threshold_bytes: 1, min_archivable_bytes: 1, margin_bytes: 0, now_ms: Some(now),
        free_bytes: Some(std::sync::Arc::new(|_| Some(u64::MAX))), ..Default::default()
    };
    schedule::run_attempt(&store, &schedule::Schedule { threshold_bytes: 1, ..schedule::SCHEDULE },
        options, true, 1, false, &|warn, message, line| entries.lock().unwrap().push((warn, message.to_owned(), line)));
    let entries = entries.into_inner().unwrap();
    assert_eq!(entries.len(), 1);
    let (warning, message, line) = &entries[0];
    assert_eq!(line["reason"], "archive_details_expired", "{line}");
    assert!(!*warning, "{message}");
    assert_eq!(line["snapshotRefreshed"], true);
    assert_eq!(line["snapshotRefreshedOutsideAllowance"], true, "{line}");
    let written: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert!(written["payload"]["pad"].is_null() && written["payload"]["eventCount"].is_u64());
    drop(store);
    let reopened = RuntimeStore::open_for_desktop(config).unwrap();
    assert_eq!(reopened.opening_cost()["path"], "snapshot");
    let mut expected = expected;
    expected[3]["payload"]["chunk"] = json!("");
    reopened.start_background_verification().unwrap();
    let start = std::time::Instant::now();
    while reopened.last_committed_head().is_err() {
        assert!(start.elapsed().as_secs() < 10);
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert_eq!(reopened.read_run_full("old").unwrap(), expected);
}
