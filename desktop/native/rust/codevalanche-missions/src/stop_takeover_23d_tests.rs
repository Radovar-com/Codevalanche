//! 23 Dec 2026: what the owner's pause, their Stop and a takeover leave behind.

use serde_json::json;

use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::model::AgentState;
use crate::turns::TurnOrigin;
use crate::{tools, Agent, Missions, Phase};

fn agent(m: &Missions, title: &str) -> Agent {
    m.store.agents(WS).unwrap().into_iter().find(|a| a.title == title).unwrap()
}

fn minutes(m: &Missions, fake: &Fake, n: usize) {
    for _ in 0..n {
        fake.advance_for_tests(60_000);
        m.tick(WS).unwrap();
    }
}

fn pass(m: &Missions, call: &str, id: &str) {
    let ok = tools::call(m, WS, call, "missions_verify_agent", &args(json!({"agent": id, "outcome": "passed", "note": "Read.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(ok["ok"], true, "{ok}");
}

#[test]
fn the_wake_after_a_pause_says_the_answer_was_cut_and_says_it_once() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().dispatched = true;
    start(&m, "c1", 1);
    tools::call(&m, WS, "c2", "missions_start_agents", &args(json!({"agents": [{"title": "Other", "instructions": "Something else."}]})));
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    fake.finish(&agent(&m, "Task 0").run_id.unwrap());
    minutes(&m, &fake, 4);
    let wake = m.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_1", "the coordinator was woken");
    assert!(!fake.last_prompt().contains(crate::text::CUT_BY_PAUSE), "nothing was cut yet");
    fake.set(&wake, Phase::Running, "I am looking at", 4);
    m.pause_project(WS).unwrap();
    minutes(&m, &fake, 1);
    let before = fake.started_len();
    m.resume_project(WS, &[]).unwrap();
    minutes(&m, &fake, 4);
    let after = fake.prompts()[before..].to_vec();
    let told: Vec<_> = after.iter().filter(|p| p.contains(crate::text::CUT_BY_PAUSE)).collect();
    assert_eq!(told.len(), 1, "{after:#?}");
    assert!(told[0].contains("Task 0"), "with the update it was answering: {}", told[0]);
    // The next wake is an ordinary one.
    let again = m.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    fake.finish(&again);
    let before = fake.started_len();
    fake.finish(&agent(&m, "Other").run_id.unwrap());
    minutes(&m, &fake, 4);
    let next = fake.prompts()[before..].to_vec();
    assert!(next.iter().any(|p| p.contains("Other")), "{next:#?}");
    assert!(next.iter().all(|p| !p.contains(crate::text::CUT_BY_PAUSE)), "{next:#?}");
}

#[test]
fn a_turn_the_agents_own_tool_starts_after_the_owners_stop_is_stopped_too() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    m.stop_agent(WS, &agent(&m, "Task 0").agent_id, true).unwrap();
    let stopped = agent(&m, "Task 0");
    fake.set("run_self", Phase::Running, "", 1);
    assert!(!m.on_agent_self_turn(WS, &stopped.conversation_id, "run_self").unwrap(), "the agent does not work on it");
    assert_eq!(fake.w().runs["run_self"].phase, Phase::Cancelled);
    let now = agent(&m, "Task 0");
    assert_eq!((now.state, now.run_id), (AgentState::Cancelled, stopped.run_id.clone()));
    // What the owner writes there works, and Stop reaches it.
    fake.set("run_owner", Phase::Running, "", 1);
    m.on_agent_turn_started(WS, &stopped.conversation_id, "run_owner", TurnOrigin::Owner, None).unwrap();
    assert_eq!(fake.w().runs["run_owner"].phase, Phase::Running);
    assert_eq!(agent(&m, "Task 0").run_id.as_deref(), Some("run_owner"));
}

#[test]
fn an_agent_that_waits_for_new_work_starts_once_that_work_is_checked() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    start(&m, "c1", 1);
    let first = agent(&m, "Task 0");
    fake.finish(first.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    pass(&m, "v1", &first.agent_id);
    m.message_agent(WS, &first.agent_id, "Now change the API.", false).unwrap();
    tools::call(&m, WS, "c2", "missions_start_agents", &args(json!({"agents": [{"title": "Screen", "instructions": "On the new API.", "after": [first.agent_id]}]})));
    fake.set("run_coord_1", Phase::Finished, "Started.", 2);
    let before = fake.started_len();
    fake.finish(agent(&m, "Task 0").run_id.as_deref().unwrap());
    minutes(&m, &fake, 4);
    assert_eq!(agent(&m, "Screen").state, AgentState::Queued, "the old pass is not one of the new work");
    let told = fake.prompts()[before..].to_vec();
    assert!(told.iter().any(|p| p.contains("Task 0")), "the coordinator is asked to check it, or Screen waits for ever: {told:#?}");
    pass(&m, "v2", &first.agent_id);
    minutes(&m, &fake, 1);
    assert_eq!(agent(&m, "Screen").state, AgentState::Working);
}

/// N10: on 1.1.90.4 the background command of the agent taken over wrote in the new one's file.
#[test]
fn the_new_agent_waits_until_what_the_old_one_left_running_is_closed() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let old = agent(&m, "Task 0");
    fake.w().left_open.push(old.conversation_id.clone());
    assert_eq!(m.take_over(WS, &old.agent_id, None, None, None).unwrap()["state"], "stopping");
    assert_eq!(agent(&m, "Task 0").state, AgentState::Cancelled, "its turn ended");
    let shown = |m: &Missions| {
        let mut view = json!({"tasks": [{"assignmentId": old.agent_id}]});
        m.show_takeovers(WS, &mut view).unwrap();
        view["tasks"][0].clone()
    };
    assert_eq!((shown(&m)["stopping"].clone(), shown(&m)["stopUnconfirmed"].clone()), (json!(true), json!(null)));
    minutes(&m, &fake, 2);
    assert_eq!(m.store.agents(WS).unwrap().len(), 1, "two authors never write at once");
    assert_eq!(shown(&m)["stopUnconfirmed"], true, "the owner is told");
    assert!(m.work_waits(), "it is asked again soon");
    fake.w().left_open.clear();
    m.tick(WS).unwrap();
    assert_eq!(m.store.agents(WS).unwrap().len(), 2);
    assert_eq!(shown(&m)["stopping"], json!(null));
}

#[test]
fn a_simple_stop_ends_nothing_the_agent_left_running() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    m.stop_agent(WS, &agent(&m, "Task 0").agent_id, true).unwrap();
    minutes(&m, &fake, 2);
    assert!(fake.w().closed.is_empty());
}

/// Windows, 23 Dec 2026: after a simple Stop on Codex the command wrote on for up to 55 s, and a
/// takeover asked meanwhile started the new agent over it.
#[test]
fn a_takeover_after_a_simple_stop_also_waits_for_what_was_left_running() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    let old = agent(&m, "Task 0");
    m.stop_agent(WS, &old.agent_id, true).unwrap();
    minutes(&m, &fake, 2);
    assert_eq!(agent(&m, "Task 0").state, AgentState::Cancelled, "it reads stopped");
    fake.w().left_open.push(old.conversation_id.clone());
    assert_eq!(m.take_over(WS, &old.agent_id, None, None, None).unwrap()["state"], "stopping");
    minutes(&m, &fake, 2);
    assert_eq!(m.store.agents(WS).unwrap().len(), 1, "the old command still writes");
    fake.w().left_open.clear();
    m.tick(WS).unwrap();
    assert_eq!(m.store.agents(WS).unwrap().len(), 2);
}

/// Also one that had finished by itself, so no Stop of the owner's holds it.
#[test]
fn an_agent_taken_over_starts_no_turn_by_itself_until_the_owner_writes_to_it() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    fake.finish(agent(&m, "Task 0").run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let old = agent(&m, "Task 0");
    assert!(!m.holds_automatic_turn(WS, &old.conversation_id));
    let new = m.take_over(WS, &old.agent_id, None, None, None).unwrap();
    assert_eq!(new["state"], "started", "{new}");
    let closed = fake.w().closed.clone();
    assert!(!closed.is_empty() && closed.iter().all(|c| *c == old.conversation_id), "its kept CLI is closed too, and no other: {closed:?}");
    assert!(m.holds_automatic_turn(WS, &old.conversation_id));
    assert!(!m.may_resume_after_restart(WS, &old.conversation_id).unwrap());
    fake.set("run_self", Phase::Running, "", 1);
    assert!(!m.on_agent_self_turn(WS, &old.conversation_id, "run_self").unwrap());
    assert_eq!(fake.w().runs["run_self"].phase, Phase::Cancelled);
    assert_eq!(m.store.agent(&old.agent_id).unwrap().unwrap().run_id, old.run_id);
    // The owner's words make it its own again.
    fake.set("run_owner", Phase::Running, "", 1);
    m.on_agent_turn_started(WS, &old.conversation_id, "run_owner", TurnOrigin::Owner, None).unwrap();
    assert!(!m.holds_automatic_turn(WS, &old.conversation_id));
}

/// The coordinator's words neither cancel a takeover that waits nor wake the old agent after it.
#[test]
fn the_coordinators_message_does_not_put_an_agent_taken_over_back_to_work() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    start(&m, "c1", 1);
    fake.finish(agent(&m, "Task 0").run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let old = agent(&m, "Task 0");
    fake.w().left_open.push(old.conversation_id.clone());
    assert_eq!(m.take_over(WS, &old.agent_id, None, None, None).unwrap()["state"], "stopping");
    let write = |call: &str| tools::call(&m, WS, call, "missions_message_agent", &args(json!({"agent": old.agent_id, "message": "Go on."})));
    let kept = |m: &Missions| m.store.agent(&old.agent_id).unwrap().unwrap();
    let answer = write("w1");
    m.tick(WS).unwrap();
    assert_eq!((kept(&m).state, kept(&m).run_id), (old.state, old.run_id.clone()), "{answer}");
    fake.w().left_open.clear();
    m.tick(WS).unwrap();
    let new = m.store.agents(WS).unwrap().into_iter().find(|a| a.agent_id != old.agent_id).expect("the takeover went on");
    fake.finish(new.run_id.as_deref().unwrap());
    m.tick(WS).unwrap();
    let answer = write("w2");
    m.tick(WS).unwrap();
    assert_eq!(kept(&m).run_id, old.run_id, "{answer}");
}
