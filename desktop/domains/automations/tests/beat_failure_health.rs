//! A beat that fails is visible in the scheduler health.
//!
//! The shell's beat (`agents_automations::Owner::beat`) calls `run_beat` and
//! kept only an HTTP status of a failure. Nothing wrote `lastTickError`, so
//! the Automations page went on showing a healthy scheduler with an ever older
//! "last check". The owner's decision D-R11-1 for a large step back of the
//! clock (refuse, and say why and when work resumes) needs `lastTickError`
//! with `code: "clock_regressed"` and `resumeAt`; neither ever reached it.
use codevalanche_automation_delivery::DeliveryLeaseV1;
use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};

const NOW: i64 = 1_800_000_000_000;
const HOUR: i64 = 3_600_000;

thread_local! { static ENUMERATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }
struct Projects(Workspace);
impl ProjectsAuthority for Projects {
    fn resolve(&self, _: &AdmittedContext, r: &str) -> Result<Workspace> {
        if r == self.0.root {
            Ok(self.0.clone())
        } else {
            Err(DomainError::new(403, "workspace_root_not_authorized"))
        }
    }
    fn enumerate(&self, _: &AdmittedContext) -> Result<Vec<Workspace>> {
        ENUMERATIONS.set(ENUMERATIONS.get() + 1);
        Ok(vec![self.0.clone()])
    }
}
struct Agent;
impl AgentExecution for Agent {
    fn start(&self, r: &ExecutionRequest) -> Result<ExecutionAccepted> {
        Ok(ExecutionAccepted {
            conversation_id: None,
            agent_run_id: format!("agent-{}", r.lease.run_id),
            run_metadata: serde_json::Map::new(),
        })
    }
    fn cancel(&self, _: &AdmittedContext, _: &Workspace, _: &Value) -> Result<()> {
        Ok(())
    }
    fn observe(
        &self,
        _: &AdmittedContext,
        _: &Workspace,
        _: &DeliveryLeaseV1,
    ) -> Result<ExecutionObservation> {
        Ok(ExecutionObservation::Unknown)
    }
}
struct Beat;
impl BeatCollaborator for Beat {
    fn housekeeping(&self, _: &AdmittedContext) -> Result<()> {
        Ok(())
    }
    fn reconcile_archive(&self, _: &AdmittedContext, _: i64) -> Result<Value> {
        Ok(json!({"archived":0,"considered":0}))
    }
    fn background_health(&self) -> Value {
        json!({})
    }
}

struct Dir(PathBuf);
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn domain() -> (Dir, AutomationDomain, AdmittedContext) {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&dir).unwrap();
    let workspace = Workspace {
        id: "w".into(),
        root: dir.join("code").to_string_lossy().into(),
        metadata_root: dir.join("metadata"),
        time_zone: "Europe/Helsinki".into(),
    };
    let domain = AutomationDomain::open(
        dir.join("profile"),
        Arc::new(Projects(workspace)),
        Arc::new(Agent),
        Arc::new(Beat),
    )
    .unwrap();
    let context = AdmittedContext {
        tenant_id: "tenant".into(),
        session_id: "native-scheduler".into(),
        user_id: "local-user".into(),
    };
    (Dir(dir), domain, context)
}

#[test]
fn empty_beat_maintains_the_project_in_one_survey() {
    let (dir, d, c) = domain();
    for now in [NOW, NOW + 60_000] {
        ENUMERATIONS.set(0);
        let report = d.run_beat(&c, now).unwrap();
        assert_eq!(report["workspacesScanned"], 1);
        assert_eq!(report["automationsConsidered"], 0);
        assert_eq!(report["runningCount"], 0);
        assert_eq!(d.custody_snapshot().unwrap().clock_high_water_ms, now);
        assert!(dir.0.join("metadata").is_dir());
        assert_eq!(ENUMERATIONS.get(), 1);
    }
}

#[test]
fn idle_delivery_poll_checks_the_clock_without_opening_project_stores() {
    let (dir, d, c) = domain();
    assert_eq!(d.poll(&c, NOW).unwrap(), 0);
    assert_eq!(d.custody_snapshot().unwrap().clock_high_water_ms, NOW);
    assert!(!dir.0.join("metadata").exists(), "idle poll opened a project");
    assert_eq!(d.poll(&c, NOW - 2 * HOUR).unwrap_err().code, "clock_regressed");
    d.run_beat(&c, NOW + 60_000).unwrap();
    assert!(dir.0.join("metadata").is_dir(), "beat must still maintain stores");
}

#[test]
fn a_beat_refused_for_a_clock_step_back_says_so_and_when_it_resumes() {
    let (_dir, d, c) = domain();
    d.run_beat(&c, NOW).unwrap();
    assert!(d.scheduler_health().unwrap()["lastTickError"].is_null());

    // The wall clock steps back two hours (a corrected wrong clock).
    let refused = d.run_beat(&c, NOW - 2 * HOUR).unwrap_err();
    assert_eq!(refused.code, "clock_regressed");
    let health = d.scheduler_health().unwrap();
    assert_eq!(
        health["lastTickError"],
        json!({"code":"clock_regressed","at":iso(NOW - 2 * HOUR).unwrap(),"resumeAt":iso(NOW).unwrap()}),
        "{health}"
    );

    // Once the clock passes the mark again the next beat clears it.
    d.run_beat(&c, NOW + 60_000).unwrap();
    assert!(d.scheduler_health().unwrap()["lastTickError"].is_null());
}
