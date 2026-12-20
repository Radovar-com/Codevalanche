//! Bug 12 (H → J, 5 Dec 2026): a deleted project's mission stayed `active` in
//! `missions_projects` and every start ticked it again. Deleting the project archives its
//! mission, and a start archives the ones already left by deleted projects.

use serde_json::json;

use crate::engine_tests::{setup, WS};
use crate::*;

#[test]
fn a_deleted_projects_mission_is_archived_and_no_tick_touches_it_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = tools::call(&missions, WS, "call_retire", "missions_start_agents", &json!({"agents": [{"title": "Task", "instructions": "Do it."}]}).as_object().unwrap().clone());
    let agent = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let run = missions.store.agent(&agent).unwrap().unwrap().run_id.unwrap();
    fake.finish(&run);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Active);

    // A start whose check finds another project, not this one, changes nothing.
    assert_eq!(missions.retire_deleted(&|project| project.workspace_id != WS).unwrap(), 0);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Active);

    // Remove project: the mission is archived with the deletion.
    assert!(missions.retire_deleted_project(WS).unwrap());
    let retired = missions.store.project(WS).unwrap().unwrap();
    assert_eq!(retired.lifecycle, Lifecycle::Archived);

    // The next start's tick does not touch it: nothing changes, nothing starts.
    let starts = fake.started_len();
    fake.advance_for_tests(60_000);
    assert!(missions.tick_all().is_empty());
    let after = missions.store.project(WS).unwrap().unwrap();
    assert_eq!((after.revision, after.updated_at_ms), (retired.revision, retired.updated_at_ms), "the tick passed it by");
    assert_eq!(fake.started_len(), starts);

    // Twice is the same, and the start's sweep finds nothing left.
    assert!(!missions.retire_deleted_project(WS).unwrap());
    assert_eq!(missions.retire_deleted(&|_| true).unwrap(), 0);
}
