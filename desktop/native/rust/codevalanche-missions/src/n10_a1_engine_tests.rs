//! n10 A1, B-1's own tests on the real engine paths the acceptance tests do
//! not reach: the engine's runs in the ledger (coordinator, restart with
//! the run it retries), K1.4 for a failed foreign turn, K1.5 through the
//! watch, K4.3 for a correction confirmed in the turn, and the tools.
use super::*;
use crate::turns::{TurnEnd as LedgerEnd, TurnOrigin};
use crate::watch::{TurnEnd as WatchEnd, WatchedTurn};

fn owner_notes(f: &Fake) -> usize {
    f.w().posts.iter().filter(|(_, body)| body.contains("ownerWrote")).count()
}

#[test]
fn n10_a1_b1_engine_runs_are_in_the_ledger_and_a_restart_names_the_run_it_retries() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    start(&m, "call_1", 1);
    let agent = m.store.agents(WS).unwrap().remove(0);
    f.w().classes.insert("boom".into(), crate::engine::FailureClass::Transient);
    f.set("run_coord_1", Phase::Finished, "", 1);
    f.set("run_1", Phase::Failed, "", 2);
    m.tick(WS).unwrap();
    let turns = m.store.agent_turns(WS, &agent.agent_id).unwrap();
    assert_eq!(turns.len(), 2, "{turns:?}");
    assert_eq!((turns[0].origin, turns[0].end), (TurnOrigin::Coordinator, Some(LedgerEnd::Failed)));
    assert_eq!(turns[1].origin, TurnOrigin::Restart);
    assert_eq!(turns[1].retry_of_run_id.as_deref(), Some("run_1"));
    assert_eq!(turns[1].run_id, m.store.agent(&agent.agent_id).unwrap().unwrap().run_id.unwrap());
}

#[test]
fn n10_a1_b1_a_failed_harness_turn_is_never_restarted() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    start(&m, "call_1", 1);
    let agent = m.store.agents(WS).unwrap().remove(0);
    f.finish(agent.run_id.as_deref().unwrap());
    f.set("run_coord_1", Phase::Finished, "", 1);
    m.tick(WS).unwrap();
    let started = f.started_len();
    assert!(m.on_agent_self_turn(WS, &agent.conversation_id, "harness-run").unwrap());
    f.set("harness-run", Phase::Failed, "", 2);
    m.tick(WS).unwrap();
    let now = m.store.agent(&agent.agent_id).unwrap().unwrap();
    assert_eq!(now.state, AgentState::Failed, "observed and written");
    assert_eq!(now.restarts, 0);
    // No run of the agent is started again; the failure is posted and its
    // wake waits in the coordinator's inbox (delivered by the wake gate).
    assert!(f.w().started.iter().skip(started).all(|(_, s)| s.role == Role::Coordinator), "no restart: {:?}", f.w().started.iter().map(|(_, s)| s.role).collect::<Vec<_>>());
    assert!(f.w().posts.iter().any(|(_, body)| body.contains("harness-run")), "the failure is posted");
    let woke = f.started_len() > started;
    assert!(woke || !m.store.pending_inbox(WS, COORDINATOR).unwrap().is_empty(), "the coordinator is woken or its wake is queued");
    let turn = m.store.turn_of_run("harness-run").unwrap().unwrap();
    assert_eq!((turn.origin, turn.end), (TurnOrigin::Harness, Some(LedgerEnd::Failed)));
}

#[test]
fn n10_a1_b1_the_watch_says_the_owner_wrote_only_for_an_owner_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    start(&m, "call_1", 1);
    let agent = m.store.agents(WS).unwrap().remove(0);
    f.finish(agent.run_id.as_deref().unwrap());
    f.set("run_coord_1", Phase::Finished, "", 1);
    m.tick(WS).unwrap();
    let turn = |answer: &str| WatchedTurn {
        conversation_id: agent.conversation_id.clone(),
        title: "x".into(),
        end: WatchEnd::Finished,
        answer: answer.into(),
        changed_files: vec![],
    };
    let before = owner_notes(&f);
    // An unmarked direct turn: in the ledger as unknown, no note (K1.5).
    m.on_direct_agent_turn(WS, &agent.conversation_id, "unmarked-run").unwrap();
    m.observe_turn_of_run(WS, "unmarked-run", turn("unmarked answer")).unwrap();
    assert_eq!(owner_notes(&f), before);
    let unmarked = m.store.turn_of_run("unmarked-run").unwrap().unwrap();
    assert_eq!((unmarked.origin, unmarked.answer.as_deref()), (TurnOrigin::Unknown, Some("unmarked answer")));
    // The owner's marked turn: one note, even when its end arrives twice.
    m.on_agent_turn_started(WS, &agent.conversation_id, "owner-run", TurnOrigin::Owner, None).unwrap();
    m.observe_turn_of_run(WS, "owner-run", turn("owner answer")).unwrap();
    // A second note would be a separate post at a later moment.
    f.advance_for_tests(1_000);
    m.observe_turn_of_run(WS, "owner-run", turn("owner answer")).unwrap();
    assert_eq!(owner_notes(&f), before + 1);
    // The owner's notes are keyed by the moment: the next one is later.
    f.advance_for_tests(1_000);
    // n10 A1 0005 (R34-02): a run the ledger does not know (an older
    // build's, or none of ours) carries no owner mark: no note.
    m.observe_turn_of_run(WS, "never-recorded", turn("")).unwrap();
    assert_eq!(owner_notes(&f), before + 1);
}

#[test]
fn n10_a1_b1_a_correction_confirmed_in_the_turn_moves_that_turn_to_the_new_requirement() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    start(&m, "call_1", 1);
    let agent = m.store.agents(WS).unwrap().remove(0);
    let run = agent.run_id.clone().unwrap();
    f.set(&run, Phase::Running, "", 1);
    f.w().steer_ok = true;
    assert_eq!(m.store.turn_of_run(&run).unwrap().unwrap().requirement_rev, 1);
    m.message_agent(WS, &agent.agent_id, "Use the second file too", true).unwrap();
    assert_eq!(f.w().steers.len(), 1, "steered into the running turn");
    let now = m.store.agent(&agent.agent_id).unwrap().unwrap();
    assert_eq!(now.requirement_rev, 2);
    assert_eq!(m.store.turn_of_run(&run).unwrap().unwrap().requirement_rev, 2, "K4.3: the turn answers the new requirement");
    f.set(&run, Phase::Finished, "Done with both files", 3);
    m.tick(WS).unwrap();
    m.verify_agent(WS, &agent.agent_id, "passed", Some("Read both files"), Some(1)).unwrap();
    assert_eq!(m.agent_dimensions(WS, &agent.agent_id).unwrap().verification, "passed");
}

#[test]
fn n10_a1_b1_tools_carry_the_four_values_and_the_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    start(&m, "call_1", 1);
    let agent = m.store.agents(WS).unwrap().remove(0);
    f.set(agent.run_id.as_deref().unwrap(), Phase::Finished, "The whole answer", 2);
    m.tick(WS).unwrap();
    let list = tools::call(&m, WS, "list", "missions_list_agents", &args(json!({})));
    let dims = &list["agents"][0]["dimensions"];
    assert_eq!((dims["execution"].as_str(), dims["verification"].as_str(), dims["delivery"].as_str(), dims["phase"].as_str()),
        (Some("ended"), Some("unverified"), Some("none"), Some("reported")), "{list}");
    let read = tools::call(&m, WS, "read", "missions_read_agent", &args(json!({"agent": agent.agent_id})));
    assert_eq!((read["turn"].as_u64(), read["turnOrigin"].as_str(), read["answer"].as_str()), (Some(1), Some("coordinator"), Some("The whole answer")), "{read}");
    assert_eq!(read["runId"], json!(agent.run_id));
    assert!(read["turnEndedAt"].is_i64());
    assert_eq!(read["dimensions"]["phase"], "reported");
    let missing = tools::call(&m, WS, "read2", "missions_read_agent", &args(json!({"agent": agent.agent_id, "turn": 9})));
    assert_eq!(missing["ok"], false);
    let bad = tools::call(&m, WS, "read3", "missions_read_agent", &args(json!({"agent": agent.agent_id, "turn": 0})));
    assert_eq!(bad["ok"], false);
}
