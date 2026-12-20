//! "Reia singură" (Maintainer, 16 Nov 2026, 20:37Z): an agent whose background
//! command the app's restart stopped finds out by itself and continues. The
//! app starts ONE turn in the agent's conversation (the runtime's resume
//! pass); the engine is asked first whether it may, and then follows that
//! turn as the agent's own work, to its answer. A restart is simulated by a
//! new `Missions` over the same store, with the CLI's background gone.

use crate::engine::{Missions, Phase};
use crate::engine_tests::{setup, start, WS};
use crate::model::AgentState;
use crate::store_tests::open;
use crate::turns::TurnOrigin;
use std::sync::Arc;

/// Task 10 of the live tests: an agent generating fise in the background, the
/// app closed and started again, the owner writes nothing.
#[test]
fn n10_bgresume_01_after_a_restart_the_agent_s_resume_turn_is_its_own_and_is_followed_to_the_end() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    // Its turn ended with the generator still running in the background.
    fake.w().active_tasks = Some(1);
    fake.set("run_1", Phase::Finished, "Started generating fisa-01..fisa-30 in the background.", 5);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(agent.state, AgentState::Idle);
    drop(missions);

    // The app restarts: the kept CLI and its background command are gone.
    fake.w().active_tasks = None;
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert!(missions.may_resume_after_restart(WS, &agent.conversation_id).unwrap(), "the agent resumes by itself");
    assert!(missions.may_resume_after_restart(WS, "cwc_coord").unwrap(), "the Coordinator's own conversation too");
    assert!(missions.may_resume_after_restart(WS, "cwc_not_a_project_s").unwrap(), "a conversation of no project: the runtime decides");

    // The runtime started the resume turn: the agent works on it, its own.
    missions.on_agent_turn_started(WS, &agent.conversation_id, "run_resume", TurnOrigin::Harness, None).unwrap();
    let working = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((working.state, working.run_id.as_deref()), (AgentState::Working, Some("run_resume")));
    assert!(!missions.may_resume_after_restart(WS, &agent.conversation_id).unwrap(), "never a second turn while one runs");
    fake.set("run_resume", Phase::Running, "", 2);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap().remove(0).state, AgentState::Working);

    // Its "gata" comes only at the end of that turn, and is its answer.
    fake.set("run_resume", Phase::Finished, "gata: fisa-01..fisa-30", 9);
    missions.tick(WS).unwrap();
    let done = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(done.state, AgentState::Idle);
    assert_eq!(done.last_answer.as_deref(), Some("gata: fisa-01..fisa-30"));
    let turns = missions.store.agent_turns(WS, &agent.agent_id).unwrap();
    let resumed = turns.iter().find(|t| t.run_id == "run_resume").expect("the resume turn is in the ledger");
    assert_eq!(resumed.origin, TurnOrigin::Harness, "the agent's own turn, never the owner writing");
    assert!(resumed.ended_at_ms.is_some());
}

/// Never for an agent the owner stopped, closed, deleted or accepted.
#[test]
fn n10_bgresume_02_an_agent_the_owner_stopped_closed_or_deleted_is_not_resumed() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 3);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().active_tasks = Some(1);
    for run in ["run_1", "run_2", "run_3"] {
        fake.set(run, Phase::Finished, "Started it in the background.", 5);
    }
    missions.tick(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    assert!(agents.iter().all(|a| a.state == AgentState::Idle), "{:?}", agents.iter().map(|a| a.state).collect::<Vec<_>>());
    let (stopped, closed, deleted) = (&agents[0], &agents[1], &agents[2]);
    missions.task_action(WS, &stopped.agent_id, None, "stop", None).unwrap();
    missions.task_action(WS, &closed.agent_id, None, "owner_closed", None).unwrap();
    missions.on_conversation_deleted(WS, &deleted.conversation_id).unwrap();
    drop(missions);

    fake.w().active_tasks = None;
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    for agent in [stopped, closed, deleted] {
        assert!(!missions.may_resume_after_restart(WS, &agent.conversation_id).unwrap(), "{} must not resume", agent.title);
    }
    // Reopened from the sidebar, it is the owner's again: it may resume.
    missions.task_action(WS, &closed.agent_id, None, "owner_reopened", None).unwrap();
    assert!(missions.may_resume_after_restart(WS, &closed.conversation_id).unwrap());
    // Accepted by the owner: its work is over.
    missions.task_action(WS, &closed.agent_id, None, "accept", None).unwrap();
    assert!(!missions.may_resume_after_restart(WS, &closed.conversation_id).unwrap());
}

/// The Coordinator's conversation is not resumed once its project is stopped.
#[test]
fn n10_bgresume_03_a_stopped_project_s_coordinator_is_not_resumed() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    missions
        .store
        .update_project(WS, |p| {
            p.lifecycle = crate::model::Lifecycle::Stopped;
            Ok(())
        })
        .unwrap();
    assert!(!missions.may_resume_after_restart(WS, "cwc_coord").unwrap());
}

/// A turn the app's closing cut in the middle (the runtime's interrupted
/// run): the app's resume turn is never started for a run the engine started
/// itself (its own restart rules decide it) or one that took the engine's
/// events (a wake: the engine sends them again). Otherwise the same rules.
#[test]
fn n10_bgresume_04_an_interrupted_turn_is_resumed_only_when_it_is_not_the_engine_s_own() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "Done part 0.", 5);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(agent.state, AgentState::Idle);
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));

    // The engine's own turn of the agent: never this pass's.
    assert!(missions.may_resume_after_restart(WS, &agent.conversation_id).unwrap());
    assert!(!missions.may_resume_interrupted_after_restart(WS, &agent.conversation_id, "run_1").unwrap());
    // A turn of the agent's conversation the engine did not start: the agent's rules.
    assert!(missions.may_resume_interrupted_after_restart(WS, &agent.conversation_id, "run_owner_direct").unwrap());

    // The Coordinator: the owner's own turn may resume, a turn that took the
    // engine's events (a wake) may not.
    assert!(missions.may_resume_interrupted_after_restart(WS, "cwc_coord", "run_coord_1").unwrap());
    let wake = match missions.store.last_delivered_wake(WS).unwrap().and_then(|b| b.run_id) {
        Some(run) => run,
        None => {
            let ids: Vec<i64> = missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().iter().map(|i| i.id).collect();
            assert!(!ids.is_empty(), "the agent's answer waits for the Coordinator");
            missions.store.mark_delivered(ids, Some("run_coord_steered".into())).unwrap();
            "run_coord_steered".into()
        }
    };
    assert!(missions.may_resume_after_restart(WS, "cwc_coord").unwrap());
    assert!(!missions.may_resume_interrupted_after_restart(WS, "cwc_coord", &wake).unwrap(), "{wake}");

    // A conversation of no project: the runtime's rules decide.
    assert!(missions.may_resume_interrupted_after_restart(WS, "cwc_not_a_project_s", "run_x").unwrap());
}
