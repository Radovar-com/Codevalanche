//! T028: Projects ingress supplies RFC3339 sub-millisecond observer time;
//! persisted worker lease timestamps retain their strict canonical format.
include!("support/run_runtime.rs");
use codevalanche_agent_durable_writer::worker_leases::{valid_snapshot, WorkerLeases};
use codevalanche_agent_runtime::runtime::lifecycle::{LifecycleNativeHost, LifecycleRuntime, NativeMutationGuard, NativeProjectGuard};
use codevalanche_projects::{ProjectsContext, ProjectsResult};
use codevalanche_projects::files::AgentMutationScope;
use codevalanche_projects::recovery::{RecoveryHost, RecoveryStopReceipt, StopInventory};
use codevalanche_projects::registry::ProjectLifecycleScope;

struct RecoveryPhysicalHost;
impl LifecycleNativeHost for RecoveryPhysicalHost {
    fn reserve_project(&self, _: &ProjectsContext, _: &ProjectLifecycleScope) -> ProjectsResult<Box<dyn NativeProjectGuard>> { panic!("not used by read-only liveness") }
    fn reserve_mutation(&self, _: &ProjectsContext, _: &AgentMutationScope, _: &RunScope, _: &Value) -> ProjectsResult<Box<dyn NativeMutationGuard>> { panic!("not used by read-only liveness") }
    fn liveness(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<String> { Ok("unknown".into()) }
    fn changed_files(&self, _: &ProjectsContext, _: Option<&str>) -> ProjectsResult<Value> { panic!("not used by read-only liveness") }
    fn stop_inventory(&self, _: &ProjectsContext, _: Option<&str>) -> StopInventory { panic!("not used by read-only liveness") }
    fn stop_and_prove_closure(&self, _: &ProjectsContext, _: &str) -> ProjectsResult<RecoveryStopReceipt> { panic!("not used by read-only liveness") }
}

#[test]
fn t028_session_recovery_accepts_submillisecond_observer_time() {
    let (_temp, rt, ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let leases = WorkerLeases::current(rt.store.journal_root()).unwrap();
    let lease = leases.claim(&run, rt.store.owner_id(), "fixture_runtime", "2026-11-06T00:00:00.123Z").unwrap();
    assert!(valid_snapshot(&lease));
    let service = LifecycleRuntime { runtime: rt, host: Arc::new(RecoveryPhysicalHost) };
    for now in ["2026-11-06T00:00:00.1234567Z", "2026-11-06T02:00:00.1234567+02:00", "2026-11-06T00:00:00.123Z"] {
        let mut observer = ctx.projects.clone();
        observer.now = now.into();
        assert_eq!(service.liveness(&observer, Some(&run)).unwrap(), "worker_live",
            "valid ingress observer time must be normalized before the canonical lease boundary");
    }
    leases.release(&lease).unwrap();
}

#[test]
fn t028_observer_normalization_does_not_relax_persisted_lease_validation() {
    let (_temp, rt, _ctx, run, _) = execution_fixture(Arc::new(CompletedActor), false);
    let leases = WorkerLeases::current(rt.store.journal_root()).unwrap();
    let lease = leases.claim(&run, rt.store.owner_id(), "fixture_runtime", "2026-11-06T00:00:00.123Z").unwrap();
    assert!(valid_snapshot(&lease));
    for invalid in ["2026-11-06T00:00:00.1234567Z", "2026-11-06T02:00:00.123+02:00", "not-a-timestamp"] {
        let mut changed = lease.clone();
        changed["heartbeatAt"] = json!(invalid);
        assert!(!valid_snapshot(&changed), "persisted lease values must still be canonical UTC milliseconds");
    }
    leases.release(&lease).unwrap();
}
