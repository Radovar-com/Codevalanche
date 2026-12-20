//! "What is left for me to decide, what can be closed?" (Maintainer, 13 Nov 2026):
//! `missions_list_agents` puts every agent in the group the owner cares about,
//! and closing what can be closed never touches what still needs the owner.

use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, WS};
use crate::model::{AgentState, ACCEPTED_BY_OWNER, CLOSED_BY_COORDINATOR, DELETED_BY_OWNER};
use crate::{text, tools};

fn set(missions: &crate::Missions, id: &str, state: AgentState, reason: Option<&str>) {
    let reason = reason.map(str::to_owned);
    missions
        .store
        .update_agent(id, None, move |a| {
            a.state = state;
            a.waiting_reason = reason;
            Ok(())
        })
        .unwrap();
}

fn checked(missions: &crate::Missions, id: &str, outcome: &str) {
    let (id, outcome) = (id.to_owned(), outcome.to_owned());
    missions
        .store
        .update_project(WS, move |p| {
            p.settings.agent_checks.insert(id, json!({"outcome": outcome, "round": 1}));
            Ok(())
        })
        .unwrap();
}

fn merge(missions: &crate::Missions, id: &str, state: &str) {
    let (id, state) = (id.to_owned(), state.to_owned());
    missions
        .store
        .update_project(WS, move |p| {
            p.settings.agent_merges.insert(id, json!({"state": state, "branch": "b", "target": "main", "files": ["a.rs"]}));
            Ok(())
        })
        .unwrap();
}

fn row<'a>(listed: &'a Value, id: &str) -> &'a Value {
    listed["agents"].as_array().unwrap().iter().find(|a| a["id"] == id).unwrap_or(&Value::Null)
}

fn ids(listed: &Value, group: &str) -> Vec<String> {
    let mut ids: Vec<String> = listed["groups"][group].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect();
    ids.sort();
    ids
}

#[test]
fn the_list_says_what_waits_for_the_owner_what_runs_and_what_can_be_closed() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let mut id: Vec<String> = vec![];
    for (call, n) in [("call_1", 6), ("call_2", 5)] {
        let started = start(&missions, call, n);
        id.extend(started["agents"].as_array().unwrap_or_else(|| panic!("{started}")).iter().map(|a| a["id"].as_str().unwrap().to_owned()));
    }

    set(&missions, &id[0], AgentState::Waiting, None); // an approval or a question
    set(&missions, &id[1], AgentState::Waiting, Some("quota")); // resumes by itself
    set(&missions, &id[2], AgentState::Idle, None); // finished, not checked yet
    set(&missions, &id[3], AgentState::Idle, None);
    checked(&missions, &id[3], "passed");
    set(&missions, &id[4], AgentState::Idle, None);
    checked(&missions, &id[4], "unable");
    set(&missions, &id[5], AgentState::Idle, None);
    checked(&missions, &id[5], "passed");
    merge(&missions, &id[5], "conflict");
    set(&missions, &id[6], AgentState::Done, Some(CLOSED_BY_COORDINATOR));
    set(&missions, &id[7], AgentState::Cancelled, Some(DELETED_BY_OWNER));
    set(&missions, &id[8], AgentState::Failed, None);
    set(&missions, &id[9], AgentState::Waiting, Some("watchdog"));
    set(&missions, &id[10], AgentState::Idle, None);
    checked(&missions, &id[10], "passed");
    merge(&missions, &id[10], "waiting"); // uncommitted changes in the project folder: retries by itself

    let listed = tools::call(&missions, WS, "c", "missions_list_agents", &serde_json::Map::new());
    assert_eq!(listed["ok"], true, "{listed}");
    let sorted = |mut v: Vec<&String>| {
        v.sort();
        v.into_iter().cloned().collect::<Vec<_>>()
    };
    assert_eq!(ids(&listed, "needs_owner"), sorted(vec![&id[0], &id[4], &id[5], &id[9]]), "{listed}");
    assert_eq!(ids(&listed, "to_check"), sorted(vec![&id[2]]));
    assert_eq!(ids(&listed, "can_close"), sorted(vec![&id[3], &id[8]]));
    assert_eq!(ids(&listed, "closed"), sorted(vec![&id[6]]));
    // A usage-limit pause is never "waiting on you"; the untouched ones are queued.
    let working = ids(&listed, "working");
    assert!(working.contains(&id[1]) && working.contains(&id[10]), "{listed}");

    assert_eq!(row(&listed, &id[0])["ownerNeed"], "approval_or_answer");
    assert_eq!(row(&listed, &id[9])["ownerNeed"], "stopped_answering");
    assert_eq!(row(&listed, &id[4])["ownerNeed"], "accept_or_send_back");
    assert_eq!(row(&listed, &id[5])["ownerNeed"], "merge_conflict_choice");
    assert_eq!(row(&listed, &id[5])["merge"], "conflict");
    assert_eq!(row(&listed, &id[3])["check"], "passed");
    assert!(row(&listed, &id[3])["ownerNeed"].is_null());
    assert_eq!(row(&listed, &id[6])["closedBy"], "coordinator");
    assert_eq!(row(&listed, &id[1])["state"], "waiting", "the raw state stays as before");
    // The deleted conversation is counted, never offered.
    assert!(row(&listed, &id[7]).is_null());
    assert_eq!(listed["deletedByOwner"], 1);
    assert_eq!(listed["agents"].as_array().unwrap().len(), 10);
    // Every listed agent is in exactly one group.
    let total: usize = ["needs_owner", "working", "to_check", "can_close", "closed"]
        .iter()
        .map(|g| listed["groups"][g].as_array().unwrap().len())
        .sum();
    assert_eq!(total, 10);
}

#[test]
fn closing_what_can_be_closed_never_closes_what_still_needs_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let started = start(&missions, "call_1", 3);
    let id: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    set(&missions, &id[0], AgentState::Idle, None);
    checked(&missions, &id[0], "passed");
    set(&missions, &id[1], AgentState::Failed, None);
    set(&missions, &id[2], AgentState::Waiting, None);

    let listed = tools::call(&missions, WS, "c", "missions_list_agents", &serde_json::Map::new());
    let mut targets = ids(&listed, "can_close");
    targets.push(id[2].clone()); // a careless coordinator also names the waiting one
    let closed = tools::call(&missions, WS, "c", "missions_close_agents", &args(json!({"agents": targets})));
    assert_eq!(closed["closed"].as_array().unwrap().len(), 2, "{closed}");
    assert_eq!(closed["notClosed"].as_array().unwrap().len(), 1, "the waiting one is refused: {closed}");

    let after = tools::call(&missions, WS, "c", "missions_list_agents", &serde_json::Map::new());
    let mut both = vec![id[0].clone(), id[1].clone()];
    both.sort();
    assert_eq!(ids(&after, "closed"), both);
    assert_eq!(ids(&after, "needs_owner"), vec![id[2].clone()]);
    assert!(ids(&after, "can_close").is_empty());
    // Closing deletes nothing: the conversations are still there.
    assert_eq!(row(&after, &id[0])["conversationId"], row(&listed, &id[0])["conversationId"]);
    // An owner's "Accept as is" reads as closed by the owner.
    set(&missions, &id[0], AgentState::Done, Some(ACCEPTED_BY_OWNER));
    let accepted = tools::call(&missions, WS, "c", "missions_list_agents", &serde_json::Map::new());
    assert_eq!(row(&accepted, &id[0])["closedBy"], "owner");
}

#[test]
fn the_coordinator_is_told_to_answer_from_the_groups_and_to_close_only_when_asked() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    let playbook = text::playbook(&project, false);
    assert!(playbook.contains("what is left for them to decide"), "{playbook}");
    assert!(playbook.contains("call missions_list_agents and answer from its groups"));
    assert!(playbook.contains("needs_owner first"));
    assert!(playbook.contains("close nothing until the owner asks"));
}

#[test]
fn the_overview_carries_the_same_owner_groups_for_the_left_bar() {
    // SPEC-DECISIONS (Maintainer, 14 Nov 2026): DECISIONS in the left bar reads the groups the Coordinator answers from.
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let started = start(&missions, "call_1", 4);
    let id: Vec<String> = started["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect();
    set(&missions, &id[0], AgentState::Waiting, Some("watchdog"));
    set(&missions, &id[1], AgentState::Idle, None);
    checked(&missions, &id[1], "unable");
    set(&missions, &id[2], AgentState::Idle, None);
    checked(&missions, &id[2], "passed");
    merge(&missions, &id[2], "conflict");
    set(&missions, &id[3], AgentState::Failed, None);
    let project = missions.store.project(WS).unwrap().unwrap();
    let view = crate::views::overview(&project, &missions.store.agents(WS).unwrap(), false);
    let listed = tools::call(&missions, WS, "c", "missions_list_agents", &serde_json::Map::new());
    for agent in &id {
        let task = view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == agent.as_str()).unwrap();
        let listed = row(&listed, agent);
        assert_eq!(task["ownerStatus"]["group"], listed["group"], "{task}");
        assert_eq!(task["ownerStatus"]["ownerNeed"], listed["ownerNeed"], "{task}");
    }
    let need = |i: usize| view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == id[i].as_str()).unwrap()["ownerStatus"]["ownerNeed"].clone();
    assert_eq!(need(0), "stopped_answering");
    assert_eq!(need(1), "accept_or_send_back");
    assert_eq!(need(2), "merge_conflict_choice");
    assert!(need(3).is_null());
}
