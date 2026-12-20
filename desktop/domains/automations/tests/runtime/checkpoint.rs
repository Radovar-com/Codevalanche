use super::*;

#[test]
fn expired_unknown_stays_blocked_until_the_actual_result_arrives() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    let first = a39_start(&d, &c, &agent, SLOT);
    drop(d);
    let d = reopen(&p, &w, &agent);
    let now = SLOT + 70_000;
    assert!(d.poll(&c, now).is_err());
    assert_eq!(a39_item(&d, &c, &w, now)["recoveryUnconfirmed"], true);
    terminal(&agent, &first, CompletionOutcomeV1::Success);
    d.tick(&c, now + 1).unwrap();
    let item = a39_item(&d, &c, &w, now + 1);
    assert!(item.get("recoveryUnconfirmed").is_none());
    assert_eq!(item["lastRun"]["outcome"], "success");
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
}

#[test]
fn manual_retry_before_the_first_tick_also_checks_the_receipts() {
    let (p, d, agent, _, c, w) = fixture();
    let path = scheduled(&d, &c, &w);
    let first = a39_start(&d, &c, &agent, SLOT);
    terminal(&agent, &first, CompletionOutcomeV1::Failed);
    d.poll(&c, SLOT + 1).unwrap();
    drop(d);
    let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
    let name = "native-success-evidence.json";
    let mut rows: Vec<Value> = g.read(name).unwrap();
    let mut conflict = rows[0].clone();
    conflict["outcome"] = json!("success");
    rows.push(conflict);
    g.write(name, &rows).unwrap();
    drop(g);
    let d = reopen(&p, &w, &agent);
    let response = d.handle(req(
        &c,
        "POST",
        &format!("{path}/retry"),
        json!({"workspaceRoot":w.root,"runId":first.lease.run_id,"useLatestDefinition":true}),
        SLOT + 2,
    ));
    assert_eq!(response.status, 409);
    assert_eq!(response.body["error"], "outcome_not_retryable");
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
}

#[test]
fn conflicting_predecessors_cannot_authorize_an_already_queued_retry() {
    let (p, d, agent, _, c, w) = fixture();
    let path = scheduled(&d, &c, &w);
    let first = a39_start(&d, &c, &agent, SLOT);
    terminal(&agent, &first, CompletionOutcomeV1::Failed);
    d.poll(&c, SLOT + 1).unwrap();
    drop(d);
    {
        let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
        let name = "native-success-evidence.json";
        let mut rows: Vec<Value> = g.read(name).unwrap();
        let mut conflict = rows[0].clone();
        conflict["error"] = json!("provider_timeout");
        rows.push(conflict);
        g.write(name, &rows).unwrap();
    }
    let d = reopen(&p, &w, &agent);
    d.tick(&c, SLOT + 5_000).unwrap();
    println!(
        "queued_conflict_total_starts={}",
        agent.starts.lock().unwrap().len()
    );
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    let item = a39_item(&d, &c, &w, SLOT + 5_000);
    assert!(item["pendingRetry"].is_null());
    assert_eq!(item["lastRun"]["recoveryUnconfirmed"], true);
    let response = d.handle(req(
        &c,
        "POST",
        &format!("{path}/retry"),
        json!({"workspaceRoot":w.root,"runId":first.lease.run_id}),
        SLOT + 5_001,
    ));
    assert_eq!(response.status, 409);
    assert_eq!(response.body["error"], "outcome_not_retryable");
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
}

// Stop after the actual durable effect receipt, before history or custody
// can be updated. No executor memory is retained across the reopen.
#[cfg(windows)]
fn interrupted_second_attempt() -> (PathBuf, AdmittedContext, Workspace, Vec<ExecutionRequest>) {
    use std::os::windows::fs::OpenOptionsExt;

    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    let first = a39_start(&d, &c, &agent, SLOT);
    terminal(&agent, &first, CompletionOutcomeV1::Failed);
    d.poll(&c, SLOT + 1).unwrap();
    d.tick(&c, SLOT + 2_000).unwrap();
    let starts = agent.starts.lock().unwrap().clone();
    assert_eq!(starts.len(), 2);
    terminal(&agent, &starts[1], CompletionOutcomeV1::Failed);
    let history = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(3) // allow reads and writes but deny atomic replacement
        .open(w.metadata_root.join("automations/runs.json"))
        .unwrap();
    assert_eq!(
        d.poll(&c, FINISHED).unwrap_err().code,
        "automation_storage_unavailable"
    );
    drop(history);
    let g = WorkspaceStore::open(&w).unwrap().lock().unwrap();
    let receipts: Vec<Value> = g.read("native-success-evidence.json").unwrap();
    assert_eq!(receipts[1]["finishedAt"], iso(FINISHED).unwrap());
    assert_eq!(g.runs().unwrap()[0]["outcome"], "running");
    (p, c, w, starts)
}

#[cfg(windows)]
const FINISHED: i64 = SLOT + 2_001;

#[cfg(windows)]
#[test]
fn overdue_third_attempt_resumes_once_at_the_original_deadline() {
    let (p, c, w, starts) = interrupted_second_attempt();
    let agent = Arc::new(Agent::default());
    let now = FINISHED + 90_000;
    let d = reopen(&p, &w, &agent);
    d.poll(&c, now).unwrap();
    let pending = a39_item(&d, &c, &w, now)["pendingRetry"].clone();
    drop(d);
    let d = reopen(&p, &w, &agent);
    d.tick(&c, now + 1).unwrap();
    let resumed = agent.starts.lock().unwrap().clone();
    println!(
        "attempt=3 due_after_finish_ms={} starts_on_wake={}",
        millis(pending["at"].as_str().unwrap()).unwrap() - FINISHED,
        resumed.len()
    );
    assert_eq!(pending["at"], iso(FINISHED + 1_000).unwrap());
    assert_eq!(pending["attempt"], 3);
    assert_eq!(resumed.len(), 1);
    assert_eq!(resumed[0].run["attempt"], 3);
    assert_eq!(resumed[0].run["rootRunId"], starts[0].lease.run_id);
    assert_eq!(resumed[0].definition, starts[1].definition);
    terminal(&agent, &resumed[0], CompletionOutcomeV1::Success);
    d.poll(&c, now + 2).unwrap();
    drop(d);
    let d = reopen(&p, &w, &agent);
    d.tick(&c, now + 5_000).unwrap();
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    assert_eq!(
        a39_item(&d, &c, &w, now + 5_000)["lastRun"]["outcome"],
        "success"
    );
}

#[cfg(windows)]
#[test]
fn offline_time_does_not_extend_retry_lifetime() {
    let (p, c, w, _) = interrupted_second_attempt();
    let agent = Arc::new(Agent::default());
    let now = FINISHED + delivery::RETRY_SOURCE_TTL_MS + 1;
    let d = reopen(&p, &w, &agent);
    d.poll(&c, now).unwrap();
    let item = a39_item(&d, &c, &w, now);
    println!("expired_retry_pending={}", !item["pendingRetry"].is_null());
    assert!(item["pendingRetry"].is_null());
    assert_eq!(item["lastRun"]["outcome"], "failed");
    assert!(d.custody_snapshot().unwrap().active.is_none());
}

#[test]
fn conflicting_receipts_prevent_replay_and_are_visible_until_resolved() {
    let (p, d, agent, _, c, w) = fixture();
    scheduled(&d, &c, &w);
    let first = a39_start(&d, &c, &agent, SLOT);
    drop(d);
    let mut failed = first.run.clone();
    failed["effectProofId"] = json!("proof-failure");
    failed["outcome"] = json!("failed");
    failed["finishedAt"] = json!(iso(SLOT + 1).unwrap());
    let mut interrupted = failed.clone();
    interrupted["effectProofId"] = json!("proof-interrupted");
    interrupted["error"] = json!("provider_timeout");
    let store = WorkspaceStore::open(&w).unwrap();
    let name = "native-success-evidence.json";
    store
        .lock()
        .unwrap()
        .write(name, &[failed, interrupted.clone()])
        .unwrap();
    let d = reopen(&p, &w, &agent);
    let refused = d.poll(&c, SLOT + 2).is_err();
    let item = a39_item(&d, &c, &w, SLOT + 2);
    drop(d);
    let d = reopen(&p, &w, &agent);
    let _ = d.tick(&c, SLOT + 5_000);
    println!(
        "conflict_visible={} total_starts={}",
        item["recoveryUnconfirmed"],
        agent.starts.lock().unwrap().len()
    );
    assert!(refused);
    assert_eq!(item["recoveryUnconfirmed"], true);
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
    assert_eq!(d.custody_snapshot().unwrap().active.unwrap(), first.lease);
    store.lock().unwrap().write(name, &[interrupted]).unwrap();
    d.tick(&c, SLOT + 6_000).unwrap();
    let item = a39_item(&d, &c, &w, SLOT + 6_000);
    assert!(item.get("recoveryUnconfirmed").is_none());
    assert_eq!(item["lastRun"]["outcome"], "failed");
    assert!(item["pendingRetry"].is_null());
    assert_eq!(agent.starts.lock().unwrap().len(), 1);
}
