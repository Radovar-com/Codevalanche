//! Scheduled work that was due must not be lost because of something its owner
//! did not do to it: another project's damaged file, or the PC opened in
//! another time zone.
use codevalanche_automation_delivery::DeliveryLeaseV1;
use codevalanche_automations_domain::*;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};

struct Projects(Mutex<Vec<Workspace>>);
impl ProjectsAuthority for Projects {
    fn resolve(&self, _: &AdmittedContext, root: &str) -> Result<Workspace> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|w| w.root == root)
            .cloned()
            .ok_or_else(|| DomainError::new(403, "workspace_root_not_authorized"))
    }
    fn enumerate(&self, _: &AdmittedContext) -> Result<Vec<Workspace>> {
        Ok(self.0.lock().unwrap().clone())
    }
}

/// Every start is finished by the next look at it.
#[derive(Default)]
struct Agent(Mutex<Vec<ExecutionRequest>>);
impl AgentExecution for Agent {
    fn start(&self, r: &ExecutionRequest) -> Result<ExecutionAccepted> {
        self.0.lock().unwrap().push(r.clone());
        Ok(ExecutionAccepted {
            conversation_id: None,
            agent_run_id: format!("agent-{}", r.lease.run_id),
            run_metadata: Default::default(),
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
        Ok(ExecutionObservation::Terminal(Box::new(
            ExecutionTerminal {
                run_id: lease.run_id.clone(),
                delivery_id: lease.delivery_id.clone(),
                outcome: codevalanche_automation_delivery::CompletionOutcomeV1::Success,
                effect_proof_id: format!("done:{}", lease.run_id),
                selected_model_id: "model-exact".into(),
                run_metadata: Default::default(),
                summary: Some("done".into()),
                findings: vec![],
                changed_paths: vec![],
                pending_diff_approval_id: None,
            },
        )))
    }
}
struct Beat;
impl BeatCollaborator for Beat {
    fn housekeeping(&self, _: &AdmittedContext) -> Result<()> {
        Ok(())
    }
    fn reconcile_archive(&self, _: &AdmittedContext, _: i64) -> Result<Value> {
        Ok(json!({}))
    }
    fn background_health(&self) -> Value {
        json!({})
    }
}

struct World {
    dir: PathBuf,
    projects: Arc<Projects>,
    agent: Arc<Agent>,
    context: AdmittedContext,
}
impl Drop for World {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}
impl World {
    fn new(names: &[&str], zone: &str) -> Self {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("tests/.tmp")
            .join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let workspaces = names
            .iter()
            .map(|name| Workspace {
                id: (*name).into(),
                root: dir.join(name).join("code").to_string_lossy().into(),
                metadata_root: dir.join(name).join("metadata"),
                time_zone: zone.into(),
            })
            .collect();
        Self {
            dir,
            projects: Arc::new(Projects(Mutex::new(workspaces))),
            agent: Arc::default(),
            context: AdmittedContext {
                tenant_id: "tenant".into(),
                session_id: "s".into(),
                user_id: "local-user".into(),
            },
        }
    }
    /// The app started (again) over the same files.
    fn open(&self) -> AutomationDomain {
        AutomationDomain::open(
            self.dir.join("profile"),
            self.projects.clone(),
            self.agent.clone(),
            Arc::new(Beat),
        )
        .unwrap()
    }
    fn project(&self, index: usize) -> Workspace {
        self.projects.0.lock().unwrap()[index].clone()
    }
    fn move_to(&self, zone: &str) {
        self.projects
            .0
            .lock()
            .unwrap()
            .iter_mut()
            .for_each(|w| w.time_zone = zone.into());
    }
    fn daily_at_nine(
        &self,
        domain: &AutomationDomain,
        w: &Workspace,
        misfire: &str,
        now: i64,
    ) -> String {
        let made = self.post(domain, "", json!({"workspaceRoot":w.root,"name":"job","instructions":"check","modelId":"model-exact","connectionId":"account-exact",
            "harnessId":"grok","trigger":{"type":"schedule","preset":"daily","time":"9:00"},"misfirePolicy":misfire,"enabled":true}), now);
        assert_eq!(made.status, 200, "{}", made.body);
        made.body["automation"]["id"].as_str().unwrap().into()
    }
    fn post(
        &self,
        domain: &AutomationDomain,
        suffix: &str,
        body: Value,
        now: i64,
    ) -> RouteResponse {
        domain.handle(RouteRequest {
            context: self.context.clone(),
            method: "POST".into(),
            path: format!("/api/codevalanche-desktop/automations{suffix}"),
            query: vec![],
            body,
            now_ms: now,
        })
    }
    fn starts(&self) -> Vec<(String, String)> {
        self.agent
            .0
            .lock()
            .unwrap()
            .iter()
            .map(|r| {
                (
                    r.workspace.id.clone(),
                    r.run["scheduledFor"]
                        .as_str()
                        .unwrap_or("manual")
                        .to_owned(),
                )
            })
            .collect()
    }
}
fn at(text: &str) -> i64 {
    millis(text).unwrap()
}

#[test]
fn a_damaged_file_in_one_project_does_not_stop_the_other_projects_schedules() {
    for (damaged, healthy) in [(0, 1), (1, 0)] {
        let world = World::new(&["a", "b"], "UTC");
        let domain = world.open();
        let created = at("2026-08-10T08:00:00Z");
        let (bad, good) = (world.project(damaged), world.project(healthy));
        world.daily_at_nine(&domain, &bad, "run_once", created);
        let id = world.daily_at_nine(&domain, &good, "run_once", created);
        domain.run_beat(&world.context, created + 60_000).unwrap();
        let file = bad.metadata_root.join("automations/automations.json");
        let whole = std::fs::read(&file).unwrap();
        std::fs::write(&file, "[{").unwrap();

        // The slot comes; the damage is still reported, never hidden.
        let due = at("2026-08-10T09:00:30Z");
        assert_eq!(
            domain.run_beat(&world.context, due).unwrap_err().code,
            "automation_ledger_invalid"
        );
        assert_eq!(
            world.starts(),
            [(good.id.clone(), "2026-08-10T09:00:00.000Z".to_owned())],
            "the healthy project's task ran"
        );
        assert_eq!(
            domain.scheduler_health().unwrap()["lastTickError"]["code"],
            "automation_ledger_invalid"
        );
        // Its result is recorded, the next beats and a restart start nothing twice.
        domain.poll(&world.context, due + 20_000).unwrap_err();
        assert!(domain.custody_snapshot().unwrap().active.is_none());
        domain.run_beat(&world.context, due + 60_000).unwrap_err();
        drop(domain);
        let domain = world.open();
        domain.run_beat(&world.context, due + 120_000).unwrap_err();
        assert_eq!(world.starts().len(), 1);
        // The owner's own start in the healthy project works too.
        let started = world.post(
            &domain,
            &format!("/{id}/run"),
            json!({"workspaceRoot":good.root}),
            due + 130_000,
        );
        assert_eq!(started.status, 200, "{}", started.body);

        // Repaired, the other project still owes its slot, once.
        std::fs::write(&file, whole).unwrap();
        for minutes in 3..6 {
            domain
                .run_beat(&world.context, due + minutes * 60_000)
                .unwrap();
        }
        let of_bad: Vec<_> = world
            .starts()
            .into_iter()
            .filter(|(project, _)| *project == bad.id)
            .collect();
        assert_eq!(
            of_bad,
            [(bad.id.clone(), "2026-08-10T09:00:00.000Z".to_owned())]
        );
    }
}

#[test]
fn a_slot_missed_while_closed_still_runs_once_when_the_app_opens_in_another_time_zone() {
    // East and west of where the task was due at 9:00 (06:00Z).
    for zone in ["Asia/Tokyo", "Europe/London", "America/New_York"] {
        let world = World::new(&["a"], "Europe/Helsinki");
        let w = world.project(0);
        let domain = world.open();
        world.daily_at_nine(&domain, &w, "run_once", at("2026-08-10T04:00:00Z"));
        domain
            .run_beat(&world.context, at("2026-08-10T04:01:00Z"))
            .unwrap();
        drop(domain);

        world.move_to(zone);
        let domain = world.open();
        let opened = at("2026-08-10T07:30:00Z");
        domain.run_beat(&world.context, opened).unwrap();
        assert_eq!(
            world.starts(),
            [("a".to_owned(), "2026-08-10T06:00:00.000Z".to_owned())],
            "{zone}: the missed 9:00 is caught up"
        );
        // Again, and after a restart: not twice.
        domain.run_beat(&world.context, opened + 60_000).unwrap();
        drop(domain);
        world
            .open()
            .run_beat(&world.context, opened + 120_000)
            .unwrap();
        assert_eq!(world.starts().len(), 1, "{zone}");
    }
}

#[test]
fn a_slot_that_ran_does_not_run_again_because_the_time_zone_changed() {
    let world = World::new(&["a"], "Europe/Helsinki");
    let w = world.project(0);
    let domain = world.open();
    world.daily_at_nine(&domain, &w, "run_once", at("2026-08-10T04:00:00Z"));
    domain
        .run_beat(&world.context, at("2026-08-10T06:00:10Z"))
        .unwrap();
    domain
        .run_beat(&world.context, at("2026-08-10T06:01:10Z"))
        .unwrap();
    assert_eq!(world.starts().len(), 1);
    // 13:00 in London: that day's 9:00 there passed too, and it is done.
    world.move_to("Europe/London");
    domain
        .run_beat(&world.context, at("2026-08-10T12:00:00Z"))
        .unwrap();
    domain
        .run_beat(&world.context, at("2026-08-10T12:01:00Z"))
        .unwrap();
    assert_eq!(world.starts().len(), 1);
}

#[test]
fn a_task_that_skips_what_it_missed_says_so_after_a_time_zone_change() {
    let world = World::new(&["a"], "Europe/Helsinki");
    let w = world.project(0);
    let domain = world.open();
    world.daily_at_nine(&domain, &w, "skip", at("2026-08-10T04:00:00Z"));
    domain
        .run_beat(&world.context, at("2026-08-10T04:01:00Z"))
        .unwrap();
    world.move_to("Asia/Tokyo");
    let beat = domain
        .run_beat(&world.context, at("2026-08-10T07:30:00Z"))
        .unwrap();
    assert_eq!(beat["skipped"][0]["skipReason"], "misfire_policy", "{beat}");
    assert!(world.starts().is_empty());
}
