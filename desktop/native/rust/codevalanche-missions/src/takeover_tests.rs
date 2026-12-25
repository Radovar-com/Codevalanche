//! F02/F04, 23 Dec 2026: another agent takes over the work (`takeover.rs`).
use std::sync::Arc;

use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, Gate, WS};
use crate::store_tests::open;
use crate::{tools, AgentState, CoordinatorTurn, Missions, Phase};

fn view(missions: &Missions, id: &str) -> Value {
    let mut view = json!({"tasks": [{"assignmentId": id}]});
    missions.show_takeovers(WS, &mut view).unwrap();
    view["tasks"][0].clone()
}

#[test]
fn nothing_starts_until_the_old_agent_confirmed_its_stop_then_exactly_one_does() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let old = missions.store.agents(WS).unwrap().remove(0);
    let waits = tools::call(&missions, WS, "c2", "missions_start_agents", &args(json!({"agents": [{"title": "After it", "instructions": "Then this.", "after": [old.agent_id]}]})));
    assert_eq!(waits["ok"], true, "{waits}");
    let waits = waits["agents"][0]["id"].as_str().unwrap().to_owned();
    let run = old.run_id.clone().unwrap();
    fake.w().stubborn.push(run.clone());

    assert_eq!(missions.take_over(WS, &old.agent_id, None, None, Some("Keep it short.")).unwrap()["state"], "stopping");
    assert_eq!(missions.take_over(WS, &old.agent_id, None, None, None).unwrap()["state"], "stopping", "a second press");
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2, "two authors never work at once");
    assert_eq!(view(&missions, &old.agent_id)["takeover"], json!({"state": "stopping", "by": null}));

    // The app is opened again before the stop is confirmed.
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    fake.w().stubborn.clear();
    fake.set(&run, Phase::Cancelled, "", 9);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    let agents = missions.store.agents(WS).unwrap();
    assert_eq!(agents.len(), 3, "one new agent, however many passes");
    let new = agents.iter().find(|a| a.agent_id != old.agent_id && a.agent_id != waits).unwrap();
    assert_eq!(new.title, old.title);
    assert!(new.instructions.contains(&old.instructions) && new.instructions.contains("Keep it short."), "{}", new.instructions);
    assert_eq!(new.state, AgentState::Working);
    assert_eq!(missions.store.dependencies(WS, &waits).unwrap()[0].depends_on, new.agent_id, "what waited for the old one waits for the new one");
    assert_eq!(view(&missions, &old.agent_id)["takeover"], json!({"state": "started", "by": new.agent_id}));
    assert_eq!(view(&missions, &new.agent_id)["takesOver"]["title"], old.title.as_str());
    let kept = missions.store.agent(&old.agent_id).unwrap().unwrap();
    assert_eq!((kept.state, kept.conversation_id), (AgentState::Cancelled, old.conversation_id), "its attempt stays its own");
}

#[test]
fn what_cannot_start_is_refused_before_the_old_agent_is_stopped_and_a_new_message_wins() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let old = missions.store.agents(WS).unwrap().remove(0);
    let refused = missions.take_over(WS, &old.agent_id, Some("no-such-model"), None, None).unwrap_err();
    assert_eq!(refused.code, "missions_takeover_cannot_start");
    assert_eq!(missions.store.agent(&old.agent_id).unwrap().unwrap().state, AgentState::Working, "it works on");
    assert!(missions.take_over(WS, "nobody", None, None, None).is_err());

    // The owner writes to the old agent before its stop is confirmed: that is what he wants now.
    let run = old.run_id.clone().unwrap();
    fake.w().stubborn.push(run.clone());
    missions.take_over(WS, &old.agent_id, None, None, None).unwrap();
    missions.store.update_agent(&old.agent_id, None, |a| { a.state = AgentState::Queued; a.waiting_reason = None; Ok(()) }).unwrap();
    fake.w().stubborn.clear();
    fake.set(&run, Phase::Cancelled, "", 9);
    missions.tick(WS).unwrap();
    assert_eq!(missions.store.agents(WS).unwrap().len(), 1, "no second agent");
    assert_eq!(view(&missions, &old.agent_id)["takeover"], Value::Null);
}

#[test]
fn a_pass_during_the_takeovers_own_stop_does_not_take_it_for_given_up() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let missions = Arc::new(missions);
    start(&missions, "c1", 1);
    let old = missions.store.agents(WS).unwrap().remove(0);
    let gate = Gate::after(0);
    fake.w().gate = Some((format!("the stop of {}", old.run_id.as_deref().unwrap()), gate.clone()));
    let taking = { let (missions, id) = (missions.clone(), old.agent_id.clone()); std::thread::spawn(move || missions.take_over(WS, &id, None, None, None).unwrap()) };
    gate.held();
    // The takeover is written, the old agent still works: the poll comes now.
    let passing = { let missions = missions.clone(); std::thread::spawn(move || missions.finish_takeovers(WS).unwrap()) };
    let since = std::time::Instant::now();
    while !passing.is_finished() && since.elapsed().as_millis() < 200 { std::thread::yield_now(); }
    gate.open();
    taking.join().unwrap();
    passing.join().unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(view(&missions, &old.agent_id)["takeover"]["state"], "started");
    assert_eq!(missions.store.agents(WS).unwrap().len(), 2, "one took it over");
}

#[test]
fn the_new_agent_works_for_the_same_request_and_reads_the_task_whole() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = tools::call_in_run(&missions, WS, Some("run_coord_1"), "c1", "missions_start_agents",
        &args(json!({"agents": [{"title": "Total", "instructions": "The total must be 795."}]})));
    assert_eq!(started["ok"], true, "{started}");
    let old = missions.store.agents(WS).unwrap().remove(0);
    fake.set(old.run_id.as_deref().unwrap(), Phase::Finished, "Done.\n```codevalanche-report\n{\"status\": \"done\", \"summary\": \"Added.\", \"result\": \"795\", \"remaining\": []}\n```", 3);
    missions.tick(WS).unwrap();
    // The owner asks for something else meanwhile.
    missions.on_coordinator_turn(CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_2".into(), model_id: None, words: "And the logo.".into(), by_missions: false,
    }).unwrap();
    missions.take_over(WS, &old.agent_id, None, None, None).unwrap();
    let new = missions.store.agents(WS).unwrap().into_iter().find(|a| a.agent_id != old.agent_id).unwrap();
    assert_eq!(missions.store.requests_by_agent(WS).unwrap()[&new.agent_id], "run_coord_1");
    assert!(new.instructions.contains("The total must be 795."), "nothing is hidden from it: {}", new.instructions);
}

/// Seen on Windows, 23 Dec 2026: with no model named, the work went to the Coordinator's model.
#[test]
fn with_no_model_named_the_new_agent_works_on_the_old_ones() {
    let new_target = |offered: bool, model: Option<&str>, effort: Option<&str>| {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        crate::engine_tests::n10_d2_tests::with_models(&fake);
        let started = tools::call(&missions, WS, "c1", "missions_start_agents", &args(json!({"agents": [
            {"title": "A", "instructions": "Do it.", "model": "codex:gpt-6-luna", "effort": "high"}
        ]})));
        assert_eq!(started["ok"], true, "{started}");
        let old = missions.store.agents(WS).unwrap().remove(0);
        if !offered {
            fake.w().models.retain(|entry| entry.model_id != "codex:gpt-6-luna");
        }
        missions.take_over(WS, &old.agent_id, model, effort, None).unwrap();
        for _ in 0..3 {
            missions.tick(WS).unwrap();
        }
        let agents = missions.store.agents(WS).unwrap();
        let new = agents.iter().find(|a| a.agent_id != old.agent_id).expect("the new agent");
        let target = missions.agent_target(&missions.store.project(WS).unwrap().unwrap(), &new.conversation_id).unwrap_or_default();
        (target["selectedModelId"].clone(), target["reasoningEffort"].clone())
    };
    assert_eq!(new_target(true, None, None), (json!("codex:gpt-6-luna"), json!("high")));
    assert_eq!(new_target(true, None, Some("low")), (json!("codex:gpt-6-luna"), json!("low")), "only the effort was chosen");
    assert_eq!(new_target(true, Some("claude:claude-sonnet-5-5"), None).0, json!("claude:claude-sonnet-5-5"), "a chosen model wins");
    assert_eq!(new_target(false, None, None).0, Value::Null, "no longer offered: the Coordinator's, not a refusal");
}
