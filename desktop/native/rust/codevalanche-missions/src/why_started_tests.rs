//! F04, 23 Dec 2026: why an agent works and what a stop did (`why_started.rs`).
use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, WS};
use crate::{tools, Missions, Phase};

fn view(missions: &Missions) -> Value {
    let agents = missions.store.agents(WS).unwrap();
    let mut view = json!({"tasks": agents.iter().map(|a| json!({"assignmentId": a.agent_id})).collect::<Vec<_>>()});
    missions.explain_starts_and_stops(WS, &mut view).unwrap();
    view
}

#[test]
fn a_turn_says_why_it_started_and_a_stop_nobody_confirmed_is_not_called_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let agent = || missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(view(&missions)["tasks"][0]["started"]["why"], "first");
    fake.finish(agent().run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    tools::call(&missions, WS, "c2", "missions_message_agent", &args(json!({"agent": agent().agent_id, "message": "One more thing."})));
    missions.tick(WS).unwrap();
    assert_eq!(view(&missions)["tasks"][0]["started"]["why"], "message", "{}", view(&missions));

    // The runtime never answers the stop.
    let run = agent().run_id.unwrap();
    fake.w().stubborn.push(run.clone());
    missions.stop_agent(WS, &agent().agent_id, true).unwrap();
    assert!(agent().stopping());
    assert_eq!(view(&missions)["tasks"][0]["stopUnconfirmed"], Value::Null, "just asked");
    fake.advance_for_tests(60_000);
    missions.tick(WS).unwrap();
    assert_eq!(view(&missions)["tasks"][0]["stopUnconfirmed"], true);
    fake.w().stubborn.clear();
    fake.set(&run, Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    assert_eq!(view(&missions)["tasks"][0]["stopUnconfirmed"], Value::Null, "confirmed");
}

/// F03: a note the owner leaves on a task reaches the agent, and its chat, as the owner's.
#[test]
fn the_owners_note_is_the_owners_for_the_agent_and_on_the_screen() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let agent = || missions.store.agents(WS).unwrap().remove(0);
    let said = || fake.w().started.last().unwrap().1.prompt.clone();
    fake.finish(agent().run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    assert!(view(&missions)["tasks"][0]["ownerWords"].is_null());

    missions.task_action(WS, &agent().agent_id, None, "reopen", Some("The title cannot be read.")).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(said(), "New message(s) from the project's owner:\n\nMessage:\nThe title cannot be read.");
    let shown = view(&missions)["tasks"][0].clone();
    assert_eq!((shown["ownerWords"][0]["run"].as_str(), shown["ownerWords"][0]["mixed"].as_bool()), (agent().run_id.as_deref(), Some(false)));
    assert_eq!(shown["started"]["why"], "owner");

    // Without a note the words are the app's; beside the Coordinator's, each says whose it is.
    fake.finish(agent().run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    missions.task_action(WS, &agent().agent_id, None, "reopen", None).unwrap();
    missions.tick(WS).unwrap();
    assert!(said().starts_with("New message(s) from the project's coordinator:"), "{}", said());
    tools::call(&missions, WS, "c3", "missions_message_agent", &args(json!({"agent": agent().agent_id, "message": "Use blue."})));
    missions.task_action(WS, &agent().agent_id, None, "reopen", Some("And bigger.")).unwrap();
    let waiting = view(&missions)["tasks"][0]["ownerWords"][0].clone();
    assert!(waiting["row"].as_str().unwrap().starts_with("missions-queued:") && waiting["run"].is_null(), "{waiting}");
    fake.finish(agent().run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(said(), "New message(s) from the project's owner and its coordinator:\n\nCorrection:\nUse blue.\n\nFrom the owner:\nAnd bigger.");
    assert_eq!(view(&missions)["tasks"][0]["ownerWords"][0]["mixed"], true);
}

/// F01-10: a row that ended opens at its attempt; work under way and a start that was refused name none.
#[test]
fn the_attempt_a_state_speaks_of_is_named_once_it_ended() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let agent = || missions.store.agents(WS).unwrap().remove(0);
    let named = || view(&missions)["tasks"][0]["lastRunId"].clone();
    assert_eq!(named(), Value::Null, "still working");
    let first = agent().run_id.unwrap();
    fake.finish(&first);
    missions.tick(WS).unwrap();
    assert_eq!(named(), first.as_str());

    tools::call(&missions, WS, "c2", "missions_message_agent", &args(json!({"agent": agent().agent_id, "message": "One more thing."})));
    missions.tick(WS).unwrap();
    let second = agent().run_id.unwrap();
    assert_eq!((second != first, named()), (true, Value::Null), "at work again");
    fake.set(&second, Phase::Failed, "The model refused the request.", 9);
    missions.tick(WS).unwrap();
    assert_eq!((agent().state, named()), (crate::AgentState::Failed, json!(second)));

    // The next start was refused: the reason shown is not of the attempt before it.
    missions.store.update_agent(&agent().agent_id, None, |a| { a.last_answer = Some("Its folder is gone.".into()); Ok(()) }).unwrap();
    assert_eq!(named(), Value::Null);
}
