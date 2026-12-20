//! n10 H3.4 (MANDAT-FINAL, H3, test 07): when a turn's snapshot could not
//! be taken (a folder over the snapshot limit), the turn still runs, and
//! `missions_list_agents` says so: `snapshot: "none"` with the reason, the
//! words the agent's card shows as "no Undo for this turn".
use crate::engine_tests::{setup, start, WS};
use serde_json::json;

#[test]
fn n10_h3_07_missing_snapshot_is_said() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    missions.tick(WS).unwrap();
    let runs: Vec<String> = ids.iter().map(|id| missions.store.agent(id).unwrap().unwrap().run_id.expect("the agent's turn started")).collect();
    // The first agent's folder was over the limit: its turn runs without Undo.
    fake.w().no_snapshot.insert(runs[0].clone(), "folder_too_large".into());
    let listed = crate::tools::call(&missions, WS, "c", "missions_list_agents", &serde_json::Map::new());
    let row = |id: &str| listed["agents"].as_array().unwrap().iter().find(|a| a["id"] == id).cloned().unwrap();
    let without = row(&ids[0]);
    assert_eq!(without["snapshot"], "none", "{without}");
    assert_eq!(without["snapshotReason"], "folder_too_large", "{without}");
    assert_eq!(without["state"], json!("working"), "the turn is not held: {without}");
    let with = row(&ids[1]);
    assert!(with.get("snapshot").is_none() && with.get("snapshotReason").is_none(), "{with}");
    // The agent's window reads the same mark from the overview.
    let project = missions.project_of(WS).unwrap();
    let agents = missions.list_agents(WS).unwrap();
    let mut view = crate::views::overview(&project, &agents, false);
    missions.mark_turn_snapshots(&project, &agents, view["tasks"].as_array_mut().unwrap());
    let task = |id: &str| view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == id).cloned().unwrap();
    assert_eq!(task(&ids[0])["snapshot"], "none");
    assert_eq!(task(&ids[0])["snapshotReason"], "folder_too_large");
    assert!(task(&ids[1]).get("snapshot").is_none());
}
