//! SOL-24n 0036 (follow-up to 0035, after 1.1.75.1): the hold on an agent the owner stopped
//! (1) applies to the coordinator only, never to the owner's own Reopen or "Verify again",
//! (2) also covers Stop on the agent's card, and (3) dates the stop by the stop itself.
//! F04 (23 Dec 2026): the owner's words to the coordinator no longer end the hold, only their own act on the agent.

use crate::engine::{Delivery, OwnerMessage, NOT_DELIVERED_STOPPED_BY_OWNER, OWNER_STOPPED_AT_FACT};
use crate::engine_tests::{setup, start, WS};
use crate::model::{AgentState, STOPPED_IN_TURN};
use crate::sol_24n_0035_tests::COORD;
use crate::engine::Phase;

const HELD: Delivery = Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER);

#[test]
fn sol_24n_0036_stop_on_the_card_holds_the_coordinator_until_the_owner_starts_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    let stopped = missions.stop_agent(WS, &id, true).unwrap();
    assert_eq!(stopped.state, AgentState::Cancelled);
    let turn = missions.store.turn_of_run(stopped.run_id.as_deref().unwrap()).unwrap().unwrap();
    let at = turn.facts[OWNER_STOPPED_AT_FACT][0].as_i64().expect("the card's Stop is dated on its turn");
    fake.w().owner = Some(OwnerMessage { text: "Do the next task.".into(), at_ms: Some(at - 1), replies_since: 0 });
    let (_, delivery) = missions.message_agent_identified(WS, &id, "Proceeding with the next task.", false, Some(COORD)).unwrap();
    assert_eq!(delivery, HELD, "the coordinator does not undo the owner's Stop on the card");
    fake.w().owner = Some(OwnerMessage { text: "Continue it.".into(), at_ms: Some(at + 1), replies_since: 0 });
    let (_, delivery) = missions.message_agent_identified(WS, &id, "Continue.", false, Some(COORD)).unwrap();
    assert_eq!(delivery, HELD, "the owner's words to the coordinator are not their consent for this agent");
    missions.reopen_agent(WS, &id, None, None).unwrap();
    let (_, delivery) = missions.message_agent_identified(WS, &id, "Continue.", false, Some(COORD)).unwrap();
    assert_ne!(delivery, HELD, "the owner reopened it");
}

#[test]
fn sol_24n_0036_the_coordinators_own_stop_does_not_hold_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    missions.stop_agent(WS, &id, false).unwrap();
    let (_, delivery) = missions.message_agent_identified(WS, &id, "Start again with the fix.", false, Some(COORD)).unwrap();
    assert_ne!(delivery, HELD);
}

#[test]
fn sol_24n_0036_the_owners_own_reopen_is_never_held() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    missions.store.update_agent(&id, None, |a| {
        a.state = AgentState::Idle;
        a.waiting_reason = Some(STOPPED_IN_TURN.to_owned());
        Ok(())
    }).unwrap();
    // "Reopen" / "Verify again" on the card reach the agent through message_agent, without a tool identity.
    let (_, delivery) = missions.message_agent(WS, &id, "Reopened by the owner.", false).unwrap();
    assert_eq!(delivery, Delivery::Started);
}

#[test]
fn sol_24n_0036_marking_the_agent_read_after_the_stop_changes_nothing_about_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    // Stop in the agent's own chat: its run ends cancelled and the app sees it.
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    let agent = missions.store.agent(&id).unwrap().unwrap();
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Idle, Some(STOPPED_IN_TURN)));
    let ended = missions.store.turn_of_run("run_1").unwrap().unwrap().ended_at_ms.unwrap();
    fake.w().owner = Some(OwnerMessage { text: "Continue it.".into(), at_ms: Some(ended + 1), replies_since: 0 });
    // The owner opens the agent: it is marked read, which changes the row after the owner wrote.
    std::thread::sleep(std::time::Duration::from_millis(5));
    let read = missions.store.update_agent(&id, None, |a| { a.unread = !a.unread; Ok(()) }).unwrap();
    assert!(read.updated_at_ms > ended + 1, "the row changed after the owner's message");
    let (_, delivery) = missions.message_agent_identified(WS, &id, "Continue from where you stopped.", false, Some(COORD)).unwrap();
    assert_eq!(delivery, HELD, "read or not, the owner's Stop stands");
    let (_, delivery) = missions.message_agent(WS, &id, "Continue.", false).unwrap();
    assert_eq!(delivery, Delivery::Started, "and their own words to the agent start it");
}

/// 1.1.82 (locks in code): `missions_reopen_agent` is the coordinator's tool too. It reached the
/// agent without the coordinator's identity, so the hold above did not apply: a coordinator woken
/// by the owner's Stop could start the agent again by reopening it instead of messaging it.
#[test]
fn the_coordinators_reopen_is_held_like_its_message_until_the_owner_starts_it() {
    use crate::engine_tests::args;
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    let stopped = missions.stop_agent(WS, &id, true).unwrap();
    let turn = missions.store.turn_of_run(stopped.run_id.as_deref().unwrap()).unwrap().unwrap();
    let at = turn.facts[OWNER_STOPPED_AT_FACT][0].as_i64().unwrap();
    fake.w().owner = Some(OwnerMessage { text: "Do the next task.".into(), at_ms: Some(at - 1), replies_since: 0 });
    let starts = fake.started_len();
    let held = crate::tools::call(&missions, WS, "reopen-1", "missions_reopen_agent", &args(json!({"agent": id, "note": "Continue."})));
    assert_eq!(held["ok"], false, "{held}");
    assert_eq!(held["reason"], NOT_DELIVERED_STOPPED_BY_OWNER, "{held}");
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agent(&id).unwrap().unwrap().state, AgentState::Cancelled, "the owner's Stop stands");
    assert_eq!(fake.agent_starts_since(starts), 0, "nothing was started again");
    // The owner writes to the coordinator after the stop: its reopen is still held.
    fake.w().owner = Some(OwnerMessage { text: "Continue it.".into(), at_ms: Some(at + 1), replies_since: 0 });
    let reopened = crate::tools::call(&missions, WS, "reopen-2", "missions_reopen_agent", &args(json!({"agent": id, "note": "Continue."})));
    assert_eq!(reopened["reason"], NOT_DELIVERED_STOPPED_BY_OWNER, "{reopened}");
    assert_eq!(fake.agent_starts_since(starts), 0, "still nothing started");
    // Their own Reopen goes through.
    missions.reopen_agent(WS, &id, Some("Continue."), None).unwrap();
    let state = missions.store.agent(&id).unwrap().unwrap().state;
    assert!(matches!(state, AgentState::Queued | AgentState::Starting | AgentState::Working), "it works again: {state:?}");
}
