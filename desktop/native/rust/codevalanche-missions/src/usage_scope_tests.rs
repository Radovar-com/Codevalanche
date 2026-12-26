//! F09, 23 Dec 2026: use by request and period, with what was not reported (`usage_scope.rs`).
use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, WS};
use crate::model::UsageRecord;
use crate::usage_scope::UsageAsked;
use crate::{tools, usage, Missions};

fn report(missions: &Missions, run: &str, conversation: &str, raw: Value, at: i64) {
    let (input, output, cache_read, cache_write, total) = usage::normalize(&raw).unwrap();
    missions.store.record_usage(&UsageRecord { run_id: run.into(), workspace_id: WS.into(), conversation_id: conversation.into(), model_id: Some("m".into()),
        input, output, cache_read, cache_write, total, recorded_at_ms: at }).unwrap();
}

fn view(missions: &Missions, scope: UsageAsked) -> Value {
    let project = missions.store.project(WS).unwrap().unwrap();
    missions.usage_scoped(&project, &missions.store.agents(WS).unwrap(), &[], &scope).unwrap()
}

/// The mandate's numbers, once from a provider that reports the cache apart
/// from the input and once from one that includes it.
#[test]
fn the_mandates_numbers_come_out_the_same_from_both_kinds_of_provider() {
    let apart = json!({"input_tokens": 200, "cache_read_input_tokens": 700, "cache_creation_input_tokens": 100, "output_tokens": 200});
    let included = json!({"input_tokens": 1000, "cached_input_tokens": 700, "cacheWriteTokens": 100, "output_tokens": 200, "total_tokens": 1200});
    for raw in [apart, included] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        start(&missions, "c1", 3);
        let agents = missions.store.agents(WS).unwrap();
        for agent in &agents {
            fake.finish(agent.run_id.as_deref().unwrap());
        }
        missions.tick(WS).unwrap();
        let run = |i: usize| agents[i].run_id.clone().unwrap();
        report(&missions, &run(0), &agents[0].conversation_id, raw.clone(), 5);
        let one = view(&missions, UsageAsked::default());
        let row = &one["threads"][1];
        assert_eq!((row["totalTokens"].clone(), row["inputNewTokens"].clone(), row["newTokens"].clone(), row["cacheHitRate"].clone()), (json!(1200), json!(200), json!(500), json!(0.7)), "{raw}");
        report(&missions, &run(1), &agents[1].conversation_id, json!({"input_tokens": 1500, "cached_input_tokens": 0, "output_tokens": 0}), 6);
        assert_eq!(view(&missions, UsageAsked::default())["threads"][1]["share"], json!(0.25));
        // The first report again, later: the same sums, and it stays where it was in time.
        report(&missions, &run(0), &agents[0].conversation_id, raw, 900);
        let all = view(&missions, UsageAsked::default());
        assert_eq!((all["newTokens"].clone(), all["turns"].clone()), (json!(2000), json!(2)));
        assert_eq!(view(&missions, UsageAsked { since_ms: Some(100), ..Default::default() })["turns"], 0, "not moved into a later period");
        // The third agent ended and said nothing: partial, by name of the missing one.
        let turns_ended = all["runCount"].as_u64().unwrap();
        assert!(all["unreportedRunCount"].as_u64().unwrap() >= 1 && turns_ended >= 3, "{all}");
    }
}

/// A run that ended without a report used to vanish from the coverage as soon
/// as its agent ran again.
#[test]
fn an_earlier_run_that_reported_nothing_is_still_counted_as_missing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let agent = || missions.store.agents(WS).unwrap().remove(0);
    let first = agent().run_id.unwrap();
    fake.finish(&first);
    missions.tick(WS).unwrap();
    let missing = view(&missions, UsageAsked::default())["unreportedRunCount"].as_u64().unwrap();
    tools::call(&missions, WS, "c2", "missions_message_agent", &args(json!({"agent": agent().agent_id, "message": "More."})));
    missions.tick(WS).unwrap();
    let second = agent().run_id.unwrap();
    assert_ne!(first, second);
    assert_eq!(view(&missions, UsageAsked::default())["unreportedRunCount"], missing, "the running one is not missing yet");
    fake.finish(&second);
    missions.tick(WS).unwrap();
    report(&missions, &second, &agent().conversation_id, json!({"input_tokens": 10, "output_tokens": 1}), 9);
    let after = view(&missions, UsageAsked::default());
    assert_eq!(after["unreportedRunCount"], missing, "the first one still is: {after}");
    assert_eq!(after["wholeCountedTurns"], 1, "it did not say what it re-read");
}

#[test]
fn a_request_has_its_own_agents_and_a_shared_turn_is_counted_once_beside_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    let coordinator = project.coordinator_conversation_id.clone();
    let owner_run = project.coordinator_run_id.clone().unwrap();
    start(&missions, "c1", 2);
    let agents = missions.store.agents(WS).unwrap();
    // One agent serves the request; the other an earlier one.
    missions.store.set_request_of(WS, &agents[0].agent_id, Some(&owner_run)).unwrap();
    missions.store.set_request_of(WS, &agents[1].agent_id, Some("earlier")).unwrap();
    for agent in &agents {
        fake.finish(agent.run_id.as_deref().unwrap());
    }
    fake.finish(&owner_run);
    missions.tick(WS).unwrap();
    let ten = json!({"input_tokens": 10, "cached_input_tokens": 0, "output_tokens": 0});
    // The store dates the request with the real clock, not the fake one.
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 + 5;
    report(&missions, &owner_run, &coordinator, ten.clone(), at);
    report(&missions, agents[0].run_id.as_deref().unwrap(), &agents[0].conversation_id, ten.clone(), at);
    report(&missions, agents[1].run_id.as_deref().unwrap(), &agents[1].conversation_id, ten.clone(), at);
    report(&missions, "wake-of-both", &coordinator, ten, at);
    let request = view(&missions, UsageAsked { current_request: true, ..Default::default() });
    let shown: Vec<&str> = request["threads"].as_array().unwrap().iter().map(|t| t["title"].as_str().unwrap()).collect();
    assert_eq!(shown, vec!["Coordinator", agents[0].title.as_str()], "{request}");
    assert_eq!(request["newTokens"], 20);
    assert_eq!(request["shared"]["newTokens"], 10);
    assert_eq!(view(&missions, UsageAsked::default())["newTokens"], 40, "in the project it is there once");
}

#[test]
fn each_time_an_agent_worked_says_why_and_a_repeated_answer_is_marked() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "c1", 1);
    let agent = || missions.store.agents(WS).unwrap().remove(0);
    fake.finish(&agent().run_id.unwrap());
    missions.tick(WS).unwrap();
    tools::call(&missions, WS, "c2", "missions_message_agent", &args(json!({"agent": agent().agent_id, "message": "Check again."})));
    missions.tick(WS).unwrap();
    let turns = missions.turns_view(WS, &agent().agent_id).unwrap();
    assert_eq!(turns["total"], 2);
    assert_eq!((turns["turns"][0]["why"].clone(), turns["turns"][1]["why"].clone()), (json!("message"), json!("first")), "newest first");
    assert_eq!(turns["turns"][0]["newTokens"], Value::Null, "not reported is not zero");
    assert_eq!(turns["turns"][0]["same"], false, "still working");
    assert_eq!((turns["runCount"].clone(), turns["reportedRunCount"].clone(), turns["share"].clone()), (json!(1), json!(0), Value::Null));
    let own = missions.turns_view(WS, crate::model::COORDINATOR).unwrap();
    assert_eq!(own["turns"].as_array().unwrap().last().unwrap()["why"], "owner");
    assert!(missions.turns_view("other", &agent().agent_id).is_err());
}

/// "How is it going?" starts nothing: its use belongs to the request it asks about.
#[test]
fn a_question_about_the_request_is_counted_in_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    let coordinator = project.coordinator_conversation_id.clone();
    let turn = |run: &str| missions.on_coordinator_turn(crate::CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: project.tenant_id.clone(), owner_id: project.owner_id.clone(), coordinator_conversation_id: coordinator.clone(),
        run_id: run.into(), model_id: None, words: "Words.".into(), by_missions: false }).unwrap();
    turn("run_work");
    let made = tools::call_in_run(&missions, WS, Some("run_work"), "c1", "missions_start_agents", &args(json!({"agents": [{"title": "Invoices", "instructions": "Do it."}]})));
    assert_eq!(made["ok"], true, "{made}");
    turn("run_question");
    turn("run_after");
    fake.finish("run_after");
    let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 + 5;
    for run in ["run_work", "run_question"] {
        report(&missions, run, &coordinator, json!({"input_tokens": 10, "cached_input_tokens": 0, "output_tokens": 0}), at);
    }
    let request = view(&missions, UsageAsked { current_request: true, ..Default::default() });
    assert_eq!((request["newTokens"].clone(), request["requestKnown"].clone()), (json!(20), json!(true)), "{request}");
}
