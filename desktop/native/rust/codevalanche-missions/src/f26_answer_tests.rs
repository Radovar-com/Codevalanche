//! f26: a helper's question goes to the coordinator at once, and the
//! coordinator answers it itself; approvals stay the owner's.

use super::*;

fn coordinator_wakes(fake: &Fake) -> usize {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).count()
}

fn question() -> Value {
    json!({"kind": "question", "runId": "run_1", "requestId": "q_7", "questions": [
        {"id": "env", "prompt": "Test mode or live?", "multiSelect": false, "allowOther": true,
         "options": [{"id": "test", "label": "Test"}, {"id": "live", "label": "Live"}]}]})
}

#[test]
fn a_helpers_question_wakes_the_coordinator_at_once_not_after_two_minutes() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    fake.w().requests.insert("run_1".into(), question());
    fake.set("run_1", Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake), 1, "the helper asks the coordinator first");
    let (_, started) = fake.w().started.last().cloned().unwrap();
    assert!(started.prompt.contains("missions_answer_agent"), "{}", started.prompt);
}

#[test]
fn the_coordinator_answers_a_question_in_the_runtimes_own_shape() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().requests.insert("run_1".into(), question());

    let not_waiting = tools::call(&missions, WS, "c", "missions_answer_agent", &args(json!({"agent": id, "answers": {"env": {"options": ["test"]}}})));
    assert_eq!(not_waiting["ok"], false, "{not_waiting}");
    assert!(fake.w().answered.is_empty());

    fake.set("run_1", Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    let answered = tools::call(&missions, WS, "c", "missions_answer_agent", &args(json!({"agent": id, "answers": {"env": {"options": ["test"], "text": "sandbox keys"}}})));
    assert_eq!(answered["ok"], true, "{answered}");
    assert_eq!(fake.w().answered, vec![("run_1".to_owned(), "q_7".to_owned(), json!({"env": {"selectedOptionIds": ["test"], "freeText": "sandbox keys"}}))]);
}

#[test]
fn an_approval_stays_the_owners() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().requests.insert("run_1".into(), json!({"kind": "approval", "command": "npm publish"}));
    fake.set("run_1", Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    let refused = tools::call(&missions, WS, "c", "missions_answer_agent", &args(json!({"agent": id, "answers": {"x": {"text": "yes"}}})));
    assert_eq!(refused["ok"], false);
    assert!(refused["error"].as_str().unwrap().contains("only the owner"), "{refused}");
    assert!(fake.w().answered.is_empty());
    missions.tick(WS).unwrap();
    assert_eq!(coordinator_wakes(&fake), 0, "an approval still waits two minutes for the owner first");
}
