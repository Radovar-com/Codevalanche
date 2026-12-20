//! A coordinator can enter and settle between two shell polls. Exercise the
//! actual Missions cache, SQLite store, native summary and workspace publisher.
use codevalanche_missions::{CoordinatorTurn, Missions, MissionsResult, MissionsStore, Observation, Phase, Ports, Project, RunStart};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{collections::HashMap, sync::{atomic::{AtomicUsize, Ordering}, Arc, Mutex}};

struct Publisher {
    projects: ProjectsContext,
    store: MissionsStore,
    observations: Mutex<HashMap<String, Observation>>,
    changes: AtomicUsize,
}
impl Publisher {
    fn phase(&self, run: &str, phase: Phase) {
        self.observations.lock().unwrap().insert(run.into(), Observation { phase, answer: String::new(), error: (phase == Phase::Failed).then(|| "fixture provider refused".into()), seq: 1 });
    }
}
impl Ports for Publisher {
    fn now_ms(&self) -> i64 { 1_794_532_830_290 }
    fn create_conversation(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> { unreachable!("no new worker") }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> { unreachable!("no checkout") }
    fn start_run(&self, _: &Project, _: &RunStart) -> MissionsResult<String> { unreachable!("no native launch") }
    fn observe(&self, run: &str) -> Option<Observation> { self.observations.lock().unwrap().get(run).cloned() }
    fn steer(&self, _: &str, _: &str) -> bool { unreachable!("no steer") }
    fn cancel(&self, _: &str) { unreachable!("no cancellation") }
    fn post(&self, _: &Project, _: &str, _: &str) -> MissionsResult<()> { unreachable!("no transcript mutation") }
    fn append_memory(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> { unreachable!("no memory write") }
    fn changed(&self, project: &Project) {
        // The same native functions and fresh durable reads ShellPorts uses;
        // only run observation is controlled, never the projection or manifest.
        let project = self.store.project(&project.workspace_id).unwrap().unwrap();
        let agents = self.store.agents(&project.workspace_id).unwrap();
        let busy = project.coordinator_run_id.as_deref().and_then(|run| self.observe(run))
            .is_some_and(|seen| matches!(seen.phase, Phase::Running | Phase::Waiting | Phase::QuotaPaused));
        let summary = codevalanche_missions::views::summary(&project, &agents, busy);
        registry::set_coordinator_summary(&self.projects, &project.workspace_id, Some(&summary)).unwrap();
        self.changes.fetch_add(1, Ordering::SeqCst);
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    missions: Missions,
    ports: Arc<Publisher>,
    workspace: String,
}
impl Fixture {
    fn new() -> Self {
        let root = std::env::var_os("FN3_TEST_ROOT").expect("owned FN3_TEST_ROOT required");
        let temp = tempfile::tempdir_in(root).unwrap();
        let projects = ProjectsContext { storage_root: temp.path().join("projects"), profile_dir: temp.path().join("profile"), home_dir: temp.path().join("home"),
            tenant_id: "local-dev".into(), owner_id: "summary-owner".into(), now: "2026-11-13T01:20:28.972Z".into(), authorization: None };
        let workspace = registry::handle(&projects, "POST", None, &Default::default(), &json!({"name":"Fast coordinator summary"})).unwrap()["workspace"]["id"].as_str().unwrap().to_owned();
        let (database, _) = codevalanche_store::Store::open(temp.path().join("missions.sqlite"), codevalanche_store::StoreOptions { backup_interval: None, ..Default::default() }).unwrap();
        let store = MissionsStore::new(Arc::new(database));
        let ports = Arc::new(Publisher { projects, store: store.clone(), observations: Mutex::default(), changes: AtomicUsize::new(0) });
        let missions = Missions::new(store, ports.clone());
        missions.open_coordinator(&workspace, "local-dev", "summary-owner", "coordinator").unwrap();
        ports.phase("previous", Phase::Finished);
        let fixture = Self { _temp: temp, missions, ports, workspace };
        fixture.turn("previous");
        fixture.missions.store.insert_agents((0..2).map(|n| codevalanche_missions::NewAgent {
            agent_id: format!("worker-{n}"), workspace_id: fixture.workspace.clone(), conversation_id: format!("conversation-{n}"), title: format!("Worker {n}"), instructions: "Already completed".into(),
            state: codevalanche_missions::AgentState::Idle, worktree_path: None,
        }).collect()).unwrap();
        fixture.missions.tick(&fixture.workspace).unwrap(); // The steady poll cached idle.
        assert_eq!(fixture.summary()["working"], false);
        fixture
    }
    fn turn(&self, run: &str) {
        self.missions.on_coordinator_turn(CoordinatorTurn { workspace_id: self.workspace.clone(), tenant_id: "local-dev".into(), owner_id: "summary-owner".into(), coordinator_conversation_id: "coordinator".into(),
            run_id: run.into(), model_id: None, words: "Continue the project".into(), by_missions: false }).unwrap();
    }
    fn summary(&self) -> Value { registry::get(&self.ports.projects, &self.workspace).unwrap()["coordinatorSummary"].clone() }
    fn fast_terminal(&self, phase: Phase) {
        self.ports.phase("fast", Phase::Running);
        self.turn("fast"); // Publishes true outside the poll.
        let active = self.summary();
        assert_eq!(active["working"], true);
        assert_eq!(active["counts"]["notVerified"], 2);
        assert_eq!(active["counts"]["working"], 0);
        let project = self.missions.store.project(&self.workspace).unwrap().unwrap();
        self.ports.phase("fast", phase); // No poll ever observed Running.
        self.missions.tick(&self.workspace).unwrap();
        let settled = self.summary();
        assert_eq!(settled["working"], false, "a published active turn must settle even when its whole native activity window was between polls: {active} -> {settled}");
        assert!(settled["sourceRevision"].as_u64().unwrap() > active["sourceRevision"].as_u64().unwrap());
        let after = self.missions.store.project(&self.workspace).unwrap().unwrap();
        assert_eq!(after.lifecycle, codevalanche_missions::Lifecycle::Active);
        assert_eq!(after.settings, project.settings);
        assert_eq!(after.coordinator_run_id.as_deref(), Some("fast"));
        let changes = self.ports.changes.load(Ordering::SeqCst);
        self.missions.tick(&self.workspace).unwrap();
        assert_eq!(self.summary(), settled, "steady idle does not republish or manufacture activity");
        assert_eq!(self.ports.changes.load(Ordering::SeqCst), changes);
        assert_eq!(self.missions.store.project(&self.workspace).unwrap().unwrap(), after);
    }
}

#[test]
fn fast_failed_coordinator_clears_the_actual_persisted_sidebar_summary() { Fixture::new().fast_terminal(Phase::Failed); }
#[test]
fn fast_finished_coordinator_clears_the_actual_persisted_sidebar_summary() { Fixture::new().fast_terminal(Phase::Finished); }
#[test]
fn fast_cancelled_coordinator_clears_the_actual_persisted_sidebar_summary() { Fixture::new().fast_terminal(Phase::Cancelled); }

#[test]
fn a_long_coordinator_turn_stays_active_until_its_actual_terminal_poll() {
    let f = Fixture::new();
    f.ports.phase("long", Phase::Running); f.turn("long");
    f.missions.tick(&f.workspace).unwrap();
    let active = f.summary(); assert_eq!(active["working"], true);
    let changes = f.ports.changes.load(Ordering::SeqCst);
    f.missions.tick(&f.workspace).unwrap();
    assert_eq!(f.summary(), active); assert_eq!(f.ports.changes.load(Ordering::SeqCst), changes);
    f.ports.phase("long", Phase::Failed); f.missions.tick(&f.workspace).unwrap();
    assert_eq!(f.summary()["working"], false);
}

#[test]
fn an_old_terminal_run_does_not_settle_the_new_current_coordinator() {
    let f = Fixture::new();
    f.ports.phase("old", Phase::Running); f.turn("old");
    f.ports.phase("old", Phase::Failed);
    f.ports.phase("current", Phase::Running); f.turn("current");
    f.missions.tick(&f.workspace).unwrap();
    assert_eq!(f.summary()["working"], true);
    assert_eq!(f.missions.store.project(&f.workspace).unwrap().unwrap().coordinator_run_id.as_deref(), Some("current"));
    f.ports.phase("current", Phase::Finished); f.missions.tick(&f.workspace).unwrap();
    assert_eq!(f.summary()["working"], false);
}

#[test]
fn replaying_the_same_active_turn_does_not_invalidate_each_steady_poll() {
    let f = Fixture::new();
    f.ports.phase("same", Phase::Running); f.turn("same");
    f.missions.tick(&f.workspace).unwrap();
    f.turn("same");
    let before = f.missions.store.project(&f.workspace).unwrap().unwrap();
    let summary = f.summary();
    let changes = f.ports.changes.load(Ordering::SeqCst);
    f.missions.tick(&f.workspace).unwrap();
    assert_eq!(f.summary(), summary);
    assert_eq!(f.missions.store.project(&f.workspace).unwrap().unwrap(), before);
    assert_eq!(f.ports.changes.load(Ordering::SeqCst), changes);
}

#[test]
fn a_failed_coordinator_does_not_hide_a_worker_that_is_actually_running() {
    let f = Fixture::new();
    f.ports.phase("worker-live", Phase::Running);
    f.missions.store.update_agent("worker-0", None, |a| { a.state = codevalanche_missions::AgentState::Working; a.run_id = Some("worker-live".into()); Ok(()) }).unwrap();
    f.missions.tick(&f.workspace).unwrap();
    f.ports.phase("fast", Phase::Running); f.turn("fast");
    f.ports.phase("fast", Phase::Failed); f.missions.tick(&f.workspace).unwrap();
    assert_eq!(f.summary()["working"], true);
    assert_eq!(f.summary()["counts"]["working"], 1);
}
