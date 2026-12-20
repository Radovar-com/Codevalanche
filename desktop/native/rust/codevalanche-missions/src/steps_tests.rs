//! The coordinator's steps for an agent (SPEC-SINCRONIZARE S2): given with
//! `missions_start_agents`, in the agent's task, ticked by the agent itself
//! with `codevalanche_step_done`, and carried to the Studio in the overview.

use serde_json::json;

use crate::engine_tests::{args, setup, WS};
use crate::{steps, text, tools, views};

fn overview_task(missions: &crate::Missions, conversation_id: &str) -> serde_json::Value {
    let project = missions.store.project(WS).unwrap().unwrap();
    let overview = views::overview(&project, &missions.store.agents(WS).unwrap(), false);
    overview["tasks"].as_array().unwrap().iter().find(|t| t["conversationId"] == conversation_id).cloned().unwrap()
}

#[test]
fn the_agent_ticks_the_coordinators_steps_and_the_overview_shows_them() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(text::playbook(&project, true).contains("add steps"), "the coordinator is told it can");

    let started = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": [
        {"title": "Card payment", "instructions": "Add card payment.", "steps": [" Read the checkout ", "Add Stripe in test mode", "Run the tests"]},
        {"title": "Docs", "instructions": "Write the docs."}
    ]})));
    assert_eq!(started["ok"], true, "{started}");
    let card = started["agents"][0]["conversationId"].as_str().unwrap().to_owned();
    let docs = started["agents"][1]["conversationId"].as_str().unwrap().to_owned();
    let prompt = fake.w().started.iter().map(|s| s.1.prompt.clone()).find(|p| p.contains("Add card payment.")).unwrap();
    assert!(prompt.contains("codevalanche_step_done") && prompt.contains("1. Read the checkout\n2. Add Stripe in test mode\n3. Run the tests"), "{prompt}");

    let shown = overview_task(&missions, &card)["steps"].clone();
    assert_eq!(shown, json!([{"text": "Read the checkout", "done": false}, {"text": "Add Stripe in test mode", "done": false}, {"text": "Run the tests", "done": false}]));
    assert!(overview_task(&missions, &docs).get("steps").is_none(), "no steps given: none shown");

    let ticked = steps::agent_call(&missions, WS, &card, &args(json!({"step": 2})));
    assert_eq!(ticked["ok"], true, "{ticked}");
    assert_eq!(ticked["steps"][1]["done"], true);
    assert_eq!(overview_task(&missions, &card)["steps"][1]["done"], true);
    assert_eq!(overview_task(&missions, &card)["steps"][0]["done"], false);
    let unticked = steps::agent_call(&missions, WS, &card, &args(json!({"step": 2, "done": false})));
    assert_eq!(unticked["steps"][1]["done"], false, "a step to redo is unticked");

    for bad in [json!({}), json!({"step": 0}), json!({"step": 4}), json!({"step": 1, "done": "yes"})] {
        let answer = steps::agent_call(&missions, WS, &card, &args(bad.clone()));
        assert_eq!(answer["ok"], false, "{bad}");
        assert!(answer["error"].as_str().is_some_and(|e| !e.is_empty()), "{bad}: says why");
    }
    assert_eq!(steps::agent_call(&missions, WS, &docs, &args(json!({"step": 1})))["ok"], false, "no steps to tick");
    assert_eq!(steps::agent_call(&missions, WS, "cwc_stranger", &args(json!({"step": 1})))["ok"], false, "not a project agent");
}

#[test]
fn bad_steps_are_refused_before_anything_starts() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let too_many: Vec<String> = (0..13).map(|i| format!("Step {i}")).collect();
    for steps in [json!("one string"), json!(too_many), json!([""]), json!(["x".repeat(161)]), json!([3])] {
        let answer = tools::call(&missions, WS, "call_bad", "missions_start_agents", &args(json!({"agents": [{"title": "A", "instructions": "B", "steps": steps}]})));
        assert_eq!(answer["ok"], false, "{steps}");
    }
    assert_eq!(fake.started_len(), 0, "nothing started");
    assert_eq!(steps::parse_steps(None), Ok(vec![]));
    assert_eq!(steps::parse_steps(Some(&json!(null))), Ok(vec![]));
}

/// Plan in chat 5.5 (Maintainer, 7 Dec 2026): a correction of the coordinator
/// brings a new list of steps for an agent at work; ticked steps it keeps stay
/// ticked, and the steps it adds are marked new for the agent's window.
#[test]
fn a_correction_brings_a_new_list_of_steps_and_marks_the_new_ones() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": [
        {"title": "Card payment", "instructions": "Add card payment.", "steps": ["Read the checkout", "Add Stripe in test mode", "Run the tests"]}
    ]})));
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    let card = started["agents"][0]["conversationId"].as_str().unwrap().to_owned();
    assert_eq!(steps::agent_call(&missions, WS, &card, &args(json!({"step": 1})))["ok"], true);

    fake.w().steer_ok = true;
    let answer = tools::call(&missions, WS, "c", "missions_message_agent", &args(json!({"agent": id, "message": "Use PayPal, not Stripe.",
        "mode": "correction", "steps": ["Read the checkout", "Add PayPal in sandbox mode", "Run the tests"]})));
    assert_eq!(answer["delivery"], "delivered_now", "{answer}");
    assert_eq!(overview_task(&missions, &card)["steps"], json!([
        {"text": "Read the checkout", "done": true},
        {"text": "Add PayPal in sandbox mode", "done": false, "new": true},
        {"text": "Run the tests", "done": false}
    ]));
    let bad = tools::call(&missions, WS, "c2", "missions_message_agent", &args(json!({"agent": id, "message": "x", "steps": [""]})));
    assert_eq!(bad["ok"], false, "{bad}");
}
