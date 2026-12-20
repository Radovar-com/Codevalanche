//! A Missions stop after an app restart must close the old durable native
//! request, rather than leave an approval row beside its replacement run.
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    http::{runs::service::RunsService, AgentRequest, RequestLease},
    runtime::{operations, startup_reconciliation, NativeRuntime},
    workspace::BodyState,
    AgentContext, AgentResult, JournalConfig, RuntimeClock, RuntimeStore,
};
use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};

const OLD: &str = "2026-10-28T13:00:00.000Z";
const NOW: &str = "2026-10-28T14:00:00.000Z";
struct Clock;
impl RuntimeClock for Clock {
    fn now(&self) -> String {
        NOW.into()
    }
    fn unix_ms(&self) -> u64 {
        1793196000000
    }
}
struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}

fn historical(
    cancel_requested: bool,
) -> (tempfile::TempDir, Arc<NativeRuntime>, AgentContext, String) {
    let (temp, old, mut ctx, id, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    let tool = old
        .store
        .read_run(&id)
        .unwrap()
        .into_iter()
        .find(|e| e["kind"] == "tool.requested")
        .unwrap()["payload"]
        .clone();
    let identity = json!({"toolCallId":tool["toolCallId"],"capabilityId":"external_agent.run","providerId":"external-agent"});
    for kind in ["tool.started", "tool.provider_entered"] {
        operations::append_tool(
            &old.store,
            &id,
            kind,
            &identity,
            OLD,
            "fixture-owner",
            tool["operation"]["runtimeInstanceId"].as_str().unwrap(),
        )
        .unwrap();
    }
    old.store.append(&id, "approval.requested", &json!({
        "toolCallId":tool["toolCallId"],"capabilityId":"external_agent.run","providerId":"external-agent",
        "approvalId":"native_old_request","scope":"terminal.exec","boundary":"run",
        "nativeRequest":{"harnessId":"codex","method":"item/commandExecution/requestApproval","title":"Run command","commandPreview":"read project"}
    }), OLD).unwrap();
    if cancel_requested {
        old.store
            .append(
                &id,
                "run.cancel.requested",
                &json!({"reason":"missions_stop"}),
                OLD,
            )
            .unwrap();
    }
    let runtime = reopen_runtime(old);
    ctx.now = NOW.into();
    ctx.projects.now = NOW.into();
    (temp, runtime, ctx, id)
}

fn reopen_runtime(old: Arc<NativeRuntime>) -> Arc<NativeRuntime> {
    let config = JournalConfig {
        root_dir: old.store.journal_root().into(),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: OLD.into(),
    };
    // Drop the runtime and reopen its real journal with no in-process actor,
    // like the new desktop process after an upgrade. The stable owner is the
    // same, while NativeRuntime creates a different runtime generation.
    let services = {
        let old = Arc::try_unwrap(old).ok().unwrap();
        old.store.drain_for_shutdown().unwrap();
        old.services
    };
    NativeRuntime::new(
        RuntimeStore::open(config).unwrap(),
        services,
        Arc::new(Clock),
    )
}

fn add_stopped_native_run(runtime: &Arc<NativeRuntime>, ctx: &AgentContext, name: &str) -> String {
    let mut ctx = ctx.clone();
    ctx.request_id = format!("request_{name}");
    ctx.now = OLD.into();
    ctx.projects.now = OLD.into();
    let id = runtime.admit(&ctx, &json!({"action":"start_run","serverRunId":name,
        "workspace":{"id":"workspace_fixture","rootRef":format!("local:{}",ctx.projects.storage_root.display()),"conversationId":format!("conversation_{name}")},
        "goal":"Read project","acceptedPrompt":"Read project"})).unwrap().run_id;
    runtime.request_tool(&ctx, &id, &json!({"toolCallId":format!("tool_{name}"),"capabilityId":"external_agent.run","providerId":"external-agent",
        "toolInput":{"prompt":"Read project","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"codex"}}})).unwrap();
    let tool = runtime
        .store
        .read_run(&id)
        .unwrap()
        .into_iter()
        .find(|e| e["kind"] == "tool.requested")
        .unwrap()["payload"]
        .clone();
    let identity = json!({"toolCallId":tool["toolCallId"],"capabilityId":"external_agent.run","providerId":"external-agent"});
    for kind in ["tool.started", "tool.provider_entered"] {
        operations::append_tool(
            &runtime.store,
            &id,
            kind,
            &identity,
            OLD,
            "fixture-owner",
            tool["operation"]["runtimeInstanceId"].as_str().unwrap(),
        )
        .unwrap();
    }
    runtime.store.append(&id, "approval.requested", &json!({"toolCallId":tool["toolCallId"],"capabilityId":"external_agent.run","providerId":"external-agent",
        "approvalId":format!("native_{name}"),"scope":"terminal.exec","boundary":"run",
        "nativeRequest":{"harnessId":"codex","method":"item/commandExecution/requestApproval","title":"Run command","commandPreview":"read project"}}), OLD).unwrap();
    runtime
        .store
        .append(
            &id,
            "run.cancel.requested",
            &json!({"reason":"missions_stop"}),
            OLD,
        )
        .unwrap();
    id
}

fn assert_native_stop_finished(runtime: &NativeRuntime, ctx: &AgentContext, id: &str) {
    assert_eq!(
        runtime.state(ctx, id).unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
    let events = runtime.store.read_run(id).unwrap();
    assert!(events.iter().any(|e| e["kind"] == "approval.rejected"));
    assert!(events.iter().any(|e| e["kind"] == "tool.failed"));
    assert_eq!(events.last().unwrap()["kind"], "run.cancelled");
}

fn running(runtime: &Arc<NativeRuntime>, ctx: &AgentContext) -> Value {
    let request = AgentRequest {
        method: "GET".into(),
        path: "/api/codevalanche-desktop/agent/running".into(),
        query: Default::default(),
        query_pairs: vec![],
        headers: Default::default(),
        body: BodyState::Absent,
        cancelled: Arc::new(AtomicBool::new(false)),
    };
    let response = RunsService::new(runtime.clone())
        .dispatch(ctx, &request, &Lease)
        .unwrap();
    assert_eq!(response.status, 200);
    serde_json::from_slice(&response.body).unwrap()
}

#[test]
fn missions_stop_closes_a_historical_native_approval_before_the_running_list_answers() {
    let (_temp, runtime, ctx, id) = historical(false);
    // A valid pending request remains visible until an explicit stop.
    assert_eq!(
        runtime
            .run_startup_reconciliation("interactive", &startup_reconciliation::Options::default())
            ["reconciled"],
        0
    );
    assert_eq!(running(&runtime, &ctx)["runs"][0]["runId"], id);
    let state = runtime
        .api_action(
            &ctx,
            &id,
            &json!({"action":"request_cancel","autoCancelIfSafe":true,"reason":"missions_stop"}),
        )
        .unwrap();
    assert_eq!(state.try_value().unwrap()["status"], "cancelled");
    let events = runtime.store.read_run(&id).unwrap();
    assert!(events
        .iter()
        .any(|e| e["kind"] == "approval.rejected"
            && e["payload"]["approvalId"] == "native_old_request"));
    assert!(events.iter().any(|e| e["kind"] == "tool.failed"));
    assert_eq!(events.last().unwrap()["kind"], "run.cancelled");
    assert_eq!(running(&runtime, &ctx)["runs"], json!([]));
}

#[test]
fn startup_finishes_an_explicit_historical_stop_even_after_the_recent_run_window() {
    let (_temp, runtime, ctx, id) = historical(true);
    let report = runtime
        .run_startup_reconciliation("interactive", &startup_reconciliation::Options::default());
    assert_eq!(
        report["reconciled"], 1,
        "an explicit stop has no recency cutoff"
    );
    assert_eq!(
        runtime.state(&ctx, &id).unwrap().try_value().unwrap()["status"],
        "cancelled"
    );
    assert_eq!(running(&runtime, &ctx)["runs"], json!([]));
}

#[test]
fn a_live_or_unknown_worker_keeps_its_pending_approval_after_cooperative_stop() {
    for unknown in [false, true] {
        let (_temp, runtime, ctx, id) = historical(false);
        let leases = codevalanche_agent_durable_writer::worker_leases::WorkerLeases::current(
            runtime.store.journal_root(),
        )
        .unwrap();
        let lease = leases
            .claim(&id, "fixture-owner", "other-live-runtime", NOW)
            .unwrap();
        if unknown {
            std::fs::write(leases.path(&id).unwrap(), b"unreadable lease").unwrap();
        }
        assert!(runtime.run_worker_active(&id));
        let state = runtime
            .api_action(
                &ctx,
                &id,
                &json!({"action":"request_cancel","reason":"missions_stop"}),
            )
            .unwrap()
            .try_value()
            .unwrap();
        assert_eq!(state["status"], "cancel_requested");
        assert_eq!(state["pendingApprovalIds"], json!(["native_old_request"]));
        assert_eq!(
            runtime.run_startup_reconciliation(
                "interactive",
                &startup_reconciliation::Options::default()
            )["reconciled"],
            0
        );
        assert!(!runtime
            .store
            .read_run(&id)
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "approval.rejected"));
        assert_eq!(running(&runtime, &ctx)["runs"][0]["runId"], id);
        if !unknown {
            leases.release(&lease).unwrap();
        }
    }
}

#[test]
fn a_deadline_truncated_startup_continues_at_the_next_running_request() {
    let (_temp, runtime, ctx, first) = historical(true);
    let second = add_stopped_native_run(&runtime, &ctx, "run_historical_second");
    let live = add_stopped_native_run(&runtime, &ctx, "run_historical_live");
    let unknown = add_stopped_native_run(&runtime, &ctx, "run_historical_unknown");
    let leases = codevalanche_agent_durable_writer::worker_leases::WorkerLeases::current(
        runtime.store.journal_root(),
    )
    .unwrap();
    leases
        .claim(&live, "fixture-owner", "other-live-runtime", NOW)
        .unwrap();
    leases
        .claim(&unknown, "fixture-owner", "unknown-runtime", NOW)
        .unwrap();
    std::fs::write(leases.path(&unknown).unwrap(), b"unreadable lease").unwrap();
    let runtime = reopen_runtime(runtime);
    runtime.mark_studio_interactive();
    let calls = AtomicU64::new(0);
    let scheduled = runtime.schedule_startup_reconciliation(
        None,
        60_000,
        startup_reconciliation::Options {
            // The first actual reconciliation consumes the unchanged 750 ms
            // allowance. The other historical stop must wait for another slice.
            now: Some(Arc::new(move || {
                (calls.fetch_add(1, Ordering::SeqCst) / 2 * 800) as f64
            })),
            ..Default::default()
        },
    );
    assert_eq!(scheduled, startup_reconciliation::Scheduled::Scheduled);
    let report = runtime.startup_reconciliation_report().unwrap();
    assert_eq!(report["reconciled"], 1);
    assert_eq!(report["truncatedByDeadline"], true);
    let answer = running(&runtime, &ctx);
    let remaining: std::collections::BTreeSet<_> = answer["runs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["runId"].as_str().unwrap())
        .collect();
    assert_eq!(remaining, [live.as_str(), unknown.as_str()].into_iter().collect(),
        "the next real Running request must clear the other historical stop while keeping live/unknown approvals");
    for id in [first, second] {
        assert_native_stop_finished(&runtime, &ctx, &id);
    }
    for id in [live, unknown] {
        let state = runtime.state(&ctx, &id).unwrap().try_value().unwrap();
        assert_eq!(state["status"], "cancel_requested");
        assert_eq!(state["pendingApprovalIds"].as_array().unwrap().len(), 1);
        assert!(!runtime
            .store
            .read_run(&id)
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "approval.rejected"));
    }
    let sequence = runtime
        .store
        .head_sequence("run_historical_second")
        .unwrap();
    assert_eq!(
        runtime.schedule_startup_reconciliation(None, 60_000, Default::default()),
        startup_reconciliation::Scheduled::AlreadyScheduled,
        "a complete job stays one-shot rather than busy looping"
    );
    assert_eq!(
        runtime
            .store
            .head_sequence("run_historical_second")
            .unwrap(),
        sequence
    );
}

#[test]
fn a_run_budget_truncated_startup_continues_at_the_next_running_request() {
    let (_temp, runtime, ctx, first) = historical(true);
    let second = add_stopped_native_run(&runtime, &ctx, "run_historical_second");
    let runtime = reopen_runtime(runtime);
    runtime.mark_studio_interactive();
    runtime.schedule_startup_reconciliation(
        None,
        60_000,
        startup_reconciliation::Options {
            run_budget: Some(1),
            ..Default::default()
        },
    );
    let report = runtime.startup_reconciliation_report().unwrap();
    assert_eq!(report["reconciled"], 1);
    assert_eq!(report["truncatedByBudget"], true);
    assert_eq!(
        running(&runtime, &ctx)["runs"],
        json!([]),
        "the run budget is per slice, not a permanent limit on recoverable stops"
    );
    for id in [first, second] {
        assert_native_stop_finished(&runtime, &ctx, &id);
    }
}
