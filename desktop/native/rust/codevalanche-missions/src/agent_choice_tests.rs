//! F02-05, 23 Dec 2026: a name that fits several agents is answered with which ones (`agent_choice.rs`).
use serde_json::{json, Value};

use crate::engine_tests::{args, setup, Fake, WS};
use crate::{tools, Agent, Missions};

fn call(missions: &Missions, tool: &str, arguments: Value) -> Value {
    tools::call(missions, WS, &format!("{tool}{arguments}"), tool, &args(arguments))
}

fn with(titles: &[&str]) -> (tempfile::TempDir, Missions, Fake, Vec<Agent>) {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().folder = Some("C:\\Work\\Shop".into());
    for (index, title) in titles.iter().enumerate() {
        let made = tools::call(&missions, WS, &format!("c{index}"), "missions_start_agents", &args(json!({"agents": [{"title": title, "instructions": "Do it."}]})));
        assert_eq!(made["ok"], true, "{made}");
    }
    let agents = missions.store.agents(WS).unwrap();
    (dir, missions, fake, agents)
}

#[test]
fn every_tool_that_names_an_agent_lists_those_a_title_fits_and_does_nothing() {
    let (_dir, missions, fake, agents) = with(&["Git API", "git  api", "Screen"]);
    let last = 1_798_000_000_000;
    missions.store.update_agent(&agents[1].agent_id, None, move |a| { a.last_activity_at_ms = Some(last); Ok(()) }).unwrap();
    let before = missions.store.agents(WS).unwrap();
    let sent = fake.prompts().len();
    for (tool, arguments) in [
        ("missions_message_agent", json!({"agent": "GIT API", "message": "Go on."})),
        ("missions_message_agent", json!({"agent": "Git API", "message": "Go on.", "mode": "correction"})),
        ("missions_stop_agent", json!({"agent": " Git  API "})),
        ("missions_read_agent", json!({"agent": "Git API"})),
        ("missions_reopen_agent", json!({"agent": "Git API"})),
        ("missions_rename_agent", json!({"agent": "Git API", "title": "New"})),
        ("missions_verify_agent", json!({"agent": "Git API", "outcome": "passed", "note": "Read.", "covers": "its task", "check": {"kind": "read"}})),
        ("missions_wait_agent", json!({"agent": "Git API", "timeoutSeconds": 1})),
        ("missions_start_verifier", json!({"agent": "Git API", "model": "x", "expected": "same"})),
        ("missions_start_agents", json!({"agents": [{"title": "Next", "instructions": "Do it.", "after": ["Git API"]}]})),
    ] {
        let answer = call(&missions, tool, arguments);
        assert_eq!((&answer["ok"], &answer["code"]), (&json!(false), &json!("missions_agent_ambiguous")), "{tool}: {answer}");
        let error = answer["error"].as_str().unwrap();
        for agent in &before[..2] {
            assert!(error.contains(&format!("(id {}, project Shop, {}, last active ", agent.agent_id, agent.state.as_str())), "{tool}: {error}");
        }
        assert!(error.contains(&crate::views::iso(last)) && error.contains("\"Git API\"") && error.contains("\"git api\""), "{tool}: {error}");
        assert!(!error.contains(&agents[2].agent_id), "{tool}: {error}");
    }
    let closed = call(&missions, "missions_close_agents", json!({"agents": ["Git API"], "stop_running": true}));
    assert_eq!(closed["closed"], json!([]), "{closed}");
    assert!(closed["notClosed"][0]["reason"].as_str().unwrap().contains(&agents[1].agent_id), "{closed}");
    assert_eq!((missions.store.agents(WS).unwrap(), fake.prompts().len()), (before, sent), "nothing was done");
}

#[test]
fn a_part_of_a_title_never_picks_an_agent_and_the_close_ones_are_named() {
    let (_dir, missions, _fake, agents) = with(&["Git API", "Git UI", "Digital screen"]);
    let several = call(&missions, "missions_stop_agent", json!({"agent": "git"}));
    assert_eq!(several["code"], "missions_agent_ambiguous", "{several}");
    let error = several["error"].as_str().unwrap();
    assert!(error.contains(&agents[0].agent_id) && error.contains(&agents[1].agent_id) && !error.contains(&agents[2].agent_id), "{error}");
    let one = call(&missions, "missions_stop_agent", json!({"agent": "screen"}));
    assert_eq!(one["code"], "missions_agent_not_found", "{one}");
    assert!(one["error"].as_str().unwrap().contains(&agents[2].agent_id), "{one}");
    let none = call(&missions, "missions_stop_agent", json!({"agent": "Payments"}));
    assert_eq!(none["error"], "There is no agent with that id in this project. Call missions_list_agents for the ids.");
    assert!(missions.store.agents(WS).unwrap().iter().all(|a| a.state == crate::AgentState::Working));
}

#[test]
fn an_id_an_exact_title_and_the_one_left_of_two_still_name_their_agent() {
    let (_dir, missions, _fake, agents) = with(&["Git", "Git API", "Same", "same"]);
    let of = |reference: &str| missions.resolve(WS, reference).unwrap().agent_id;
    assert_eq!((of("git"), of(&agents[2].agent_id), of(&agents[3].conversation_id)), (agents[0].agent_id.clone(), agents[2].agent_id.clone(), agents[3].agent_id.clone()));
    missions.store.update_agent(&agents[2].agent_id, None, |a| { a.waiting_reason = Some(crate::model::DELETED_BY_OWNER.into()); Ok(()) }).unwrap();
    assert_eq!(of("Same"), agents[3].agent_id, "the owner deleted the other");
}

#[test]
fn the_coordinator_is_told_to_ask_which_agent_and_never_to_send_to_all() {
    let (_dir, missions, _fake, _) = with(&[]);
    let project = missions.store.project(WS).unwrap().unwrap();
    for short in [true, false] {
        let told = missions.playbook_as(&project, true, short);
        assert!(told.contains("fits several agents and it matters which") && told.contains("(title, project, last activity) and ask"), "{told}");
    }
}
