//! 23 Dec 2026: what the owner reads after the app closed on a working agent (`cut_off.rs`),
//! and that the summary of what changed says of an agent what the panel says (`visit_state.rs`).
use serde_json::{json, Value};

use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::{tools, Missions, Observation, Phase};

const MIN: i64 = 60_000;

fn one(dir: &tempfile::TempDir) -> (Missions, Fake, String) {
    let (m, fake) = setup(dir);
    let id = start(&m, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Running, "", 1);
    fake.set("run_1", Phase::Running, "", 1);
    m.tick(WS).unwrap();
    m.visit_changes(WS, "cwc_coord").unwrap();
    (m, fake, id)
}
fn run_of(m: &Missions, id: &str) -> String { m.store.agent(id).unwrap().unwrap().run_id.unwrap() }
/// The app closes while the agent's turn runs; the next start of the app sees it interrupted.
fn app_closes(m: &Missions, fake: &Fake, id: &str) {
    fake.advance_for_tests(MIN);
    fake.set(&run_of(m, id), Phase::Interrupted, "", 3);
    m.tick(WS).unwrap();
}
/// The agent's task as the panel reads it.
fn task(m: &Missions, id: &str) -> Value {
    let project = m.project_of(WS).unwrap();
    let mut view = crate::views::overview(&project, &m.agents_shown(m.store.agents(WS).unwrap()), false);
    m.explain_starts_and_stops(WS, &mut view).unwrap();
    view["tasks"].as_array().unwrap().iter().find(|t| t["assignmentId"] == id).unwrap().clone()
}
/// What the summary says of the agent; null when nothing.
fn change(m: &Missions, identity: &str) -> Value {
    let v = m.visit_changes(WS, "cwc_coord").unwrap();
    v["changes"].as_array().unwrap().iter().find(|c| c["identity"] == identity).cloned().unwrap_or(Value::Null)
}
fn worker(m: &Missions, id: &str) -> Value { change(m, &format!("worker:{id}")) }
fn read(m: &Missions, change: &Value) {
    m.visit_read(WS, "cwc_coord", &[(change["identity"].as_str().unwrap().to_owned(), change["state"].clone())].into_iter().collect()).unwrap();
}
fn check(m: &Missions, id: &str, outcome: &str) -> Value {
    let mut body = json!({"agent": id, "outcome": outcome, "note": "Opened the report."});
    if outcome == "passed" {
        body["covers"] = json!("All of it.");
        body["check"] = json!({"kind": "read"});
    }
    tools::call(m, WS, "c", "missions_verify_agent", &args(body))
}

/// K9.3: the first closing starts the turn again, the second does not, and the owner is told exactly that.
#[test]
fn two_closings_in_a_row_start_it_again_once_and_say_why_not_twice() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = one(&dir);
    app_closes(&m, &fake, &id);
    let again = run_of(&m, &id);
    assert_ne!(again, "run_1", "started again after the first");
    assert_eq!((worker(&m, &id)["kind"].as_str(), worker(&m, &id)["interrupted"].as_str()), (Some("working"), Some("started_again")), "{}", worker(&m, &id));
    read(&m, &worker(&m, &id));
    assert_eq!(worker(&m, &id), Value::Null, "told once");

    app_closes(&m, &fake, &id);
    fake.advance_for_tests(MIN);
    m.tick(WS).unwrap();
    assert_eq!(run_of(&m, &id), again, "not started a third time");
    let error = task(&m, &id)["nativeError"].clone();
    assert_eq!((error["outcome"].as_str(), error["code"].as_str(), error["copyThere"].as_bool()), (Some("failed"), Some("app_closed_twice"), Some(false)), "{error}");
    assert!(error["atMs"].is_i64(), "{error}");
    let told = worker(&m, &id);
    assert_eq!((told["kind"].as_str(), told["status"].as_str(), told["interrupted"].as_str()), (Some("blocked"), Some("failed"), Some("not_started_again")), "{told}");
}

/// Only what is known: a long turn, a copy that is on the disk, a journal that is gone, another failure.
#[test]
fn the_reason_is_said_only_as_far_as_it_is_true() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = one(&dir);
    let copy = dir.path().join("copy");
    std::fs::create_dir(&copy).unwrap();
    m.store.update_agent(&id, None, move |a| { a.worktree_path = Some(copy.display().to_string()); Ok(()) }).unwrap();
    for _ in 0..12 { fake.advance_for_tests(MIN); m.tick(WS).unwrap(); }
    app_closes(&m, &fake, &id);
    let error = task(&m, &id)["nativeError"].clone();
    assert_eq!((error["code"].as_str(), error["copyThere"].as_bool()), (Some("app_closed_long_turn"), Some(true)), "{error}");

    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = one(&dir);
    app_closes(&m, &fake, &id);
    fake.set(&run_of(&m, &id), Phase::Failed, "", 4);
    m.tick(WS).unwrap();
    let error = task(&m, &id)["nativeError"].clone();
    assert_eq!((error["outcome"].as_str(), &error["code"]), (Some("failed"), &Value::Null), "its second end was not the app's closing: {error}");
    assert_eq!(worker(&m, &id)["interrupted"], Value::Null);
}

/// The app closed while an action was leaving the computer.
#[test]
fn a_step_nobody_can_confirm_is_said_to_be_unconfirmed() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = one(&dir);
    m.store.begin_external_action(crate::approvals::NewExternalAction { action_id: "act_1".into(), workspace_id: WS.into(), agent_id: id.clone(),
        run_id: "run_1".into(), approval_id: None, kind: "push".into(), target: "origin".into(), action: json!({"url": "origin", "refs": ["main"]}) }).unwrap();
    fake.w().runs.insert("run_1".into(), Observation { phase: Phase::Interrupted, answer: String::new(), error: None, seq: 2 });
    m.tick(WS).unwrap();
    let told = worker(&m, &id);
    assert_eq!((told["kind"].as_str(), told["interrupted"].as_str()), (Some("blocked"), Some("step_unconfirmed")), "{told}");
}

/// "Finished, to check" is said only of work the panel shows waiting for its check.
#[test]
fn what_is_over_is_not_said_to_wait_for_a_check() {
    let ended = |dir: &tempfile::TempDir| {
        let (m, fake, id) = one(dir);
        fake.set("run_1", Phase::Finished, "Done.", 5);
        m.tick(WS).unwrap();
        assert_eq!((worker(&m, &id)["kind"].as_str(), worker(&m, &id)["unchecked"].as_bool()), (Some("reported"), Some(false)));
        (m, fake, id)
    };
    let dir = tempfile::tempdir().unwrap();
    let (m, _, id) = ended(&dir);
    let of = id.clone();
    m.store.update_project(WS, |p| { p.settings.verifiers.insert(of, json!({"of": "agent_x"})); Ok(()) }).unwrap();
    assert_eq!(worker(&m, &id), Value::Null, "nobody checks a verifier");

    let dir = tempfile::tempdir().unwrap();
    let (m, _, id) = ended(&dir);
    let closed = tools::call(&m, WS, "c", "missions_close_agents", &args(json!({"agents": [id]})));
    assert_eq!(task(&m, &id)["ownerStatus"]["group"], "closed", "{closed}");
    assert_eq!(worker(&m, &id)["unchecked"], true, "closed without a check");

    // Nobody could check it: the owner decides, said once, as the panel does.
    let dir = tempfile::tempdir().unwrap();
    let (m, _, id) = ended(&dir);
    check(&m, &id, "unable");
    assert_eq!(task(&m, &id)["ownerStatus"]["ownerNeed"], "accept_or_send_back");
    let ask = change(&m, &format!("decision:result:{id}"));
    assert_eq!((ask["kind"].as_str(), ask["agentId"].as_str()), (Some("decision"), Some(id.as_str())), "{ask}");
    assert_eq!(worker(&m, &id), Value::Null);
    let revision = m.store.agent(&id).unwrap().unwrap().revision;
    m.task_action(WS, &id, Some(revision), "accept_as_is", None).unwrap();
    assert_eq!((change(&m, &format!("decision:result:{id}")), worker(&m, &id)), (Value::Null, Value::Null), "the owner accepted it");
}

/// A stop nobody confirmed is not "stopped", and one just asked for says nothing yet.
#[test]
fn a_stop_is_told_as_the_panel_tells_it() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = one(&dir);
    fake.w().stubborn.push("run_1".into());
    m.stop_agent(WS, &id, true).unwrap();
    assert_eq!(worker(&m, &id), Value::Null, "still stopping");
    fake.advance_for_tests(MIN);
    m.tick(WS).unwrap();
    assert_eq!(task(&m, &id)["stopUnconfirmed"], true);
    let told = worker(&m, &id);
    assert_eq!(told["status"], "stop_unconfirmed", "{told}");
    read(&m, &told);
    fake.w().stubborn.clear();
    fake.set("run_1", Phase::Cancelled, "", 9);
    m.tick(WS).unwrap();
    assert_eq!(worker(&m, &id)["kind"], "stopped");
}
