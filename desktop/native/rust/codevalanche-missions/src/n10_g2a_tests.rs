//! n10-G2a, changed by Sol's test of 24 Nov 2026 (item 4): in a project
//! folder without a usable repository agents work at once, like Claude Code
//! sessions in one folder and project threads; the old one-writer queue
//! (K10.3) held the second agent until the first was stopped. Agents with
//! their own checkout are never held either.
use crate::model::AgentState;
use crate::n10_g1a_tests::{repo, world};
use crate::repo_choice::SHARED_FOLDER_WRITER;
use crate::tools;
use crate::engine_tests::{args, WS};
use serde_json::json;

#[test]
fn n10_g2a_01_folder_agents_work_at_once() {
    let project = tempfile::tempdir().unwrap();
    let w = world(project.path());
    w.start_plain("call_1", 2);
    let agents = w.agents();
    assert_eq!((agents[0].state, agents[1].state), (AgentState::Working, AgentState::Working), "{agents:?}");
    assert!(agents.iter().all(|a| a.waiting_reason.is_none()));
    let project_row = w.missions.store.project(WS).unwrap().unwrap();
    let view = crate::views::overview(&project_row, &agents, false);
    assert!(view["tasks"].as_array().unwrap().iter().all(|t| t["queueReason"].is_null() && t["heldBy"].is_null()), "{view}");
    assert_eq!(w.agent_starts().len(), 2, "two runs in the folder");
    // A third, sent while both work, starts too; nothing working is stopped.
    w.start_plain("call_2", 1);
    assert_eq!(w.agent_starts().len(), 3);
    assert!(w.host.fake.w().cancels.is_empty());
}

#[test]
fn n10_g2a_01b_an_agent_queued_by_an_older_version_starts() {
    // An agent a version before 24 Nov 2026 kept back for the folder starts
    // at the next tick, and the old reason is gone.
    let project = tempfile::tempdir().unwrap();
    let w = world(project.path());
    w.start_plain("call_1", 1);
    let first = w.agents().remove(0);
    w.missions.store.update_agent(&first.agent_id, None, |a| {
        a.state = AgentState::Queued;
        a.run_id = None;
        a.waiting_reason = Some(SHARED_FOLDER_WRITER.into());
        Ok(())
    }).unwrap();
    w.missions.tick(WS).unwrap();
    let after = w.agents().remove(0);
    assert_eq!(after.state, AgentState::Working, "{after:?}");
    assert_eq!(after.waiting_reason, None);
}

#[test]
fn n10_g2a_02_worktree_agents_run_in_parallel() {
    let project = tempfile::tempdir().unwrap();
    repo(project.path());
    let w = world(project.path());
    // With their own checkouts.
    w.start_isolated("call_1", 2);
    // And in the folder of a project with a repository (D9: zones come in G2b).
    w.start_plain("call_2", 1);
    let agents = w.agents();
    assert_eq!(agents.iter().filter(|a| a.state == AgentState::Working).count(), 3, "{agents:?}");
    assert!(agents.iter().all(|a| a.waiting_reason.is_none()));
    assert_eq!(w.host.made.lock().unwrap().len(), 2);
}

#[test]
fn n10_g2a_02b_own_checkouts_are_never_held_by_a_folder_writer() {
    // The owner chose a repository in a subfolder; a folder agent and two
    // agents with their own checkout start together: none of them waits.
    let project = tempfile::tempdir().unwrap();
    let a = repo(&project.path().join("a"));
    repo(&project.path().join("b"));
    let w = world(project.path());
    w.missions.choose_repo_root(WS, a.to_str().unwrap()).unwrap();
    w.start_plain("call_1", 1);
    w.start_isolated("call_2", 2);
    let agents = w.agents();
    assert_eq!(agents.iter().filter(|a| a.state == AgentState::Working).count(), 3, "{agents:?}");
}

#[test]
fn n10_g2a_03_nobody_listed_as_waiting_for_the_folder() {
    let project = tempfile::tempdir().unwrap();
    let w = world(project.path());
    w.start_plain("call_1", 2);
    let listed = tools::call(&w.missions, WS, "call_list", "missions_list_agents", &args(json!({})));
    assert_eq!(listed["ok"], true, "{listed}");
    let rows = listed["agents"].as_array().unwrap();
    assert!(rows.iter().all(|r| r["state"] != "queued" && r["waitingReason"].is_null()), "{listed}");
}
