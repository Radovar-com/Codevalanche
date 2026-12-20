//! n10 H2.5 (MANDAT-FINAL, H2): Settings > Disk space, the working copies
//! row. "Delete" gives back only the copies of agents that are closed and
//! whose run ended, and only when a copy holds no work (the same check as
//! closing an idle agent). A running agent's copy, an open agent's copy and
//! a copy holding work stay. Nothing is removed until it is asked.
use crate::engine::Phase;
use crate::engine_tests::{setup, start_isolated, WS};

#[test]
fn n10_h2_07c_only_settled_unchanged_copies_are_given_back_when_asked() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().git = true;
    start_isolated(&missions, "call_1", 3);
    let agents = missions.store.agents(WS).unwrap();
    let (stopped_running, settled, holding_work) = (agents[0].clone(), agents[1].clone(), agents[2].clone());
    fake.w().changed_worktrees.push(holding_work.worktree_path.clone().unwrap());
    fake.set("run_coord_1", Phase::Running, "", 1);
    // Agent 0 is closed while its run is still running: its copy stays.
    fake.set(stopped_running.run_id.as_deref().unwrap(), Phase::Running, "", 2);
    for agent in [&settled, &holding_work] {
        fake.set(agent.run_id.as_deref().unwrap(), Phase::Finished, "Done.", 3);
    }
    missions.tick(WS).unwrap();
    // Open (idle) agents keep their copies: nothing to list yet.
    assert!(missions.settled_checkouts().unwrap().is_empty());
    // Closing an active agent keeps its copy; the other two were closed while
    // idle, but suppose their release did not happen then (an older version).
    missions.close_agents(WS, &[stopped_running.agent_id.clone()], false).unwrap();
    for agent in [&settled, &holding_work] {
        missions.store.update_agent(&agent.agent_id, None, |a| { a.state = crate::model::AgentState::Done; Ok(()) }).unwrap();
    }
    fake.w().removed_worktrees.clear();

    // Measuring lists what could go, and removes nothing.
    let candidates: Vec<String> = missions.settled_checkouts().unwrap().into_iter().map(|(_, a)| a.agent_id).collect();
    assert_eq!(candidates, vec![settled.agent_id.clone(), holding_work.agent_id.clone()]);
    assert!(fake.w().removed_worktrees.is_empty(), "nothing goes on its own");
    let listed = missions.checkouts().unwrap();
    assert_eq!(listed.len(), 3);
    let settled_paths: Vec<&String> = listed.iter().filter(|(_, settled)| *settled).map(|(path, _)| path).collect();
    assert_eq!(settled_paths, vec![settled.worktree_path.as_ref().unwrap(), holding_work.worktree_path.as_ref().unwrap()]);

    let removed = missions.release_settled_checkouts().unwrap();
    assert_eq!(removed, vec![settled.worktree_path.clone().unwrap()]);
    let path = |id: &str| missions.store.agent(id).unwrap().unwrap().worktree_path;
    assert!(path(&settled.agent_id).is_none(), "the settled unchanged copy is gone");
    assert!(path(&holding_work.agent_id).is_some(), "work is never thrown away");
    assert!(path(&stopped_running.agent_id).is_some(), "a running process keeps its folder");
}
