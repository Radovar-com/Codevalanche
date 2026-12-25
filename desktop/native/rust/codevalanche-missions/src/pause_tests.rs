//! F04, 23 Dec 2026: the owner's pause of a whole project (`engine/pause.rs`).
use std::sync::Arc;

use serde_json::json;

use crate::engine_tests::{args, setup, start, Fake, Gate, WS};
use crate::model::{AgentState, PAUSED_WITH_PROJECT, STOPPED_IN_TURN};
use crate::store_tests::open;
use crate::{tools, CoordinatorTurn, Missions, Phase};

const HOURS: i64 = 60 * 60_000;

fn agent(missions: &Missions, title: &str) -> crate::Agent {
    missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == title).unwrap()
}

fn ticks(missions: &Missions, fake: &Fake, n: usize) {
    for _ in 0..n {
        fake.advance_for_tests(1_000);
        missions.tick(WS).unwrap();
    }
}

fn phase(fake: &Fake, run: &str) -> Phase {
    fake.w().runs.get(run).unwrap().phase
}

#[test]
fn nothing_starts_by_itself_during_a_pause_not_even_after_a_restart_a_limit_reset_or_a_late_event() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 3);
    let (working, limited, late) = (agent(&missions, "Task 0"), agent(&missions, "Task 1"), agent(&missions, "Task 2"));
    fake.w().classes.insert("limit".into(), crate::engine::FailureClass::Limit);
    fake.set(limited.run_id.as_deref().unwrap(), Phase::QuotaPaused, "", 2);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    ticks(&missions, &fake, 2);
    assert!(agent(&missions, "Task 1").quota_paused());

    missions.pause_project(WS).unwrap();
    let started = fake.started_len();
    for run in [&working.run_id, &limited.run_id, &late.run_id] {
        assert_eq!(phase(&fake, run.as_deref().unwrap()), Phase::Cancelled, "what ran was asked to stop");
    }
    // The app closes and opens again; the limit resets; an agent's result arrives late.
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    fake.set(late.run_id.as_deref().unwrap(), Phase::Finished, "Done after all.", 9);
    for _ in 0..10 {
        fake.advance_for_tests(3 * HOURS);
        missions.tick(WS).unwrap();
    }
    assert!(!missions.may_resume_after_restart(WS, "cwc_coord").unwrap(), "the runtime's own resume is held too");
    assert_eq!(fake.started_len(), started, "zero automatic starts: no agent, no coordinator wake");
    assert_eq!(agent(&missions, "Task 2").last_answer.as_deref(), Some("Done after all."), "the late result is kept");
    assert_eq!(agent(&missions, "Task 0").waiting_reason.as_deref(), Some(PAUSED_WITH_PROJECT));
    let view = missions.pause_view(WS).unwrap().unwrap();
    assert_eq!((view["running"].as_array().unwrap().len(), view["resumes"].as_array().unwrap().len()), (0, 2), "{view}");
    assert!(!missions.work_waits(), "a quiet pause is not polled fast");

    missions.resume_project(WS, &[]).unwrap();
    ticks(&missions, &fake, 3);
    for title in ["Task 0", "Task 1"] {
        let again = agent(&missions, title);
        assert_eq!(again.state, AgentState::Working, "{title}");
        assert!(![&working.run_id, &limited.run_id].contains(&&again.run_id), "a new turn, not the old one");
    }
    assert!(fake.prompts().iter().any(|p| p.contains("put the project on pause") && p.contains("This is a new turn")));
    assert_eq!(agent(&missions, "Task 2").run_id, late.run_id, "what had finished is not done again");
    ticks(&missions, &fake, 3);
    assert_eq!(fake.agent_starts_since(started), 2, "each one once");
    assert!(missions.pause_view(WS).unwrap().is_none());
}

#[test]
fn a_pause_pressed_while_an_agent_is_starting_stops_that_start() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let missions = Arc::new(missions);
    let gate = Gate::after(0);
    fake.w().gate = Some((WS.into(), gate.clone()));
    let starting = { let missions = missions.clone(); std::thread::spawn(move || start(&missions, "c1", 1)) };
    gate.held();
    // The start is past its last look; the pause is written now and waits for the lock.
    let pausing = { let missions = missions.clone(); std::thread::spawn(move || missions.pause_project(WS).unwrap()) };
    while missions.store.pause_of(WS).unwrap().is_none() {
        std::thread::yield_now();
    }
    gate.open();
    starting.join().unwrap();
    pausing.join().unwrap();
    ticks(&missions, &fake, 2);
    let held = agent(&missions, "Task 0");
    assert_eq!(held.waiting_reason.as_deref(), Some(PAUSED_WITH_PROJECT));
    assert_eq!(phase(&fake, held.run_id.as_deref().unwrap()), Phase::Cancelled);
}

#[test]
fn work_given_during_the_pause_waits_and_the_coordinator_is_told_why() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.pause_project(WS).unwrap();
    let before = fake.started_len();
    // The owner writes anyway: the coordinator answers, the pause stays.
    missions.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_2".into(), model_id: None, words: "And the logo.".into(), by_missions: false,
    }).unwrap();
    let answer = tools::call_in_run(&missions, WS, Some("run_coord_2"), "c2", "missions_start_agents",
        &args(json!({"agents": [{"title": "Logo", "instructions": "Draw it."}]})));
    assert!(answer["paused"].as_str().is_some_and(|why| why.contains("on pause")), "{answer}");
    let told = tools::call_in_run(&missions, WS, Some("run_coord_2"), "c3", "missions_message_agent",
        &args(json!({"agent": "Logo", "message": "In blue.", "mode": "queue"})));
    assert!(told["ok"] == true && !told["note"].as_str().unwrap_or_default().contains("it reached"), "{told}");
    ticks(&missions, &fake, 3);
    assert_eq!((fake.started_len(), agent(&missions, "Logo").state), (before, AgentState::Queued));
    missions.resume_project(WS, &[]).unwrap();
    assert_eq!(agent(&missions, "Logo").state, AgentState::Working);
    assert!(fake.last_prompt().contains("In blue."), "the words that waited go with it");
}

#[test]
fn resume_leaves_out_what_the_owner_stopped_or_unticked() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 3);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    missions.stop_agent(WS, &agent(&missions, "Task 0").agent_id, true).unwrap();
    missions.pause_project(WS).unwrap();
    ticks(&missions, &fake, 2);
    // Stopped by itself during the pause: also for good.
    missions.stop_agent(WS, &agent(&missions, "Task 1").agent_id, true).unwrap();
    let before = fake.started_len();
    let unknown = missions.resume_project(WS, &["nobody".into()]).unwrap_err();
    assert_eq!((unknown.status, missions.store.pause_of(WS).unwrap().is_some()), (400, true), "a wrong choice resumes nothing");
    missions.resume_project(WS, &[agent(&missions, "Task 2").agent_id]).unwrap();
    ticks(&missions, &fake, 3);
    assert_eq!(fake.agent_starts_since(before), 0);
    assert_eq!(agent(&missions, "Task 0").state, AgentState::Cancelled);
    assert_eq!(agent(&missions, "Task 1").state, AgentState::Cancelled);
    assert_eq!(agent(&missions, "Task 2").waiting_reason.as_deref(), Some(STOPPED_IN_TURN));
}

#[test]
fn a_run_that_does_not_stop_is_shown_as_still_running_and_never_doubled() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    let run = agent(&missions, "Task 0").run_id.unwrap();
    fake.w().stubborn.push(run.clone());
    missions.pause_project(WS).unwrap();
    ticks(&missions, &fake, 2);
    let view = missions.pause_view(WS).unwrap().unwrap();
    assert_eq!(view["running"][0]["why"], "stopping", "{view}");
    assert!(missions.work_waits());
    let before = fake.started_len();
    missions.resume_project(WS, &[]).unwrap();
    ticks(&missions, &fake, 3);
    assert_eq!(fake.agent_starts_since(before), 0, "two authors never work on the same copy");
    fake.set(&run, Phase::Cancelled, "Half of it.", 9);
    ticks(&missions, &fake, 1);
    let again = agent(&missions, "Task 0");
    assert_eq!((again.state, again.last_answer.as_deref()), (AgentState::Working, Some("Half of it.")));
    assert_ne!(again.run_id.as_deref(), Some(run.as_str()));
}

#[test]
fn an_open_question_stays_open_and_its_answer_lets_only_that_agent_go_on() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    let run = agent(&missions, "Task 0").run_id.unwrap();
    fake.set(&run, Phase::Waiting, "", 3);
    ticks(&missions, &fake, 1);
    missions.pause_project(WS).unwrap();
    ticks(&missions, &fake, 2);
    assert_eq!((phase(&fake, &run), agent(&missions, "Task 0").waits_for_owner()), (Phase::Waiting, true));
    fake.set(&run, Phase::Running, "", 5);
    ticks(&missions, &fake, 2);
    assert_eq!((phase(&fake, &run), agent(&missions, "Task 0").state), (Phase::Running, AgentState::Working));
    // A turn the agent's own CLI begins later is not the owner's: it is held.
    fake.finish(&run);
    ticks(&missions, &fake, 1);
    fake.set("run_self", Phase::Running, "", 1);
    missions.on_agent_self_turn(WS, &agent(&missions, "Task 0").conversation_id, "run_self").unwrap();
    ticks(&missions, &fake, 1);
    assert_eq!(phase(&fake, "run_self"), Phase::Cancelled);
}

#[test]
fn updates_a_stopped_coordinator_turn_carried_come_back_once_after_the_pause() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    fake.finish(&agent(&missions, "Task 0").run_id.unwrap());
    for _ in 0..4 {
        fake.advance_for_tests(60_000);
        missions.tick(WS).unwrap();
    }
    let wake = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_1", "the coordinator was woken by the result");
    missions.pause_project(WS).unwrap();
    assert_eq!(phase(&fake, &wake), Phase::Cancelled);
    let before = fake.started_len();
    // Through a restart of the app.
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    for _ in 0..4 {
        fake.advance_for_tests(HOURS);
        missions.tick(WS).unwrap();
    }
    assert_eq!(fake.started_len(), before);
    missions.resume_project(WS, &[]).unwrap();
    for _ in 0..4 {
        fake.advance_for_tests(60_000);
        missions.tick(WS).unwrap();
    }
    assert_eq!(fake.started_len(), before + 1, "one wake with the updates");
    assert!(fake.last_prompt().contains("Task 0"));
}

#[test]
fn a_quick_resume_does_not_lose_the_updates_of_the_turn_still_stopping() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    fake.finish(&agent(&missions, "Task 0").run_id.unwrap());
    for _ in 0..4 {
        fake.advance_for_tests(60_000);
        missions.tick(WS).unwrap();
    }
    let wake = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_1", "the coordinator was woken by the result");
    fake.w().stubborn.push(wake.clone());
    missions.pause_project(WS).unwrap();
    missions.resume_project(WS, &[]).unwrap();
    ticks(&missions, &fake, 2);
    let before = fake.started_len();
    // The app is opened again; only then does the stop take hold.
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    fake.set(&wake, Phase::Cancelled, "", 9);
    for _ in 0..4 {
        fake.advance_for_tests(60_000);
        missions.tick(WS).unwrap();
    }
    assert_eq!(fake.started_len(), before + 1, "one wake with the updates");
    assert!(fake.last_prompt().contains("Task 0"));
}

#[test]
fn an_agent_the_owner_wrote_to_during_the_pause_is_not_started_over_them() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    let run = agent(&missions, "Task 0").run_id.unwrap();
    missions.pause_project(WS).unwrap();
    fake.set(&run, Phase::Cancelled, "Half of it.", 4);
    fake.set("run_owner", Phase::Running, "", 1);
    missions.on_agent_turn_started(WS, &agent(&missions, "Task 0").conversation_id, "run_owner", crate::turns::TurnOrigin::Owner, None).unwrap();
    let before = fake.started_len();
    missions.resume_project(WS, &[]).unwrap();
    ticks(&missions, &fake, 3);
    let now = agent(&missions, "Task 0");
    assert_eq!((fake.agent_starts_since(before), now.run_id.as_deref(), now.state), (0, Some("run_owner"), AgentState::Idle));
    assert!(missions.store.turn_of_run(&run).unwrap().unwrap().end.is_some(), "the stopped turn is closed");
}

/// N14: what the owner changes while a pass starts agents holds for the ones it has not started yet.
#[test]
fn access_withdrawn_during_a_pass_is_not_given_to_the_agents_started_after_it() {
    for unreadable in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        missions.store.update_project(WS, |p| { p.settings.local_access = true; Ok(()) }).unwrap();
        missions.set_launch_on_poll(true);
        start(&missions, "c1", 2);
        let gate = Gate::default();
        fake.w().gate = Some((WS.into(), gate.clone()));
        let missions = Arc::new(missions);
        let pass = { let missions = missions.clone(); std::thread::spawn(move || missions.tick(WS)) };
        gate.held();
        if unreadable {
            missions.store.transaction(|conn, _| { conn.execute("UPDATE missions_projects SET settings='{\"goal\":5}'", [])?; Ok(()) }).unwrap();
        } else {
            missions.store.update_project(WS, |p| { p.settings.local_access = false; Ok(()) }).unwrap();
        }
        gate.open();
        pass.join().unwrap().unwrap();
        let given = fake.w().start_access.clone();
        if unreadable {
            assert_eq!(given, [true], "settings that cannot be read start nothing");
            let states: Vec<_> = ["Task 0", "Task 1"].map(|title| agent(&missions, title).state).into();
            assert!(states.contains(&AgentState::Working) && states.contains(&AgentState::Queued), "{states:?}");
        } else {
            assert_eq!(given, [true, false], "the second agent runs with the access the project has now");
        }
    }
}
