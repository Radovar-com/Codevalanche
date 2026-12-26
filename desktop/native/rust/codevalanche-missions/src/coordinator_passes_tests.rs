//! 22 Dec 2026: one agent, or one project, never holds the others.

use std::sync::{mpsc, Arc};
use std::time::Duration;

use crate::engine::{CoordinatorTurn, Delivery, OwnerMessage, Phase, NOT_DELIVERED_STOPPED_BY_OWNER};
use crate::engine_tests::{args, setup, start, Fake, Gate, WS};
use crate::model::AgentState;
use crate::sol_24n_0035_tests::COORD;
use crate::{tools, Missions, COORDINATOR};

/// The agent's row cannot be written, as with a damaged page of the database.
fn refuse_writes(missions: &Missions, agent_id: &str) {
    let sql = format!(
        "CREATE TRIGGER reject_one_agent BEFORE UPDATE ON missions_agents WHEN NEW.agent_id = '{agent_id}' \
         BEGIN SELECT RAISE(ABORT, 'this row cannot be written'); END"
    );
    missions.store.transaction(move |conn, _| Ok(conn.execute_batch(&sql)?)).unwrap();
}

#[test]
fn an_agent_whose_row_cannot_be_written_never_holds_the_others() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 2);
    let agents = missions.store.agents(WS).unwrap();
    let runs: Vec<String> = agents.iter().map(|a| a.run_id.clone().unwrap()).collect();
    fake.set("run_coord_1", Phase::Finished, "Started them.", 2);
    refuse_writes(&missions, &agents[0].agent_id);
    fake.finish(&runs[0]);
    fake.finish(&runs[1]);
    assert!(missions.tick(WS).is_err(), "the failure is still said");
    assert_eq!(missions.store.agent(&agents[1].agent_id).unwrap().unwrap().state, AgentState::Idle, "the other agent's end is seen");
}

#[test]
fn a_queued_agent_that_cannot_start_never_holds_the_next_one() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    missions.set_launch_on_poll(true);
    start(&missions, "call_1", 2);
    let agents = missions.store.agents(WS).unwrap();
    refuse_writes(&missions, &agents[0].agent_id);
    assert!(missions.tick(WS).is_err(), "the failure is still said");
    assert!(missions.store.agent(&agents[1].agent_id).unwrap().unwrap().run_id.is_some(), "the next one started");
}

#[test]
fn an_agent_the_owner_stopped_stays_stopped_after_the_coordinator_closes_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    // The owner presses Stop in the agent's chat; the Coordinator closes the agent and opens it again.
    fake.set("run_1", Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    let (closed, _) = missions.close_agents(WS, &[id.clone()], false).unwrap();
    assert_eq!(closed[0].state, AgentState::Done);
    let (_, held) = missions.reopen_agent(WS, &id, Some("Go on."), Some(COORD)).unwrap();
    assert_eq!(held, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER));
    // Closed twice, it is still the owner's Stop.
    missions.close_agents(WS, &[id.clone()], false).unwrap();
    let (_, held) = missions.reopen_agent(WS, &id, Some("Go on."), Some(COORD)).unwrap();
    assert_eq!(held, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER), "closed twice");
    // The owner writes to the coordinator: not their consent for this agent (F04).
    let at = missions.store.agent(&id).unwrap().unwrap().updated_at_ms;
    fake.w().owner = Some(OwnerMessage { text: "Continue it.".into(), at_ms: Some(at + 60_000), replies_since: 0 });
    let (_, held) = missions.reopen_agent(WS, &id, Some("Go on."), Some(COORD)).unwrap();
    assert_eq!(held, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER), "the owner did not reopen it");
    // They reopen it themselves: it works again, and a later close carries no old Stop.
    let (_, delivery) = missions.reopen_agent(WS, &id, Some("Go on."), None).unwrap();
    assert_eq!(delivery, Delivery::Started);
    missions.tick(WS).unwrap();
    fake.finish(&missions.store.agent(&id).unwrap().unwrap().run_id.unwrap());
    missions.tick(WS).unwrap();
    fake.w().owner = None;
    missions.close_agents(WS, &[id.clone()], false).unwrap();
    let (_, delivery) = missions.reopen_agent(WS, &id, Some("One more thing."), Some("call_2")).unwrap();
    assert_eq!(delivery, Delivery::Started, "an old Stop is not kept past the work that followed it");
}

const OTHER: &str = "ws_other";

/// Two projects; each has one queued agent, started by the poll.
fn two_projects(dir: &tempfile::TempDir) -> (Arc<Missions>, Fake, [String; 2]) {
    let (missions, fake) = setup(dir);
    missions.set_launch_on_poll(true);
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: OTHER.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_other".into(),
            run_id: "run_coord_other".into(), model_id: Some("anthropic/claude".into()), words: "Another project.".into(), by_missions: false,
        })
        .unwrap();
    let queued = |ws: &str, call: &str| missions.start_agents(ws, call, vec![("A".into(), "Do it.".into())]).unwrap().remove(0).agent_id;
    let ids = [queued(WS, "call_1"), queued(OTHER, "call_2")];
    (Arc::new(missions), fake, ids)
}

/// `work` on its own thread; the test fails, instead of hanging, when it does not come back.
fn soon<T: Send + 'static>(what: &str, work: impl FnOnce() -> T + Send + 'static) -> T {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || { let _ = tx.send(work()); });
    rx.recv_timeout(Duration::from_secs(10)).unwrap_or_else(|_| panic!("{what} waited for another project"))
}

fn state(missions: &Missions, id: &str) -> AgentState {
    missions.store.agent(id).unwrap().unwrap().state
}

#[test]
fn a_slow_start_in_one_project_never_holds_stop_in_another() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, [_, other]) = two_projects(&dir);
    let gate = Gate::default();
    fake.w().gate = Some((WS.into(), gate.clone()));
    let slow = { let engine = missions.clone(); std::thread::spawn(move || engine.tick(WS)) };
    gate.held();
    let (engine, id) = (missions.clone(), other.clone());
    let stopped = soon("Stop", move || engine.stop_agent(OTHER, &id, true).unwrap());
    assert_eq!(stopped.state, AgentState::Cancelled);
    gate.open();
    slow.join().unwrap().unwrap();
}

#[test]
fn the_poll_goes_on_with_the_other_projects_while_one_is_slow() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, [slow, other]) = two_projects(&dir);
    let gate = Gate::default();
    fake.w().gate = Some((WS.into(), gate.clone()));
    let round = |engine: &Arc<Missions>| { let engine = engine.clone(); soon("the poll", move || engine.poll_round()) };
    assert!(round(&missions).is_empty());
    gate.held();
    assert_eq!(state(&missions, &other), AgentState::Working, "the other project's agent started");
    // The next rounds follow the other project; the slow one is not asked again on top.
    let run = missions.store.agent(&other).unwrap().unwrap().run_id.unwrap();
    fake.finish(&run);
    let engine = missions.clone();
    let polled = soon("the poll", move || engine.poll(false));
    assert!(polled.failures.is_empty());
    assert_eq!(state(&missions, &other), AgentState::Idle, "and its end was seen");
    assert!(polled.live, "the poll does not sleep while a pass goes on");
    gate.open();
    missions.pass_that("the slow project's agent never started", || state(&missions, &slow) == AgentState::Working);
    round(&missions);
    assert_eq!(state(&missions, &slow), AgentState::Working);
    let starts = fake.w().started.iter().filter(|(_, s)| s.workspace_root.is_none() && s.role == crate::engine::Role::Agent).count();
    assert_eq!(starts, 2, "each agent started once");
}

#[test]
fn a_slow_look_at_one_coordinators_wake_never_holds_another_project() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, [first, other]) = two_projects(&dir);
    fake.set("run_coord_1", Phase::Finished, "ok", 2);
    missions.tick(WS).unwrap();
    fake.finish(&missions.store.agent(&first).unwrap().unwrap().run_id.unwrap());
    missions.tick(WS).unwrap();
    let wake = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_1", "the Coordinator was woken");
    // Wherever in the pass the runtime is slow to answer about that run.
    for answered in 0..4 {
        let gate = Gate::after(answered);
        fake.w().gate = Some((wake.clone(), gate.clone()));
        let slow = { let engine = missions.clone(); std::thread::spawn(move || engine.tick(WS)) };
        gate.held();
        let engine = missions.clone();
        soon("the other project's pass", move || engine.tick(OTHER)).unwrap();
        gate.open();
        slow.join().unwrap().unwrap();
    }
    assert_eq!(state(&missions, &other), AgentState::Working);
}

/// 23 Dec 2026: with nothing to do, a pass slower than the poll's patience
/// brought another round, as slow, without end.
#[test]
fn a_slow_pass_over_an_idle_project_brings_no_other_round() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let missions = Arc::new(missions);
    fake.set("run_coord_1", Phase::Finished, "Ok.", 1);
    let held_pass = || { let gate = Gate::default(); fake.w().gate = Some(("the owner's queue".into(), gate.clone())); gate };
    let gate = held_pass();
    assert!(missions.poll(true).live, "the slow pass is followed");
    gate.held();
    assert!(missions.poll(false).live);
    // From here any other pass is seen: it would wait at its own gate.
    let next = held_pass();
    gate.open();
    let going = || missions.poll(false).live;
    let begun = std::time::Instant::now();
    while going() {
        assert!(begun.elapsed() < Duration::from_secs(10), "the poll of an idle project never rests");
        std::thread::yield_now();
    }
    // What is written later still brings its round.
    assert!(missions.poll(true).live);
    next.held();
    next.open();
}

#[test]
fn a_pass_that_panics_is_said_and_leaves_its_project_free() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, [first, other]) = two_projects(&dir);
    fake.w().stop_before_agent_admission = true;
    let failures = missions.poll_round();
    assert_eq!(failures.iter().map(|(_, e)| e.code).collect::<Vec<_>>(), ["missions_pass_panicked"]);
    // The failure keeps what the panic said, not a sentence of its own: the interface words it by code.
    assert_eq!(failures[0].1.message, "SOL-F-01: the app stopped before the runtime admitted the start");
    let engine = missions.clone();
    soon("the next round", move || { engine.poll_round(); engine.poll_round() });
    assert_eq!([state(&missions, &first), state(&missions, &other)], [AgentState::Working, AgentState::Working]);
}

#[test]
fn one_project_is_still_served_one_at_a_time() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, _) = two_projects(&dir);
    let inside = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                for _ in 0..50 {
                    let _guard = missions.serial(WS);
                    assert_eq!(inside.fetch_add(1, std::sync::atomic::Ordering::SeqCst), 0, "two at once in one project");
                    std::thread::yield_now();
                    inside.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                }
            });
        }
    });
    let _guard = missions.serial(WS);
    assert!(crate::engine::serial_held_here(WS) && !crate::engine::serial_held_here(OTHER));
}

#[test]
fn what_changed_while_a_pass_was_going_gets_a_pass_of_its_own() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, [first, _]) = two_projects(&dir);
    let gate = Gate::default();
    fake.w().gate = Some((WS.into(), gate.clone()));
    missions.poll_round();
    gate.held();
    // The pass has already read the project's agents.
    missions.store.insert_agents(vec![crate::model::NewAgent {
        agent_id: "agent_late".into(), workspace_id: WS.into(), conversation_id: "cwc_late".into(), title: "Late".into(),
        instructions: "Do it.".into(), state: AgentState::Queued, worktree_path: None,
    }]).unwrap();
    missions.poll_round();
    gate.open();
    missions.pass_that("the late agent never started without another round", || state(&missions, "agent_late") == AgentState::Working);
    assert_eq!(state(&missions, &first), AgentState::Working);
}

#[test]
fn a_projects_other_agents_are_followed_while_a_copy_is_made() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, [first, _]) = two_projects(&dir);
    missions.poll_round();
    let run = missions.store.agent(&first).unwrap().unwrap().run_id.unwrap();
    let made = tools::call(&missions, WS, "call_iso", "missions_start_agents",
        &args(serde_json::json!({"agents": [{"title": "Own copy", "instructions": "Do it.", "isolation": "worktree"}]})));
    assert_eq!(made["ok"], true, "{made}");
    let isolated = made["agents"][0]["id"].as_str().unwrap().to_owned();
    let gate = Gate::default();
    fake.w().gate = Some(("a copy".into(), gate.clone()));
    missions.poll_round();
    gate.held();
    fake.finish(&run);
    missions.second_passes_at_once();
    missions.poll_round();
    missions.pass_that("the finished agent was not seen", || state(&missions, &first) == AgentState::Idle);
    assert_eq!(state(&missions, &isolated), AgentState::Queued, "its copy is still being made");
    gate.open();
    missions.pass_that("the agent with its own copy never started", || state(&missions, &isolated) == AgentState::Working);
    let starts = fake.w().started.iter().filter(|(_, s)| s.prompt.contains("Do it.") && s.role == crate::engine::Role::Agent).count();
    assert_eq!(starts, 3, "each agent started once");
}

#[test]
fn a_note_whose_mark_cannot_be_kept_is_not_told_again_at_every_pass() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let made = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(serde_json::json!({"agents": [
        {"title": "A", "instructions": "x"}, {"title": "B", "instructions": "y", "after": ["A"]}]})));
    assert_eq!(made["ok"], true, "{made}");
    missions.store.transaction(|conn, _| Ok(conn.execute_batch(
        "CREATE TRIGGER reject_marks BEFORE UPDATE ON missions_dependencies BEGIN SELECT RAISE(ABORT, 'cannot be written'); END")?)).unwrap();
    let id = made["agents"][0]["id"].as_str().unwrap();
    missions.stop_agent(WS, id, false).ok();
    fake.set("run_coord_1", Phase::Running, "", 2);
    let notes = |m: &Missions| m.store.pending_inbox(WS, COORDINATOR).unwrap().len();
    let _ = missions.tick(WS);
    let before = notes(&missions);
    for _ in 0..3 {
        assert!(missions.tick(WS).is_err(), "the failure is said");
    }
    assert_eq!(notes(&missions), before, "no new note at each pass");
}

#[test]
fn a_stop_no_pass_has_seen_yet_stands_after_the_coordinator_closes_the_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    fake.set("run_1", Phase::Cancelled, "", 9);
    let (closed, _) = missions.close_agents(WS, &[id.clone()], true).unwrap();
    assert_eq!(closed[0].state, AgentState::Done);
    let (_, held) = missions.reopen_agent(WS, &id, Some("Go on."), Some(COORD)).unwrap();
    assert_eq!(held, Delivery::Failed(NOT_DELIVERED_STOPPED_BY_OWNER));
}

#[test]
fn an_agent_only_the_coordinator_closed_opens_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let id = missions.store.agents(WS).unwrap()[0].agent_id.clone();
    missions.close_agents(WS, &[id.clone()], true).unwrap();
    let (_, delivery) = missions.reopen_agent(WS, &id, Some("Go on."), Some(COORD)).unwrap();
    assert_eq!(delivery, Delivery::Started);
}
