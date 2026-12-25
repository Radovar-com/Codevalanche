//! Finishing a request keeps the project and its coordinator available.

use std::sync::Arc;

use serde_json::json;

use crate::engine::*;
use crate::engine_tests::{args, setup, start, state_of, WS};
use crate::store_tests::open;
use crate::*;

fn finish(missions: &Missions) -> serde_json::Value {
    tools::call(missions, WS, "c_finish", "missions_finish", &args(json!({})))
}

#[test]
fn fresh_admission_reads_the_archived_mission_after_a_restart_and_after_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "agent-archive", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    fake.finish(agent.run_id.as_ref().unwrap());
    fake.finish("run_coord_1");
    let archived = missions.archive(WS).unwrap();
    let database = missions.store.database().path();
    for store in [Some(&missions.store), None] {
        for (conversation, by_owner) in [
            (&archived.coordinator_conversation_id, false),
            (&agent.conversation_id, false),
            (&agent.conversation_id, true),
        ] {
            let error = crate::mission_finish::check_archive_admission(store, database, "t", WS, conversation, by_owner).unwrap_err();
            assert_eq!(error.code, "missions_conversation_archived");
        }
        // N31: the owner's own message to the coordinator is received; asking alone turns nothing on.
        crate::mission_finish::check_archive_admission(store, database, "t", WS, &archived.coordinator_conversation_id, true).unwrap();
        crate::mission_finish::check_archive_admission(store, database, "t", WS, "ordinary-chat", false).unwrap();
        assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Archived);
    }
    missions.reopen_mission(WS).unwrap();
    crate::mission_finish::check_archive_admission(None, database, "t", WS, &archived.coordinator_conversation_id, false).unwrap();
}

fn owner_turn(missions: &Missions, run: &str, by_missions: bool) {
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: run.into(),
            model_id: Some("anthropic/claude".into()),
            words: "Anything left?".into(),
            by_missions,
        })
        .unwrap();
}

#[test]
fn nothing_left_completes_the_request_without_ending_the_project_or_closing_agents() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "cart done", 2);
    fake.set("run_2", Phase::Finished, "payment done", 2);
    missions.tick(WS).unwrap();
    assert_eq!(state_of(&missions, &ids[0]), AgentState::Idle);
    let cancels = fake.w().cancels.len();
    let before = missions.store.project(WS).unwrap().unwrap();

    let answer = finish(&missions);
    assert_eq!(answer["ok"], true, "{answer}");
    // 23 Dec 2026: both answered, neither was checked: ended, not complete.
    assert_eq!((answer["requestComplete"].as_bool(), answer["state"].as_str()), (Some(false), Some("ended_to_verify")));
    assert_eq!(answer["agents"]["to_verify"].as_array().unwrap().len(), 2);
    assert_eq!(answer["finished"], false);
    assert_eq!(answer["closed"].as_array().unwrap().len(), 0);
    assert_eq!(state_of(&missions, &ids[0]), AgentState::Idle);
    assert_eq!(state_of(&missions, &ids[1]), AgentState::Idle);
    assert_eq!(fake.w().cancels.len(), cancels, "finishing never cancels a run");

    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(!project.finished());
    assert_eq!(project.lifecycle, Lifecycle::Active);
    assert_eq!(project.coordinator_run_id, before.coordinator_run_id);
    assert_eq!(project.revision, before.revision, "reporting a result does not change the project's lifecycle");
    // The views say so: the sidebar summary and the Overview.
    let agents = missions.store.agents(WS).unwrap();
    let summary = views::summary(&project, &agents, false);
    assert!(summary["finishedAt"].is_null());
    let overview = views::overview(&project, &agents, false);
    assert_eq!(overview["finishedAt"], summary["finishedAt"]);
    // The owner's settings view never shows it.
    assert!(views::settings_json(&project).get("finishedAt").is_none());

    // It survives an app restart.
    drop(missions);
    let again = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert!(!again.store.project(WS).unwrap().unwrap().finished());
    assert_eq!(state_of(&again, &ids[0]), AgentState::Idle);
    // Reporting the result twice is harmless.
    fake.advance_for_tests(5_000);
    assert_eq!(finish(&again)["ok"], true);
    assert_eq!(again.store.project(WS).unwrap().unwrap().revision, project.revision);

    // The next owner message uses the same coordinator, then can dispatch
    // follow-up work to the same helper without a Reopen step.
    owner_turn(&again, "run_coord_2", false);
    let next = again.store.project(WS).unwrap().unwrap();
    assert_eq!(next.coordinator_conversation_id, "cwc_coord");
    assert_eq!(next.coordinator_run_id.as_deref(), Some("run_coord_2"));
    assert_eq!(next.lifecycle, Lifecycle::Active);
    let follow_up = tools::call(&again, WS, "next", "missions_message_agent", &args(json!({"agent": ids[0], "message": "Make the cart buttons larger."})));
    assert_eq!(follow_up["ok"], true, "{follow_up}");
    assert_eq!((follow_up["delivery"].as_str(), follow_up["note"].as_str()), (Some("queued_next_turn"), Some("it starts a new turn with it")));
    assert_eq!(follow_up["agent"]["conversationId"], started["agents"][0]["conversationId"]);
    assert_eq!(state_of(&again, &ids[0]), AgentState::Working);
}

#[test]
fn work_in_progress_or_a_question_for_the_owner_keeps_the_mission_open() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "cart done", 2);
    missions.tick(WS).unwrap();

    // One agent still works: refused, with its name, and nothing changes.
    let refused = finish(&missions);
    assert_eq!(refused["ok"], false, "{refused}");
    let error = refused["error"].as_str().unwrap();
    assert!(error.contains("Task 1") && error.contains("still working"), "{error}");
    assert!(!missions.store.project(WS).unwrap().unwrap().finished());
    assert_eq!(state_of(&missions, &ids[0]), AgentState::Idle, "a refused finish closes nothing");
    assert_eq!(state_of(&missions, &ids[1]), AgentState::Working);

    // An agent waiting for the owner's answer is also left.
    fake.set("run_2", Phase::Waiting, "", 3);
    missions.tick(WS).unwrap();
    assert_eq!(state_of(&missions, &ids[1]), AgentState::Waiting);
    let waiting = finish(&missions);
    assert_eq!(waiting["ok"], false);
    assert!(waiting["error"].as_str().unwrap().contains("waits for the owner"), "{waiting}");
    assert!(!missions.store.project(WS).unwrap().unwrap().finished());

    // Paused at its usage limit: still work left, and the coordinator is told
    // it goes on by itself, not that the owner has to answer.
    fake.set("run_2", Phase::QuotaPaused, "", 4);
    missions.tick(WS).unwrap();
    let paused = finish(&missions);
    assert_eq!(paused["ok"], false);
    let error = paused["error"].as_str().unwrap();
    assert!(error.contains("usage limit") && !error.contains("waits for the owner"), "{error}");
    assert!(!missions.store.project(WS).unwrap().unwrap().finished());
}

#[test]
fn historical_finished_projects_stay_readable_and_the_owners_next_message_clears_the_legacy_mark() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    // An older build wrote this field. Opening the store does not migrate
    // or rewrite the owner's history.
    let historical_finished_at = fake.w().now_for_tests();
    missions.store.update_project(WS, move |p| { p.settings.finished_at_ms = Some(historical_finished_at); Ok(()) }).unwrap();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert_eq!(missions.store.project(WS).unwrap().unwrap().settings.finished_at_ms, Some(historical_finished_at));

    // A wake Missions started itself does not reopen it.
    owner_turn(&missions, "run_coord_2", true);
    assert!(missions.store.project(WS).unwrap().unwrap().finished());
    // The owner writes again: open.
    owner_turn(&missions, "run_coord_3", false);
    assert!(!missions.store.project(WS).unwrap().unwrap().finished());

    // A legacy mark also clears when the coordinator dispatches new work.
    missions.store.update_project(WS, |p| { p.settings.finished_at_ms = Some(1_000_000); Ok(()) }).unwrap();
    assert_eq!(start(&missions, "call_2", 1)["ok"], true);
    assert!(!missions.store.project(WS).unwrap().unwrap().finished());

    // The owner's Reopen button.
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    fake.set(&format!("run_{}", fake.started_len()), Phase::Finished, "more done", 9);
    missions.tick(WS).unwrap();
    assert_eq!(state_of(&missions, &id), AgentState::Idle);
    missions.store.update_project(WS, |p| { p.settings.finished_at_ms = Some(1_000_000); Ok(()) }).unwrap();
    let reopened = missions.reopen_mission(WS).unwrap();
    assert!(!reopened.finished());
    // Reopening an open mission changes nothing.
    let revision = reopened.revision;
    assert_eq!(missions.reopen_mission(WS).unwrap().revision, revision);
}

#[test]
fn checking_request_completion_does_not_override_an_explicitly_stopped_or_archived_project() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    assert!(tools::is_tool("missions_finish"));
    // An empty request has no work left, while the coordinator stays active.
    assert_eq!(finish(&missions)["ok"], true);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Active);
    missions.store.update_project(WS, |p| { p.lifecycle = Lifecycle::Stopped; Ok(()) }).unwrap();
    assert_eq!(finish(&missions)["ok"], false);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Stopped);
    missions.archive(WS).unwrap();
    let refused = finish(&missions);
    assert_eq!(refused["ok"], false);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Archived);
}

/// Owner, 9 Nov 2026: "I can't remove a mission". Close mission (the engine's
/// archive) stops the agents and hides it; writing in its chat again opens it,
/// a wake Missions started itself never does.
#[test]
fn a_closed_mission_stops_its_agents_and_opens_again_when_the_owner_writes() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    assert_eq!(state_of(&missions, &id), AgentState::Working);

    let closed = missions.archive(WS).unwrap();
    assert_eq!(closed.lifecycle, Lifecycle::Archived);
    assert!(state_of(&missions, &id).is_closed(), "its agent stops with it");

    owner_turn(&missions, "run_coord_wake", true);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Archived, "a wake never opens it");
    owner_turn(&missions, "run_coord_2", false);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Active, "the owner's message opens it again");
}

#[test]
fn reopen_opens_a_closed_mission_without_starting_its_agents() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_1", Phase::Running, "", 1);
    missions.tick(WS).unwrap();
    missions.archive(WS).unwrap();

    let reopened = missions.reopen_mission(WS).unwrap();
    assert_eq!(reopened.lifecycle, Lifecycle::Active, "Reopen makes the mission active again");
    assert!(state_of(&missions, &id).is_closed(), "its stopped agent stays stopped until the coordinator acts");
    assert_eq!(missions.reopen_mission(WS).unwrap().lifecycle, Lifecycle::Active, "a second Reopen changes nothing");
}

/// N31: writing to a coordinator that is off turns it on, as the button does: its agents stay
/// stopped, it can start again those stopped with it, and not the one the owner stopped.
#[test]
fn n31_the_owners_message_turns_the_coordinator_on_and_keeps_the_owners_stop() {
    use crate::sol_24n_0035_tests::COORD;
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let ids: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    missions.stop_agent(WS, &ids[0], true).unwrap();
    fake.finish("run_coord_1");
    fake.w().owner = None;
    missions.archive(WS).unwrap();
    assert!(state_of(&missions, &ids[1]).is_closed());

    // Missions' own wake never turns it on.
    owner_turn(&missions, "run_missions_wake", true);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Archived);

    owner_turn(&missions, "run_coord_2", false);
    assert_eq!(missions.store.project(WS).unwrap().unwrap().lifecycle, Lifecycle::Active);
    missions.tick(WS).unwrap();
    for id in &ids {
        assert!(state_of(&missions, id).is_closed(), "turning it on starts no agent");
    }
    let (_, held) = missions.message_agent_identified(WS, &ids[0], "Go on.", false, Some(COORD)).unwrap();
    assert_eq!(held, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER));
    assert!(state_of(&missions, &ids[0]).is_closed(), "the owner's own Stop holds");
    let (_, sent) = missions.message_agent_identified(WS, &ids[1], "Go on.", false, Some(COORD)).unwrap();
    assert_eq!(sent, Delivery::Started, "the one stopped with the coordinator can go on");
}
