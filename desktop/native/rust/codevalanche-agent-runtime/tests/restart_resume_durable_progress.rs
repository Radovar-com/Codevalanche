include!("support/run_runtime.rs");

use codevalanche_agent_runtime::actors::parked::{
    NativeParkedLedger, ParkedTrace, ProcessLiveness,
};
use codevalanche_agent_runtime::runtime::{
    operations,
    restart_resume::{ResumeScope, INPUT_FIELD},
    startup_reconciliation::Options,
};

const PARKED_AT: &str = "2026-10-28T13:00:30.000Z";
const MANUAL_AT: &str = "2026-10-28T13:01:00.000Z";
const SWEEP_AT: &str = "2026-10-28T13:02:00.000Z";
const PARKED_SESSION: &str = "synthetic-parked-session";

struct SweepClock;
impl codevalanche_agent_runtime::RuntimeClock for SweepClock {
    fn now(&self) -> String {
        SWEEP_AT.into()
    }
    fn unix_ms(&self) -> u64 {
        0
    }
}

struct Gone;
impl ProcessLiveness for Gone {
    fn alive(&self, _: u32) -> AgentResult<bool> {
        Ok(false)
    }
}

struct NoTrace;
impl ParkedTrace for NoTrace {
    fn trace(&self, _: &str, _: &str, _: Value) {}
}

fn reopen(runtime: Arc<NativeRuntime>, root: &std::path::Path) -> Arc<NativeRuntime> {
    let started = std::time::Instant::now();
    while Arc::strong_count(&runtime) > 1 && started.elapsed() < std::time::Duration::from_secs(10)
    {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    let NativeRuntime {
        store,
        services,
        clock,
        ..
    } = Arc::try_unwrap(runtime)
        .ok()
        .expect("execution released the old runtime");
    drop(store);
    let store = RuntimeStore::open(JournalConfig {
        root_dir: root.join("journal"),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: "2026-10-28T13:00:00.000Z".into(),
    })
    .unwrap();
    NativeRuntime::new(store, services, clock)
}

fn ledger(root: &std::path::Path, token: &str) -> NativeParkedLedger {
    NativeParkedLedger::new(
        root.into(),
        7,
        token.into(),
        Arc::new(SweepClock),
        Arc::new(Gone),
        Arc::new(NoTrace),
    )
    .unwrap()
}

fn parked_source() -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String) {
    let (temp, runtime, ctx, run_id, _) = execution_fixture(Arc::new(CompletedActor), false);
    runtime.execute(&ctx, &run_id).unwrap();
    wait_settled(&runtime, &ctx, &run_id);
    let previous = ledger(temp.path(), "previous-process");
    let record = json!({
        "v": 1, "state": "parked", "sessionId": PARKED_SESSION, "runId": run_id,
        "workspaceId": "workspace_fixture", "conversationId": "conversation_fixture",
        "taskCount": 1, "ownerPid": 424242, "ownerToken": "previous-process", "parkedAt": PARKED_AT,
        "droppedAt": null, "tasks": [{"id": "synthetic-background-step", "startedAt": PARKED_AT}]
    });
    std::fs::write(
        previous.record_path(PARKED_SESSION).unwrap(),
        record.to_string(),
    )
    .unwrap();
    let runtime = reopen(runtime, temp.path());
    (temp, runtime, ctx, run_id)
}

fn later_owner_turn(
    runtime: &Arc<NativeRuntime>,
    ctx: &AgentContext,
    root: &std::path::Path,
    stop: bool,
) -> String {
    let manual = AgentContext {
        now: MANUAL_AT.into(),
        request_id: "owner_continued_after_restart".into(),
        ..ctx.clone()
    };
    let run = runtime
        .admit_owner(
            &manual,
            &json!({"action": "start_run", "serverRunId": "run_manual_progress_fixture", "acceptedPrompt": "Continue by hand",
                "workspace": {"id": "workspace_fixture", "conversationId": "conversation_fixture",
                              "rootRef": format!("local:{}", root.display())}}),
        )
        .unwrap()
        .run_id;
    runtime
        .request_tool(
            &manual,
            &run,
            &json!({"capabilityId": "external_agent.run", "providerId": "external-agent",
                "toolInput": {"prompt": "Continue by hand", "modelChoice": {
                    "connectionId": "fixture", "driverId": "opaque", "modelId": "opaque", "harnessId": "claude-code"}}}),
        )
        .unwrap();
    if stop {
        runtime.cancel(&manual, &run, "user").unwrap();
    } else {
        runtime.execute(&manual, &run).unwrap();
        wait_settled(runtime, &manual, &run);
    }
    let state = runtime.state(&manual, &run).unwrap().try_value().unwrap();
    assert_eq!(state["status"], if stop { "cancelled" } else { "finished" });
    run
}

fn assert_only_two_starts(runtime: &NativeRuntime, original: &str, manual: &str) {
    let starts: std::collections::BTreeSet<String> = runtime
        .store
        .list_runs_for_wire()
        .unwrap()
        .iter()
        .map(|run| run.try_value().unwrap())
        .filter(|run| run["workspace"]["conversationId"] == "conversation_fixture")
        .map(|run| run["runId"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        starts,
        std::collections::BTreeSet::from([original.to_owned(), manual.to_owned()])
    );
}

#[test]
fn a_later_turn_before_parked_sweep_suppresses_resume_across_two_boots() {
    for stop in [false, true] {
        let (temp, runtime, ctx, original) = parked_source();
        let manual = later_owner_turn(&runtime, &ctx, temp.path(), stop);
        let tenants = vec![ctx.projects.tenant_id.clone()];
        let scope = ResumeScope {
            base: &ctx.projects,
            tenants: &tenants,
            veto: &|_, _| false,
            interrupted_veto: None,
        };
        let first_ledger = ledger(temp.path(), "first-boot");
        let first = runtime
            .resume_work_stopped_by_restart(&first_ledger, &scope)
            .unwrap();
        assert_eq!(first.len(), 1, "{first:?}");
        assert_eq!(first[0].outcome, "conversation_moved_on", "{first:?}");
        assert!(first[0].run_id.is_none(), "{first:?}");
        assert_only_two_starts(&runtime, &original, &manual);

        let runtime = reopen(runtime, temp.path());
        let second_ledger = ledger(temp.path(), "second-boot");
        let second = runtime
            .resume_work_stopped_by_restart(&second_ledger, &scope)
            .unwrap();
        assert!(second.is_empty(), "{second:?}");
        assert_only_two_starts(&runtime, &original, &manual);
        let record = std::fs::read(second_ledger.record_path(PARKED_SESSION).unwrap()).unwrap();
        let record: Value = serde_json::from_slice(&record).unwrap();
        assert_eq!(record["resume"]["outcome"], "conversation_moved_on");
        assert!(record["resume"]["runId"].is_null());
        let rows = runtime.store.read_run(&manual).unwrap();
        let terminal = if stop {
            "run.cancelled"
        } else {
            "run.finished"
        };
        assert_eq!(rows.last().unwrap()["kind"], terminal);
        if stop {
            assert!(rows.iter().any(|row| row["kind"] == "run.cancel.requested"));
        }
        println!("Durable owner turn {manual}: {terminal}; two restart sweeps, zero new runs");
    }
}

#[test]
fn a_later_owner_turn_after_candidate_selection_still_suppresses_resume() {
    let (temp, runtime, ctx, original) = parked_source();
    let tenants = vec![ctx.projects.tenant_id.clone()];
    let manual = std::sync::OnceLock::new();
    let scope = ResumeScope {
        base: &ctx.projects,
        tenants: &tenants,
        veto: &|workspace, conversation| {
            assert_eq!(
                (workspace, conversation),
                ("workspace_fixture", "conversation_fixture")
            );
            manual.get_or_init(|| later_owner_turn(&runtime, &ctx, temp.path(), false));
            false
        },
        interrupted_veto: None,
    };
    let outcomes = runtime
        .resume_work_stopped_by_restart(&ledger(temp.path(), "first-boot"), &scope)
        .unwrap();
    assert_eq!(outcomes.len(), 1, "{outcomes:?}");
    assert_eq!(outcomes[0].outcome, "conversation_moved_on", "{outcomes:?}");
    assert!(outcomes[0].run_id.is_none(), "{outcomes:?}");
    assert_only_two_starts(
        &runtime,
        &original,
        manual.get().expect("reached the interleaving"),
    );
}

#[test]
fn an_interrupted_automatic_resume_is_not_a_new_resume_source() {
    let (temp, runtime, ctx, original, _) = execution_fixture(Arc::new(CompletedActor), false);
    runtime.execute(&ctx, &original).unwrap();
    wait_settled(&runtime, &ctx, &original);
    let mut tool = runtime
        .store
        .read_run(&original)
        .unwrap()
        .into_iter()
        .find(|event| event["kind"] == "tool.requested")
        .unwrap()["payload"]
        .clone();
    let prior_operation = tool["operation"].take();
    let owner = prior_operation["ownerId"].as_str().unwrap();
    let prior_instance = prior_operation["runtimeInstanceId"].as_str().unwrap();

    let resume_ctx = AgentContext {
        now: MANUAL_AT.into(),
        request_id: "automatic_resume".into(),
        ..ctx.clone()
    };
    let resumed = runtime
        .admit(
            &resume_ctx,
            &json!({"action": "start_run", "serverRunId": "run_restart_resume_fixture",
                "acceptedPrompt": "Synthetic automatic continuation",
                "workspace": {"id": "workspace_fixture", "conversationId": "conversation_fixture",
                              "rootRef": format!("local:{}", temp.path().display())}}),
        )
        .unwrap()
        .run_id;
    assert!(ledger(temp.path(), "previous-process")
        .mark_interrupted_resume(&original, "started", Some(&resumed))
        .unwrap());
    // The persisted internal request and its start are what survive a cut.
    // Public request_tool deliberately strips this server-owned marker.
    tool["toolCallId"] = json!("restart_resume_external_fixture");
    tool["input"][INPUT_FIELD] = json!(true);
    operations::append_tool(
        &runtime.store,
        &resumed,
        "tool.requested",
        &tool,
        MANUAL_AT,
        owner,
        prior_instance,
    )
    .unwrap();
    let ids = json!({"toolCallId": tool["toolCallId"], "capabilityId": tool["capabilityId"], "providerId": tool["providerId"]});
    operations::append_tool(
        &runtime.store,
        &resumed,
        "tool.started",
        &ids,
        MANUAL_AT,
        owner,
        prior_instance,
    )
    .unwrap();

    let runtime = reopen(runtime, temp.path());
    let now_ms = chrono::DateTime::parse_from_rfc3339(SWEEP_AT)
        .unwrap()
        .timestamp_millis();
    let report = runtime.run_startup_reconciliation(
        "interactive",
        &Options {
            now_ms: Some(now_ms),
            ..Default::default()
        },
    );
    assert_eq!(report["reconciled"], 1, "{report}");
    assert_eq!(
        runtime.state(&ctx, &resumed).unwrap().try_value().unwrap()["status"],
        "interrupted"
    );
    let scope = ResumeScope {
        base: &ctx.projects,
        tenants: &[ctx.projects.tenant_id.clone()],
        veto: &|_, _| false,
        interrupted_veto: Some(&|_, _, _| false),
    };
    let outcomes = runtime
        .resume_work_stopped_by_restart(&ledger(temp.path(), "next-process"), &scope)
        .unwrap();
    assert!(
        outcomes.iter().all(|outcome| outcome.run_id.is_none()),
        "{outcomes:?}"
    );
    assert_only_two_starts(&runtime, &original, &resumed);
}
