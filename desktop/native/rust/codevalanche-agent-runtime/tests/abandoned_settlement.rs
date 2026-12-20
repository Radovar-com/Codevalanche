// H97 / #83: the startup settlement of runs the app lost long ago
// (`runCodevalancheStartupAbandonedRunSettlement`, its scheduling, and
// `settleCodevalancheAgentApiRuntimeAbandonedRun` with its keep rules), natively.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::runtime::{
    abandoned_settlement::{self as settlement, Options},
    operations,
};

fn ms(ts: &str) -> i64 {
    chrono::DateTime::parse_from_rfc3339(ts).unwrap().timestamp_millis()
}
fn at(now: &str) -> Options {
    Options { now_ms: Some(ms(now)), ..Default::default() }
}
/// Two days and one millisecond after the fixtures' last event.
const LATE: &str = "2026-10-30T13:00:01.001Z";

fn started_run(rt: &NativeRuntime, ctx: &AgentContext, tag: &str, at: &str) -> String {
    let root = format!("local:{}", ctx.projects.storage_root.display());
    let mut ctx = ctx.clone();
    ctx.request_id = format!("request_{tag}");
    let run = rt
        .admit(&ctx, &json!({"action":"start_run","serverRunId":format!("run_{tag}"),"workspace":{"id":"workspace_fixture","rootRef":root,"conversationId":format!("conversation_{tag}")},"goal":"Prompt","acceptedPrompt":"Prompt"}))
        .unwrap()
        .run_id;
    rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}}))
        .unwrap();
    start_tool(rt, &run, at);
    run
}
fn start_tool(rt: &NativeRuntime, run: &str, at: &str) {
    let tool = rt.store.read_run(run).unwrap().into_iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
    let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
    operations::append_tool(&rt.store, run, "tool.started", &ids, at, tool["operation"]["ownerId"].as_str().unwrap(), tool["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
}
fn kinds(rt: &NativeRuntime, run: &str) -> Vec<String> {
    rt.store.read_run(run).unwrap().iter().map(|e| e["kind"].as_str().unwrap().to_owned()).collect()
}
fn payload_of(rt: &NativeRuntime, run: &str, kind: &str) -> Value {
    rt.store.read_run(run).unwrap().into_iter().find(|e| e["kind"] == kind).map_or(json!(null), |e| e["payload"].clone())
}

#[test]
fn an_offered_lost_run_is_stopped_like_a_person_would_with_its_turn_written() {
    let (_t, rt, ctx, fixture, log) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    log.lock().unwrap().clear();
    let report = rt.run_abandoned_run_settlement("interactive", Some(&ctx), &[format!(" {fixture} "), fixture.clone()], false, &at(LATE));
    assert_eq!(report["offered"], 1, "ids are trimmed and de-duplicated");
    assert_eq!((report["examined"].as_u64(), report["settled"].as_u64(), report["settledJournalOnly"].as_u64()), (Some(1), Some(1), Some(0)));
    assert_eq!(report["skipped"], false);
    let kinds = kinds(&rt, &fixture);
    assert_eq!(&kinds[kinds.len() - 3..], ["tool.failed", "run.cancel.requested", "run.cancelled"]);
    assert_eq!(payload_of(&rt, &fixture, "tool.failed")["error"]["code"], "external_agent_interrupted_by_runtime_restart");
    assert_eq!(payload_of(&rt, &fixture, "run.cancel.requested")["reason"], settlement::STOPPED_WHEN_APP_CLOSED_REASON);
    let log = log.lock().unwrap().clone();
    assert!(log.contains(&format!("persist:assistant:desktop-run-assistant:{fixture}")), "{log:?}");
    assert!(log.contains(&"body:assistant:Stopped when Codevalanche closed, before it produced an answer.".to_owned()), "{log:?}");
    // Asked again: already closed.
    let again = rt.run_abandoned_run_settlement("interactive", Some(&ctx), &[fixture.clone()], false, &at(LATE));
    assert_eq!(again["alreadyTerminal"], 1);
}

#[test]
fn recent_alive_and_already_closed_runs_are_kept_and_orphans_close_in_the_journal_only() {
    let (_t, rt, ctx, fixture, log) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    let recent = started_run(&rt, &ctx, "recent", "2026-10-30T12:00:00.000Z");
    let orphan = started_run(&rt, &ctx, "orphan", "2026-10-28T12:59:59.000Z");
    let alive = started_run(&rt, &ctx, "alive", "2026-10-28T12:30:00.000Z");
    let closed = started_run(&rt, &ctx, "closed", "2026-10-28T12:40:00.000Z");
    rt.settle_abandoned_run(None, &closed, "user", true).unwrap();
    // A live worker lease of this very process.
    let leases = codevalanche_agent_durable_writer::worker_leases::WorkerLeases::current(rt.store.journal_root()).unwrap();
    leases.claim(&alive, "owner", "runtime", &rt.clock.now()).unwrap();
    let live = leases.path(&alive).unwrap();
    let snapshot: Value = serde_json::from_str(&std::fs::read_to_string(&live).unwrap()).unwrap();
    let mut forever = snapshot.clone();
    forever["expiresAt"] = json!("2099-01-01T00:00:00.000Z");
    std::fs::write(&live, forever.to_string()).unwrap();
    log.lock().unwrap().clear();

    let offered = [fixture.clone(), recent.clone(), alive.clone(), closed.clone(), "run_unknown".into(), " ".into()];
    let report = rt.run_abandoned_run_settlement("ceiling", Some(&ctx), &offered, true, &at(LATE));
    assert_eq!(
        report,
        json!({"startedBy":"ceiling","durationMs":report["durationMs"],"offered":5,"orphaned":1,"examined":2,"settled":2,
            "settledJournalOnly":1,"retired":0,"alreadyTerminal":2,"keptRecent":1,"keptAlive":1,"keptWaitingOnUser":0,
            "keptUnsettleable":0,"failed":0,"truncatedByBudget":false,"truncatedByDeadline":false,"skipped":false})
    );
    assert!(kinds(&rt, &orphan).ends_with(&["run.cancel.requested".into(), "run.cancelled".into()]));
    assert!(!kinds(&rt, &recent).contains(&"run.cancelled".to_owned()));
    assert!(!kinds(&rt, &alive).contains(&"run.cancelled".to_owned()));
    let log = log.lock().unwrap().clone();
    assert!(log.contains(&format!("persist:assistant:desktop-run-assistant:{fixture}")));
    assert!(!log.iter().any(|line| line.contains(&orphan)), "an orphan writes no workspace: {log:?}");
}

#[test]
fn the_budget_cuts_the_youngest_and_the_deadline_stops_between_runs() {
    let (_t, rt, ctx, fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    let older = started_run(&rt, &ctx, "older", "2026-10-28T12:00:00.000Z");
    let report = rt.run_abandoned_run_settlement(
        "interactive",
        Some(&ctx),
        &[fixture.clone(), older.clone()],
        false,
        &Options { run_budget: Some(1), ..at(LATE) },
    );
    assert_eq!((report["settled"].as_u64(), report["truncatedByBudget"].as_bool()), (Some(1), Some(true)));
    assert!(kinds(&rt, &older).contains(&"run.cancelled".to_owned()), "oldest first");
    assert!(!kinds(&rt, &fixture).contains(&"run.cancelled".to_owned()));
    let ticks = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let clock = ticks.clone();
    let report = rt.run_abandoned_run_settlement(
        "interactive",
        Some(&ctx),
        &[fixture.clone()],
        false,
        &Options { now: Some(Arc::new(move || clock.fetch_add(10_001, std::sync::atomic::Ordering::SeqCst) as f64)), ..at(LATE) },
    );
    assert_eq!((report["examined"].as_u64(), report["truncatedByDeadline"].as_bool()), (Some(0), Some(true)));
}

#[test]
fn the_keep_rules_match_the_run_owner() {
    use settlement::{keep_after_reconcile as after, keep_before_settling as before};
    let quota = json!({"codevalancheSubscriptionQuota":{"format":"creator-agent-subscription-quota/v1","details":{"provider":"p","modelId":"m","authRoute":"a"}}});
    let paused = json!({"status":"running","toolCalls":[{"status":"resolved","output":quota}],"pendingApprovalIds":[]});
    assert_eq!(before(&paused, true), Some("waiting_for_limit_reset"));
    let mut not_paused = paused.clone();
    not_paused["toolCalls"][0]["output"]["codevalancheSubscriptionQuota"]["details"]["authRoute"] = json!(1);
    assert_eq!(before(&not_paused, true), None);
    let asking = json!({"status":"waiting_user","pendingUserQuestion":{"status":"waiting"},"toolCalls":[{"status":"running"}],"pendingApprovalIds":[]});
    assert_eq!(before(&asking, false), Some("waiting_on_user"));
    assert_eq!(before(&asking, true), None);
    assert_eq!(after(&asking, true), None, "the Stop withdraws the question and ends its tool");
    assert_eq!(after(&asking, false), Some("tool_still_running"));
    let mut cancelled_asking = asking.clone();
    cancelled_asking["cancelRequested"] = json!(true);
    assert_eq!(after(&cancelled_asking, true), Some("waiting_on_user"));
    let approval = json!({"status":"waiting_approval","pendingApprovalIds":["a"],"toolCalls":[]});
    assert_eq!(after(&approval, false), Some("waiting_on_user"));
    assert_eq!(after(&approval, true), None);
}

#[test]
fn the_offer_is_one_per_tenant_and_the_first_sweeps_the_orphans() {
    let (_t, rt, ctx, fixture, _) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &fixture, "2026-10-28T13:00:01.000Z");
    assert_eq!(rt.offer_abandoned_run_settlement(&ctx, vec![], Some("0"), 0, at(LATE)), "disabled_by_env");
    rt.set_abandoned_run_settlement_start_delay(Some(0));
    rt.mark_studio_interactive();
    // Nothing offered, but the first settlement sweeps every 48-hour-silent run.
    assert_eq!(rt.offer_abandoned_run_settlement(&ctx, vec![], None, 60_000, at(LATE)), "scheduled");
    assert_eq!(rt.offer_abandoned_run_settlement(&ctx, vec![fixture.clone()], None, 60_000, at(LATE)), "already-scheduled");
    let mut other = ctx.clone();
    other.projects.owner_id = "another-user".into();
    assert_eq!(rt.offer_abandoned_run_settlement(&other, vec![], None, 60_000, at(LATE)), "nothing-offered");
    let waited = std::time::Instant::now();
    while rt.abandoned_run_settlement_report().is_none() {
        assert!(waited.elapsed() < std::time::Duration::from_secs(10), "the settlement never ran");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let report = rt.abandoned_run_settlement_report().unwrap();
    assert_eq!((report["offered"].as_u64(), report["orphaned"].as_u64(), report["settledJournalOnly"].as_u64()), (Some(0), Some(1), Some(1)));
    assert!(kinds(&rt, &fixture).contains(&"run.cancelled".to_owned()));
}

/// Node `reconcile` (Lot G — G1, TR-05): a run admitted more than two minutes
/// ago whose tool nothing ever started (the app closed between the start and
/// the run request) fails with `codevalanche_agent_run_start_timed_out`, its
/// requested tool settled first, instead of occupying its conversation until
/// the two-day settlement. A run whose tool started is left to the restart rule.
#[test]
fn an_admitted_run_nothing_ever_drove_fails_after_the_start_grace() {
    let (_t, rt, ctx, fixture, _log) = execution_fixture(Arc::new(CompletedActor), false);
    let started = started_run(&rt, &ctx, "started", "2026-10-28T13:00:01.000Z");
    let state = rt.reconcile(&ctx, &fixture).unwrap().try_value().unwrap();
    assert_eq!(state["status"], "failed", "{state}");
    assert_eq!(state["failedReason"], "codevalanche_agent_run_start_timed_out");
    let kinds = kinds(&rt, &fixture);
    assert_eq!(&kinds[kinds.len() - 2..], ["tool.failed", "run.failed"]);
    assert_eq!(payload_of(&rt, &fixture, "tool.failed")["error"]["code"], "run_failed_before_tool_start");
    // Asked again: nothing more is written.
    let before = kinds.len();
    rt.reconcile(&ctx, &fixture).unwrap();
    assert_eq!(self::kinds(&rt, &fixture).len(), before);
    let other = rt.reconcile(&ctx, &started).unwrap().try_value().unwrap();
    assert_ne!(other["failedReason"], "codevalanche_agent_run_start_timed_out");
}

/// S40-03: the settlement found a lost run waiting on a question, old enough
/// to close, and is about to write its Stop. Right then the owner answers.
/// The answer stays valid and the run is never cancelled under it.
/// Control: the same run, left alone, is still closed.
#[test]
fn n10_s40_03_an_answer_given_while_the_cleanup_runs_is_never_cancelled() {
    for owner_answers in [true, false] {
        let (_t, rt, ctx, run, _log) = execution_fixture(Arc::new(CompletedActor), false);
        let old = "2026-10-28T13:00:01.000Z";
        start_tool(&rt, &run, old);
        let tool = payload_of(&rt, &run, "tool.requested")["toolCallId"].clone();
        let f: Value = serde_json::from_str(include_str!("../../../../../tests/fixtures/fn3-agent-runtime/run-domain-node.json")).unwrap();
        let expected = f["deferredQuestion"]["resumedRequest"]["userQuestionResume"].clone();
        rt.store
            .append(&run, "user_question.requested", &json!({"requestId":expected["requestId"],"toolCallId":tool,"providerId":"external-agent","questions":expected["questions"],"expiresAt":"2126-10-04T13:00:00.000Z"}), old)
            .unwrap();
        let answered = Arc::new(std::sync::Mutex::new(None));
        let pause: Arc<dyn Fn(&str, &str) + Send + Sync> = {
            let (rt, ctx, run, expected, answered) = (rt.clone(), ctx.clone(), run.clone(), expected.clone(), answered.clone());
            Arc::new(move |id: &str, step: &str| {
                if owner_answers && id == run && step == "before_effect" {
                    let reply = rt.question(&ctx, &run, &json!({"requestId":expected["requestId"],"answers":expected["answers"]}));
                    *answered.lock().unwrap() = Some(reply.map(|_| ()).map_err(|e| e.code));
                }
            })
        };
        let report = rt.run_abandoned_run_settlement("interactive", Some(&ctx), &[run.clone()], false, &Options { pause_at: Some(pause), ..at(LATE) });
        let kinds = kinds(&rt, &run);
        if owner_answers {
            assert_eq!(answered.lock().unwrap().clone(), Some(Ok(())), "the owner's answer was accepted");
            assert!(!kinds.iter().any(|k| k == "run.cancel.requested" || k == "user_question.cancelled"),
                "the cleanup cancelled a run the owner had just answered (S40-03): {kinds:?} {report}");
            assert_eq!(report["settled"], 0, "{report}");
        } else {
            assert_eq!(report["settled"], 1, "a truly abandoned run is still closed: {report}");
            assert!(kinds.iter().any(|k| k == "run.cancel.requested"), "{kinds:?}");
        }
    }
}

/// RV2 R1 (S40-03 follow-up): after the cleanup's own write (the
/// interruption it records), the journal length and the state it decides on
/// come from one read. Work that starts right after that write is seen, and
/// the run is kept.
#[test]
fn n10_s40_03b_work_started_right_after_the_cleanups_own_write_is_never_cancelled() {
    let (_t, rt, ctx, run, _log) = execution_fixture(Arc::new(CompletedActor), false);
    start_tool(&rt, &run, "2026-10-28T13:00:01.000Z");
    let steps = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let pause: Arc<dyn Fn(&str, &str) + Send + Sync> = {
        let (rt, ctx, run, steps) = (rt.clone(), ctx.clone(), run.clone(), steps.clone());
        Arc::new(move |id: &str, step: &str| {
            steps.lock().unwrap().push(step.to_owned());
            if id == run && step == "after_reconcile" {
                // The owner's next tool, started at once.
                rt.request_tool(&ctx, &run, &json!({"capabilityId":"external_agent.run","providerId":"external-agent","toolInput":{"prompt":"Next","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"claude-code"}}}))
                    .unwrap();
                let tool = rt.store.read_run(&run).unwrap().into_iter().filter(|e| e["kind"] == "tool.requested").last().unwrap()["payload"].clone();
                let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
                operations::append_tool(&rt.store, &run, "tool.started", &ids, &rt.clock.now(), tool["operation"]["ownerId"].as_str().unwrap(), tool["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
            }
        })
    };
    let report = rt.run_abandoned_run_settlement("interactive", Some(&ctx), &[run.clone()], false, &Options { pause_at: Some(pause), ..at(LATE) });
    let kinds = kinds(&rt, &run);
    assert!(steps.lock().unwrap().iter().any(|s| s == "after_reconcile"), "the cleanup took the reconcile path: {:?}", steps.lock().unwrap());
    assert!(!kinds.iter().any(|k| k == "run.cancel.requested" || k == "run.cancelled"),
        "the cleanup cancelled work that started right after its own write (RV2 R1): {kinds:?} {report}");
    assert_eq!(report["settled"], 0, "{report}");
}

/// Hand-writes this run's log lease as another owner's, expired long ago:
/// the cleanup's first write is refused until it takes the lease over.
fn foreign_expired_lease(rt: &NativeRuntime, run: &str) {
    let path = rt.store.journal_root().join("leases").join(format!("{run}.lease.json"));
    let mut lease: Value = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| json!({}));
    lease["ownerId"] = json!("a-process-long-gone");
    lease["acquiredAt"] = json!("2026-10-01T00:00:00.000Z");
    lease["heartbeatAt"] = json!("2026-10-01T00:00:00.000Z");
    lease["expiresAt"] = json!("2026-10-01T00:00:30.000Z");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, lease.to_string()).unwrap();
}

/// RV2 (S40 0005): the takeover branch, made deterministic. Work that starts
/// right after the cleanup took the expired lease over is seen with the
/// state it decides on, and the run is kept; without it, the run is closed.
#[test]
fn n10_s40_05_work_started_right_after_the_lease_takeover_is_never_cancelled() {
    for owner_works in [true, false] {
        let (_t, rt, ctx, run, _log) = execution_fixture(Arc::new(CompletedActor), false);
        foreign_expired_lease(&rt, &run);
        let steps = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let pause: Arc<dyn Fn(&str, &str) + Send + Sync> = {
            let (rt, ctx, run, steps) = (rt.clone(), ctx.clone(), run.clone(), steps.clone());
            Arc::new(move |id: &str, step: &str| {
                steps.lock().unwrap().push(step.to_owned());
                if owner_works && id == run && step == "after_takeover" {
                    let tool = rt.store.read_run(&run).unwrap().into_iter().filter(|e| e["kind"] == "tool.requested").last().unwrap()["payload"].clone();
                    let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
                    operations::append_tool(&rt.store, &run, "tool.started", &ids, &rt.clock.now(), tool["operation"]["ownerId"].as_str().unwrap(), tool["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
                    let _ = &ctx;
                }
            })
        };
        let report = rt.run_abandoned_run_settlement("interactive", Some(&ctx), &[run.clone()], false, &Options { pause_at: Some(pause), ..at(LATE) });
        let kinds = kinds(&rt, &run);
        let steps = steps.lock().unwrap().clone();
        assert!(steps.iter().any(|s| s == "after_takeover"), "the cleanup took the takeover branch: {steps:?} {kinds:?} {report}");
        assert!(kinds.iter().any(|k| k == "lease.takeover"), "{kinds:?}");
        if owner_works {
            assert!(!kinds.iter().any(|k| k == "run.cancel.requested" || k == "run.cancelled"),
                "the cleanup cancelled work that started right after its takeover (RV2): {kinds:?} {report}");
            assert_eq!(report["settled"], 0, "{report}");
        } else {
            assert!(kinds.iter().any(|k| k == "run.cancel.requested"), "a truly abandoned run is still closed after the takeover: {kinds:?} {report}");
            assert_eq!(report["settled"], 1, "{report}");
        }
    }
}
