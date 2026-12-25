//! n10 I2 (MANDAT-FINAL v2.1, fișa I2), under Maintainer's native rule (15 Nov
//! 2026, rows approved 08:10Z): the Coordinator and the owner see what the
//! project used, in tokens only (four values apart, "unreported" never 0)
//! and as the plan's real percentage; the owner can set a budget. The budget
//! only announces, at 80% and at 100%, once each: no turn is refused,
//! paused or stopped, and at 100% there is no card, only a notice line for
//! the owner and a note to the Coordinator (DECIZII-MAINTAINER-CE-VEDE-0810: no
//! new cards).
//!
//! Tests 09, 10, 11 and 16 of the card are rewritten to that rule (the card
//! wanted no new turns at 100%, a "budget_exhausted" refusal and a card).

use serde_json::{json, Value};

use super::{args, setup, start, Fake, WS};
use crate::{tools, AgentState, Missions, Phase, UsageRecord, COORDINATOR};

const NOW: i64 = 1_000_000;

fn record(missions: &Missions, run: &str, conversation: &str, model: &str, parts: (Option<u64>, Option<u64>, Option<u64>, Option<u64>), total: u64, at: i64) {
    let (input, output, cache_read, cache_write) = parts;
    missions.store.record_usage(&UsageRecord {
        run_id: run.into(),
        workspace_id: WS.into(),
        conversation_id: conversation.into(),
        model_id: Some(model.into()),
        input,
        output,
        cache_read,
        cache_write,
        total,
        recorded_at_ms: at,
    }).unwrap();
}

fn usage(missions: &Missions) -> Value {
    let answer = tools::call(missions, WS, "usage", "missions_get_usage", &args(json!({})));
    assert_eq!(answer["ok"], true, "{answer}");
    answer
}

fn coordinator(missions: &Missions) -> String {
    missions.store.project(WS).unwrap().unwrap().coordinator_conversation_id
}

/// Claude's plan as the usage page stored it: the weekly window at `percent`.
fn plan(fake: &Fake, percent: f64) {
    let now = fake.w().now_for_tests();
    fake.w().plan_usage = json!({"anthropic-cli": {"rateLimitWindows": [
        {"windowName": "seven_day", "windowMinutes": 10080, "usedPercent": percent, "resetsAt": ((now + 3_600_000) / 1000) as f64, "observedAt": now - 1_000}]}});
}

/// The owner's notices of one kind (`budget.reached_80`, `budget.reached_100`).
fn notices(missions: &Missions, kind: &str) -> Vec<Value> {
    missions.owner_notices(WS).unwrap().into_iter().filter(|n| n["kind"] == kind).collect()
}

fn app_notes(missions: &Missions) -> Vec<String> {
    missions.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter().filter(|i| i.kind.starts_with("app:")).map(|i| i.body).collect()
}

/// Every key anywhere in a JSON value.
fn keys(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                out.push(k.to_lowercase());
                keys(v, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|v| keys(v, out)),
        _ => {}
    }
}

#[test]
fn n10_i2_03_four_token_values_separate() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let coord = coordinator(&missions);
    record(&missions, "run_coord_1", &coord, "anthropic:sonnet", (Some(100), Some(5), Some(80), Some(10)), 105, NOW);
    let answer = usage(&missions);
    let project = &answer["project"];
    assert_eq!((project["inputNewTokens"].clone(), project["outputTokens"].clone(), project["cacheReadTokens"].clone(), project["cacheWriteTokens"].clone()),
        (json!(10), json!(5), json!(80), json!(10)), "{answer}");
    assert_eq!(project["newTokens"], 25, "new = new input + cache written + output (K15.4)");
    let thread = &answer["threads"][0];
    assert_eq!((thread["inputNewTokens"].clone(), thread["cacheReadTokens"].clone()), (json!(10), json!(80)), "{answer}");
}

#[test]
fn n10_i2_04_unreported_is_not_zero() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let coord = coordinator(&missions);
    record(&missions, "run_coord_1", &coord, "codex:gpt-6-luna", (Some(100), Some(5), None, None), 105, NOW);
    let answer = usage(&missions);
    for key in ["cacheReadTokens", "cacheWriteTokens", "inputNewTokens"] {
        assert_eq!(answer["project"][key], Value::Null, "{key} was not reported: never 0 ({answer})");
        assert_eq!(answer["threads"][0][key], Value::Null, "{key}: {answer}");
    }
    assert_eq!(answer["project"]["outputTokens"], 5);
    assert!(answer["note"].as_str().unwrap().contains("null means"), "the answer says what null means: {answer}");
}

#[test]
fn n10_i2_05_plan_percent_is_read_not_estimated() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let coord = coordinator(&missions);
    record(&missions, "run_coord_1", &coord, "anthropic:sonnet", (Some(100), Some(5), Some(80), Some(10)), 105, NOW);
    plan(&fake, 52.0);
    let answer = usage(&missions);
    let claude = answer["plans"].as_array().unwrap().iter().find(|p| p["connection"] == "anthropic-cli").cloned().unwrap();
    assert_eq!(claude["windows"][0]["usedPercent"], 52.0, "{answer}");
    fake.w().plan_usage = Value::Null;
    let answer = usage(&missions);
    let claude = answer["plans"].as_array().unwrap().iter().find(|p| p["connection"] == "anthropic-cli").cloned().unwrap();
    assert_eq!(claude["available"], false, "{answer}");
    assert!(claude.get("windows").is_none_or(|w| w.as_array().is_some_and(|w| w.is_empty())), "nothing estimated from tokens: {answer}");
    assert!(claude["reason"].is_string());
}

#[test]
fn n10_i2_06_get_usage_returns_threads_models_windows() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let started = start(&missions, "call_1", 1);
    let agent = started["agents"][0]["conversationId"].as_str().unwrap().to_owned();
    let coord = coordinator(&missions);
    record(&missions, "run_coord_1", &coord, "anthropic:sonnet", (Some(100), Some(5), Some(80), Some(10)), 105, NOW);
    record(&missions, "run_1", &agent, "codex:gpt-6-luna", (Some(50), Some(5), Some(20), None), 55, NOW + 1);
    plan(&fake, 30.0);
    let answer = usage(&missions);
    assert_eq!(answer["threads"].as_array().unwrap().len(), 2, "{answer}");
    assert_eq!(answer["models"].as_array().unwrap().len(), 2, "{answer}");
    let window = &answer["plans"].as_array().unwrap().iter().find(|p| p["connection"] == "anthropic-cli").unwrap()["windows"][0];
    assert_eq!(window["window"], "seven_day");
    assert!(window["observedAt"].is_string(), "the reading's time: {answer}");
    assert_eq!(answer["project"]["turns"], 2);
    let codex = answer["plans"].as_array().unwrap().iter().find(|p| p["connection"] == "codex").cloned().unwrap();
    assert_eq!(codex["available"], false, "Codex's plan was not read: {answer}");
}

#[test]
fn n10_i2_07_budget_counts_new_tokens_only() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let coord = coordinator(&missions);
    record(&missions, "run_before", &coord, "anthropic:sonnet", (Some(1_000), Some(1_000), Some(0), Some(0)), 2_000, NOW - 10);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    // 10 new input, 5 output, 10 cache written, 80 cache read.
    record(&missions, "run_coord_1", &coord, "anthropic:sonnet", (Some(100), Some(5), Some(80), Some(10)), 105, NOW + 10);
    let view = missions.budget_view(WS).unwrap();
    assert_eq!((view["budget"]["used"].clone(), view["budget"]["limit"].clone(), view["budget"]["percent"].clone()),
        (json!(25), json!(100), json!(0.25)), "counted from when it was set, new tokens only: {view}");
    assert_eq!(usage(&missions)["budget"]["used"], 25);
}

#[test]
fn n10_i2_08_inform_once_at_80_percent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let coord = coordinator(&missions);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    let mut at = NOW + 1;
    for (run, used) in [("r1", 79), ("r2", 2), ("r3", 9)] {
        record(&missions, run, &coord, "anthropic:sonnet", (Some(used), Some(0), Some(0), Some(0)), used, at);
        at += 1;
        missions.tick(WS).unwrap();
        missions.tick(WS).unwrap();
        if run == "r1" {
            assert!(app_notes(&missions).is_empty(), "79% says nothing");
        }
    }
    assert_eq!(app_notes(&missions).len(), 1, "one inform at 80%, not again at 90%: {:?}", app_notes(&missions));
    assert_eq!(notices(&missions, "budget.reached_80").len(), 1, "{:?}", missions.owner_notices(WS));
    assert!(app_notes(&missions)[0].contains("never") || app_notes(&missions)[0].contains("not stop"), "it says it stops nothing");
}

/// A budget of 100 tokens with `used` of them gone, the Coordinator at work.
fn spent(missions: &Missions, fake: &Fake, used: u64) {
    fake.set("run_coord_1", Phase::Running, "", 1);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    record(missions, "r1", &coordinator(missions), "anthropic:sonnet", (Some(used), Some(0), Some(0), Some(0)), used, NOW + 1);
}

/// N78: the plan is used up elsewhere while the project rests: the owner is
/// told, and the Coordinator hears of it with its next turn, not in one of its own.
#[test]
fn a_plan_used_up_while_the_project_rests_tells_the_owner_and_starts_no_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Finished, "done", 1);
    record(&missions, "r1", &coordinator(&missions), "anthropic:sonnet", (Some(10), Some(1), None, None), 11, NOW);
    plan(&fake, 10.0);
    missions.set_budget(WS, &json!({"kind": "planPercent", "limit": 50, "window": "anthropic-cli/seven_day"})).unwrap();
    missions.tick(WS).unwrap();
    let run = |m: &Missions| m.store.project(WS).unwrap().unwrap().coordinator_run_id;
    let before = run(&missions);
    plan(&fake, 42.0);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(told(&missions, 80), (1, 1), "the note waits, the owner's line is there");
    assert_eq!(run(&missions), before, "no turn of its own");
}

/// What was told at a step: the Coordinator's notes and the owner's lines.
fn told(missions: &Missions, step: u64) -> (usize, usize) {
    let notes = missions.store.pending_inbox(WS, COORDINATOR).unwrap().iter().filter(|i| i.kind == format!("app:budget:{step}")).count();
    (notes, notices(missions, &format!("budget.reached_{step}")).len())
}

/// Whichever of the two writes fails, nothing is kept as told, and after a
/// restart each of the two is told exactly once.
#[test]
fn a_budget_step_that_could_not_be_told_is_told_once_to_both_after_a_restart() {
    for (step, used) in [(80, 85), (100, 150)] {
        for refused in ["missions_inbox WHEN NEW.kind LIKE 'app:budget:%'", "events WHEN NEW.kind LIKE 'budget.%'"] {
            let dir = tempfile::tempdir().unwrap();
            let (missions, fake) = setup(&dir);
            spent(&missions, &fake, used);
            let trigger = format!("CREATE TRIGGER reject_budget BEFORE INSERT ON {refused} BEGIN SELECT RAISE(ABORT, 'test write failed'); END;");
            missions.store.transaction(move |conn, _| Ok(conn.execute_batch(&trigger)?)).unwrap();
            assert!(missions.tick(WS).is_err(), "{step} {refused}");
            assert_eq!(told(&missions, step), (0, 0), "{step} {refused}: nothing half told");
            missions.store.transaction(|conn, _| Ok(conn.execute_batch("DROP TRIGGER reject_budget;")?)).unwrap();
            drop(missions);

            let missions = Missions::new(super::open(&dir), std::sync::Arc::new(fake.clone()));
            missions.tick(WS).unwrap();
            missions.tick(WS).unwrap();
            assert_eq!(told(&missions, step), (1, 1), "{step} {refused}: once each");
            // The owner closed the line: it does not come back.
            let seq = missions.owner_notices(WS).unwrap()[0]["seq"].as_u64().unwrap();
            missions.owner_notice_seen(WS, seq).unwrap();
            missions.tick(WS).unwrap();
            assert_eq!(told(&missions, step), (1, 0), "{step} {refused}: closed stays closed");
        }
    }
}

#[test]
fn a_budget_past_100_at_once_says_only_that() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    spent(&missions, &fake, 150);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!((told(&missions, 100), told(&missions, 80)), ((1, 1), (0, 0)));
}

#[test]
fn two_budget_passes_at_once_tell_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    spent(&missions, &fake, 85);
    let project = missions.project_of(WS).unwrap();
    // Both have read the budget before either writes.
    fake.w().gate = Some(("the plan readings".into(), Default::default()));
    let gate = fake.w().gate.clone().unwrap().1;
    std::thread::scope(|scope| {
        for _ in 0..2 {
            scope.spawn(|| missions.budget_tick(&project).unwrap());
        }
        gate.held_by(2);
        gate.open();
    });
    assert_eq!(told(&missions, 80), (1, 1));
}

#[test]
fn a_budget_replaced_during_the_pass_is_not_marked_as_told() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    spent(&missions, &fake, 85);
    let project = missions.project_of(WS).unwrap();
    fake.w().gate = Some(("the plan readings".into(), Default::default()));
    let gate = fake.w().gate.clone().unwrap().1;
    std::thread::scope(|scope| {
        scope.spawn(|| missions.budget_tick(&project).unwrap());
        gate.held_by(1);
        fake.w().gate = None;
        fake.advance_for_tests(1);
        missions.set_budget(WS, &json!({"kind": "tokens", "limit": 1_000})).unwrap();
        gate.open();
    });
    assert_eq!(told(&missions, 80), (0, 0), "the pass read the budget before");
    let budget = missions.store.budget(WS).unwrap().unwrap();
    assert_eq!((budget.amount, budget.told_80_at_ms), (1_000, None), "the new budget still tells its own steps");
}

#[test]
fn n10_i2_09_at_100_nothing_stops_and_one_line_shows() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.w().models.clear();
    // B2-limita2 (decision 3A): no agent limit, so nothing waits for a slot; a
    // new agent started after the budget is used up still starts.
    let started = start(&missions, "call_1", 1);
    let first = started["agents"][0]["id"].as_str().unwrap().to_owned();
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    record(&missions, "run_coord_1", &coordinator(&missions), "anthropic:sonnet", (Some(150), Some(0), Some(0), Some(0)), 150, NOW + 1);
    missions.tick(WS).unwrap();
    assert_eq!(super::state_of(&missions, &first), AgentState::Working, "the working agent goes on");
    assert!(fake.w().cancels.is_empty(), "nothing was cancelled");
    let later = start(&missions, "call_2", 1);
    let second = later["agents"][0]["id"].as_str().unwrap().to_owned();
    missions.tick(WS).unwrap();
    assert_eq!(super::state_of(&missions, &second), AgentState::Working, "a new agent still starts at 100%");
    let line = notices(&missions, "budget.reached_100");
    assert_eq!(line.len(), 1, "one notice line: {:?}", missions.owner_notices(WS));
    assert_eq!((line[0]["budgetKind"].clone(), line[0]["used"].clone(), line[0]["limit"].clone()), (json!("tokens"), json!(150), json!(100)));
    assert!(missions.store.open_owner_cards(WS).unwrap().is_empty(), "no card");
    let view = missions.budget_view(WS).unwrap();
    assert_eq!(view["budget"]["percent"], 1.5);
}

#[test]
fn n10_i2_10_owner_message_still_starts_a_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 10})).unwrap();
    record(&missions, "run_coord_1", &coordinator(&missions), "anthropic:sonnet", (Some(50), Some(0), Some(0), Some(0)), 50, NOW + 1);
    fake.set("run_coord_1", Phase::Finished, "ok", 2);
    missions.tick(WS).unwrap();
    // The owner writes: the coordinator's turn starts as usual.
    let project = missions.on_coordinator_turn(crate::CoordinatorTurn {
        workspace_id: WS.into(),
        tenant_id: "t".into(),
        owner_id: "o".into(),
        coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_coord_2".into(),
        model_id: Some("anthropic/claude".into()),
        words: "Go on.".into(),
        by_missions: false,
    }).unwrap();
    assert_eq!(project.coordinator_run_id.as_deref(), Some("run_coord_2"));
    // And the app's own wakes go on too (native rule): an agent's end wakes it.
    fake.set("run_coord_2", Phase::Finished, "ok", 2);
    let started = start(&missions, "call_1", 1);
    assert_eq!(started["ok"], true);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let before = fake.started_len();
    fake.finish(agent.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    // Woken now, or its wake waits in the inbox for the usual wake gate:
    // the budget adds no gate of its own.
    let woke = fake.started_len() > before;
    assert!(woke || !missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().is_empty(), "the coordinator's wake goes on at 100%");
}

#[test]
fn n10_i2_11_raise_budget_counts_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let coord = coordinator(&missions);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    record(&missions, "r1", &coord, "anthropic:sonnet", (Some(100), Some(0), Some(0), Some(0)), 100, NOW + 1);
    missions.tick(WS).unwrap();
    assert_eq!(notices(&missions, "budget.reached_100").len(), 1);
    fake.advance_for_tests(10);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 200})).unwrap();
    let view = missions.budget_view(WS).unwrap();
    assert_eq!((view["budget"]["used"].clone(), view["budget"]["limit"].clone()), (json!(0), json!(200)), "counted again from the raise (I2.4): {view}");
    record(&missions, "r2", &coord, "anthropic:sonnet", (Some(200), Some(0), Some(0), Some(0)), 200, NOW + 20);
    missions.tick(WS).unwrap();
    assert_eq!(notices(&missions, "budget.reached_100").len(), 2, "the raised budget is announced again when reached");
    // Removing the budget: no limit, as before.
    missions.set_budget(WS, &Value::Null).unwrap();
    assert_eq!(missions.budget_view(WS).unwrap()["budget"], Value::Null);
}

#[test]
fn n10_i2_12_plan_percent_unavailable_is_explained() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    record(&missions, "run_coord_1", &coordinator(&missions), "codex:gpt-6-luna", (Some(10), Some(1), None, None), 11, NOW);
    fake.w().plan_usage = Value::Null;
    let view = missions.budget_view(WS).unwrap();
    assert_eq!(view["planPercent"]["available"], false, "{view}");
    assert!(view["planPercent"]["reason"].is_string(), "the line that says why: {view}");
    assert!(view["planPercent"].get("windows").is_none());
    let refused = missions.set_budget(WS, &json!({"kind": "planPercent", "limit": 80, "window": "codex/primary"}));
    assert!(refused.is_err(), "no plan percentage to watch");
    // With a reading the field is offered, with its windows.
    plan(&fake, 40.0);
    record(&missions, "run_coord_2", &coordinator(&missions), "anthropic:sonnet", (Some(10), Some(1), None, None), 11, NOW + 1);
    let view = missions.budget_view(WS).unwrap();
    assert_eq!(view["planPercent"]["available"], true, "{view}");
    assert_eq!(view["planPercent"]["windows"][0]["id"], "anthropic-cli/seven_day");
    // U-2: Codex names its windows by slot ("primary"); the length comes from the minutes.
    assert_eq!(view["planPercent"]["windows"][0]["windowMinutes"], 10080, "{view}");
    missions.set_budget(WS, &json!({"kind": "planPercent", "limit": 80, "window": "anthropic-cli/seven_day"})).unwrap();
    let view = missions.budget_view(WS).unwrap();
    assert_eq!((view["budget"]["used"].clone(), view["budget"]["percent"].clone()), (json!(40.0), json!(0.5)), "40% of the plan is half of an 80% threshold: {view}");
}

/// The form saved without an edit: the count and what was told stay.
#[test]
fn the_same_budget_saved_again_changes_nothing_with_or_without_a_reading() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    record(&missions, "r1", &coordinator(&missions), "anthropic:sonnet", (Some(10), Some(1), None, None), 11, NOW);
    plan(&fake, 70.0);
    let saved = json!({"kind": "planPercent", "limit": 80, "window": "anthropic-cli/seven_day"});
    missions.set_budget(WS, &saved).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(told(&missions, 80), (1, 1));
    let before = missions.store.budget(WS).unwrap();
    for reading in [true, false] {
        fake.advance_for_tests(1_000);
        if !reading {
            fake.w().plan_usage = Value::Null;
        }
        missions.set_budget(WS, &saved).unwrap();
        assert_eq!(missions.store.budget(WS).unwrap(), before, "reading: {reading}");
    }
    // Its share may change while the plan is not read; another window may not be chosen.
    missions.set_budget(WS, &json!({"kind": "planPercent", "limit": 90, "window": "anthropic-cli/seven_day"})).unwrap();
    assert_eq!(missions.store.budget(WS).unwrap().unwrap().amount, 90);
    assert!(missions.set_budget(WS, &json!({"kind": "planPercent", "limit": 90, "window": "codex/primary"})).is_err());
}

#[test]
fn n10_i2_13_only_owner_route_sets_budget() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    assert!(!tools::NAMES.iter().any(|n| n.contains("budget")), "no tool of the Coordinator sets a budget");
    let answer = tools::call(&missions, WS, "c", "missions_set_budget", &args(json!({"kind": "tokens", "limit": 1})));
    assert_eq!(answer["ok"], false);
    // Reading the usage with a budget in its arguments changes nothing.
    tools::call(&missions, WS, "c2", "missions_get_usage", &args(json!({"budget": {"kind": "tokens", "limit": 1}})));
    assert_eq!(missions.budget_view(WS).unwrap()["budget"], Value::Null);
}

#[test]
fn n10_i2_14_running_turn_usage_labelled() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let started = start(&missions, "call_1", 1);
    let conversation = started["agents"][0]["conversationId"].as_str().unwrap().to_owned();
    let answer = usage(&missions);
    let thread = answer["threads"].as_array().unwrap().iter().find(|t| t["conversationId"] == conversation.as_str()).cloned()
        .unwrap_or_else(|| panic!("a working agent has a row: {answer}"));
    assert_eq!(thread["runningTurn"], true, "{answer}");
    assert_eq!(thread["runningTurnCounted"], false, "this harness gives no count during the turn: {answer}");
    assert_eq!(answer["runningTurnCounted"], false);
}

#[test]
fn n10_i2_16_start_agents_works_at_100_in_owner_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 10})).unwrap();
    record(&missions, "r1", &coordinator(&missions), "anthropic:sonnet", (Some(50), Some(0), Some(0), Some(0)), 50, NOW + 1);
    missions.tick(WS).unwrap();
    let started = start(&missions, "call_1", 1);
    assert_eq!(started["ok"], true, "{started}");
    assert!(!started.to_string().contains("budget_exhausted"));
    assert_eq!(started["agents"][0]["state"], "working", "{started}");
}

#[test]
fn n10_i2_17_usage_answers_have_no_money() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let coord = coordinator(&missions);
    record(&missions, "run_coord_1", &coord, "anthropic:sonnet", (Some(100), Some(5), Some(80), Some(10)), 105, NOW);
    plan(&fake, 52.0);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    let mut found = vec![];
    keys(&usage(&missions), &mut found);
    keys(&missions.budget_view(WS).unwrap(), &mut found);
    let money: Vec<&String> = found.iter().filter(|k| ["cost", "usd", "eur", "price", "money", "currency"].iter().any(|m| k.contains(m))).collect();
    assert!(money.is_empty(), "{money:?}");
    for note in app_notes(&missions) {
        assert!(!note.contains('$') && !note.contains('€'), "{note}");
    }
}

#[test]
fn n10_i2_18_coordinator_share_is_from_new_tokens() {
    // K15.6: the coordinator's share is its new tokens over the project's;
    // nothing is weighed by a price.
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let project = missions.store.project(WS).unwrap().unwrap();
    let coord = project.coordinator_conversation_id.clone();
    let records = vec![
        UsageRecord { run_id: "a".into(), workspace_id: WS.into(), conversation_id: coord.clone(), model_id: Some("anthropic:opus".into()),
            input: Some(9_000), output: Some(0), cache_read: Some(9_000), cache_write: Some(0), total: 9_000, recorded_at_ms: 1 },
        UsageRecord { run_id: "b".into(), workspace_id: WS.into(), conversation_id: "cwc_x".into(), model_id: Some("anthropic:opus".into()),
            input: Some(800), output: Some(200), cache_read: Some(0), cache_write: Some(0), total: 1_000, recorded_at_ms: 2 },
    ];
    let view = crate::usage::view(&project, &[], &records, &[("cwc_x".into(), "X".into())]);
    // Coordinator: 0 new; the other: 800 + 200 = 1,000.
    assert_eq!(view["coordinatorShare"], json!(0.0), "{view}");
    assert_eq!(view["threads"][1]["share"], json!(1.0), "{view}");
}

/// The mandate's `n10_guard_no_money_internal_fields`, for I2's answers: a
/// harness that reports `totalCostUsd = 1.23` leaves no trace of it in
/// `missions_get_usage`, the budget view, the owner's notice lines or the
/// coordinator's note.
#[test]
fn n10_i2_19_a_reported_price_never_surfaces() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let coord = coordinator(&missions);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    let telemetry = json!({"input_tokens": 90, "output_tokens": 30, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0, "totalCostUsd": 1.23, "total_cost_usd": 1.23});
    let (input, output, cache_read, cache_write, total) = crate::usage::normalize(&telemetry).unwrap();
    record(&missions, "run_coord_1", &coord, "anthropic:sonnet", (input, output, cache_read, cache_write), total, NOW + 1);
    missions.tick(WS).unwrap();
    assert_eq!(notices(&missions, "budget.reached_100").len(), 1, "the 100% line was written");
    let mut seen = vec![usage(&missions).to_string(), missions.budget_view(WS).unwrap().to_string()];
    seen.extend(missions.owner_notices(WS).unwrap().iter().map(Value::to_string));
    seen.extend(app_notes(&missions));
    for text in seen {
        assert!(!text.contains("1.23") && !text.to_lowercase().contains("usd"), "{text}");
    }
}
