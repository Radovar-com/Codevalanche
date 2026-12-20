//! `missions_verify_agent`: passed, failed (round 2, back to work) and unable.

use serde_json::json;

use crate::engine::Phase;
use crate::engine_tests::{args, setup, start, WS};
use crate::model::AgentState;
use crate::{text, tools, views};

#[test]
fn the_coordinator_checks_finished_agents_and_sends_a_failed_one_back_as_round_2() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 2);
    let (a, b) = (started["agents"][0]["id"].as_str().unwrap().to_owned(), started["agents"][1]["id"].as_str().unwrap().to_owned());
    let early = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": a, "outcome": "passed"})));
    assert_eq!(early["ok"], false, "a working agent is not checked yet: {early}");
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "done a", 3);
    fake.set("run_2", Phase::Finished, "done b", 3);
    missions.tick(WS).unwrap();
    assert!(missions.store.agents(WS).unwrap().iter().all(|x| x.state == AgentState::Idle));
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(text::playbook(&project, true).contains("missions_verify_agent"), "the coordinator is told to check");
    assert!(views::summary(&project, &missions.store.agents(WS).unwrap(), false)["counts"]["verified"].is_null(), "no checks yet: as before");

    let passed = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": a, "outcome": "passed", "tests": 4, "note": "Ran its 4 tests: all green.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!(passed["check"]["round"], 1, "{passed}");
    let no_note = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": b, "outcome": "failed"})));
    assert_eq!(no_note["ok"], false, "a failure says what failed");
    let failed = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": b, "outcome": "failed", "note": "The login test fails."})));
    assert_eq!(failed["check"]["round"], 2, "{failed}");
    let back = missions.store.agent(&b).unwrap().unwrap();
    assert!(matches!(back.state, AgentState::Queued | AgentState::Starting | AgentState::Working), "it goes back to work: {:?}", back.state);

    let (project, agents) = (missions.store.project(WS).unwrap().unwrap(), missions.store.agents(WS).unwrap());
    let card = views::summary(&project, &agents, false);
    assert_eq!((card["counts"]["verified"].as_u64(), card["counts"]["notVerified"].as_u64()), (Some(1), Some(0)), "{card}");
    let view = views::overview(&project, &agents, false);
    let task = |id: &str| view["tasks"].as_array().unwrap().iter().find(|t| t["threadId"] == id).unwrap().clone();
    assert_eq!(task(&a)["state"], "verified");
    assert_eq!(task(&a)["check"]["tests"], 4);
    assert_eq!((task(&b)["roundCount"].as_u64(), task(&b)["reopenNote"].as_str()), (Some(2), Some("The login test fails.")));

    // Unable: kept as the coordinator said it, the agent stays as it is.
    let run = missions.store.agent(&b).unwrap().unwrap().run_id.unwrap();
    fake.set(&run, Phase::Finished, "done b again", 5);
    missions.tick(WS).unwrap();
    let unable = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": b, "outcome": "unable", "note": "No test runner in this folder."})));
    assert_eq!((unable["check"]["outcome"].as_str(), unable["check"]["round"].as_u64()), (Some("unable"), Some(2)), "{unable}");
    assert_eq!(missions.store.agent(&b).unwrap().unwrap().state, AgentState::Idle);
}

// Maintainer, 14 Nov 2026: "passed" merged the agent's code with no evidence at all.
// Without a note saying what was checked it is refused, nothing is recorded and
// nothing merges; with one, the note stays in the check the owner sees.
#[test]
fn passed_needs_a_note_saying_what_was_checked_before_anything_is_recorded_or_merged() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let a = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Finished, "done a", 3);
    missions.tick(WS).unwrap();
    for bare in [json!({"agent": a, "outcome": "passed"}), json!({"agent": a, "outcome": "passed", "note": "   "}), json!({"agent": a, "outcome": "passed", "tests": 4})] {
        let refused = tools::call(&missions, WS, "c", "missions_verify_agent", &args(bare.clone()));
        assert_eq!(refused["ok"], false, "{bare} -> {refused}");
        assert!(refused["error"].as_str().unwrap().contains("what you checked"), "{refused}");
    }
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(project.settings.agent_checks.get(&a).is_none(), "nothing recorded without evidence");
    assert_eq!(missions.store.agent(&a).unwrap().unwrap().state, AgentState::Idle, "not verified, not merged");

    let passed = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": a, "outcome": "passed", "tests": 4, "note": "Ran npm test: 4 passed; read the diff of login.ts.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!(passed["ok"], true, "{passed}");
    let (project, agents) = (missions.store.project(WS).unwrap().unwrap(), missions.store.agents(WS).unwrap());
    let view = views::overview(&project, &agents, false);
    let task = view["tasks"].as_array().unwrap().iter().find(|t| t["threadId"] == a.as_str()).unwrap().clone();
    assert_eq!((task["state"].as_str(), task["check"]["note"].as_str()), (Some("verified"), Some("Ran npm test: 4 passed; read the diff of login.ts.")), "{task}");
}

/// The schema the coordinator's CLI is given says the same: note is required.
#[test]
fn the_tool_schema_requires_the_note() {
    let catalog: serde_json::Value = serde_json::from_str(include_str!("../../codevalanche-claude-permission-bridge/src/catalog.json")).unwrap();
    let tool = catalog["missions"].as_array().unwrap().iter().find(|t| t["name"] == "missions_verify_agent").unwrap();
    assert!(tool["inputSchema"]["required"].as_array().unwrap().contains(&json!("note")), "{tool}");
}

// Maintainer, 14 Nov 2026: a failed agent showed "done" once closed and could then be
// marked passed (which merges). Failed stays failed through close, on the card
// and in the coordinator's list, and a check of it is refused: no merge.
#[test]
fn a_failed_agent_stays_failed_when_closed_and_is_never_passed() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let a = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.set("run_1", Phase::Failed, "", 2);
    missions.tick(WS).unwrap();
    fake.set("run_2", Phase::Failed, "", 2);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agent(&a).unwrap().unwrap().state, AgentState::Failed);

    let closed = tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": [a]})));
    assert_eq!((closed["ok"].as_bool(), closed["closed"][0]["state"].as_str()), (Some(true), Some("failed")), "{closed}");
    assert_eq!(missions.store.agent(&a).unwrap().unwrap().state, AgentState::Failed, "closing keeps how it ended");
    let listed = tools::call(&missions, WS, "c", "missions_list_agents", &args(json!({})));
    assert_eq!(listed["agents"][0]["state"], "failed", "{listed}");
    let (project, agents) = (missions.store.project(WS).unwrap().unwrap(), missions.store.agents(WS).unwrap());
    let task = views::overview(&project, &agents, false)["tasks"][0].clone();
    assert_eq!(task["state"], AgentState::Failed.ui_task_state(), "{task}");
    assert_ne!(task["state"], "accepted_by_you");
    assert_eq!(task["nativeError"]["outcome"], "failed", "the card says it failed: {task}");

    let check = tools::call(&missions, WS, "c", "missions_verify_agent", &args(json!({"agent": a, "outcome": "passed", "note": "Looks fine.", "covers": "The change asked for.", "check": {"kind": "read"}})));
    assert_eq!(check["ok"], false, "{check}");
    assert!(check["error"].as_str().unwrap().contains("failed: its run ended with an error"), "{check}");
    assert!(missions.store.project(WS).unwrap().unwrap().settings.agent_checks.get(&a).is_none(), "nothing recorded, nothing merged");
}
