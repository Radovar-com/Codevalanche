//! F09, 23 Dec 2026: the budget's periods and estimates, which request a turn
//! of the coordinator served, how it ended, and what is said about runs that
//! reported nothing or named no model (`budget.rs`, `usage_scope.rs`, `store_usage.rs`).
use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::model::{UsageRecord, COORDINATOR};
use crate::usage_scope::UsageAsked;
use crate::{tools, usage, CoordinatorTurn, Missions, Phase};

const HOUR: i64 = 3_600_000;
const WEEK: i64 = 7 * 24 * HOUR;

fn record(run: &str, conversation: &str, model: Option<&str>, raw: Value, at: i64) -> UsageRecord {
    let (input, output, cache_read, cache_write, total) = usage::normalize(&raw).unwrap();
    UsageRecord { run_id: run.into(), workspace_id: WS.into(), conversation_id: conversation.into(), model_id: model.map(str::to_owned),
        input, output, cache_read, cache_write, total, recorded_at_ms: at }
}

fn report(missions: &Missions, run: &str, conversation: &str, tokens: u64, at: i64) {
    let raw = json!({"input_tokens": tokens, "cached_input_tokens": 0, "output_tokens": 0});
    missions.store.record_usage(&record(run, conversation, Some("anthropic:sonnet"), raw, at)).unwrap();
}

fn view(missions: &Missions, scope: UsageAsked) -> Value {
    let project = missions.store.project(WS).unwrap().unwrap();
    missions.usage_scoped(&project, &missions.store.agents(WS).unwrap(), &[], &scope).unwrap()
}

fn request() -> UsageAsked {
    UsageAsked { current_request: true, ..Default::default() }
}

/// The store dates turns with the real clock, not the fake one.
/// Until the clock shows another moment, so what comes next is really later.
fn a_later_moment() {
    let first = real_now();
    while real_now() <= first + 2 {
        std::thread::yield_now();
    }
}

fn real_now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 + 5_000
}

fn turn(missions: &Missions, run: &str, by_missions: bool) {
    missions.on_coordinator_turn(CoordinatorTurn { workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: run.into(), model_id: Some("anthropic/claude".into()), words: "Next.".into(), by_missions }).unwrap();
}

/// The weekly window at `percent`, read a second ago; `resets_in`: `None` when the plan names no reset.
fn plan(fake: &Fake, percent: f64, resets_in: Option<i64>) {
    let now = fake.w().now_for_tests();
    fake.w().plan_usage = json!({"anthropic-cli": {"rateLimitWindows": [{"windowName": "seven_day", "windowMinutes": 10080, "usedPercent": percent,
        "resetsAt": resets_in.map(|ms| (now + ms) as f64 / 1000.0), "observedAt": now - 1_000}]}});
}

/// The announcements so far, at 80% and at 100%, after two passes.
fn announced(missions: &Missions) -> (usize, usize) {
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let notices = missions.owner_notices(WS).unwrap();
    let of = |kind: &str| notices.iter().filter(|n| n["kind"] == kind).count();
    (of("budget.reached_80"), of("budget.reached_100"))
}

fn watching_the_week(dir: &tempfile::TempDir, resets_in: Option<i64>) -> (Missions, Fake) {
    let (missions, fake) = setup(dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    report(&missions, "r1", "cwc_coord", 10, 5);
    plan(&fake, 10.0, resets_in);
    missions.set_budget(WS, &json!({"kind": "planPercent", "limit": 50, "window": "anthropic-cli/seven_day"})).unwrap();
    (missions, fake)
}

#[test]
fn a_new_period_of_the_plan_is_announced_again_and_the_same_one_never() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = watching_the_week(&dir, Some(WEEK));
    plan(&fake, 60.0, Some(WEEK));
    assert_eq!(announced(&missions), (0, 1));
    // Another reading of the same week names its reset a minute later.
    fake.advance_for_tests(HOUR);
    plan(&fake, 45.0, Some(WEEK - HOUR + 60_000));
    assert_eq!(announced(&missions), (0, 1), "the same week");
    // The provider reset the week before its time.
    plan(&fake, 3.0, Some(WEEK + HOUR));
    assert_eq!(announced(&missions), (0, 1), "nothing to say yet");
    plan(&fake, 41.0, Some(WEEK + HOUR));
    assert_eq!(announced(&missions), (1, 1), "80% of the new week, though 100% was told in the last one");
    plan(&fake, 51.0, Some(WEEK + HOUR));
    assert_eq!(announced(&missions), (1, 2));
}

/// The lines the owner still has to read: `(kind, limit)`.
fn standing(missions: &Missions) -> Vec<(Value, Value)> {
    missions.owner_notices(WS).unwrap().into_iter().filter(|n| n["past"] != true).map(|n| (n["kind"].clone(), n["limit"].clone())).collect()
}

#[test]
fn an_old_budget_line_is_past_once_the_budget_or_its_period_changed() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let now = fake.w().now_for_tests();
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 10})).unwrap();
    report(&missions, "r1", "cwc_coord", 8, now + 1);
    assert_eq!(announced(&missions), (1, 0));
    report(&missions, "r2", "cwc_coord", 8, now + 2);
    assert_eq!(announced(&missions), (1, 1));
    assert_eq!(standing(&missions), vec![(json!("budget.reached_100"), json!(10))], "80% is old news");
    let reached = missions.owner_notices(WS).unwrap().into_iter().find(|n| n["past"] != true).unwrap()["seq"].as_u64().unwrap();
    missions.owner_notice_seen(WS, reached).unwrap();
    assert_eq!(standing(&missions), vec![], "closing it does not bring 80% back");
    fake.advance_for_tests(10);
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 100})).unwrap();
    assert_eq!(standing(&missions), vec![], "the new budget is at 0%");
    report(&missions, "r3", "cwc_coord", 83, now + 20);
    announced(&missions);
    assert_eq!(standing(&missions), vec![(json!("budget.reached_80"), json!(100))]);
    missions.set_budget(WS, &Value::Null).unwrap();
    assert_eq!(standing(&missions), vec![], "no budget");
}

#[test]
fn a_plan_line_is_past_when_its_window_reset_also_before_the_next_reading() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = watching_the_week(&dir, Some(HOUR));
    plan(&fake, 60.0, Some(HOUR));
    assert_eq!(announced(&missions), (0, 1));
    assert_eq!(standing(&missions).len(), 1);
    fake.advance_for_tests(HOUR + 1_000);
    assert_eq!(standing(&missions), vec![]);
}

#[test]
fn a_window_that_names_no_reset_is_over_after_its_length() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = watching_the_week(&dir, None);
    plan(&fake, 60.0, None);
    assert_eq!(announced(&missions), (0, 1));
    fake.advance_for_tests(WEEK - HOUR);
    plan(&fake, 60.0, None);
    assert_eq!(announced(&missions), (0, 1));
    fake.advance_for_tests(2 * HOUR);
    plan(&fake, 60.0, None);
    assert_eq!(announced(&missions), (0, 2));
}

#[test]
fn a_budget_says_its_exact_share_and_when_it_is_an_estimate() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let now = fake.w().now_for_tests();
    missions.set_budget(WS, &json!({"kind": "tokens", "limit": 1000})).unwrap();
    report(&missions, "r1", "cwc_coord", 4, now + 1);
    let budget = || missions.budget_view(WS).unwrap()["budget"].clone();
    assert_eq!((budget()["percent"].clone(), budget()["estimatedRuns"].clone()), (json!(0.004), json!(0)));
    missions.store.record_usage(&record("r2", "cwc_coord", None, json!({"input_tokens": 900, "output_tokens": 0}), now + 2)).unwrap();
    assert_eq!(budget()["estimatedRuns"], 1);
    assert_eq!(announced(&missions), (1, 0));
    assert_eq!(missions.owner_notices(WS).unwrap().iter().find(|n| n["kind"] == "budget.reached_80").unwrap()["estimatedRuns"], 1);
    let told = missions.store.pending_inbox(WS, COORDINATOR).unwrap();
    assert!(told.iter().any(|i| i.kind.starts_with("app:") && i.body.contains("an estimate")), "{told:?}");
}

#[test]
fn a_turn_going_on_is_no_shared_coordination_and_an_agent_moved_on_does_not_move_an_old_wake() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let begun = tools::call_in_run(&missions, WS, Some("run_coord_1"), "c1", "missions_start_agents", &args(json!({"agents": [{"title": "Invoices", "instructions": "Do it."}]})));
    assert_eq!(begun["ok"], true, "{begun}");
    let agent = missions.store.agents(WS).unwrap().remove(0);
    fake.finish("run_coord_1");
    fake.finish(agent.run_id.as_deref().unwrap());
    missions.tick(WS).unwrap();
    fake.advance_for_tests(31_000);
    missions.tick(WS).unwrap();
    let wake = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_1");
    fake.finish(&wake);
    a_later_moment();
    turn(&missions, "run_coord_2", false);
    fake.set("run_coord_2", Phase::Waiting, "", 1);
    // The agent works for the second request from now on.
    missions.store.set_request_of(WS, &agent.agent_id, Some("run_coord_2")).unwrap();
    report(&missions, &wake, "cwc_coord", 100, real_now());
    report(&missions, "run_coord_2", "cwc_coord", 10, real_now());
    let shown = view(&missions, request());
    assert_eq!((shown["newTokens"].clone(), shown["shared"].clone(), shown["runCount"].clone()), (json!(10), Value::Null, json!(1)), "{shown}");
}

#[test]
fn each_turn_of_the_coordinator_keeps_how_it_ended() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 1);
    let turns = || missions.turns_view(WS, COORDINATOR).unwrap()["turns"].clone();
    assert_eq!(turns()[0].get("end"), Some(&Value::Null), "working");
    fake.set("run_coord_1", Phase::Cancelled, "", 2);
    missions.tick(WS).unwrap();
    a_later_moment();
    turn(&missions, "run_coord_2", false);
    // Its journal is gone since: what was recorded stays, and nothing is made up for the other.
    fake.w().runs.remove("run_coord_1");
    fake.w().runs.remove("run_coord_2");
    let shown = turns();
    assert_eq!((shown[1]["end"].clone(), shown[0].get("end")), (json!("stopped"), None), "{shown}");
}

#[test]
fn verification_has_its_own_share_and_runs_without_a_model_their_own_row() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    start(&missions, "c1", 2);
    let agents = missions.store.agents(WS).unwrap();
    report(&missions, "r1", &agents[0].conversation_id, 30, 5);
    missions.store.record_usage(&record("r2", &agents[1].conversation_id, None, json!({"input_tokens": 10, "cached_input_tokens": 0, "output_tokens": 0}), 6)).unwrap();
    assert_eq!(view(&missions, UsageAsked::default())["verificationShare"], Value::Null, "nobody checks");
    let mut project = missions.store.project(WS).unwrap().unwrap();
    project.settings.verifiers.insert(agents[1].agent_id.clone(), json!({"of": agents[0].agent_id}));
    let shown = missions.usage_scoped(&project, &agents, &[], &UsageAsked::default()).unwrap();
    assert_eq!((shown["verificationShare"].clone(), shown["threads"][1]["verifier"].clone(), shown["threads"][2]["verifier"].clone()), (json!(0.25), json!(false), json!(true)));
    let models: Vec<(Value, Value)> = shown["models"].as_array().unwrap().iter().map(|m| (m["modelId"].clone(), m["totalTokens"].clone())).collect();
    assert_eq!(models, vec![(json!("anthropic:sonnet"), json!(30)), (Value::Null, json!(10))]);
}

#[test]
fn a_run_counts_under_the_model_its_provider_named() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let kept = |requested: Option<&str>, named: Option<&str>| {
        if let Some(named) = named {
            fake.w().run_events.insert("r".into(), vec![json!({"payload": {"output": {"capabilityManifest": {"executedModelId": named}}}})]);
        } else {
            fake.w().run_events.clear();
        }
        missions.record_run_usage(&record("r", "cwc_coord", requested, json!({"input_tokens": 1, "output_tokens": 1}), 5), None).unwrap();
        missions.store.usage(WS).unwrap().remove(0).model_id
    };
    assert_eq!(kept(Some("anthropic:opus"), Some("claude-sonnet-5-5")).as_deref(), Some("anthropic:claude-sonnet-5-5"), "another one answered");
    assert_eq!(kept(Some("anthropic:claude-sonnet-5-5"), Some("claude-sonnet-5-5-20260929")).as_deref(), Some("anthropic:claude-sonnet-5-5"), "the same one, dated");
    assert_eq!(kept(Some("anthropic:claude-sonnet-5"), Some("claude-sonnet-5-5")).as_deref(), Some("anthropic:claude-sonnet-5-5"));
    assert_eq!(kept(Some("codex:gpt-6"), None).as_deref(), Some("codex:gpt-6"), "it named none: the requested one");
    assert_eq!(kept(None, None), None);
}

#[test]
fn a_run_launched_again_after_a_question_or_a_limit_keeps_what_it_used_before() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let told = |tokens: u64, launch: Option<&str>| {
        let raw = json!({"input_tokens": tokens, "cached_input_tokens": 0, "output_tokens": 0});
        missions.record_run_usage(&record("r", "cwc_coord", Some("m"), raw, 5), launch).unwrap();
        let mut rows = missions.store.usage(WS).unwrap();
        assert_eq!(rows.len(), 1, "one run");
        rows.remove(0).input
    };
    assert_eq!((told(100, None), told(100, None)), (Some(100), Some(100)), "the same report again");
    assert_eq!((told(20, Some("answer 1")), told(25, Some("answer 1"))), (Some(120), Some(125)));
    assert_eq!(told(3, Some("limit reset")), Some(128));
    assert_eq!(told(101, None), Some(129), "the first launch told late");
}

/// Its question was answered (the run reads as interrupted for a moment) and the same run goes on.
#[test]
fn a_coordinator_that_goes_on_after_an_answer_is_working_not_interrupted() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Interrupted, "", 1);
    missions.tick(WS).unwrap();
    fake.set("run_coord_1", Phase::Running, "", 2);
    let end = || missions.turns_view(WS, COORDINATOR).unwrap()["turns"][0].get("end").cloned();
    assert_eq!(end(), Some(Value::Null));
}
