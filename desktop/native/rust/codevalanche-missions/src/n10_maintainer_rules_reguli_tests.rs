//! CONTRACT-rust (poarta finală, 15 Nov 2026, REGULI-MAINTAINER-ACOPERIRE row 21):
//! Maintainer's rule "the budget only announces, it never stops an agent" (I2,
//! DECIZII-MAINTAINER-CE-VEDE-0810). One guard per kind of budget, far past
//! 100% and over several ticks: the working agent keeps working, nothing is
//! cancelled, a new agent still starts, the owner's message still starts a
//! Coordinator turn, and the only trace is one notice line, never a card.
//!
//! Caught by `cargo test -p codevalanche-missions --lib n10_maintainer_rules`
//! (module name) and by `n10_reguli` (test names).

use serde_json::json;

use super::{setup, start, state_of, Fake, WS};
use crate::{AgentState, Missions, Phase, UsageRecord};

fn spend(missions: &Missions, run: &str, total: u64, at: i64) {
    let conversation = missions.store.project(WS).unwrap().unwrap().coordinator_conversation_id;
    missions.store.record_usage(&UsageRecord {
        run_id: run.into(),
        workspace_id: WS.into(),
        conversation_id: conversation,
        model_id: Some("anthropic:sonnet".into()),
        input: Some(total),
        output: Some(0),
        cache_read: Some(0),
        cache_write: Some(0),
        total,
        recorded_at_ms: at,
    }).unwrap();
}

fn notices_of(missions: &Missions, kind: &str) -> usize {
    missions.owner_notices(WS).unwrap().into_iter().filter(|n| n["kind"] == kind).count()
}

/// The whole rule, once the budget is used up: `over` makes the project go past it.
fn past_the_budget_nothing_stops(missions: &Missions, fake: &Fake, over: impl Fn(&Missions, &Fake)) {
    fake.set("run_coord_1", Phase::Running, "", 1);
    let first = start(missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    over(missions, fake);
    for _ in 0..3 {
        missions.tick(WS).unwrap();
    }
    assert_eq!(state_of(missions, &first), AgentState::Working, "the working agent goes on past the budget");
    assert!(fake.w().cancels.is_empty(), "the budget cancels nothing: {:?}", fake.w().cancels);
    let later = start(missions, "call_2", 1);
    assert_eq!(later["ok"], true, "starting an agent is never refused by the budget: {later}");
    let second = later["agents"][0]["id"].as_str().unwrap().to_owned();
    missions.tick(WS).unwrap();
    assert_eq!(state_of(missions, &second), AgentState::Working, "a new agent still starts past the budget");
    fake.set("run_coord_1", Phase::Finished, "ok", 2);
    missions.tick(WS).unwrap();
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
    assert_eq!(project.coordinator_run_id.as_deref(), Some("run_coord_2"), "the owner's message still starts a turn");
    assert_eq!(notices_of(missions, "budget.reached_100"), 1, "it only announces, once: {:?}", missions.owner_notices(WS));
    assert!(missions.store.open_owner_cards(WS).unwrap().is_empty(), "no card, only the notice line");
}

#[test]
fn n10_reguli_buget_in_tokeni_doar_anunta_nu_opreste_niciun_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().models.clear();
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    past_the_budget_nothing_stops(&missions, &fake, |missions, _| spend(missions, "run_coord_1", 300, 1_000_001));
}

#[test]
fn n10_reguli_buget_din_planul_real_doar_anunta_nu_opreste_niciun_agent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().models.clear();
    let reading = |fake: &Fake, percent: f64| {
        let now = fake.w().now_for_tests();
        fake.w().plan_usage = json!({"anthropic-cli": {"rateLimitWindows": [
            {"windowName": "seven_day", "windowMinutes": 10080, "usedPercent": percent, "resetsAt": ((now + 3_600_000) / 1000) as f64, "observedAt": now - 1_000}]}});
    };
    reading(&fake, 10.0);
    spend(&missions, "run_coord_1", 11, 1_000_000);
    missions.set_budget(WS, &json!({"kind": "planPercent", "limit": 50, "window": "anthropic-cli/seven_day"})).unwrap();
    past_the_budget_nothing_stops(&missions, &fake, |_, fake| reading(fake, 100.0));
}
