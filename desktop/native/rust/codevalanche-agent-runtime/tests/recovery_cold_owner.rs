//! T029: a journal replay is metadata, not a live reservation in this process.
include!("support/run_runtime.rs");
use codevalanche_agent_runtime::runtime::lifecycle::{LifecycleNativeHost, LifecycleRuntime, NativeMutationGuard, NativeProjectGuard};
use codevalanche_projects::{ProjectsContext, ProjectsError, ProjectsResult};
use codevalanche_projects::files::AgentMutationScope;
use codevalanche_projects::registry::ProjectLifecycleScope;
use codevalanche_projects::recovery::{build_report, RecoveryHost, RecoveryStopReceipt, StopInventory};
use std::sync::atomic::{AtomicUsize,Ordering};

#[derive(Default)]
struct CurrentReservationHost { reads: AtomicUsize }
fn not_owned<T>() -> ProjectsResult<T> { Err(ProjectsError::new(503,"fn3_reservation_not_owned","fn3_reservation_not_owned")) }
impl LifecycleNativeHost for CurrentReservationHost {
    fn reserve_project(&self, _: &ProjectsContext, _: &ProjectLifecycleScope) -> ProjectsResult<Box<dyn NativeProjectGuard>> { panic!("metadata does not reserve a project") }
    fn reserve_mutation(&self, _: &ProjectsContext, _: &AgentMutationScope, _: &RunScope, _: &Value) -> ProjectsResult<Box<dyn NativeMutationGuard>> { not_owned() }
    fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> {
        self.reads.fetch_add(1,Ordering::SeqCst);
        not_owned()
    }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> { Ok(json!({"state":"available","files":[]})) }
    fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> StopInventory {
        StopInventory {scope:None,unavailable_reason:Some("fn3_custody_not_observed".into())}
    }
    fn stop_and_prove_closure(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<RecoveryStopReceipt> { not_owned() }
}

#[test]
fn t029_cold_authorized_finished_run_has_unknown_physical_liveness_without_a_current_reservation() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor),false);
    let request=rt.store.read_run(&run).unwrap().into_iter().find(|e|e["kind"]=="tool.requested").unwrap()["payload"].clone();
    operations::append_tool(&rt.store,&run,"tool.resolved",
        &json!({"toolCallId":request["toolCallId"],"capabilityId":request["capabilityId"],"providerId":request["providerId"],"output":{"assistantMessage":"Fixture completed answer"}}),
        &ctx.now,request["operation"]["ownerId"].as_str().unwrap(),request["operation"]["runtimeInstanceId"].as_str().unwrap()).unwrap();
    rt.store.append(&run,"run.finished",&json!({"reason":"fixture_completed"}),&ctx.now).unwrap();
    let NativeRuntime{store,services,clock,..}=Arc::try_unwrap(rt).ok().expect("single fixture runtime owner");
    let config=JournalConfig{root_dir:store.journal_root().into(),owner_id:store.owner_id().into(),external_key:None,created_at:ctx.now.clone()};
    drop(store);
    let cold=NativeRuntime::new(RuntimeStore::open(config).unwrap(),services,clock);
    let state=cold.state(&ctx,&run).unwrap().try_value().unwrap();
    assert_eq!(state["status"],"finished");
    let physical=Arc::new(CurrentReservationHost::default());
    let recovery=LifecycleRuntime{runtime:cold,host:physical.clone()};
    let liveness=recovery.liveness(&ctx.projects,Some(&run)).unwrap();
    assert_eq!(liveness,"unknown","absence of a process-local capability is not closure proof");
    assert_eq!(physical.reads.load(Ordering::SeqCst),0,"cold replay must not ask for a current-process reservation");
    let report=build_report(Some(&state),&liveness,&json!({"state":"available","files":[]}));
    assert_eq!(report["disposition"],"clean","immutable terminal state is distinct from physical closure");
    assert!(recovery.stop_run(&ctx.projects,&run).is_err(),"metadata recovery must not mint a stop capability");
}

#[test]
fn t029_current_owned_run_still_propagates_the_physical_reservation_refusal() {
    let (_temp,rt,ctx,run,_)=execution_fixture(Arc::new(CompletedActor),false);
    let physical=Arc::new(CurrentReservationHost::default());
    let recovery=LifecycleRuntime{runtime:rt,host:physical.clone()};
    assert_eq!(recovery.liveness(&ctx.projects,Some(&run)).unwrap_err().code,"fn3_reservation_not_owned");
    assert_eq!(physical.reads.load(Ordering::SeqCst),1);
}

#[test]
fn t029_native_finished_and_legacy_completed_are_at_rest_but_active_and_unknown_are_not() {
    let changed=json!({"state":"available","files":[]});
    for status in ["finished","completed","failed","cancelled","idle","external_diff_decided"] {
        let report=build_report(Some(&json!({"status":status,"toolCalls":[]})),"unknown",&changed);
        assert_eq!(report["disposition"],"clean","terminal vocabulary must include {status}");
        assert_eq!(report["availableActions"],json!([]));
    }
    // ui-1141 (9 Nov 2026): a run the log never ended, with no live worker
    // and no mark that a restart cut it, offers nothing: it opened a large
    // "could not tell" panel with End run on every start. A live worker still
    // reads as running, and an interrupted run is still offered.
    for status in ["running","waiting_approval","cancel_requested","unknown"] {
        let report=build_report(Some(&json!({"status":status,"toolCalls":[]})),"unknown",&changed);
        assert_eq!(report["disposition"],"clean","{status} with no live worker offers nothing");
        assert_eq!(report["availableActions"],json!([]));
        let live=build_report(Some(&json!({"status":status,"toolCalls":[]})),"worker_live",&changed);
        assert_eq!(live["disposition"],"still_running","{status} with a live worker is not at rest");
    }
    let cut=build_report(Some(&json!({"status":"interrupted","toolCalls":[]})),"unknown",&changed);
    assert_eq!(cut["disposition"],"interrupted");
    assert_eq!(cut["availableActions"],json!(["continue_safely","review_changes","end_run"]));
}

/// ui-1141 (9 Nov 2026): a run whose conversation went on after it is never
/// offered for recovery; the answer comes from the run index alone.
#[test]
fn a_run_whose_conversation_has_a_later_run_has_a_later_turn() {
    let (_temp, rt, ctx, _run, _) = execution_fixture(Arc::new(CompletedActor),false);
    let start=|conversation:&str|json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w","rootRef":"local:C:/w","conversationId":conversation},"goal":"x","permissionSnapshot":[]});
    rt.store.append("run_first","run.started",&start("conv_a"),&ctx.now).unwrap();
    rt.store.append("run_other","run.started",&start("conv_b"),&ctx.now).unwrap();
    rt.store.append("run_second","run.started",&start("conv_a"),&ctx.now).unwrap();
    let recovery=LifecycleRuntime{runtime:rt,host:Arc::new(CurrentReservationHost::default())};
    assert!(recovery.has_later_turn(&ctx.projects,"run_first").unwrap(),"conv_a went on after run_first");
    assert!(!recovery.has_later_turn(&ctx.projects,"run_second").unwrap(),"run_second is its conversation's last run");
    assert!(!recovery.has_later_turn(&ctx.projects,"run_other").unwrap(),"another conversation's run is not a later turn");
    assert!(!recovery.has_later_turn(&ctx.projects,"run_missing").unwrap());
}
