include!("support/run_runtime.rs");

use codevalanche_agent_runtime::http::runs::service::RunsService;
use std::{path::Path, sync::mpsc::sync_channel, time::Duration};

const NOW: &str = "2026-10-28T13:00:00.000Z";
const WORKSPACE: &str = "workspace_fixture";
const CONVERSATION: &str = "conversation_fixture";

struct FixtureClock;
impl codevalanche_agent_runtime::RuntimeClock for FixtureClock {
    fn now(&self) -> String {
        NOW.into()
    }

    fn unix_ms(&self) -> u64 {
        chrono::DateTime::parse_from_rfc3339(NOW)
            .unwrap()
            .timestamp_millis() as u64
    }
}

fn fixture(root: &Path) -> (Arc<NativeRuntime>, AgentContext) {
    let owners = Arc::new(Owners {
        log: Default::default(),
        root: root.into(),
    });
    let runtime = NativeRuntime::new(
        RuntimeStore::open(JournalConfig {
            root_dir: root.join("events"),
            owner_id: "fixture-owner".into(),
            external_key: None,
            created_at: NOW.into(),
        })
        .unwrap(),
        RuntimeServices {
            materials: Arc::new(accepted_material::AcceptedMaterialProducer::new(
                owners.clone(),
            )),
            quota: Arc::new(quota::QuotaService::new(owners.clone())),
            effects: owners.clone(),
            artifacts: owners.clone(),
            ai: owners.clone(),
            host: owners.clone(),
            conversations: owners.clone(),
            queue: owners.clone(),
            plans: owners.clone(),
            actors: Arc::new(NativeActors),
            receipts: Mutex::new(codevalanche_agent_control::steer::ReceiptAuthority {
                persistence: receipts::ReceiptStore::open(
                    root,
                    receipts::ReceiptKey::new("fixture-audit-secret-12345678900000000".into())
                        .unwrap(),
                )
                .unwrap(),
            }),
        },
        Arc::new(FixtureClock),
    );
    let context = AgentContext {
        projects: codevalanche_projects::ProjectsContext {
            storage_root: root.into(),
            profile_dir: root.into(),
            home_dir: root.into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "fixture-user".into(),
            now: NOW.into(),
            authorization: None,
        },
        request_id: "request_fixture".into(),
        now: NOW.into(),
    };
    (runtime, context)
}

fn started(store: &RuntimeStore, root: &Path, id: &str, conversation: &str, tenant: &str) {
    store
        .append(
            id,
            "run.started",
            &json!({
                "actor": {"id": "fixture-user", "kind": "local_user"},
                "workspace": {"id": WORKSPACE, "rootRef": format!("local:{}", root.display()), "conversationId": conversation},
                "nativeRunBinding": {"tenantId": tenant, "userId": "fixture-user"},
                "permissionSnapshot": []
            }),
            NOW,
        )
        .unwrap();
}

fn run_ids(frame: &Value) -> Vec<&str> {
    let mut ids: Vec<_> = frame["runs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|run| run["runId"].as_str().unwrap())
        .collect();
    ids.sort_unstable();
    ids
}

#[test]
fn confirmed_run_scope_replaces_the_snapshot_after_the_enrollment_gap() {
    // This test binary has one fixture. Disable the two startup jobs that
    // intentionally retain the native owner while awaiting the Studio latch.
    std::env::set_var(
        codevalanche_agent_runtime::runtime::startup_reconciliation::ENV,
        "0",
    );
    let root = std::env::var_os("FN3_TEST_ROOT").expect("FN3_TEST_ROOT required");
    let temp = tempfile::tempdir_in(root).unwrap();
    let root = temp.path();
    let (runtime, context) = fixture(root);
    let tenant = context.projects.tenant_id.as_str();
    let runs = Arc::new(RunsService::new(runtime.clone()));
    let touch = std::sync::atomic::Ordering::SeqCst;
    let reads = READ_SCOPES.load(touch);
    assert!(runs
        .open_running_work_observation(context.clone(), false)
        .unwrap()
        .is_none());
    assert_eq!(
        READ_SCOPES.load(touch),
        reads,
        "disabled must not call the project owner"
    );

    // A disconnected volume must not poison unrelated running work. A
    // non-terminal run there still makes the authority check inconclusive.
    runtime.store.append("detached", "run.started", &json!({
        "actor":{"id":"fixture-user","kind":"local_user"},
        "workspace":{"id":"fixture_detached_volume","rootRef":format!("local:{}",root.display()),"conversationId":"old"},
        "nativeRunBinding":{"tenantId":tenant,"userId":"fixture-user"},
        "permissionSnapshot":[]
    }), NOW).unwrap();
    assert!(matches!(runs.open_running_work_observation(context.clone(), true),
        Err(e) if e.code == "folder_unavailable"));
    runtime.store.append("detached", "run.finished", &json!({}), NOW).unwrap();
    let (idle, _) = runs.open_running_work_observation(context.clone(), true).unwrap().unwrap();
    assert!(run_ids(&idle.running).is_empty());

    started(&runtime.store, root, "run_a", CONVERSATION, tenant);
    let (a, mut first) = runs
        .open_running_work_observation(context.clone(), true)
        .unwrap()
        .unwrap();
    let (alias, alias_context) = fixture(root);
    assert!(Arc::ptr_eq(&runtime.store, &alias.store));
    let (a_again, mut second) = Arc::new(RunsService::new(alias))
        .open_running_work_observation(alias_context, true)
        .unwrap()
        .unwrap();
    assert_eq!(a.generation, a_again.generation);
    assert_eq!(a.validator, a_again.validator);
    assert_eq!(a.seq, a_again.seq);
    assert_eq!(run_ids(&a.running), ["run_a"]);
    assert!(a.running.get("scanned").is_none());

    started(
        &runtime.store,
        root,
        "run_other_tenant",
        CONVERSATION,
        "tenant_other",
    );
    assert!(first.wait_change(Duration::ZERO).unwrap().is_none());
    assert!(runtime
        .store
        .append("run_a", "unrecognized", &json!({}), NOW)
        .is_err());
    assert!(first.wait_change(Duration::ZERO).unwrap().is_none());

    std::thread::scope(|scope| {
        let (committed, ready) = sync_channel(1);
        let store = &runtime.store;
        scope.spawn(move || {
            started(store, root, "run_b", CONVERSATION, tenant);
            committed.send(()).unwrap();
        });
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
    });
    let ab = first.wait_change(Duration::ZERO).unwrap().unwrap();
    let ab_again = second.wait_change(Duration::ZERO).unwrap().unwrap();
    assert_eq!(ab.validator, ab_again.validator);
    assert_eq!(ab.seq, ab_again.seq);
    assert_eq!(ab.seq, a.seq + 1);
    assert_eq!(run_ids(&ab.running), ["run_a", "run_b"]);
    assert_ne!(ab.validator, a.validator);
    assert!(first.wait_change(Duration::ZERO).unwrap().is_none());

    runtime
        .store
        .append("run_b", "run.finished", &json!({}), NOW)
        .unwrap();
    let back_to_a = first.wait_change(Duration::ZERO).unwrap().unwrap();
    assert_eq!(run_ids(&back_to_a.running), ["run_a"]);
    assert_ne!(
        back_to_a.validator, a.validator,
        "an intervening confirmed run must survive in the validator"
    );
    assert_eq!(back_to_a.seq, ab.seq + 1);
    started(&runtime.store, root, "run_transient", CONVERSATION, tenant);
    runtime
        .store
        .append("run_transient", "run.finished", &json!({}), NOW)
        .unwrap();
    let after_transient = first.wait_change(Duration::ZERO).unwrap().unwrap();
    assert_eq!(run_ids(&after_transient.running), ["run_a"]);
    assert_eq!(after_transient.seq, back_to_a.seq + 1);
    started(
        &runtime.store,
        root,
        "run_neighbor",
        "conversation_other",
        tenant,
    );
    let joined = first.wait_change(Duration::ZERO).unwrap().unwrap();
    assert_eq!(run_ids(&joined.running), ["run_a", "run_neighbor"]);
    let (replacement, _) = runs
        .open_running_work_observation(context.clone(), true)
        .unwrap()
        .unwrap();
    assert_eq!(replacement.validator, joined.validator);
    assert_eq!(replacement.seq, joined.seq);
    let mut other_context = context.clone();
    other_context.projects.tenant_id = "tenant_other".into();
    let (other, _) = runs
        .open_running_work_observation(other_context, true)
        .unwrap()
        .unwrap();
    assert_eq!(run_ids(&other.running), ["run_other_tenant"]);
    assert_eq!(
        other.seq, 1,
        "another audience must not see the first audience's sequence"
    );

    let old_store = Arc::downgrade(&runtime.store);
    drop((first, second, runs, runtime));
    assert!(
        old_store.upgrade().is_none(),
        "the old canonical owner must exit before reopening"
    );
    let (reopened, context) = fixture(root);
    let (rebuilt, _) = Arc::new(RunsService::new(reopened))
        .open_running_work_observation(context, true)
        .unwrap()
        .unwrap();
    assert_eq!(run_ids(&rebuilt.running), run_ids(&replacement.running));
    assert_ne!(rebuilt.generation, replacement.generation);
    assert_eq!(rebuilt.seq, 1);
}

const RESTART_PHASE: &str = "CV_FIXTURE_RUNNING_WORK_PROCESS_PHASE";
const RESTART_ROOT: &str = "CV_FIXTURE_RUNNING_WORK_PROCESS_ROOT";
const RESTART_CASE: &str = "running_work_process_restart_clears_the_interrupted_turn";

#[test]
fn running_work_process_restart_clears_the_interrupted_turn() {
    let Some(phase) = std::env::var_os(RESTART_PHASE) else {
        let parent = std::env::var_os("FN3_TEST_ROOT").expect("fixture root");
        let root = tempfile::tempdir_in(parent).unwrap();
        let executable = std::env::current_exe().unwrap();
        for phase in ["before", "after"] {
            let child = std::process::Command::new(&executable)
                .args(["--exact", RESTART_CASE, "--nocapture"])
                .env(RESTART_PHASE, phase)
                .env(RESTART_ROOT, root.path())
                .env_remove(codevalanche_agent_runtime::runtime::startup_reconciliation::ENV)
                .output()
                .unwrap();
            print!("{}", String::from_utf8_lossy(&child.stdout));
            assert!(
                child.status.success(),
                "{phase}: {}",
                String::from_utf8_lossy(&child.stderr)
            );
        }
        return;
    };

    let root =
        std::path::PathBuf::from(std::env::var_os(RESTART_ROOT).expect("restart fixture root"));
    let (runtime, context) = fixture(&root);
    runtime.mark_studio_interactive();
    let runs = Arc::new(RunsService::new(runtime.clone()));
    let receipt_path = root.join("first-running-work-view.json");
    if phase == "before" {
        // Consume normal startup before admitting a synthetic turn.
        let (empty, _) = runs
            .open_running_work_observation(context.clone(), true)
            .unwrap()
            .unwrap();
        assert!(run_ids(&empty.running).is_empty());
        let run = runtime.admit(&context, &json!({
            "action":"start_run",
            "workspace":{"id":WORKSPACE,"rootRef":format!("local:{}",root.display()),"conversationId":CONVERSATION},
            "goal":"Fixture prompt","acceptedPrompt":"Fixture prompt"
        })).unwrap().run_id;
        runtime.request_tool(&context,&run,&json!({
            "toolCallId":"tool_fixture","capabilityId":"external_agent.run","providerId":"external-agent",
            "toolInput":{"prompt":"Fixture prompt","modelChoice":{"connectionId":"fixture","driverId":"opaque","modelId":"opaque","harnessId":"codex"}}
        })).unwrap();
        let tool = runtime
            .store
            .read_run(&run)
            .unwrap()
            .into_iter()
            .find(|event| event["kind"] == "tool.requested")
            .unwrap()["payload"]
            .clone();
        let ids = json!({"toolCallId":tool["toolCallId"],"capabilityId":tool["capabilityId"],"providerId":tool["providerId"]});
        for kind in ["tool.started", "tool.provider_entered"] {
            codevalanche_agent_runtime::runtime::operations::append_tool(
                &runtime.store,
                &run,
                kind,
                &ids,
                NOW,
                "fixture-owner",
                tool["operation"]["runtimeInstanceId"].as_str().unwrap(),
            )
            .unwrap();
        }
        let (active, _) = runs
            .open_running_work_observation(context, true)
            .unwrap()
            .unwrap();
        assert_eq!(run_ids(&active.running), [run.as_str()]);
        assert!(active.seq > empty.seq);
        std::fs::write(receipt_path, json!({
            "process":std::process::id(), "generation":active.generation, "seq":active.seq, "run":run,
        }).to_string()).unwrap();
        return;
    }

    assert_eq!(phase, "after");
    let before: Value = serde_json::from_slice(&std::fs::read(receipt_path).unwrap()).unwrap();
    assert_ne!(before["process"], std::process::id());
    let run = before["run"].as_str().unwrap();
    let (reopened, _) = runs
        .open_running_work_observation(context.clone(), true)
        .unwrap()
        .unwrap();
    assert_ne!(reopened.generation, before["generation"].as_str().unwrap());
    assert_eq!(reopened.seq, 1);
    assert_eq!(run_ids(&reopened.running), [run]);
    assert_eq!(
        reopened.running["counts"]["live"], 0,
        "{}",
        reopened.running
    );
    assert_eq!(reopened.running["runs"][0]["liveness"], "stale");
    assert_eq!(
        runtime.state(&context, run).unwrap().try_value().unwrap()["status"],
        "interrupted"
    );
    println!(
        "confirmed running work restart: child process changed and recovery shows zero active runs"
    );
}
