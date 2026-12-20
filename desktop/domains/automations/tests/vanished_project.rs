//! A delivery whose project disappears while it is leased.
//!
//! Project deletion refuses while a delivery is leased, but the check and the
//! deletion are not atomic: a beat can claim a due slot of the project in
//! between, its start is refused by the deletion's quiescence reservation, and
//! the registration is then removed. From then on no registered project names
//! the lease's folder. The poll answered that, once the lease expired, with
//! `automation_active_workspace_reconciliation_required` on every beat and
//! never reached the expiry reconciliation, so the one global lease stayed
//! taken forever (it is persisted, a restart does not help): no automation of
//! any project ran again, scheduled or "Run now".
use codevalanche_automation_delivery::DeliveryLeaseV1;
use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};

const NOW: i64 = 1_800_000_000_000;

struct Projects {
    a: Workspace,
    b: Workspace,
    a_gone: AtomicBool,
}
impl Projects {
    fn live(&self) -> Vec<Workspace> {
        if self.a_gone.load(Ordering::SeqCst) {
            vec![self.b.clone()]
        } else {
            vec![self.a.clone(), self.b.clone()]
        }
    }
}
impl ProjectsAuthority for Projects {
    fn resolve(&self, c: &AdmittedContext, r: &str) -> Result<Workspace> {
        if c.tenant_id != "tenant" {
            return Err(DomainError::new(403, "workspace_root_not_authorized"));
        }
        self.live()
            .into_iter()
            .find(|w| w.root == r)
            .ok_or_else(|| DomainError::new(403, "workspace_root_not_authorized"))
    }
    fn enumerate(&self, c: &AdmittedContext) -> Result<Vec<Workspace>> {
        if c.tenant_id != "tenant" {
            return Err(DomainError::new(403, "workspace_root_not_authorized"));
        }
        Ok(self.live())
    }
}

/// What the agent owner knows about a delivery once its project is gone.
#[derive(Clone, Copy, PartialEq)]
enum Unregistered {
    /// Nothing, like the trait's default: the lease is kept (fail closed).
    Unknown,
    Absent,
    Running,
}

struct Agent {
    starts: Mutex<Vec<String>>,
    unregistered: Unregistered,
}
impl AgentExecution for Agent {
    fn start(&self, r: &ExecutionRequest) -> Result<ExecutionAccepted> {
        self.starts.lock().unwrap().push(r.lease.run_id.clone());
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
        lease: &DeliveryLeaseV1,
    ) -> Result<ExecutionObservation> {
        Ok(ExecutionObservation::Running {
            agent_run_id: format!("agent-{}", lease.run_id),
            conversation_id: None,
        })
    }
    fn observe_unregistered(
        &self,
        c: &AdmittedContext,
        lease: &DeliveryLeaseV1,
    ) -> Result<ExecutionObservation> {
        match self.unregistered {
            Unregistered::Unknown => Ok(ExecutionObservation::Unknown),
            Unregistered::Absent => Ok(ExecutionObservation::Absent {
                proof_id: format!("native-run-absent:{}:{}", c.tenant_id, lease.run_id),
            }),
            Unregistered::Running => Ok(ExecutionObservation::Running {
                agent_run_id: format!("agent-{}", lease.run_id),
                conversation_id: None,
            }),
        }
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
        json!({"running":false})
    }
}

struct World {
    dir: PathBuf,
    domain: AutomationDomain,
    projects: Arc<Projects>,
    agent: Arc<Agent>,
    context: AdmittedContext,
}
impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
fn world(unregistered: Unregistered) -> World {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests/.tmp")
        .join(uuid::Uuid::new_v4().to_string());
    std::fs::create_dir_all(&dir).unwrap();
    let workspace = |name: &str| Workspace {
        id: name.into(),
        root: dir.join(name).join("code").to_string_lossy().into(),
        metadata_root: dir.join(name).join("metadata"),
        time_zone: "Europe/Helsinki".into(),
    };
    let projects = Arc::new(Projects {
        a: workspace("a"),
        b: workspace("b"),
        a_gone: AtomicBool::new(false),
    });
    let agent = Arc::new(Agent {
        starts: Mutex::new(vec![]),
        unregistered,
    });
    let domain = AutomationDomain::open(
        dir.join("profile"),
        projects.clone(),
        agent.clone(),
        Arc::new(Beat),
    )
    .unwrap();
    World {
        dir,
        domain,
        projects,
        agent,
        context: AdmittedContext {
            tenant_id: "tenant".into(),
            session_id: "admitted-by-131".into(),
            user_id: "local-user".into(),
        },
    }
}
fn request(w: &World, method: &str, path: &str, body: Value, now: i64) -> RouteResponse {
    w.domain.handle(RouteRequest {
        context: w.context.clone(),
        method: method.into(),
        path: path.into(),
        query: vec![],
        body,
        now_ms: now,
    })
}
fn create(w: &World, workspace: &Workspace) -> String {
    let created = request(
        w,
        "POST",
        "/api/codevalanche-desktop/automations",
        json!({"workspaceRoot":workspace.root,"name":"job","instructions":"check","modelId":"model-exact","connectionId":"account-exact","harnessId":"grok","trigger":{"type":"manual"},"enabled":false}),
        NOW,
    );
    assert_eq!(created.status, 200, "{}", created.body);
    created.body["automation"]["id"].as_str().unwrap().into()
}
fn run_now(w: &World, workspace: &Workspace, id: &str, now: i64) -> RouteResponse {
    request(
        w,
        "POST",
        &format!("/api/codevalanche-desktop/automations/{id}/run"),
        json!({"workspaceRoot":workspace.root}),
        now,
    )
}
/// A's delivery is leased, then A's project is deleted.
fn leased_then_deleted(w: &World) -> String {
    let (a, b) = (w.projects.a.clone(), w.projects.b.clone());
    let in_a = create(w, &a);
    let in_b = create(w, &b);
    assert_eq!(run_now(w, &a, &in_a, NOW + 1).status, 200);
    assert!(w.domain.custody_snapshot().unwrap().active.is_some());
    w.projects.a_gone.store(true, Ordering::SeqCst);
    in_b
}

#[test]
fn a_delivery_whose_project_was_deleted_releases_the_global_lease_once_nothing_survives() {
    let w = world(Unregistered::Absent);
    let in_b = leased_then_deleted(&w);
    let b = w.projects.b.clone();

    // Inside the lease nothing is decided yet.
    w.domain.poll(&w.context, NOW + 20_000).unwrap();
    assert!(w.domain.custody_snapshot().unwrap().active.is_some());

    // After it, the owner proves no execution survives: the lease ends.
    w.domain
        .poll(&w.context, NOW + 61_001)
        .expect("a vanished project must not wedge the scheduler");
    assert!(w.domain.custody_snapshot().unwrap().active.is_none());

    // Every other project's automations run again.
    let other = run_now(&w, &b, &in_b, NOW + 62_000);
    assert_eq!(other.status, 200, "{}", other.body);
    assert_eq!(w.agent.starts.lock().unwrap().len(), 2);
    let tick = w.domain.tick(&w.context, NOW + 63_000).unwrap();
    assert!(tick["ok"] == true, "{tick}");
}

#[test]
fn a_vanished_project_keeps_the_lease_while_its_run_may_still_be_alive() {
    for unregistered in [Unregistered::Running, Unregistered::Unknown] {
        let w = world(unregistered);
        let in_b = leased_then_deleted(&w);
        let b = w.projects.b.clone();
        let refused = w.domain.poll(&w.context, NOW + 61_001).unwrap_err();
        assert_eq!(refused.code, "automation_active_workspace_reconciliation_required");
        assert!(w.domain.custody_snapshot().unwrap().active.is_some());
        assert_eq!(run_now(&w, &b, &in_b, NOW + 62_000).status, 503);
        assert_eq!(w.agent.starts.lock().unwrap().len(), 1, "no second execution");
    }
}
