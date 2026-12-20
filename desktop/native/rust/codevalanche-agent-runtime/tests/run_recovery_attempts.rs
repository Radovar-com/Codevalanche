// The recovery-attempt ledger and GET runs/[runId]/recover against the
// retained Node owners (scripts/fn3/recovery-attempts-oracle.mts).
#[allow(dead_code)]
mod runtime_fixture {
    include!("support/run_runtime.rs");
}
use codevalanche_agent_runtime::{
    http::{
        runs::{recovery_attempts as attempts, service::RunsService},
        AgentRequest, RequestLease,
    },
    runtime::{operations, NativeRuntime},
    workspace::BodyState,
    AgentContext, AgentResult,
};
use serde_json::{json, Value};
use std::sync::{atomic::AtomicBool, Arc};

struct Lease;
impl RequestLease for Lease {
    fn assert_current(&self) -> AgentResult<()> {
        Ok(())
    }
}
fn node() -> Value {
    serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn3-agent-runtime/recovery-attempts-node.json"
    ))
    .unwrap()
}
fn context(root: &std::path::Path) -> AgentContext {
    AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.join("projects"),
            profile_dir: root.join("profile"),
            home_dir: root.join("home"),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: "2026-10-29T10:00:00.000Z".into(),
            authorization: None,
        },
        request_id: "fixture".into(),
        now: "2026-10-29T10:00:00.000Z".into(),
    }
}
fn scope(root: &std::path::Path) -> attempts::AttemptScope {
    attempts::AttemptScope {
        tenant_id: "tenant_fixture".into(),
        workspace_id: "workspace_fixture".into(),
        old_run_id: "run_old".into(),
        workspace_root: root.display().to_string(),
        metadata_root: root.into(),
    }
}
fn temp() -> tempfile::TempDir {
    tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required")).unwrap()
}

#[test]
fn retention_drops_expired_terminal_attempts_of_this_workspace_only() {
    let f = node();
    let dir = temp();
    let ctx = context(dir.path());
    let mut expired = f["attempt"].clone();
    expired["phase"] = json!("closed");
    expired["terminalAt"] = json!("2026-10-01T00:00:00.000Z");
    let old = scope(dir.path());
    attempts::with_attempt(&ctx, &old, |a| a.write(&expired)).unwrap();
    let mut live = scope(dir.path());
    live.old_run_id = "run_live".into();
    let mut active = f["attempt"].clone();
    active["oldRunId"] = json!("run_live");
    attempts::with_attempt(&ctx, &live, |a| a.write(&active)).unwrap();
    let now = chrono::DateTime::parse_from_rfc3339("2026-10-29T10:00:00.000Z").unwrap().timestamp_millis();
    attempts::prune(&old, false, now).unwrap();
    assert_eq!(attempts::read(&ctx, &old).unwrap(), attempts::AttemptRead::Missing);
    assert!(matches!(attempts::read(&ctx, &live).unwrap(), attempts::AttemptRead::Found(_)));
}

fn interrupt(rt: &NativeRuntime, run: &str) {
    let events = rt.store.read_run(run).unwrap();
    let tool = events.iter().find(|e| e["kind"] == "tool.requested").unwrap()["payload"].clone();
    let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
    let owner = tool["operation"]["ownerId"].as_str().unwrap().to_owned();
    let instance = tool["operation"]["runtimeInstanceId"].as_str().unwrap().to_owned();
    let append = |kind: &str, payload: &Value, at: &str| {
        operations::append_tool(&rt.store, run, kind, payload, at, &owner, &instance).unwrap();
    };
    append("tool.started", &ids, "2026-10-28T13:00:01.000Z");
    let mut failed = ids.clone();
    failed["error"] = json!({"code":"external_agent_interrupted_by_runtime_restart","message":"Codevalanche restarted while the external agent was running."});
    append("tool.failed", &failed, "2026-10-28T13:00:02.000Z");
}

#[test]
fn get_recover_reads_the_attempt_ledger_of_an_interrupted_run() {
    let f = node();
    let (temp, rt, mut ctx, run, _) =
        runtime_fixture::execution_fixture(Arc::new(runtime_fixture::CompletedActor), false);
    ctx.now = "2026-10-28T13:00:03.000Z".into();
    let service = RunsService::new(rt.clone());
    let get = || {
        let response = service
            .dispatch(
                &ctx,
                &AgentRequest {
                    method: "GET".into(),
                    path: format!("/api/codevalanche-desktop/agent/runs/{run}/recover"),
                    query: Default::default(),
                    query_pairs: vec![],
                    headers: Default::default(),
                    body: BodyState::Absent,
                    cancelled: Arc::new(AtomicBool::new(false)),
                },
                &Lease,
            )
            .unwrap();
        assert!(!response.headers.contains_key("cache-control"));
        (response.status, serde_json::from_slice::<Value>(&response.body).unwrap())
    };
    let known = |unknown: bool, choices: &[&str]| {
        (200, json!({"ok":true,"outcomeUnknown":unknown,"choices":choices}))
    };
    // A run that is not interrupted never reads the ledger.
    assert_eq!(get(), known(false, &[]));
    interrupt(&rt, &run);
    let before_read = rt.store.head_sequence(&run).unwrap();
    assert_eq!(get(), known(false, &["verify", "stop"]));
    assert_eq!(rt.store.head_sequence(&run).unwrap(), before_read);
    rt.recover(&ctx, &run, &json!({"decision":"verify"})).unwrap();
    assert_eq!(get(), known(false, &["stop"]));
    let scope = attempts::AttemptScope {
        tenant_id: "tenant_fixture".into(),
        workspace_id: "workspace_fixture".into(),
        old_run_id: run.clone(),
        workspace_root: temp.path().display().to_string(),
        metadata_root: temp.path().into(),
    };
    let mut attempt = f["attempt"].clone();
    attempt["oldRunId"] = json!(run);
    for (phase, outcome) in [("intent", true), ("linked", true), ("dispatching", true), ("uncertain", true), ("failed", false), ("closed", false), ("stopped", false)] {
        attempt["phase"] = json!(phase);
        attempts::with_attempt(&ctx, &scope, |a| a.write(&attempt)).unwrap();
        let offered: &[&str] = if outcome { &["stop", "verify"] } else { &["stop"] };
        assert_eq!(get(), known(outcome, offered), "{phase}");
    }
    // A ledger that cannot be read as this run's attempt reads as unknown,
    // and stays so (quarantined).
    std::fs::write(temp.path().join(attempts::relative_path(&scope)), "not json").unwrap();
    assert_eq!(get(), known(true, &["stop", "verify"]));
    assert_eq!(get(), known(true, &["stop", "verify"]));
    // A ledger that cannot be opened at all is a 503.
    let directory = temp.path().join(".creator/recovery-attempts");
    std::fs::remove_dir_all(&directory).unwrap();
    std::fs::write(&directory, "not a directory").unwrap();
    assert_eq!(get(), (503, json!({"ok":false,"error":"recovery_outcome_unknown"})));
}
