//! The mounted project's Attention stream must observe a coordinator's end,
//! including a wake nobody started from that mounted chat.
use std::sync::Arc;
use serde_json::{json, Value};
use crate::engine_tests::{setup, start, Fake, WS};
use crate::store_tests::open;
use crate::*;

fn wake_with_two_results(dir: &tempfile::TempDir) -> (Missions, Fake, String) {
    let (missions, fake) = setup(dir);
    assert_eq!(start(&missions, "two-workers", 2)["ok"], true);
    fake.set("run_coord_1", Phase::Finished, "Agents started.", 1);
    fake.set("run_1", Phase::Finished, "Manifest verified.", 2);
    fake.set("run_2", Phase::Finished, "Accounts verified.", 2);
    missions.tick(WS).unwrap();
    let wake = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_1");
    missions.tick(WS).unwrap();
    (missions, fake, wake)
}

fn view(missions: &Missions, working: bool) -> Value {
    let project = missions.store.project(WS).unwrap().unwrap();
    let agents = missions.store.agents(WS).unwrap();
    json!({"summary": views::summary(&project, &agents, working),
        "attention": views::attention(&project, &agents, &|_| None, &|_| None)})
}

#[test]
fn coordinator_terminal_revision_fixture() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, wake) = wake_with_two_results(&dir);
    let working = view(&missions, true);
    let before = missions.store.project(WS).unwrap().unwrap();
    fake.set(&wake, Phase::Finished, "Both reports verified; the project remains available.", 9);
    missions.tick(WS).unwrap();
    let terminal = view(&missions, false);
    assert!(terminal["attention"]["registryRevision"].as_u64().unwrap() > working["attention"]["registryRevision"].as_u64().unwrap(),
        "busy -> idle must invalidate the mounted Attention consumer: {working} -> {terminal}");
    assert!(terminal["attention"]["materializationRevision"].as_u64().unwrap() > working["attention"]["materializationRevision"].as_u64().unwrap());
    assert_eq!(terminal["summary"]["working"], false);
    let after = missions.store.project(WS).unwrap().unwrap();
    assert_eq!(after.settings, before.settings);
    assert_eq!(after.lifecycle, Lifecycle::Active);
    assert_eq!(after.coordinator_run_id.as_deref(), Some(wake.as_str()));
    assert!(missions.store.agents(WS).unwrap().iter().all(|agent| agent.state == AgentState::Idle));
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.project(WS).unwrap().unwrap(), after, "steady idle polls never manufacture new revisions");
    println!("COORDINATOR_REVISION_FIXTURE:{}", json!({"working":working,"terminal":terminal}));
}

#[test]
fn first_observation_after_restart_invalidates_a_previously_working_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, wake) = wake_with_two_results(&dir);
    let before = view(&missions, true);
    drop(missions);
    fake.set(&wake, Phase::Finished, "Finished while the view was away.", 9);
    let reopened = Missions::new(open(&dir), Arc::new(fake));
    reopened.tick(WS).unwrap();
    let after = view(&reopened, false);
    assert!(after["summary"]["sourceRevision"].as_u64().unwrap() > before["summary"]["sourceRevision"].as_u64().unwrap());
    assert_eq!(after["summary"]["working"], false);
}

#[test]
fn coordinator_revision_and_following_agent_or_project_changes_stay_monotonic() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "worker", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    // A restored timestamp ahead of the wall clock must not suppress any
    // later material change. This modifies this test's temporary DB only.
    missions.store.transaction(|conn, _| {
        conn.execute("UPDATE missions_projects SET updated_at_ms=4102444800000 WHERE workspace_id=?1", [WS])?;
        conn.execute("UPDATE missions_agents SET updated_at_ms=4102444800100 WHERE workspace_id=?1", [WS])?;
        Ok(())
    }).unwrap();
    let before = view(&missions, true)["summary"]["sourceRevision"].as_u64().unwrap();
    fake.set("run_coord_1", Phase::Finished, "Initial dispatch done.", 3);
    missions.tick(WS).unwrap();
    let terminal = view(&missions, false)["summary"]["sourceRevision"].as_u64().unwrap();
    assert!(terminal > before);
    missions.store.update_agent(&id, None, |agent| { agent.title = "Renamed by the owner".into(); Ok(()) }).unwrap();
    let renamed = view(&missions, false)["summary"]["sourceRevision"].as_u64().unwrap();
    assert!(renamed > terminal, "an agent change after the terminal invalidation remains observable");
    missions.store.insert_agents(vec![crate::store_tests::agent(WS, "new_worker")]).unwrap();
    let added = view(&missions, false)["summary"]["sourceRevision"].as_u64().unwrap();
    assert!(added > renamed);
    missions.store.update_project(WS, |project| { project.settings.goal = "New owner request".into(); Ok(()) }).unwrap();
    assert!(view(&missions, false)["summary"]["sourceRevision"].as_u64().unwrap() > added);
}

#[test]
fn explicit_off_and_reopen_keep_their_lifecycle_and_fresh_view_versions() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _) = wake_with_two_results(&dir);
    let working = view(&missions, true)["summary"]["sourceRevision"].as_u64().unwrap();
    missions.archive(WS).unwrap();
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Archived);
    let closed = view(&missions, false)["summary"]["sourceRevision"].as_u64().unwrap();
    assert!(closed > working);
    missions.reopen_mission(WS).unwrap();
    let reopened = view(&missions, false);
    assert_eq!(reopened["summary"]["lifecycle"], "active");
    assert!(reopened["summary"]["sourceRevision"].as_u64().unwrap() > closed);
    assert!(missions.store.agents(WS).unwrap().iter().all(|agent| agent.state == AgentState::Idle), "completed helper results stay available through explicit off/reopen");
    assert!(fake.w().cancels.len() > 0, "the explicit stop still stops its run");
}
