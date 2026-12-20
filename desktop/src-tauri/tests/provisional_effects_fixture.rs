//! Targeted native composition fixture: real runtime verification and Missions
//! rows, with only external run launches replaced by the fixture's ports.
#[path = "../src/bootstrap/verified_effects.rs"]
mod verified_effects;
use codevalanche_agent_runtime::{JournalConfig, RuntimeStore};
use codevalanche_missions::*;
use serde_json::json;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
const NOW: &str = "2026-11-05T10:00:00.000Z";
struct FixtureRoot(std::path::PathBuf);
impl FixtureRoot {
    fn path(&self) -> &std::path::Path {
        &self.0
    }
}
fn pending() -> (FixtureRoot, Arc<RuntimeStore>) {
    let base = std::path::PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT").expect("private fixture root required"),
    );
    let temp = FixtureRoot(
        base.join(format!(
            "effects-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )),
    );
    std::fs::create_dir_all(temp.path()).unwrap();
    let config = JournalConfig {
        root_dir: temp.path().join("journal"),
        owner_id: "effects-fixture".into(),
        external_key: None,
        created_at: NOW.into(),
    };
    let store = RuntimeStore::open(config.clone()).unwrap();
    store.append("run_fixture","run.started",&json!({"actor":{"id":"fixture","kind":"local_user"},"workspace":{"id":"workspace_fixture","rootRef":"fixture-root"},"permissionSnapshot":[],"goal":"fixture"}),NOW).unwrap();
    store.drain_for_shutdown().unwrap();
    drop(store);
    let store = RuntimeStore::open_for_desktop(config).unwrap();
    assert_eq!(
        store.runtime_truth().unwrap()["verification"]["state"],
        "pending"
    );
    (temp, store)
}
fn verified(store: &RuntimeStore) {
    store.start_background_verification().unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while store.runtime_truth().unwrap()["verification"]["verified"] != true {
        assert!(std::time::Instant::now() < deadline);
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
}
struct FixturePorts {
    journal: Arc<RuntimeStore>,
    launches: AtomicUsize,
}
impl Ports for FixturePorts {
    fn now_ms(&self) -> i64 {
        1_000_000
    }
    fn create_conversation(&self, _: &Project, _: &str, key: &str) -> MissionsResult<String> {
        Ok(format!("conversation_{key}"))
    }
    fn create_worktree(&self, _: &Project, _: &str) -> MissionsResult<String> {
        Ok("fixture-worktree".into())
    }
    fn start_run(&self, _: &Project, _: &RunStart) -> MissionsResult<String> {
        self.journal
            .last_committed_head()
            .map_err(|e| MissionsError::conflict("missions_start_refused", e.message))?;
        self.launches.fetch_add(1, Ordering::SeqCst);
        Ok("run_external_fixture".into())
    }
    fn observe(&self, _: &str) -> Option<Observation> {
        None
    }
    fn steer(&self, _: &str, _: &str) -> bool {
        false
    }
    fn cancel(&self, _: &str) {}
    fn post(&self, _: &Project, _: &str, _: &str) -> MissionsResult<()> {
        Ok(())
    }
    fn append_memory(&self, _: &Project, _: &str, _: &str) -> MissionsResult<String> {
        Ok("fixture-memory".into())
    }
}
fn missions(
    temp: &FixtureRoot,
    journal: Arc<RuntimeStore>,
    name: &str,
) -> (Missions, Arc<FixturePorts>, String) {
    let (db, _) = codevalanche_store::Store::open(
        temp.path().join(format!("{name}.db")),
        codevalanche_store::StoreOptions {
            backup_interval: None,
            ..Default::default()
        },
    )
    .unwrap();
    let ports = Arc::new(FixturePorts {
        journal,
        launches: AtomicUsize::new(0),
    });
    let engine = Missions::new(MissionsStore::new(Arc::new(db)), ports.clone());
    engine.set_launch_on_poll(true);
    engine
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: "workspace_fixture".into(),
            tenant_id: "tenant_fixture".into(),
            owner_id: "owner_fixture".into(),
            coordinator_conversation_id: "conversation_coord".into(),
            run_id: "run_coord".into(),
            model_id: None,
            words: "fixture work".into(),
            by_missions: false,
        })
        .unwrap();
    let agent = engine
        .start_agents(
            "workspace_fixture",
            name,
            vec![("fixture".into(), "fixture work".into())],
        )
        .unwrap()
        .remove(0);
    assert_eq!(agent.state, AgentState::Queued);
    (engine, ports, agent.agent_id)
}
#[test]
fn missions_queued_work_waits_for_verified_instead_of_becoming_failed() {
    let (temp, store) = pending();
    let (unguarded, _, old) = missions(&temp, store.clone(), "unguarded");
    unguarded.tick_all();
    assert_eq!(
        unguarded.store.agent(&old).unwrap().unwrap().state,
        AgentState::Failed,
        "control fixture must reproduce the pre-fix false failure"
    );
    let (engine, ports, id) = missions(&temp, store.clone(), "guarded");
    assert!(verified_effects::with_verified_journal(&store, || engine.tick_all()).is_none());
    assert_eq!(
        engine.store.agent(&id).unwrap().unwrap().state,
        AgentState::Queued
    );
    assert_eq!(ports.launches.load(Ordering::SeqCst), 0);
    verified(&store);
    assert!(verified_effects::with_verified_journal(&store, || engine.tick_all()).is_some());
    assert_eq!(
        engine.store.agent(&id).unwrap().unwrap().state,
        AgentState::Working
    );
    assert_eq!(ports.launches.load(Ordering::SeqCst), 1);
}
#[test]
fn provisional_cancelled_and_failed_journals_do_not_run_effects() {
    for mode in ["pending", "cancelled", "failed"] {
        let (temp, store) = pending();
        if mode == "cancelled" {
            store.cancel_background_verification();
        }
        if mode == "failed" {
            let path = store.journal_root().join("events.jsonl");
            let bytes = std::fs::read_to_string(&path).unwrap();
            assert!(bytes.contains("run.started"));
            std::fs::write(path, bytes.replacen("run.started", "run.starteX", 1)).unwrap();
            store.start_background_verification().unwrap();
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while store.runtime_truth().unwrap()["verification"]["state"] == "verifying" {
                assert!(std::time::Instant::now() < deadline);
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
            assert_eq!(
                store.runtime_truth().unwrap()["verification"]["state"],
                "failed"
            );
        }
        let file = temp.path().join("effect-receipt");
        assert!(
            verified_effects::with_verified_journal(&store, || std::fs::write(
                &file,
                b"committed effect"
            )
            .unwrap())
            .is_none(),
            "{mode}"
        );
        assert!(
            !file.exists(),
            "{mode} must not run an archive/retention effect"
        );
    }
}
