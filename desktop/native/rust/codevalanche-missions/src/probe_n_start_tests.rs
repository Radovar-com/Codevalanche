//! Defects the probes found in the running app, on the way an agent starts:
//! an accepted answer lost by a sudden close (N11), an effort not checked
//! again at the start (N17), rules that never reach an agent (N23).

use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::*;

// ------------------------------------------------ N11, the accepted answer

/// What the runtime writes for a question that reached the owner, in its own
/// shape and order.
fn asked() -> Vec<Value> {
    vec![
        json!({"seq": 2, "runId": "run_1", "kind": "tool.requested", "payload": {"toolCallId": "call_x", "capabilityId": "external_agent.run", "providerId": "external-agent"}}),
        json!({"seq": 8, "runId": "run_1", "kind": "user_question.requested", "payload": {"requestId": "q_1", "toolCallId": "call_x", "providerId": "external-agent",
            "questions": [{"id": "question_1", "prompt": "Which cover colour?", "multiSelect": false, "allowOther": true,
                "options": [{"id": "option_1", "label": "Synthetic green"}, {"id": "option_2", "label": "Synthetic blue"}]}]}}),
    ]
}

/// The run ends with the app; the engine starts the agent again. Returns the
/// prompt of the new run.
fn prompt_after_a_sudden_close(answers: Option<Value>) -> String {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let mut events = asked();
    if let Some(answers) = answers {
        events.push(json!({"seq": 9, "runId": "run_1", "kind": "user_question.answered", "payload": {"requestId": "q_1", "toolCallId": "call_x", "providerId": "external-agent", "answers": answers}}));
        events.push(json!({"seq": 10, "runId": "run_1", "kind": "user_question.resume_started", "payload": {"requestId": "q_1", "toolCallId": "call_x", "providerId": "external-agent"}}));
    }
    events.push(json!({"seq": 11, "runId": "run_1", "kind": "tool.failed", "payload": {"toolCallId": "call_x", "capabilityId": "external_agent.run", "providerId": "external-agent",
        "error": {"code": "external_agent_interrupted_by_runtime_restart", "message": "Codevalanche restarted while the external agent was running."}}}));
    fake.w().run_events.insert("run_1".into(), events);
    let from = fake.started_len();
    fake.set("run_1", Phase::Interrupted, "", 11);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
        fake.advance_for_tests(60_000);
    }
    let started: Vec<RunStart> = fake.w().started[from..].iter().filter(|(_, s)| s.role == Role::Agent).map(|(_, s)| s.clone()).collect();
    assert_eq!(started.len(), 1, "control: the cut agent is started again exactly once");
    assert!(started[0].prompt.contains("Do part 0."), "control: the new run has the agent's task: {}", started[0].prompt);
    started[0].prompt.clone()
}

#[test]
fn probe_n11_an_answer_accepted_just_before_a_sudden_close_reaches_the_agent() {
    // Control: with no answer, the new run cannot name one.
    let without = prompt_after_a_sudden_close(None);
    assert!(!without.contains("Synthetic blue") && !without.contains("ANSWER-IN-WORDS"), "control: {without}");
    // The owner chose an option and wrote words of their own.
    let with = prompt_after_a_sudden_close(Some(json!({"question_1": {"selectedOptionIds": ["option_2"], "freeText": "ANSWER-IN-WORDS"}})));
    assert!(with.contains("Synthetic blue"), "N11: the option the owner chose is not in the new run's prompt: {with}");
    assert!(with.contains("ANSWER-IN-WORDS"), "N11: the owner's words are not in the new run's prompt: {with}");
}

// ------------------------------------------- N17, the effort of a waiting agent

fn offered(efforts: Value) -> Vec<crate::resources::Entry> {
    let feed = json!({
        "models": [{"id": "claude:fixture-model", "label": "Fixture model", "providerStatus": "ready", "modelSource": {"kind": "subscription"},
            "modelChoice": {"connectionId": "conn", "driverId": "anthropic-cli", "modelId": "fixture-model", "harnessId": "claude-code"},
            "harnessAvailability": [{"harnessId": "claude-code", "executable": true, "reason": null}], "reasoningEfforts": efforts}],
        "connections": [{"connectionId": "conn", "driverId": "anthropic-cli", "status": {"kind": "runnable"}}]
    });
    crate::resources::inventory(&json!({"tenantId": "t", "principalId": "o", "projectId": WS}), &feed, "controlled", &|_| vec!["controlled", "automatic", "autonomous"]).1
}

/// B waits for A with effort "high"; `later` is what the account offers when A
/// ends. The effort B then starts with (`None`: it did not start).
fn effort_at_the_start(later: Value) -> Option<Value> {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake): (Missions, Fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().models = offered(json!(["low", "medium", "high"]));
    let answer = tools::call(&missions, WS, "call_1", "missions_start_agents", &args(json!({"agents": [
        {"title": "A", "instructions": "Do A."},
        {"title": "B", "instructions": "Do B.", "model": "claude:fixture-model", "effort": "high", "after": ["A"]}]})));
    assert_eq!(answer["ok"], true, "{answer}");
    let b = || missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == "B").unwrap();
    assert_eq!((b().state, b().run_id), (AgentState::Queued, None), "control: B waits for A");
    fake.w().models = offered(later);
    let a = missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == "A").unwrap();
    fake.finish(a.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    let checked = tools::call(&missions, WS, "check_a", "missions_verify_agent", &args(json!({"agent": a.agent_id, "outcome": "passed",
        "note": "Ran its tests: all green.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(checked["ok"], true, "control: A passed its check: {checked}");
    for _ in 0..4 {
        missions.tick(WS).unwrap();
        fake.advance_for_tests(60_000);
    }
    b().run_id.as_ref()?;
    // The shell starts the run on exactly this target (`agent_run::template_for`).
    let project = missions.store.project(WS).unwrap().unwrap();
    Some(missions.agent_target(&project, &b().conversation_id).unwrap()["reasoningEffort"].clone())
}

#[test]
fn probe_n17_the_effort_of_a_waiting_agent_is_checked_again_when_it_starts() {
    assert_eq!(effort_at_the_start(json!(["low", "medium", "high"])), Some(json!("high")), "control: an effort still offered is kept and B starts");
    let effort = effort_at_the_start(json!(["low", "medium"]));
    assert_ne!(effort, Some(json!("high")), "N17: B was started with an effort its model no longer offers");
}

// ------------------------------------------------ N23, rules without a dash

#[test]
fn probe_n23_a_rule_reaches_the_agent_or_is_counted_as_not_sent() {
    let (block, [dash, _]) = text::agent_memory_block(Some("# Rules\n\n- RULE-DASH keep the tests\n"), None);
    assert!(block.contains("RULE-DASH"), "control: {block}");
    assert_eq!((dash.total, dash.included), (1, 1), "control: one rule, one sent");

    for rule in ["RULE-LOST never delete files", "* RULE-LOST never delete files", "1. RULE-LOST never delete files"] {
        let file = format!("# Rules\n\n- RULE-DASH keep the tests\n\n{rule}\n");
        let (block, [rules, _]) = text::agent_memory_block(Some(&file), None);
        assert!(block.contains("RULE-DASH"), "control: {block}");
        assert!(
            block.contains("RULE-LOST never delete files") || rules.total > rules.included,
            "N23: {rule:?} did not reach the agent and the screen says {} of {}",
            rules.included, rules.total
        );
    }
}
