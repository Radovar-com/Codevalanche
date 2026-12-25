#[path = "../../../../src-tauri/src/native_composition/missions_steer.rs"]
mod binding;
#[path = "support/run_runtime.rs"]
mod support;

use codevalanche_agent_runtime::{runtime::NativeRuntime, JournalConfig, RealClock, RuntimeStore};
use codevalanche_missions::steering::SteerOutcome;
use serde_json::json;
use std::sync::Arc;

fn receipt_case(phase: &str, expected: SteerOutcome) {
    let (_temp, runtime, ctx, id, _log) = support::execution_fixture(Arc::new(support::ParkedActor), false);
    let scope = json!({"tenantId":ctx.projects.tenant_id,"userId":ctx.projects.owner_id,
            "workspaceId":"workspace_fixture","conversationId":"conversation_fixture","runId":id,"intentId":"correction_1"});
    {
        let mut receipts = runtime.services.receipts.lock().unwrap();
        receipts
            .claim(
                &scope,
                "Use blue.",
                None,
                "11111111-1111-4111-8111-111111111111",
                &ctx.now,
            )
            .unwrap();
        if phase != "dispatching" {
            let native = if phase == "accepted" {
                json!({"ok":true,"harnessId":"codex","acceptedAt":ctx.now})
            } else {
                json!({"ok":false,"error":"run_not_live"})
            };
            receipts
                .finish(
                    &scope,
                    "Use blue.",
                    "11111111-1111-4111-8111-111111111111",
                    &native,
                    &ctx.now,
                )
                .unwrap();
        }
    }
    let config = JournalConfig {
        root_dir: runtime.store.journal_root().into(),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: ctx.now.clone(),
    };
    let services = match Arc::try_unwrap(runtime) {
        Ok(old) => {
            old.store.drain_for_shutdown().unwrap();
            old.services
        }
        Err(_) => panic!("fixture has no running actor"),
    };
    let runtime = NativeRuntime::new(RuntimeStore::open(config).unwrap(), services, Arc::new(RealClock));
    let outcome = runtime.steer(&ctx, &id, &json!({"messageId":"correction_1","message":"Use blue."}));
    assert_eq!(binding::classify(outcome), expected, "actual {phase} receipt");
}

#[test]
fn shell_binding_reads_an_actual_reopened_accepted_native_receipt() {
    receipt_case("accepted", SteerOutcome::Accepted);
}
#[test]
fn shell_binding_reads_an_actual_reopened_refused_native_receipt() {
    receipt_case("refused", SteerOutcome::Refused);
}
#[test]
fn shell_binding_keeps_an_actual_reopened_dispatching_receipt_unknown() {
    receipt_case("dispatching", SteerOutcome::Unknown);
}
#[test]
fn shell_binding_reads_no_receipt_as_never_sent_only_when_asked_and_asking_sends_nothing() {
    let (_temp, runtime, ctx, id, _log) = support::execution_fixture(Arc::new(support::ParkedActor), false);
    let ask = json!({"messageId":"correction_2","message":"Use blue.","action":"reconcile"});
    let answer = runtime.steer(&ctx, &id, &ask).unwrap();
    assert_eq!((&answer["status"], &answer["reason"]), (&json!("unknown"), &json!("steer_receipt_missing")));
    assert_eq!(binding::classify(Ok(answer)), SteerOutcome::NotSent);
    let again = runtime.steer(&ctx, &id, &ask).unwrap();
    assert_eq!(again["reason"], "steer_receipt_missing", "a question never writes a receipt");
}

use codevalanche_agent_runtime::AgentContext;
use codevalanche_missions::{
    engine::Delivery, AgentState, Missions, MissionsResult, MissionsStore, NewAgent, NewProject, Observation, Phase,
    Ports, Project, RunStart, Settings,
};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicUsize, Ordering};

struct NativePorts {
    runtime: Arc<NativeRuntime>,
    ctx: AgentContext,
    dispatches: Arc<AtomicUsize>,
}
impl Ports for NativePorts {
    fn now_ms(&self) -> i64 {
        1_000_000
    }
    fn create_conversation(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> {
        panic!("no conversation start")
    }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> {
        panic!("no checkout start")
    }
    fn start_run(&self, _: &Project, _: &RunStart) -> MissionsResult<String> {
        panic!("an unknown receipt cannot start another run")
    }
    fn observe(&self, run: &str) -> Option<Observation> {
        Some(Observation {
            phase: Phase::Running,
            answer: String::new(),
            error: None,
            seq: self.runtime.store.head_sequence(run).ok()?,
        })
    }
    fn steer(&self, _: &str, _: &str) -> bool {
        panic!("the host must use typed receipt delivery")
    }
    fn steer_outcome(&self, run: &str, message: &str, intent: &str, reconcile: bool) -> SteerOutcome {
        if !reconcile {
            self.dispatches.fetch_add(1, Ordering::SeqCst);
        }
        binding::classify(self.runtime.steer(
            &self.ctx,
            run,
            &json!({"message":message,"messageId":intent,"action":if reconcile {"reconcile"} else {"deliver"}}),
        ))
    }
    fn cancel(&self, _: &str) {
        panic!("an unknown receipt cannot cancel the current run")
    }
    fn post(&self, _: &Project, _: &str, _: &str) -> MissionsResult<()> {
        Ok(())
    }
    fn append_memory(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> {
        panic!("no memory write")
    }
    fn changed(&self, _: &Project) {}
}

fn sqlite(root: &std::path::Path) -> MissionsStore {
    let (store, _) = codevalanche_store::Store::open(
        root.join("missions.db"),
        codevalanche_store::StoreOptions {
            backup_interval: None,
            ..Default::default()
        },
    )
    .unwrap();
    MissionsStore::new(Arc::new(store))
}

fn reopen(runtime: Arc<NativeRuntime>, now: &str) -> Arc<NativeRuntime> {
    let config = JournalConfig {
        root_dir: runtime.store.journal_root().into(),
        owner_id: "fixture-owner".into(),
        external_key: None,
        created_at: now.into(),
    };
    let services = {
        let old = Arc::try_unwrap(runtime).ok().expect("all domain ports were dropped");
        old.store.drain_for_shutdown().unwrap();
        old.services
    };
    NativeRuntime::new(RuntimeStore::open(config).unwrap(), services, Arc::new(RealClock))
}

fn reopened_domain_case(accepted: bool) {
    let (temp, runtime, ctx, run, _log) = support::execution_fixture(Arc::new(support::ParkedActor), false);
    let store = sqlite(temp.path());
    store
        .ensure_project(NewProject {
            workspace_id: "workspace_fixture".into(),
            tenant_id: ctx.projects.tenant_id.clone(),
            owner_id: ctx.projects.owner_id.clone(),
            coordinator_conversation_id: "coordinator".into(),
            model_id: None,
            settings: Settings::default(),
            migrated_from: None,
        })
        .unwrap();
    store
        .insert_agents(vec![NewAgent {
            agent_id: "agent_fixture".into(),
            workspace_id: "workspace_fixture".into(),
            conversation_id: "conversation_fixture".into(),
            title: "Fixture".into(),
            instructions: "Original assignment.".into(),
            state: AgentState::Working,
            worktree_path: None,
        }])
        .unwrap();
    let original = run.clone();
    store
        .update_agent("agent_fixture", None, move |a| {
            a.run_id = Some(original);
            Ok(())
        })
        .unwrap();
    let intent = format!(
        "{:x}",
        Sha256::digest(b"missions-correction\0workspace_fixture\0agent_fixture\0coordinator_run\0tool_1")
    );
    let scope = json!({"tenantId":ctx.projects.tenant_id,"userId":ctx.projects.owner_id,"workspaceId":"workspace_fixture","conversationId":"conversation_fixture","runId":run,"intentId":intent});
    let attempt = "11111111-1111-4111-8111-111111111111";
    let native = if accepted {
        json!({"ok":true,"harnessId":"codex","acceptedAt":ctx.now})
    } else {
        json!({"ok":false,"error":"run_not_live"})
    };
    runtime
        .services
        .receipts
        .lock()
        .unwrap()
        .claim(&scope, "Use blue.", None, attempt, &ctx.now)
        .unwrap();
    let dispatches = Arc::new(AtomicUsize::new(0));
    let ports = Arc::new(NativePorts {
        runtime: runtime.clone(),
        ctx: ctx.clone(),
        dispatches: dispatches.clone(),
    });
    let missions = Missions::new(store, ports.clone());
    assert_eq!(
        missions
            .message_agent_identified(
                "workspace_fixture",
                "agent_fixture",
                "Use blue.",
                true,
                Some("coordinator_run\0tool_1")
            )
            .unwrap()
            .1,
        Delivery::Unconfirmed
    );
    assert!(missions
        .store
        .pending_inbox("workspace_fixture", "agent_fixture")
        .unwrap()
        .is_empty());
    drop(missions);
    drop(ports);
    let runtime = reopen(runtime, &ctx.now);
    let ports = Arc::new(NativePorts {
        runtime: runtime.clone(),
        ctx: ctx.clone(),
        dispatches: dispatches.clone(),
    });
    let missions = Missions::new(sqlite(temp.path()), ports);
    missions.tick("workspace_fixture").unwrap();
    assert_eq!(dispatches.load(Ordering::SeqCst), 1);
    assert_eq!(
        missions
            .message_agent_identified(
                "workspace_fixture",
                "agent_fixture",
                "Use blue.",
                true,
                Some("coordinator_run\0tool_1")
            )
            .unwrap()
            .1,
        Delivery::Unconfirmed
    );
    runtime
        .services
        .receipts
        .lock()
        .unwrap()
        .finish(&scope, "Use blue.", attempt, &native, &ctx.now)
        .unwrap();
    missions.tick("workspace_fixture").unwrap();
    assert_eq!(
        missions
            .message_agent_identified(
                "workspace_fixture",
                "agent_fixture",
                "Use blue.",
                true,
                Some("coordinator_run\0tool_1")
            )
            .unwrap()
            .1,
        if accepted { Delivery::Steered } else { Delivery::Queued }
    );
    assert_eq!(dispatches.load(Ordering::SeqCst), 1);
    let waiting = missions
        .store
        .pending_inbox("workspace_fixture", "agent_fixture")
        .unwrap();
    if accepted {
        assert!(waiting.is_empty());
    } else {
        assert_eq!(waiting.len(), 1);
        assert_eq!(waiting[0].body, "Use blue.");
    }
    assert!(!runtime
        .store
        .read_run(&run)
        .unwrap()
        .iter()
        .any(|e| e["kind"] == "run.cancel.requested"));
}

#[test]
fn unknown_correction_reopens_sqlite_and_native_journal_then_accepts_the_original_receipt_without_redispatch() {
    reopened_domain_case(true);
}

#[test]
fn unknown_correction_reopens_sqlite_and_native_journal_then_releases_one_refused_row_without_redispatch() {
    reopened_domain_case(false);
}
