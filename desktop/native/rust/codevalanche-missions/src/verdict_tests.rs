//! F10, 23 Dec 2026: what a verdict may stand on.
use serde_json::{json, Value};

use crate::engine::*;
use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::*;

fn call(m: &Missions, id: &str, tool: &str, body: Value) -> Value {
    tools::call(m, WS, id, tool, &args(body))
}
fn passed(id: &str, check: Value) -> Value {
    json!({"agent": id, "outcome": "passed", "note": "Checked.", "covers": "It is as asked.", "check": check})
}
fn ends(m: &Missions, fake: &Fake, id: &str, answer: &str) {
    let run = m.store.agent(id).unwrap().unwrap().run_id.unwrap();
    let at = fake.w().now + 1;
    fake.w().now = at;
    fake.set(&run, Phase::Finished, answer, at as u64);
    m.tick(WS).unwrap();
}
/// One agent in the project folder, its first turn done.
fn finished(dir: &tempfile::TempDir) -> (Missions, Fake, String) {
    let (m, fake) = setup(dir);
    crate::engine_tests::n10_d2_tests::with_models(&fake);
    fake.w().folder = Some(dir.path().display().to_string());
    let id = start(&m, "c_start", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Finished, "", 1);
    ends(&m, &fake, &id, "Did it.");
    (m, fake, id)
}
/// A reviewer of `id`'s work, with its answer.
fn reviewer(m: &Missions, fake: &Fake, id: &str, call_id: &str, verdict: &str) -> String {
    let started = call(m, call_id, "missions_start_verifier", json!({"agent": id, "model": "gpt-6-luna", "review": true}));
    assert_eq!(started["ok"], true, "{started}");
    let reviewer = started["agent"]["id"].as_str().unwrap().to_owned();
    ends(m, fake, &reviewer, &format!("```codevalanche-report\n{verdict}\n```"));
    reviewer
}

/// `exists flag` is a command that fails until the file is there.
fn flag_command(dir: &tempfile::TempDir) -> (Value, std::path::PathBuf) {
    let flag = dir.path().join("flag");
    let command = if cfg!(windows) { format!("if exist \"{0}\" (exit 0) else (exit 3)", flag.display()) } else { format!("test -f '{}'", flag.display()) };
    (json!({"kind": "command", "command": command}), flag)
}

#[test]
fn a_failed_command_is_answered_by_the_same_command_only() {
    let dir = tempfile::tempdir().unwrap();
    let (m, _, id) = finished(&dir);
    let (check, flag) = flag_command(&dir);
    assert_eq!(call(&m, "c1", "missions_verify_agent", passed(&id, check.clone()))["check"]["outcome"], "failed");
    for other in [json!({"kind": "read"}), json!({"kind": "command", "command": "exit 0"})] {
        let refused = call(&m, "c2", "missions_verify_agent", passed(&id, other));
        assert_eq!(refused["code"], "failed_on_this_version", "{refused}");
    }
    // The failure stays on the screen: a refusal records nothing.
    assert_eq!(m.agent_dimensions(WS, &id).unwrap().verification, "failed");
    std::fs::write(&flag, "").unwrap();
    let again = call(&m, "c3", "missions_verify_agent", passed(&id, check));
    assert_eq!(again["check"]["outcome"], "passed", "{again}");
}

#[test]
fn a_new_turn_or_the_owner_goes_past_a_failed_check() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = finished(&dir);
    let (check, _) = flag_command(&dir);
    assert_eq!(call(&m, "c1", "missions_verify_agent", passed(&id, check.clone()))["check"]["outcome"], "failed");
    assert_eq!(call(&m, "c2", "missions_verify_agent", json!({"agent": id, "outcome": "failed", "note": "The test fails."}))["ok"], true);
    ends(&m, &fake, &id, "Fixed.");
    let read = call(&m, "c3", "missions_verify_agent", passed(&id, json!({"kind": "read"})));
    assert_eq!(read["check"]["outcome"], "passed", "another version, its own verdict: {read}");

    let dir = tempfile::tempdir().unwrap();
    let (m, _, id) = finished(&dir);
    assert_eq!(call(&m, "c1", "missions_verify_agent", passed(&id, check))["check"]["outcome"], "failed");
    let accepted = m.task_action(WS, &id, None, "accept_as_is", None).unwrap();
    assert_eq!(accepted.state, AgentState::Done);
}

#[test]
fn a_rejected_review_is_answered_by_a_later_review_only() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake, id) = finished(&dir);
    let accepted = r#"{"status":"done","summary":"s","result":"accepted","remaining":[]}"#;
    let rejected = r#"{"status":"done","summary":"s","result":"rejected","remaining":["The total is wrong."]}"#;
    // Two reviewers at once: the kinder one cannot be picked after the other said no.
    let (kind, strict) = (reviewer(&m, &fake, &id, "v1", accepted), reviewer(&m, &fake, &id, "v2", rejected));
    let review = |who: &str| passed(&id, json!({"kind": "review", "verifier": who}));
    fake.w().now += 1;
    assert_eq!(call(&m, "c1", "missions_verify_agent", review(&strict))["check"]["outcome"], "failed");
    for who in [&kind, &strict] {
        let refused = call(&m, "c2", "missions_verify_agent", review(who));
        assert_eq!(refused["code"], "failed_on_this_version", "{refused}");
    }
    fake.w().now += 1;
    let later = reviewer(&m, &fake, &id, "v3", accepted);
    let again = call(&m, "c3", "missions_verify_agent", review(&later));
    assert_eq!(again["check"]["outcome"], "passed", "{again}");
}
