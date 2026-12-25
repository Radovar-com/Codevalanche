//! STOP-TINE-27n: the owner's Stop in an agent's chat holds against words the coordinator had
//! already queued behind that turn (D20 "stopped", step 5, on the 1.1.76 candidate; the events are in
//! `lant-1176-270403/profil-d20`: Stop at 04:04:48.37Z, a new agent turn at 04:04:50.27Z).

use crate::engine::{Delivery, OwnerMessage, Phase, NOT_DELIVERED_STOPPED_BY_OWNER};
use crate::engine_tests::{setup, start, WS};
use crate::model::{AgentState, STOPPED_IN_TURN};
use crate::sol_24n_0035_tests::COORD;

#[test]
fn words_the_coordinator_queued_before_the_owners_stop_do_not_start_the_agent_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    // The agent works; the coordinator, woken by the owner's words, tells it to proceed. The words wait.
    let (_, delivery) = missions.message_agent_identified(WS, &id, "Proceed with the instructions you just received.", false, Some(COORD)).unwrap();
    assert_eq!(delivery, Delivery::Queued);
    let started_before = fake.w().started.len();
    // The owner presses Stop in the agent's chat: the turn ends cancelled, and the engine stopped nothing itself.
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!((agent.state, agent.waiting_reason.as_deref()), (AgentState::Idle, Some(STOPPED_IN_TURN)), "it stays stopped");
    assert_eq!(fake.agent_starts_since(started_before), 0, "the queued words start no agent turn");
    assert_eq!(missions.store.pending_inbox(WS, &id).unwrap().len(), 1, "the words still wait; they are not lost");
    // The coordinator cannot push it either, until the owner asks (SOL-24n 0035).
    let (_, pushed) = missions.message_agent_identified(WS, &id, "Continue now.", false, Some("call_2")).unwrap();
    assert_eq!(pushed, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER));
    // The owner writes to the coordinator: the agent still stays stopped (F04).
    fake.w().owner = Some(OwnerMessage { text: "Continue it.".into(), at_ms: Some(agent.updated_at_ms + 60_000), replies_since: 0 });
    let (_, pushed) = missions.message_agent_identified(WS, &id, "Continue from where you stopped.", false, Some("call_3")).unwrap();
    assert_eq!(pushed, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER));
    // The owner starts it themselves, and the held words go with that turn.
    let (_, delivery) = missions.message_agent(WS, &id, "Continue from where you stopped.", false).unwrap();
    assert_eq!(delivery, Delivery::Started);
    missions.tick(WS).unwrap();
    assert!(fake.agent_starts_since(started_before) > 0, "the next turn starts once the owner started it");
    assert!(fake.prompts()[started_before..].iter().any(|prompt| prompt.contains("Proceed with the instructions you just received.")), "with the words that waited");
}

#[test]
fn words_queued_behind_a_stop_the_engine_made_still_start_the_next_turn() {
    // The owner's Stop on the card, then the owner's own "carry on": the engine's stop is in progress
    // (`stopping`), so the turn that ends cancelled is followed by the waiting words, as before.
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    fake.w().slow_cancel = true;
    missions.stop_agent(WS, &id, false).unwrap();
    missions.message_agent(WS, &id, "Carry on with part 2.", false).unwrap();
    let started_before = fake.w().started.len();
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    let agent = missions.store.agents(WS).unwrap().remove(0);
    assert_eq!(agent.state, AgentState::Working);
    assert!(fake.agent_starts_since(started_before) > 0);
}
