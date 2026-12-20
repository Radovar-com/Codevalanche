//! Explain why an oversized journal keeps its current generation.
#[path = "support/journal_compaction.rs"]
mod support;
use codevalanche_agent_runtime::journal_compaction::schedule::{run_attempt, Attempt, SCHEDULE};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::sync::Mutex;
use support::*;

fn disk_bytes(path: &std::path::Path) -> u64 {
    if path.is_file() { return path.metadata().unwrap().len(); }
    std::fs::read_dir(path).unwrap().map(|e| disk_bytes(&e.unwrap().path())).sum()
}

fn exercise_scheduled_budget(retained_mib: usize, budget: u64) {
    use codevalanche_agent_runtime::{kernel, steps::fold_run_steps, workspace::{undo, undo_record}};
    use codevalanche_projects::{ProjectsContext, registry};
    use serde_json::json;
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let old = "2026-10-01T10:00:00Z";
    let recent = "2026-10-12T09:00:00Z";
    let sandbox = tempfile::tempdir_in(laid.root.parent().unwrap()).unwrap();
    let projects = ProjectsContext {
        storage_root: sandbox.path().join("projects"), profile_dir: sandbox.path().join("profile"),
        home_dir: sandbox.path().join("home"), tenant_id: "local-dev".into(), owner_id: "local-user".into(),
        now: recent.into(), authorization: None,
    };
    std::fs::create_dir_all(&projects.home_dir).unwrap();
    let manifest = registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"Journal Undo test"})).unwrap()["workspace"].clone();
    let workspace = manifest["id"].as_str().unwrap();
    let changed_file = projects.root(&manifest).unwrap().join("main.rs");
    std::fs::write(&changed_file, "after").unwrap();
    let preimage = json!({"files":[{"path":"main.rs","previousContent":"before","contentSha256":format!("{:x}",Sha256::digest(b"after"))}],"unrecoverablePaths":[]});
    let chunk = "compile target: finished module\n".repeat(8192); // 256 KiB
    assert_eq!(chunk.len(), 256 * 1024);
    for (id, ts, mib) in [("budget_old", old, 12), ("budget_recent", recent, retained_mib)] {
        let mut tool = json!({"capabilityId":"external_agent.run","providerId":"claude-cli","toolCallId":"build"});
        store.append(id, "run.started", &json!({"actor":{"id":"local-user","kind":"local_user"},"workspace":{"id":workspace,"rootRef":"local:C:/repo"},"permissionSnapshot":[]}), ts).unwrap();
        store.append(id, "tool.requested", &json!({"capabilityId":"external_agent.run","providerId":"claude-cli","toolCallId":"build","input":{"prompt":"Build"},"cancelPolicy":"reversible"}), ts).unwrap();
        store.append(id, "tool.started", &tool, ts).unwrap();
        tool["chunk"] = json!(chunk);
        for _ in 0..mib * 4 {
            store.append(id, "tool.stderr", &tool, ts).unwrap();
        }
        store.append(id, "tool.resolved", &json!({"capabilityId":"external_agent.run","providerId":"claude-cli","toolCallId":"build","output":{"assistantMessage":"Build complete","undoPreimage":preimage}}), ts).unwrap();
        store.append(id, "run.finished", &json!({"summary":"Build complete"}), ts).unwrap();
    }
    let settled = kernel::replay(&store.read_run("budget_old").unwrap()).unwrap();
    undo_record::record_native_turn(&projects, workspace, &settled, old).unwrap();
    let full = |events: &[Value]| {
        let mut hash = Sha256::new();
        for event in events { hash.update(codevalanche_agent_durable_writer::persisted_json_line(event)); }
        hash.finalize()
    };
    let history = full(&store.read_run_full("budget_old").unwrap());
    let steps = fold_run_steps(&store.read_run_full("run_old").unwrap()).unwrap();
    let unfinished = store.read_run("run_old_unfinished").unwrap();
    store.drain_for_shutdown().unwrap();
    drop(store);
    let before = disk_bytes(&laid.root);
    let store = open(&laid.root);
    let options = codevalanche_agent_runtime::journal_compaction::CompactionOptions {
        threshold_bytes: budget, now_ms: case["nowMs"].as_i64(), ..Default::default()
    };
    let logs = Mutex::new(Vec::new());
    run_attempt(&store, &codevalanche_agent_runtime::journal_compaction::schedule::Schedule {threshold_bytes:budget, ..SCHEDULE},
        options, false, 1, false, &|_, _, line| logs.lock().unwrap().push(line));
    let logs = logs.into_inner().unwrap();
    assert_eq!(logs.len(), 1);
    let log = &logs[0];
    assert_eq!(log["outcome"], "committed", "{log}");
    assert!(log["afterBytes"].as_u64().unwrap() < budget);
    store.drain_for_shutdown().unwrap();
    drop(store);
    let after = disk_bytes(&laid.root);
    assert!(after < before);
    println!("budget={budget} live_before={} live_after={} archive={} directory_before={before} directory_after={after}",
        log["beforeBytes"], log["afterBytes"], log["archiveBytes"]);
    let reopened = open(&laid.root);
    assert_eq!(full(&reopened.read_run_full("budget_old").unwrap()), history);
    assert_eq!(fold_run_steps(&reopened.read_run_full("run_old").unwrap()).unwrap(), steps);
    assert_eq!(reopened.read_run("run_old_unfinished").unwrap(), unfinished);
    let state = kernel::replay(&reopened.read_run("budget_old").unwrap()).unwrap();
    assert_eq!(undo_record::native_turn_undo(&state).unwrap().1, &preimage);
    assert_eq!(state["toolCalls"][0]["output"]["assistantMessage"], "Build complete");
    let undone = undo::handle(&projects, &manifest, &json!({})).unwrap();
    assert_eq!(undone.status, 200, "{}", undone.body);
    assert_eq!(std::fs::read_to_string(changed_file).unwrap(), "before");
    let finished = reopened.append("run_old_unfinished", "run.finished", &json!({"summary":"continued after restart"}), recent).unwrap();
    assert_eq!(finished["seq"], unfinished.last().unwrap()["seq"].as_u64().unwrap() + 1);
}

#[test]
fn automatic_archive_preserves_history_resume_records_and_undo_after_reopen() {
    exercise_scheduled_budget(1, 4 * 1024 * 1024);
}

#[test]
fn committed_journal_growth_requests_rotation_before_the_periodic_check() {
    use codevalanche_agent_runtime::journal_compaction::schedule::{self, Schedule};
    use serde_json::json;
    use std::sync::{mpsc, Arc};
    use std::time::{Duration, Instant};

    let fixture_dir = std::path::PathBuf::from(std::env::var_os("FN3_TEST_ROOT").expect("owned fixture root"));
    let scratch = tempfile::tempdir_in(fixture_dir).unwrap();
    let root = scratch.path().canonicalize().unwrap().join("journal");
    let store = open(&root);
    let old = (chrono::Utc::now() - chrono::Duration::days(3)).to_rfc3339();
    let recent = chrono::Utc::now().to_rfc3339();
    let running = "run_pressure_running";
    let archived = "run_pressure_archived";
    let start = json!({"actor":{"id":"local-user","kind":"local_user"},"workspace":{"id":"local-dev","rootRef":"local:C:/repo"},"permissionSnapshot":[]});
    let tool = json!({"capabilityId":"external_agent.run","providerId":"claude-cli","toolCallId":"build"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"Build the temporary project"});
    request["cancelPolicy"] = json!("reversible");
    let mut output = tool.clone();
    output["chunk"] = json!("compile target: finished module\n".repeat(8192));
    let mut resolved = tool.clone();
    resolved["output"] = json!({"assistantMessage":"Build complete"});
    let start_run = |id, at| {
        store.append(id, "run.started", &start, at).unwrap();
        store.append(id, "tool.requested", &request, at).unwrap();
        store.append(id, "tool.started", &tool, at).unwrap();
    };
    start_run(archived, &old);
    for _ in 0..48 {
        store.append(archived, "tool.stderr", &output, &old).unwrap();
    }
    store.append(archived, "tool.resolved", &resolved, &old).unwrap();
    store.append(archived, "run.finished", &json!({"summary":"Build complete"}), &old).unwrap();
    let history = store.read_run_full(archived).unwrap();

    let test_threshold = disk_bytes(&root);
    let schedule = Schedule {
        threshold_bytes: test_threshold,
        pressure_bytes: test_threshold + 9 * 1024 * 1024,
        first_delay: Duration::ZERO,
        retry_delay: Duration::ZERO,
        recheck_delay: Duration::from_secs(600),
        ..SCHEDULE
    };
    let (logged, attempts) = mpsc::channel();
    let timer = schedule::spawn(Arc::downgrade(&store), schedule, Arc::new(|| false), Arc::new(move |_, _, line| {
        let _ = logged.send(line);
    })).unwrap();
    let first = attempts.recv_timeout(Duration::from_secs(20)).expect("initial scheduled journal check");
    assert!(first["beforeBytes"].as_u64().is_some_and(|bytes| bytes < schedule.pressure_bytes), "{first}");
    assert_ne!(first["outcome"], "committed", "the old run is within ordinary retention");

    // A real active run's signed events cross the threshold during the ten-minute sleep.
    start_run(running, &recent);
    for _ in 0..40 {
        store.append(running, "tool.stderr", &output, &recent).unwrap();
    }
    let active = store.read_run(running).unwrap();

    let deadline = Instant::now() + Duration::from_secs(20);
    let mut interrupted = 0;
    let rotated = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let attempt = attempts.recv_timeout(remaining).unwrap_or_else(|error| panic!(
            "commits across pressure must wake maintenance before the next timer check: {error:?} after {interrupted} interrupted passes"
        ));
        if attempt["outcome"] != "aborted" {
            break attempt;
        }
        // A wake can meet the final active append. A stale snapshot must abort and retry.
        assert!(matches!(attempt["reason"].as_str(), Some("journal_changed" | "compaction_cost_source_changed")), "{attempt}");
        interrupted += 1;
        assert!(interrupted < schedule.max_attempts);
    };
    assert_eq!(rotated["outcome"], "committed", "{rotated}");
    assert!(rotated["afterBytes"].as_u64().unwrap() < rotated["beforeBytes"].as_u64().unwrap());
    assert!(rotated["totalAfterBytes"].as_u64().unwrap() < rotated["totalBeforeBytes"].as_u64().unwrap());
    println!("pressure={} live_before={} live_after={} disk_before={} disk_after={} retries={interrupted}",
        schedule.pressure_bytes, rotated["beforeBytes"], rotated["afterBytes"],
        rotated["totalBeforeBytes"], rotated["totalAfterBytes"]);
    store.drain_for_shutdown().unwrap();
    drop(store);
    timer.join().unwrap();
    let reopened = open(&root);
    assert_eq!(reopened.read_run_full(archived).unwrap(), history);
    assert_eq!(reopened.read_run(running).unwrap(), active);
    reopened.append(running, "tool.resolved", &resolved, &recent).unwrap();
    reopened.append(running, "run.finished", &json!({"summary":"Finished after reopen"}), &recent).unwrap();
}

#[test]
fn measure_production_archive_budget() {
    exercise_scheduled_budget(192, SCHEDULE.threshold_bytes);
}

#[test]
fn eligible_output_below_the_savings_budget_is_not_reported_as_no_archive_candidates() {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let before = read(&laid.root, "events.jsonl");
    let mut options = options(case);
    options.force = false;
    options.threshold_bytes = 1;

    let result = store.compact_journal(options).unwrap();
    assert_eq!((result.outcome, result.reason.as_str()), ("skipped", "insufficient_savings"));
    let details = result.to_json();
    assert_eq!(details["estimatedSavedBytes"], 7455);
    assert_eq!(details["minimumSavedBytes"], before.len());
    assert_eq!(details["eligibleRuns"], 2);
    assert_eq!(read(&laid.root, "events.jsonl"), before);
    assert!(!laid.root.join("backups").exists());
    assert!(!laid.root.join("archive").exists());
    let state: Value = serde_json::from_str(&read(&laid.root, "events.compaction-state.json")).unwrap();
    assert_eq!(state["reason"], "insufficient_savings");
    assert_eq!(state["estimatedSavedBytes"], 7455);
    assert_eq!(state["minimumSavedBytes"], before.len());
}

#[test]
fn scheduled_attempt_reports_the_savings_budget_in_its_single_log_record() {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let mut options = options(case);
    options.force = false;
    options.threshold_bytes = 1;
    let schedule = codevalanche_agent_runtime::journal_compaction::schedule::Schedule { threshold_bytes: 1, ..SCHEDULE };
    let lines = Mutex::new(Vec::new());
    let log = |_: bool, _: &str, line: Value| lines.lock().unwrap().push(line);
    assert_eq!(run_attempt(&store, &schedule, options, false, 1, false, &log), Attempt::Done);
    let lines = lines.into_inner().unwrap();
    assert_eq!(lines.len(), 1);
    assert_eq!(lines[0]["reason"], "insufficient_savings");
    assert_eq!(lines[0]["estimatedSavedBytes"], 7455);
    assert_eq!(lines[0]["minimumSavedBytes"], lines[0]["beforeBytes"]);
}

#[test]
fn a_committed_pass_preserves_the_generation_audit_and_recoverable_history() {
    let case = case("first-pass");
    let laid = lay(case);
    let store = open(&laid.root);
    let audit_before = read(&laid.root, "events.audit.jsonl");
    let head_before: Value = serde_json::from_str(&read(&laid.root, "events.head.json")).unwrap();
    let result = store.compact_journal(options(case)).unwrap();
    assert_eq!(result.outcome, "committed");
    assert_eq!((result.before_bytes, result.after_bytes), (62_511, Some(55_056)));
    assert_eq!(read(&laid.root, "events.audit.jsonl"), audit_before);
    let head_after: Value = serde_json::from_str(&read(&laid.root, "events.head.json")).unwrap();
    assert_eq!(head_after["eventCount"], head_before["eventCount"]);
    assert_eq!(head_after["lastMac"], head_before["lastMac"]);
    for (run, expected) in case["reader"]["runs"].as_object().unwrap() {
        let events = store.read_run_full(run).unwrap();
        assert_eq!(events.len() as u64, expected["events"].as_u64().unwrap());
        let raw = codevalanche_agent_durable_writer::persisted_json_line(&serde_json::json!(events));
        assert_eq!(format!("{:x}", Sha256::digest(raw.as_bytes())), expected["rebuiltSha"].as_str().unwrap(), "{run}");
    }
    println!("fixture before={} after={} archive={} events={} duration_ms={}", result.before_bytes, result.after_bytes.unwrap(), result.archive_bytes.unwrap(), head_after["eventCount"], result.duration_ms);
}
