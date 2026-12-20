// The one startup reconciliation of the process
// (`startupInterruptedRunReconciliation.ts`) and the dead worker-lease sweep of
// ended runs (`deadRunWorkerLeaseSweep.ts`), natively.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::runtime::{
    operations,
    startup_reconciliation::{self as startup, Options, Scheduled},
};

fn ms(ts: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(ts).unwrap().timestamp_millis()
}
/// A run whose external agent started at `at` and whose worker is gone (no lease).
fn started_run(rt: &NativeRuntime, ctx: &AgentContext, at: &str) -> String {
    let root = format!("local:{}", ctx.projects.storage_root.display());
    let conversation = format!("conversation_{}", at.replace(|c: char| !c.is_ascii_digit(), ""));
    let mut ctx = ctx.clone();
    ctx.request_id = format!("request_{conversation}");
    let ctx = &ctx;
    let run = rt
        .admit(ctx, &json!({"action":"start_run","serverRunId":format!("run_{conversation}"),"workspace":{"id":"workspace_fixture","rootRef":root,"conversationId":conversation},"goal":"Prompt","acceptedPrompt":"Prompt"}))
        .unwrap()
        .run_id;
    rt.request_tool(ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}}))
        .unwrap();
    start_tool(rt, &run, at);
    run
}
fn start_tool(rt: &NativeRuntime, run: &str, at: &str) {
    let tool = rt.store.read_run(run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
    let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
    operations::append_tool(
        &rt.store,
        run,
        "tool.started",
        &ids,
        at,
        tool["operation"]["ownerId"].as_str().unwrap(),
        tool["operation"]["runtimeInstanceId"].as_str().unwrap(),
    )
    .unwrap();
}
fn tool_status(rt: &NativeRuntime, run: &str) -> Value {
    let events = rt.store.read_run(run).unwrap();
    let failed = events.iter().find(|e| e["kind"] == "tool.failed");
    failed.map_or(json!(null), |e| e["payload"]["error"]["code"].clone())
}
fn at(now: &str) -> Options {
    Options { now_ms: Some(ms(now)), ..Default::default() }
}

#[test]
fn a_recent_run_whose_worker_died_is_reconciled_once_at_startup() {
    let (_t, rt, _ctx, fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    let report = rt.run_startup_reconciliation("interactive", &at("2026-10-28T13:05:00.000Z"));
    assert_eq!(report["startedBy"], "interactive");
    assert_eq!(
        [&report["candidates"], &report["recent"], &report["probed"], &report["selected"], &report["reconciled"], &report["failed"]],
        [&json!(1), &json!(1), &json!(1), &json!(1), &json!(1), &json!(0)]
    );
    assert_eq!(report["skipped"], false);
    assert!(report.get("workerLeases").is_none(), "no sweep was asked for");
    assert_eq!(tool_status(&rt, &fixture), "external_agent_interrupted_by_runtime_restart");
    assert_eq!(rt.startup_reconciliation_report(), Some(report));
}

/// R2-F3 still selects a Stop 49 minutes after the worker disappeared.
/// E3.3 distinguishes proven cancellation from an uncertain external effect.
/// A freely running agent must not be reported as confirmed or restarted.
#[test]
fn an_old_stop_without_a_process_receipt_is_not_confirmed_or_resumed_at_boot() {
    use codevalanche_agent_runtime::runtime::background_resume;
    let (_t, rt, ctx, fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    codevalanche_agent_runtime::runtime::cancel_journal(&rt.store, &fixture, "user", "2026-10-28T13:00:05.000Z").unwrap();
    assert_eq!(rt.state(&ctx, &fixture).unwrap().try_value().unwrap()["status"], "cancel_requested");
    let report = rt.run_startup_reconciliation("interactive", &at("2026-10-28T13:49:05.000Z"));
    assert_eq!((report["recent"].as_u64(), report["selected"].as_u64(), report["reconciled"].as_u64()), (Some(0), Some(1), Some(1)), "{report}");
    let state = rt.state(&ctx, &fixture).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "interrupted", "{state}");
    assert_eq!(state["cancelRequested"], true);
    assert_eq!(state["recovery"]["verification"], "required");
    let receipt = rt.stop_facts(&ctx, &fixture).unwrap();
    assert!(receipt.requested_seq.is_some());
    assert_eq!(receipt.confirmed_seq, None);
    assert!(!background_resume::resume_eligible(&state));
    let before = rt.store.read_run(&fixture).unwrap();
    assert_eq!(before.iter().filter(|e| e["kind"] == "tool.started").count(), 1);
    assert!(!before.iter().any(|e| e["kind"] == "run.cancelled"));
    rt.run_startup_reconciliation("interactive", &at("2026-10-28T14:00:00.000Z"));
    assert_eq!(rt.store.read_run(&fixture).unwrap(), before);
}

/// A request blocked at its native approval could not proceed. Denying the
/// pending request on restart proves the stop and leaves no Continue option.
#[test]
fn r2_f3_a_run_whose_stop_hung_settles_cancelled_at_boot_and_is_never_resumed() {
    use codevalanche_agent_runtime::runtime::{background_resume, recovery};
    let (_t, rt, ctx, fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    let tool = rt.store.read_run(&fixture).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap();
    rt.store.append(&fixture, "approval.requested", &json!({
        "toolCallId":tool["payload"]["toolCallId"],"capabilityId":"external_agent.run","providerId":"external-agent",
        "approvalId":"native_old_request","scope":"terminal.exec","boundary":"run",
        "nativeRequest":{"harnessId":"codex","method":"item/commandExecution/requestApproval","title":"Run command","commandPreview":"read project"}
    }), "2026-10-28T13:00:03.000Z").unwrap();
    codevalanche_agent_runtime::runtime::cancel_journal(&rt.store, &fixture, "user", "2026-10-28T13:00:05.000Z").unwrap();
    assert_eq!(rt.state(&ctx, &fixture).unwrap().try_value().unwrap()["status"], "cancel_requested");
    // 49 minutes on: far outside the recency bound; the stop intent selects it.
    let report = rt.run_startup_reconciliation("interactive", &at("2026-10-28T13:49:05.000Z"));
    assert_eq!((report["recent"].as_u64(), report["selected"].as_u64(), report["reconciled"].as_u64()), (Some(0), Some(1), Some(1)), "{report}");
    let state = rt.state(&ctx, &fixture).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "cancelled", "{state}");
    let events = rt.store.read_run(&fixture).unwrap();
    assert!(recovery::choices(&state, &events).is_empty(), "no Continue for a stopped run");
    assert!(!background_resume::resume_eligible(&state));
    // A second pass (another boot) changes nothing.
    let count = events.len();
    rt.run_startup_reconciliation("interactive", &at("2026-10-28T14:00:00.000Z"));
    assert_eq!(rt.store.read_run(&fixture).unwrap().len(), count);
}

#[test]
fn an_old_run_is_left_to_the_staleness_rule_and_a_live_worker_is_not_asked_about() {
    let (_t, rt, ctx, fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    // Older than the Running surface's 10-minute bound.
    let report = rt.run_startup_reconciliation("ceiling", &at("2026-10-28T13:10:01.001Z"));
    assert_eq!((report["candidates"].as_u64(), report["recent"].as_u64(), report["selected"].as_u64()), (Some(1), Some(0), Some(0)));
    assert_eq!(tool_status(&rt, &fixture), json!(null));
    // Exactly at the bound it is still recent.
    let report = rt.run_startup_reconciliation("ceiling", &at("2026-10-28T13:10:01.000Z"));
    assert_eq!(report["recent"], 1);
    let _ = ctx;
}

#[test]
fn the_budget_keeps_the_newest_and_the_deadline_stops_between_runs() {
    let (_t, rt, ctx, _fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    let older = started_run(&rt, &ctx, "2026-10-28T13:00:02.000Z");
    let newer = started_run(&rt, &ctx, "2026-10-28T13:00:03.000Z");
    let report = rt.run_startup_reconciliation(
        "interactive",
        &Options { run_budget: Some(1), ..at("2026-10-28T13:05:00.000Z") },
    );
    // The fixture's own run has no started tool: requested only, still a candidate.
    assert_eq!((report["candidates"].as_u64(), report["selected"].as_u64()), (Some(3), Some(1)));
    assert_eq!(report["truncatedByBudget"], true);
    assert_eq!(tool_status(&rt, &newer), "external_agent_interrupted_by_runtime_restart");
    assert_eq!(tool_status(&rt, &older), json!(null));

    // A clock that has already spent the deadline: nothing is reconciled.
    let ticks = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let clock = ticks.clone();
    let report = rt.run_startup_reconciliation(
        "interactive",
        &Options {
            now: Some(Arc::new(move || clock.fetch_add(800, std::sync::atomic::Ordering::SeqCst) as f64)),
            sweep_worker_leases: true,
            ..at("2026-10-28T13:05:00.000Z")
        },
    );
    assert_eq!(report["truncatedByDeadline"], true);
    assert_eq!(report["reconciled"], 0);
    assert!(report.get("workerLeases").is_none(), "a spent deadline sweeps nothing");
    assert_eq!(tool_status(&rt, &older), json!(null));
}

#[test]
fn scheduling_is_one_shot_behind_the_interactive_latch() {
    let (_t, rt, _ctx, fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    assert_eq!(rt.schedule_startup_reconciliation(Some(" 0 "), 0, at("2026-10-28T13:05:00.000Z")), Scheduled::DisabledByEnv);
    assert_eq!(rt.mark_studio_interactive(), "marked");
    assert_eq!(rt.mark_studio_interactive(), "already-marked");
    // The latch is set: the job runs before the scheduling call returns.
    assert_eq!(rt.schedule_startup_reconciliation(None, 60_000, at("2026-10-28T13:05:00.000Z")), Scheduled::Scheduled);
    assert_eq!(rt.startup_reconciliation_report().unwrap()["reconciled"], 1);
    assert_eq!(rt.schedule_startup_reconciliation(Some("1"), 60_000, at("2026-10-28T13:05:00.000Z")), Scheduled::AlreadyScheduled);

    // Without the latch the call returns at once and the ceiling starts it.
    let (_t2, rt2, _ctx2, fixture2, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt2, &fixture2, "2026-10-28T13:00:01.000Z");
    assert_eq!(rt2.schedule_startup_reconciliation(None, 50, at("2026-10-28T13:05:00.000Z")), Scheduled::Scheduled);
    let waited = std::time::Instant::now();
    while rt2.startup_reconciliation_report().is_none() {
        assert!(waited.elapsed() < std::time::Duration::from_secs(10), "the ceiling never started the job");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(rt2.startup_reconciliation_report().unwrap()["startedBy"], "ceiling");
    assert_eq!(tool_status(&rt2, &fixture2), "external_agent_interrupted_by_runtime_restart");
}

fn provisional_runtime() -> (tempfile::TempDir, Arc<NativeRuntime>, String) {
    let (temp, rt, _ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &run, "2026-10-28T13:00:01.000Z");
    // Keep a real prefix long enough to exercise Running as well as Pending;
    // no test hook changes the verification state or the journal's reader.
    for _ in 0..256 {
        rt.store.append(&run, "run.checkpointed", &json!({}), "2026-10-28T13:00:02.000Z").unwrap();
    }
    let NativeRuntime { store, services, clock, .. } = Arc::try_unwrap(rt).ok().expect("fixture has one runtime owner");
    let config = JournalConfig {
        root_dir: store.journal_root().to_owned(), owner_id: store.owner_id().into(),
        external_key: None, created_at: "2026-10-28T13:00:00.000Z".into(),
    };
    store.drain_for_shutdown().unwrap();
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    assert_eq!(store.runtime_truth().unwrap()["verification"]["state"], "pending");
    (temp, NativeRuntime::new(store, services, clock), run)
}

#[test]
fn provisional_verification_does_not_consume_the_startup_reconciliation_latch() {
    let (_temp, rt, run) = provisional_runtime();
    // Same first request as Running, before and after the interactive latch.
    assert_ne!(rt.schedule_startup_reconciliation(None, 60_000, at("2026-10-28T13:05:00.000Z")), Scheduled::Scheduled);
    rt.mark_studio_interactive();
    assert_ne!(rt.schedule_startup_reconciliation(None, 60_000, at("2026-10-28T13:05:00.000Z")), Scheduled::AlreadyScheduled);
    assert!(rt.startup_reconciliation_report().is_none());
    rt.store.start_background_verification().unwrap();
    // Verification may finish concurrently with this request. Either outcome
    // must leave exactly one real reconciliation once Verified is observed.
    rt.schedule_startup_reconciliation(None, 60_000, at("2026-10-28T13:05:00.000Z"));
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while rt.store.runtime_truth().unwrap()["verification"]["verified"] != true {
        assert!(std::time::Instant::now() < deadline, "fixture verification did not finish");
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    rt.schedule_startup_reconciliation(None, 60_000, at("2026-10-28T13:05:00.000Z"));
    let report = rt.startup_reconciliation_report().expect("Verified retry must reconcile, not keep a skipped one-shot");
    assert_eq!(report["reconciled"], 1);
    assert_eq!(report["skipped"], false);
    assert_eq!(tool_status(&rt, &run), "external_agent_interrupted_by_runtime_restart");
    let sequence = rt.store.head_sequence(&run).unwrap();
    assert_eq!(rt.schedule_startup_reconciliation(None, 60_000, at("2026-10-28T13:05:00.000Z")), Scheduled::AlreadyScheduled);
    assert_eq!(rt.store.head_sequence(&run).unwrap(), sequence, "reconciliation must not be repeated");
}

#[test]
fn cancelled_or_failed_verification_never_schedules_startup_effects() {
    for corrupt in [false, true] {
        let (_temp, rt, _run) = provisional_runtime();
        rt.mark_studio_interactive();
        if corrupt {
            let path = rt.store.journal_root().join("events.jsonl");
            let bytes = std::fs::read_to_string(&path).unwrap();
            assert!(bytes.contains("run.checkpointed"));
            std::fs::write(path, bytes.replacen("run.checkpointed", "run.checkpointeX", 1)).unwrap();
            rt.store.start_background_verification().unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while rt.store.runtime_truth().unwrap()["verification"]["state"] == "verifying" {
                assert!(std::time::Instant::now() < deadline);
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            assert_eq!(rt.store.runtime_truth().unwrap()["verification"]["state"], "failed");
        } else {
            rt.store.cancel_background_verification();
            assert_eq!(rt.store.runtime_truth().unwrap()["verification"]["state"], "cancelled");
        }
        assert_ne!(rt.schedule_startup_reconciliation(None, 0, at("2026-10-28T13:05:00.000Z")), Scheduled::Scheduled);
        assert!(rt.startup_reconciliation_report().is_none());
    }
}

fn lease(run: &str, pid: u64, fingerprint: &str, expires: &str) -> Value {
    json!({"v":1,"runId":run,"ownerId":"owner","runtimeInstanceId":"runtime","processId":pid,"processScope":"shared_runtime",
        "processStartFingerprint":fingerprint,"token":"00000000-0000-4000-8000-000000000000",
        "acquiredAt":"2026-10-28T12:00:00.000Z","heartbeatAt":"2026-10-28T12:00:00.000Z","expiresAt":expires})
}

#[test]
fn the_sweep_removes_only_provably_dead_leases_of_ended_runs() {
    let (_t, rt, ctx, fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    // The fixture run ends (its tool never started).
    codevalanche_agent_runtime::runtime::cancel_journal(&rt.store, &fixture, "user", &ctx.now).unwrap();
    let open = started_run(&rt, &ctx, "2026-10-28T13:00:02.000Z");
    let dir = rt.store.journal_root().join("worker-leases");
    std::fs::create_dir_all(&dir).unwrap();
    let fp = "a".repeat(64);
    // A pid that cannot exist on Linux (above pid_max's ceiling of 2^22).
    let dead = lease(&fixture, 4_194_305, &fp, "2026-10-28T12:00:02.000Z");
    std::fs::write(dir.join(format!("{fixture}.worker.json")), dead.to_string()).unwrap();
    std::fs::write(dir.join(format!("{open}.worker.json")), lease(&open, 4_194_305, &fp, "2026-10-28T12:00:02.000Z").to_string()).unwrap();
    std::fs::write(dir.join("bad%2Fid.worker.json"), "{}").unwrap();
    std::fs::write(dir.join("notes.txt"), "kept").unwrap();
    let report = rt.run_startup_reconciliation("interactive", &Options { sweep_worker_leases: true, ..at("2026-10-29T13:05:00.000Z") });
    assert_eq!(
        report["workerLeases"],
        json!({"listed":3,"removed":1,"keptRunNotEnded":1,"keptNotProvablyDead":1,"failed":0,"truncated":false})
    );
    assert!(!dir.join(format!("{fixture}.worker.json")).exists());
    assert!(dir.join(format!("{open}.worker.json")).exists());

    // A live lease of an ended run is never removed; a budget of 0 truncates.
    let live = lease(&fixture, 4_194_305, &fp, "2099-01-01T00:00:00.000Z");
    std::fs::write(dir.join(format!("{fixture}.worker.json")), live.to_string()).unwrap();
    let now = rt.clock.now();
    let swept = startup::sweep_dead_worker_leases(rt.store.journal_root(), &|id| id == fixture, 64, &|| false, &now);
    assert_eq!((swept["removed"].as_u64(), swept["keptNotProvablyDead"].as_u64()), (Some(0), Some(2)));
    let swept = startup::sweep_dead_worker_leases(rt.store.journal_root(), &|id| id == fixture, 0, &|| false, &now);
    assert_eq!(swept["truncated"], true);
}

/// SOL-24n 0017 (t22 restart): after the app was closed mid-turn, three
/// messages waited at the queue for 180 s with nothing delivered: the run the
/// closing cut stood `interrupted`, waiting for the person's choice, and the
/// queue counted it as a run still going. A run that only waits for that
/// choice leaves the queue to go on (a message sent directly replaces it too).
#[test]
fn a_run_the_closing_cut_does_not_hold_the_queue_behind_it() {
    let (_t, rt, ctx, _fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    let run = started_run(&rt, &ctx, "2026-10-28T13:00:01.000Z");
    let status = |rt: &NativeRuntime| serde_json::from_str::<Value>(&rt.state(&ctx, &run).unwrap().json_stringify()).unwrap()["status"].clone();
    let scope = codevalanche_agent_runtime::runtime::RunScope {
        tenant_id: ctx.projects.tenant_id.clone(),
        actor_id: ctx.projects.owner_id.clone(),
        workspace_id: "workspace_fixture".into(),
        workspace_root: ctx.projects.storage_root.clone(),
        conversation_id: "conversation_20261028130001000".into(),
    };
    assert_eq!(rt.occupied(&scope).unwrap(), true, "a turn that runs holds its queue");
    rt.run_startup_reconciliation("interactive", &at("2026-10-28T13:05:00.000Z"));
    assert_eq!(tool_status(&rt, &run), "external_agent_interrupted_by_runtime_restart");
    assert_eq!(status(&rt), "interrupted");
    assert_eq!(rt.occupied(&scope).unwrap(), false, "the cut run only waits for a choice: the queue goes on");
}
