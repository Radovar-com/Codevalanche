//! 1.1.76.2, D20 "stopped" (27 Nov 2026): the owner wrote in an agent's chat, pressed Stop, and four
//! seconds later the coordinator's "Proceed with the next step" started the agent again. The screen was
//! right to say "working": a new turn was running. The events are in the lab profile
//! `profil-v2-d20-27162222`: the owner's turn cancelled at 14:23:15.425Z, a new agent turn at
//! 14:23:19.866Z with the coordinator's words.
//!
//! STOP-TINE held a turn the engine follows. A turn the owner starts in the agent's chat is not
//! followed (the agent stays Idle on it), so its stop marked nothing.

use crate::engine::{Delivery, OwnerMessage, Phase, NOT_DELIVERED_STOPPED_BY_OWNER};
use crate::engine_tests::{setup, start, WS};
use crate::model::{AgentState, BEHIND_OWNER_TURN, STOPPED_IN_TURN};
use crate::sol_24n_0035_tests::COORD;
use crate::turns::TurnOrigin;

const OWNER_RUN: &str = "run_owner_1";

/// One agent at rest, then the owner writes in its chat: a turn of the owner's runs.
fn an_owner_turn_runs(missions: &crate::engine::Missions, fake: &crate::engine_tests::Fake) -> String {
    start(missions, "call_1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    // Its own work is over and nothing of the engine's is in progress (as in the 0035 tests).
    missions.store.update_agent(&agent.agent_id, None, |a| { a.state = AgentState::Idle; a.waiting_reason = None; Ok(()) }).unwrap();
    fake.set(OWNER_RUN, Phase::Running, "", 1);
    missions.on_agent_turn_started(WS, &agent.conversation_id, OWNER_RUN, TurnOrigin::Owner, None).unwrap();
    let now = missions.store.agent(&agent.agent_id).unwrap().unwrap();
    assert_eq!((now.state, now.run_id.as_deref()), (AgentState::Idle, Some(OWNER_RUN)), "the engine does not follow the owner's turn");
    agent.agent_id
}

#[test]
fn the_coordinators_words_after_the_owner_stopped_their_own_turn_do_not_start_the_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = an_owner_turn_runs(&missions, &fake);
    let started_before = fake.w().started.len();
    // Stop in the agent's chat: the runtime says cancelled. The ledger has not written the end yet.
    fake.set(OWNER_RUN, Phase::Cancelled, "", 2);
    let (agent, delivery) = missions.message_agent_identified(WS, &id, "Proceed with the next step.", false, Some(COORD)).unwrap();
    assert_eq!(delivery, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER));
    assert_eq!(agent.state, AgentState::Idle, "it stays stopped");
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(fake.agent_starts_since(started_before), 0, "no new turn, also once the ledger wrote the end");
    let (_, again) = missions.message_agent_identified(WS, &id, "Continue now.", false, Some(COORD)).unwrap();
    assert_eq!(again, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER), "nor after the ledger caught up");
    // The owner writes to the coordinator after the stop: the agent still waits for the owner (F04).
    let at = missions.store.agent(&id).unwrap().unwrap().updated_at_ms + 60_000;
    fake.w().owner = Some(OwnerMessage { text: "Continue it.".into(), at_ms: Some(at), replies_since: 0 });
    let (_, held) = missions.message_agent_identified(WS, &id, "Continue from where you stopped.", false, Some(COORD)).unwrap();
    assert_eq!(held, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER));
    let (_, delivery) = missions.message_agent(WS, &id, "Continue from where you stopped.", false).unwrap();
    assert_eq!(delivery, Delivery::Started, "the owner's own words start it");
}

#[test]
fn words_that_waited_behind_the_owners_turn_do_not_start_the_agent_when_the_owner_stops_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = an_owner_turn_runs(&missions, &fake);
    // The coordinator writes while the owner's turn still runs: the words wait behind it.
    missions.message_agent_identified(WS, &id, "Proceed with the next step.", false, Some(COORD)).unwrap();
    let waiting = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!((waiting.state, waiting.waiting_reason.as_deref()), (AgentState::Queued, Some(BEHIND_OWNER_TURN)));
    let started_before = fake.w().started.len();
    missions.tick(WS).unwrap();
    assert_eq!(fake.agent_starts_since(started_before), 0, "nothing starts while the owner's turn runs");
    // The owner presses Stop.
    fake.set(OWNER_RUN, Phase::Cancelled, "", 2);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Idle, Some(STOPPED_IN_TURN)), "it stays stopped");
    assert_eq!(fake.agent_starts_since(started_before), 0, "the waiting words start no turn");
    assert_eq!(missions.store.pending_inbox(WS, &id).unwrap().len(), 1, "and they are not lost");
}

#[test]
fn words_that_waited_behind_the_owners_turn_start_the_agent_when_that_turn_finishes() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = an_owner_turn_runs(&missions, &fake);
    missions.message_agent_identified(WS, &id, "Proceed with the next step.", false, Some(COORD)).unwrap();
    let started_before = fake.w().started.len();
    // The owner's turn ends by itself: the coordinator's words are the agent's next turn, as before.
    fake.finish(OWNER_RUN);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert!(fake.agent_starts_since(started_before) > 0, "the agent starts on the words that waited");
    assert!(fake.prompts()[started_before..].iter().any(|prompt| prompt.contains("Proceed with the next step.")));
}

#[test]
fn an_owner_turn_that_finished_does_not_hold_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = an_owner_turn_runs(&missions, &fake);
    fake.finish(OWNER_RUN);
    missions.tick(WS).unwrap();
    let (_, delivery) = missions.message_agent_identified(WS, &id, "One more thing.", false, Some(COORD)).unwrap();
    assert_eq!(delivery, Delivery::Started);
}

/// 1.1.76.3: the thread said "stopped", the card on the left and Tasks said "done".
#[test]
fn the_card_and_tasks_say_stopped_after_the_owner_stopped_their_own_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = an_owner_turn_runs(&missions, &fake);
    let task_state = |missions: &crate::engine::Missions| {
        let project = missions.project_of(WS).unwrap();
        let agents = missions.store.agents(WS).unwrap();
        crate::views::overview(&project, &agents, false)["tasks"][0]["state"].as_str().unwrap_or_default().to_owned()
    };
    fake.set(OWNER_RUN, Phase::Cancelled, "", 2);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Idle, Some(STOPPED_IN_TURN)), "the stop is written on the agent");
    assert_eq!(task_state(&missions), "stopped", "the card and Tasks say what the thread says");
    // The owner writes to the agent again: it works again, and the mark is gone.
    fake.set("run_owner_2", Phase::Running, "", 1);
    missions.on_agent_turn_started(WS, &agent.conversation_id, "run_owner_2", TurnOrigin::Owner, None).unwrap();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().waiting_reason, None);
    // That turn finishes by itself: done, not stopped.
    fake.finish("run_owner_2");
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(task_state(&missions), "done_not_verified");
}

#[test]
fn a_stopped_turn_of_the_engines_own_reads_stopped_on_the_card_too() {
    let agent = |reason: Option<&str>| {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _fake) = setup(&dir);
        start(&missions, "call_1", 1);
        let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
        let reason = reason.map(str::to_owned);
        missions.store.update_agent(&id, None, move |a| { a.state = AgentState::Idle; a.waiting_reason = reason; Ok(()) }).unwrap()
    };
    assert_eq!(crate::views::task_state(&agent(Some(STOPPED_IN_TURN)), false), "stopped");
    assert_eq!(crate::views::task_state(&agent(None), false), "done_not_verified");
    assert_eq!(crate::views::task_state(&agent(Some(STOPPED_IN_TURN)), true), "verified", "a check that passed still wins");
}

/// 1.1.76.4, red 1 run in 3: the first poll after the app starts closes every open turn, so a test
/// that polls for the first time after the Stop is green for the wrong reason. Here the app has
/// been polling for a while, nobody wrote to the agent after the Stop, and the stop must still be
/// written on the next poll.
#[test]
fn a_stop_long_after_the_first_poll_is_written_on_the_next_poll_with_no_help_from_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = an_owner_turn_runs(&missions, &fake);
    // The session is under way: the once-per-start reconciliation is spent.
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let running = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!((running.state, running.waiting_reason.as_deref()), (AgentState::Idle, None));
    assert!(missions.store.turn_of_run(OWNER_RUN).unwrap().unwrap().ended_at_ms.is_none(), "the owner's turn is still open");
    // The owner presses Stop. No message from the coordinator, before or after.
    fake.set(OWNER_RUN, Phase::Cancelled, "", 2);
    missions.tick(WS).unwrap();
    let turn = missions.store.turn_of_run(OWNER_RUN).unwrap().unwrap();
    assert_eq!(turn.end, Some(crate::turns::TurnEnd::Stopped), "the ledger has the end on the very next poll");
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Idle, Some(STOPPED_IN_TURN)), "and the agent says stopped");
    let project = missions.project_of(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    assert_eq!(crate::views::overview(&project, &agents, false)["tasks"][0]["state"], "stopped", "so do the card and Tasks");
}

#[test]
fn an_owner_turn_still_running_or_finished_is_not_closed_as_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = an_owner_turn_runs(&missions, &fake);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert!(missions.store.turn_of_run(OWNER_RUN).unwrap().unwrap().ended_at_ms.is_none(), "a running turn stays open");
    // It finishes by itself: this path leaves it alone (the watch reports a finished turn).
    fake.finish(OWNER_RUN);
    missions.tick(WS).unwrap();
    assert_ne!(missions.store.turn_of_run(OWNER_RUN).unwrap().unwrap().end, Some(crate::turns::TurnEnd::Stopped));
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().waiting_reason, None);
}
