use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};
struct EmptyProjects;
impl ProjectsAuthority for EmptyProjects {
    fn resolve(&self, _: &AdmittedContext, _: &str) -> Result<Workspace> {
        Err(DomainError::new(403, "workspace_root_not_authorized"))
    }
    fn enumerate(&self, _: &AdmittedContext) -> Result<Vec<Workspace>> {
        Ok(vec![])
    }
}
struct NoExecution;
impl AgentExecution for NoExecution {
    fn start(&self, _: &ExecutionRequest) -> Result<ExecutionAccepted> {
        Err(DomainError::new(503, "native_agent_unavailable"))
    }
    fn cancel(&self, _: &AdmittedContext, _: &Workspace, _: &Value) -> Result<()> {
        Err(DomainError::new(503, "native_agent_unavailable"))
    }
    fn observe(
        &self,
        _: &AdmittedContext,
        _: &Workspace,
        _: &codevalanche_automation_delivery::DeliveryLeaseV1,
    ) -> Result<ExecutionObservation> {
        Err(DomainError::new(503, "native_agent_unavailable"))
    }
}
struct NativeBeat(AtomicUsize);
impl BeatCollaborator for NativeBeat {
    fn housekeeping(&self, _: &AdmittedContext) -> Result<()> {
        Ok(())
    }
    fn reconcile_archive(&self, _: &AdmittedContext, _: i64) -> Result<Value> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(json!({"archived":0,"considered":0}))
    }
    fn background_health(&self) -> Value {
        json!({"running":true})
    }
}
#[test]
fn native_beat_thread_gets_admitted_identity_each_time_and_stops() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&root).unwrap();
    let beat = Arc::new(NativeBeat(AtomicUsize::new(0)));
    let domain = Arc::new(
        AutomationDomain::open(
            root.join("profile"),
            Arc::new(EmptyProjects),
            Arc::new(NoExecution),
            beat.clone(),
        )
        .unwrap(),
    );
    let admissions = Arc::new(AtomicUsize::new(0));
    let counter = admissions.clone();
    let provider = Arc::new(move || {
        counter.fetch_add(1, Ordering::SeqCst);
        Ok(AdmittedContext {
            tenant_id: "tenant".into(),
            session_id: "native-scheduler-admission".into(),
            user_id: "local-user".into(),
        })
    });
    let service =
        AutomationBeatService::start(domain, provider, Duration::from_millis(10)).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(2);
    while beat.0.load(Ordering::SeqCst) < 2 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    service.stop().unwrap();
    let count = beat.0.load(Ordering::SeqCst);
    assert!(count >= 2);
    assert_eq!(admissions.load(Ordering::SeqCst), count);
    std::thread::sleep(Duration::from_millis(30));
    assert_eq!(beat.0.load(Ordering::SeqCst), count);
    std::fs::remove_dir_all(root).unwrap();
}
