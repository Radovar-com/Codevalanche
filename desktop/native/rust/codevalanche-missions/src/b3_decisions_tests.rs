//! B3 (mandate "ordinea mesajelor", 5 Dec 2026): two decisions under one
//! header, each with its own id, author, destination, actions and outcome.
use std::sync::Arc;

use serde_json::{json, Value};

use crate::decisions::WorkerOutcome;
use crate::engine_tests::{setup, start, Fake, WS};
use crate::questions::{Answer, QuestionOption};
use crate::store_tests::open;
use crate::*;

fn approval(run: &str, approval: &str, command: &str) -> Value {
    json!({"kind": "approval", "runId": run, "approvalId": approval, "scope": "command", "command": command, "cwd": "C:/code/shop", "complete": true, "risk": "risky"})
}

/// The UI worker waits on a command approval and the Coordinator asks about the PDF.
fn two_decisions(dir: &tempfile::TempDir) -> (Missions, Fake, String, String) {
    let (missions, fake) = setup(dir);
    let started = start(&missions, "call_ui", 1);
    let agent = started["agents"][0]["id"].as_str().unwrap().to_owned();
    fake.w().requests.insert("run_1".into(), approval("run_1", "appr_1", "npm run build"));
    fake.set("run_1", Phase::Waiting, "", 5);
    missions.tick(WS).unwrap();
    let options = [QuestionOption { label: "Signed".into(), consequence: "Ship the signed PDF.".into() },
        QuestionOption { label: "Draft".into(), consequence: "Ship the draft.".into() }];
    let (question, _) = missions.ask_owner(WS, None, "Which PDF goes out?", &options, 0).unwrap();
    (missions, fake, agent, question.request_id)
}

fn decisions(missions: &Missions) -> Value {
    missions.owner_decisions_json(WS)
}

fn find<'a>(view: &'a Value, id: &str) -> &'a Value {
    view["items"].as_array().unwrap().iter().find(|d| d["decisionId"] == id).unwrap_or_else(|| panic!("{id} not in {view}"))
}

fn approve_in_conversation(missions: &Missions, fake: &Fake) {
    fake.w().requests.clear();
    fake.set("run_1", Phase::Running, "", 6);
    missions.tick(WS).unwrap();
}

#[test]
fn b3_two_decisions_count_down_one_by_one_and_both_traces_survive_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, agent, request) = two_decisions(&dir);
    let view = decisions(&missions);
    assert_eq!(view["open"], 2, "{view}");
    let worker = find(&view, "worker:run_1:appr_1");
    assert_eq!(worker["kind"], "worker_approval");
    assert_eq!(worker["author"]["agentId"], agent.as_str());
    assert_eq!(worker["destination"]["runId"], "run_1");
    assert_eq!(worker["actions"], json!(["approve", "deny"]));
    let question_id = format!("question:{request}");
    let question = find(&view, &question_id);
    assert_eq!(question["author"]["kind"], "coordinator");
    assert_eq!(question["destination"]["conversationId"], "cwc_coord");
    assert!(question["actions"].as_array().unwrap().contains(&json!("free")));

    approve_in_conversation(&missions, &fake);
    let resolved = missions.decision_outcome(WS, "worker:run_1:appr_1", Some(1), WorkerOutcome::Approved, Some("win-main")).unwrap();
    assert_eq!(resolved["outcome"]["action"], "approved");
    assert_eq!(decisions(&missions)["open"], 1, "approving the worker leaves the question open");
    assert_eq!(find(&decisions(&missions), &question_id)["state"], "open");

    missions.answer_owner_question(WS, &request, Answer::Free, Some("The signed one, from the shared folder.")).unwrap();
    assert_eq!(decisions(&missions)["open"], 0);

    drop(missions);
    let reopened = Missions::new(open(&dir), Arc::new(fake));
    let view = reopened.owner_decisions_json(WS);
    assert_eq!(view["open"], 0);
    assert_eq!(view["items"].as_array().unwrap().len(), 2, "two distinct traces: {view}");
    assert_eq!(find(&view, "worker:run_1:appr_1")["outcome"]["action"], "approved");
    assert_eq!(find(&view, "worker:run_1:appr_1")["outcome"]["windowId"], "win-main");
    assert_eq!(find(&view, &question_id)["outcome"]["action"], "free");
    assert_eq!(find(&view, &question_id)["outcome"]["text"], "The signed one, from the shared folder.");
}

#[test]
fn b3_reverse_order_and_a_refusal_keep_each_outcome_its_own() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _, request) = two_decisions(&dir);
    missions.answer_owner_question(WS, &request, Answer::Option(1), None).unwrap();
    assert_eq!(decisions(&missions)["open"], 1);
    assert_eq!(find(&decisions(&missions), "worker:run_1:appr_1")["state"], "open");
    approve_in_conversation(&missions, &fake);
    missions.decision_outcome(WS, "worker:run_1:appr_1", Some(1), WorkerOutcome::Denied, None).unwrap();
    let view = decisions(&missions);
    assert_eq!(view["open"], 0);
    assert_eq!(find(&view, "worker:run_1:appr_1")["outcome"]["action"], "denied");
    assert_eq!(find(&view, &format!("question:{request}"))["outcome"]["option"], 1);
    // A free answer needs words.
    let (missions2, _, _, request2) = two_decisions(&tempfile::tempdir().unwrap());
    assert_eq!(missions2.answer_owner_question(WS, &request2, Answer::Free, Some("  ")).unwrap_err().code, "missions_question_invalid");
}

#[test]
fn b3_another_window_and_a_stale_revision_are_refused_with_the_current_decision() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _, request) = two_decisions(&dir);
    assert_eq!(missions.decision_outcome(WS, "worker:run_1:appr_1", Some(7), WorkerOutcome::Approved, None).unwrap_err().code, "missions_decision_stale");
    approve_in_conversation(&missions, &fake);
    let first = missions.decision_outcome(WS, "worker:run_1:appr_1", Some(1), WorkerOutcome::Approved, Some("win-a")).unwrap();
    // The same intent again (double click, lost reply): the same effect.
    assert_eq!(missions.decision_outcome(WS, "worker:run_1:appr_1", Some(1), WorkerOutcome::Approved, Some("win-a")).unwrap(), first);
    // Another window's different answer: refused cleanly, with the decision as it is.
    let refused = missions.decision_outcome(WS, "worker:run_1:appr_1", Some(1), WorkerOutcome::Denied, Some("win-b")).unwrap_err();
    assert_eq!(refused.code, "missions_decision_already_resolved");
    assert_eq!(refused.current.unwrap()["outcome"]["action"], "approved");
    missions.answer_owner_question(WS, &request, Answer::Option(0), None).unwrap();
    assert_eq!(missions.answer_owner_question(WS, &request, Answer::Free, Some("late")).unwrap_err().code, "missions_question_already_answered");
}

#[test]
fn b3_an_old_gesture_never_resolves_the_request_that_took_its_place() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _, _) = two_decisions(&dir);
    assert_eq!(decisions(&missions)["open"], 2);
    // Another request of the same worker takes the first one's place.
    fake.w().requests.insert("run_1".into(), approval("run_1", "appr_2", "rm -rf build"));
    let refused = missions.decision_outcome(WS, "worker:run_1:appr_1", Some(1), WorkerOutcome::Approved, None).unwrap_err();
    assert_eq!(refused.code, "missions_decision_replaced");
    let view = decisions(&missions);
    assert_eq!(find(&view, "worker:run_1:appr_1")["state"], "replaced");
    assert_eq!(find(&view, "worker:run_1:appr_2")["state"], "open", "the new request stays unanswered");
    assert!(find(&view, "worker:run_1:appr_2")["outcome"].is_null());
    assert_eq!(view["open"], 2);
}

#[test]
fn b3_a_request_ended_by_stop_keeps_a_stopped_trace() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake, agent, _) = two_decisions(&dir);
    missions.stop_agent(WS, &agent, true).unwrap();
    let view = decisions(&missions);
    assert_eq!(view["open"], 1, "only the Coordinator's question still waits: {view}");
    let worker = find(&view, "worker:run_1:appr_1");
    assert_eq!(worker["state"], "stopped");
    assert_eq!(worker["outcome"]["action"], "stopped");
    assert_eq!(missions.decision_outcome(WS, "worker:run_1:appr_1", None, WorkerOutcome::Approved, None).unwrap_err().code, "missions_decision_ended");
}

/// COR-Z (rehearsal 1.1.78.6, t09): a request the worker's CLI withdrew on its own (it expired there) used to end
/// as "answered in the conversation", and the dock said "Expira D: answered". Its trace now says withdrawn, a
/// question that timed out says expired, and a request really answered in the conversation still says so.
#[test]
fn b3_a_request_its_cli_withdrew_or_that_timed_out_is_not_answered() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _, _) = two_decisions(&dir);
    fake.w().run_events.insert("run_1".into(), vec![
        json!({"seq": 4, "kind": "approval.requested", "runId": "run_1", "payload": {"approvalId": "appr_1"}}),
        json!({"seq": 5, "kind": "approval.rejected", "runId": "run_1", "payload": {"approvalId": "appr_1", "grant": "deny", "reason": "Native request withdrawn by its harness."}}),
    ]);
    approve_in_conversation(&missions, &fake);
    let view = decisions(&missions);
    let worker = find(&view, "worker:run_1:appr_1");
    assert_eq!(worker["state"], "withdrawn", "{view}");
    assert_eq!(worker["outcome"]["action"], "withdrawn");
    assert_eq!(view["open"], 1, "only the Coordinator's question still waits");
    // A late answer on it is refused: nothing was waiting any more.
    assert_eq!(missions.decision_outcome(WS, "worker:run_1:appr_1", Some(1), WorkerOutcome::Approved, None).unwrap_err().code, "missions_decision_ended");

    // A question that ran out of time.
    assert_eq!(crate::views::request_end(&[json!({"kind": "user_question.timed_out", "payload": {"requestId": "q_1"}})], "q_1"), Some("expired"));
    assert_eq!(crate::views::request_end(&[json!({"kind": "user_question.cancelled", "payload": {"requestId": "q_1"}})], "q_1"), Some("withdrawn"));
    // Answered as it was answered; another request's end is not this one's.
    assert_eq!(crate::views::request_end(&[json!({"kind": "user_question.answered", "payload": {"requestId": "q_1"}})], "q_1"), Some("answered_in_conversation"));
    assert_eq!(crate::views::request_end(&[json!({"kind": "approval.rejected", "payload": {"approvalId": "other", "reason": "Native request withdrawn by its harness."}})], "appr_1"), None);
    assert_eq!(crate::views::request_end(&[json!({"kind": "approval.rejected", "payload": {"approvalId": "appr_1", "reason": "The owner said no."}})], "appr_1"), Some("denied"));

    // Answered in the conversation, with nothing in the journal saying otherwise: still answered there.
    let (missions, fake, _, _) = two_decisions(&tempfile::tempdir().unwrap());
    approve_in_conversation(&missions, &fake);
    assert_eq!(find(&decisions(&missions), "worker:run_1:appr_1")["outcome"]["action"], "answered_in_conversation");
}

/// F06-D4: a run that cannot be read for a moment is not an answer. A trace an older version closed that way
/// opens again while its request waits; one whose answer is recorded never does.
#[test]
fn b3_an_unreadable_request_stays_open_and_a_wrongly_closed_one_opens_again() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _, _) = two_decisions(&dir);
    let card = fake.w().requests.remove("run_1").unwrap();
    assert_eq!(find(&decisions(&missions), "worker:run_1:appr_1")["state"], "open", "unreadable, not answered");
    fake.w().requests.insert("run_1".into(), card.clone());

    let close = |state: &str, action: &str| {
        let mut old = find(&decisions(&missions), "worker:run_1:appr_1").clone();
        old["state"] = json!(state);
        old["outcome"] = json!({"action": action, "atMs": 7});
        old["endedAtMs"] = json!(7);
        missions.store.set_watch_value(WS, "decision:worker:run_1:appr_1", &old.to_string()).unwrap();
        old["revision"].as_u64().unwrap()
    };
    for (state, action) in [("resolved", "answered_in_conversation"), ("replaced", "replaced")] {
        let revision = close(state, action);
        let view = decisions(&missions);
        let again = find(&view, "worker:run_1:appr_1");
        assert_eq!((&again["state"], &again["outcome"], &again["endedAtMs"]), (&json!("open"), &Value::Null, &Value::Null), "{action}");
        assert_eq!(again["revision"], revision + 1);
    }
    close("resolved", "denied");
    assert_eq!(find(&decisions(&missions), "worker:run_1:appr_1")["outcome"]["action"], "denied", "an answer is never taken back");

    // Read and gone: it ended.
    close("resolved", "replaced");
    assert_eq!(find(&decisions(&missions), "worker:run_1:appr_1")["state"], "open");
    fake.w().requests.insert("run_1".into(), json!([]));
    assert_eq!(find(&decisions(&missions), "worker:run_1:appr_1")["state"], "resolved");
}

/// F06-D5, D8: two approvals of one turn wait side by side; answering one leaves the other, and each ends as it was
/// answered in the agent's own chat.
#[test]
fn b3_two_approvals_of_one_turn_are_two_decisions() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, agent, _) = two_decisions(&dir);
    let (first, second) = (approval("run_1", "appr_1", "npm run build"), approval("run_1", "appr_2", "npm test"));
    fake.w().requests.insert("run_1".into(), json!([first, second]));
    assert_eq!(decisions(&missions)["open"], 3);
    let read = |missions: &Missions| crate::tools::call(missions, WS, "read", "missions_read_agent", &crate::engine_tests::args(json!({"agent": agent})));
    assert_eq!(read(&missions)["waitingFor"], json!([first, second]), "the Coordinator sees both, the oldest first");

    fake.w().run_events.insert("run_1".into(), vec![json!({"seq": 7, "kind": "approval.batched", "runId": "run_1", "payload": {"approvalId": "appr_2"}})]);
    fake.w().requests.insert("run_1".into(), json!([first]));
    let view = decisions(&missions);
    assert_eq!(find(&view, "worker:run_1:appr_1")["state"], "open");
    assert_eq!(find(&view, "worker:run_1:appr_2")["outcome"]["action"], "approved");
    assert_eq!(read(&missions)["waitingFor"], first);

    fake.w().run_events.get_mut("run_1").unwrap().push(json!({"seq": 8, "kind": "approval.rejected", "runId": "run_1", "payload": {"approvalId": "appr_1", "reason": "Not now."}}));
    approve_in_conversation(&missions, &fake);
    assert_eq!(find(&decisions(&missions), "worker:run_1:appr_1")["outcome"]["action"], "denied");
}

/// F06-D9: the run's journal decides what the answer was, also for a trace that did not know it.
#[test]
fn b3_an_outcome_the_journal_contradicts_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake, _, _) = two_decisions(&dir);
    approve_in_conversation(&missions, &fake);
    assert_eq!(find(&decisions(&missions), "worker:run_1:appr_1")["outcome"]["action"], "answered_in_conversation");
    fake.w().run_events.insert("run_1".into(), vec![json!({"seq": 7, "kind": "approval.granted", "runId": "run_1", "payload": {"approvalId": "appr_1"}})]);
    let refused = missions.decision_outcome(WS, "worker:run_1:appr_1", None, WorkerOutcome::Denied, None).unwrap_err();
    assert_eq!(refused.code, "missions_decision_already_resolved");
    let kept = missions.decision_outcome(WS, "worker:run_1:appr_1", None, WorkerOutcome::Approved, None).unwrap();
    assert_eq!(kept["outcome"]["action"], "approved");
}
