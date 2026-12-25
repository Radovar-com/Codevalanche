//! What a check says of the work is one state everywhere: in the summary of
//! what changed (F05), and for the owner's answers to it (F06).
use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::*;

fn visit(m: &Missions) -> Value { m.visit_changes(WS, "cwc_coord").unwrap() }
fn list(v: &Value) -> Vec<Value> { v["changes"].as_array().unwrap().clone() }
fn read(m: &Missions, changes: &[Value]) {
    if changes.is_empty() { return; }
    let seen = changes.iter().map(|c| (c["identity"].as_str().unwrap().to_owned(), c["state"].clone())).collect();
    m.visit_read(WS, "cwc_coord", &seen).unwrap();
}
fn of(v: &Value, id: &str) -> Value {
    list(v).into_iter().find(|c| c["identity"] == format!("worker:{id}").as_str()).unwrap_or(Value::Null)
}
fn run_of(m: &Missions, id: &str) -> String { m.store.agent(id).unwrap().unwrap().run_id.unwrap() }
fn ends(m: &Missions, fake: &Fake, id: &str, phase: Phase) {
    let at = fake.w().now + 10;
    fake.w().now = at;
    fake.set(&run_of(m, id), phase, "Done.", at as u64);
    m.tick(WS).unwrap();
}
fn check(m: &Missions, id: &str, outcome: &str) -> Value {
    let mut body = json!({"agent": id, "outcome": outcome, "note": "Opened the report."});
    if outcome == "passed" {
        body["covers"] = json!("The report says skipped for a skipped test.");
        body["check"] = json!({"kind": "read"});
    }
    tools::call(m, WS, "c", "missions_verify_agent", &args(body))
}
fn one(dir: &tempfile::TempDir) -> (Missions, Fake, String) {
    let (m, fake) = setup(dir);
    let started = start(&m, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Running, "", 1);
    m.tick(WS).unwrap();
    visit(&m); // the starting point
    (m, fake, id)
}

#[test]
fn a_check_that_failed_and_was_corrected_is_told_as_recovered() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = one(&dir);
    ends(&m, &fake, &id, Phase::Finished);
    let failed = check(&m, &id, "failed");
    assert_eq!(failed["ok"], true, "{failed}");
    m.tick(WS).unwrap();
    ends(&m, &fake, &id, Phase::Finished);
    let passed = check(&m, &id, "passed");
    assert_eq!(passed["check"]["outcome"], "passed", "{passed}");
    let change = of(&visit(&m), &id);
    assert_eq!((change["kind"].as_str(), change["attempt"].as_u64()), (Some("verified"), Some(2)), "{change}");
    assert_eq!(change["recovered"], true, "recovered, verified at the last attempt: {change}");
}

#[test]
fn a_check_that_failed_for_good_is_shown_as_a_failure() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = one(&dir);
    let mut last = Value::Null;
    for _ in 0..3 {
        ends(&m, &fake, &id, Phase::Finished);
        last = check(&m, &id, "failed");
        assert_eq!(last["ok"], true, "{last}");
    }
    assert!(m.project_of(WS).unwrap().settings.agent_checks[&id]["correctionsEnded"].is_string(), "{last}");
    assert_eq!(m.dimensions_of(&m.store.agent(&id).unwrap().unwrap()).unwrap().phase, "rejected", "the engine knows it was rejected");
    let change = of(&visit(&m), &id);
    assert_eq!(change["kind"], "blocked", "what failed is told as failed: {change}");
}

#[test]
fn a_failed_check_after_the_report_was_read_is_news() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = one(&dir);
    for _ in 0..2 {
        ends(&m, &fake, &id, Phase::Finished);
        assert_eq!(check(&m, &id, "failed")["ok"], true);
    }
    ends(&m, &fake, &id, Phase::Finished);
    read(&m, &list(&visit(&m)));
    assert_eq!(check(&m, &id, "failed")["ok"], true);
    assert!(!of(&visit(&m), &id).is_null(), "the failed check is not in the summary at all: {}", visit(&m));
}

fn unable(m: &Missions, id: &str, note: &str) -> Value {
    tools::call(m, WS, note, "missions_verify_agent", &args(json!({"agent": id, "outcome": "unable", "note": note})))
}

#[test]
fn accept_on_an_older_verdict_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let started = start(&missions, "call_1", 1);
    let id = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Finished, "done", 2);
    missions.tick(WS).unwrap();
    unable(&missions, &id, "No browser here.");
    let seen = missions.store.agent(&id).unwrap().unwrap().revision;
    let second = unable(&missions, &id, "The payment page loses the order.");
    let check = missions.project_of(WS).unwrap();
    let agents = missions.store.agents(WS).unwrap();
    let view = crate::views::overview(&check, &agents, false);
    assert_eq!(view["tasks"][0]["check"]["note"], "The payment page loses the order.", "control: {second}");
    let r = missions.task_action(WS, &id, Some(seen), "accept_as_is", None);
    assert!(r.is_err(), "accepted with the limit of the old card: {:?}", r.map(|a| (a.state, a.revision, seen)));
}

#[test]
fn decline_after_approve_says_what_was_applied() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    missions.store.update_project(WS, |p| {
        p.settings.check_requests.push(json!({"id": "cr_1", "command": "npm test", "cwd": null, "timeoutSec": 60, "proposedProtectedPaths": []}));
        Ok(())
    }).unwrap();
    missions.check_action(WS, "check_approve", &json!({"requestId": "cr_1"})).unwrap();
    let late = missions.check_action(WS, "check_decline", &json!({"requestId": "cr_1"}));
    assert_eq!(missions.project_of(WS).unwrap().settings.checks.len(), 1, "control: the command stays approved");
    assert!(late.is_err(), "the refusal answered ok while the command is approved");
}
