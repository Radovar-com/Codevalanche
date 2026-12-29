//! 23 Dec 2026: an agent belongs to the owner's request that started it, and a
//! request is finished by its own agents only (mandate F01, F02, "3.8").
use std::sync::Arc;

use serde_json::{json, Value};

use crate::engine_tests::{args, setup, WS};
use crate::store_tests::open;
use crate::{tools, CoordinatorTurn, Missions, Phase};

fn turn(missions: &Missions, run: &str, by_missions: bool) {
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: WS.into(),
            tenant_id: "t".into(),
            owner_id: "o".into(),
            coordinator_conversation_id: "cwc_coord".into(),
            run_id: run.into(),
            model_id: Some("anthropic/claude".into()),
            words: "Next.".into(),
            by_missions,
        })
        .unwrap();
}

/// One agent started by the coordinator's turn `run`: its id and its own run.
fn agent(missions: &Missions, run: &str, title: &str) -> (String, String) {
    let answer = tools::call_in_run(missions, WS, Some(run), &format!("call-{title}"), "missions_start_agents",
        &args(json!({"agents": [{"title": title, "instructions": "Do it."}]})));
    assert_eq!(answer["ok"], true, "{answer}");
    let made = missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == title).unwrap();
    (made.agent_id, made.run_id.unwrap())
}

fn finish(missions: &Missions, run: &str) -> Value {
    tools::call_in_run(missions, WS, Some(run), "call-finish", "missions_finish", &args(json!({})))
}

fn request_of(missions: &Missions, id: &str) -> Option<String> {
    missions.store.requests_by_agent(WS).unwrap().remove(id)
}

#[test]
fn another_requests_work_does_not_hold_the_finished_one_and_its_own_does() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let (first, _) = agent(&missions, "run_coord_1", "Invoices");
    turn(&missions, "run_coord_2", false);
    let (second, second_run) = agent(&missions, "run_coord_2", "Logo");
    assert_eq!((request_of(&missions, &first).as_deref(), request_of(&missions, &second).as_deref()), (Some("run_coord_1"), Some("run_coord_2")));

    let refused = finish(&missions, "run_coord_2");
    assert_eq!(refused["ok"], false, "{refused}");
    let error = refused["error"].as_str().unwrap();
    assert!(error.contains("Logo") && !error.contains("Invoices"), "{error}");

    fake.set(&second_run, Phase::Finished, "Drawn.", 3);
    missions.tick(WS).unwrap();
    let ended = finish(&missions, "run_coord_2");
    assert_eq!((ended["ok"].as_bool(), ended["workingOnOtherRequests"].as_u64()), (Some(true), Some(1)), "{ended}");
    assert_eq!((ended["requestComplete"].as_bool(), ended["agents"]["to_verify"][0].as_str()), (Some(false), Some("Logo")), "nobody checked it");

    let checked = tools::call_in_run(&missions, WS, Some("run_coord_2"), "call-check", "missions_verify_agent",
        &args(json!({"agent": second, "outcome": "passed", "note": "Seen.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(checked["ok"], true, "{checked}");
    let done = finish(&missions, "run_coord_2");
    assert_eq!(done["requestComplete"], true, "{done}");
}

#[test]
fn a_question_that_starts_no_agent_ends_and_names_what_still_works() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    agent(&missions, "run_coord_1", "Invoices");
    turn(&missions, "run_coord_2", false);
    let ended = finish(&missions, "run_coord_2");
    assert_eq!((ended["ok"].as_bool(), ended["workingOnOtherRequests"].as_u64()), (Some(true), Some(1)), "{ended}");
    assert!(ended["note"].as_str().unwrap().contains("Invoices"), "{ended}");
}

#[test]
fn an_agent_from_before_requests_were_recorded_is_never_taken_for_done_elsewhere() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let (old, _) = agent(&missions, "run_coord_1", "Old work");
    missions.store.set_request_of(WS, &old, None).unwrap();
    turn(&missions, "run_coord_2", false);
    let refused = finish(&missions, "run_coord_2");
    assert!(refused["error"].as_str().is_some_and(|e| e.contains("does not know which request")), "{refused}");
    let mut view = json!({"tasks": [{"assignmentId": old}]});
    missions.mark_requests(WS, &mut view);
    assert_eq!((&view["tasks"][0]["requestId"], view["currentRequestId"].as_str()), (&Value::Null, Some("run_coord_2")));
}

#[test]
fn a_follow_up_moves_the_agent_to_the_request_it_serves_and_refused_words_do_not() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let (id, run) = agent(&missions, "run_coord_1", "Invoices");
    fake.set(&run, Phase::Finished, "Done.", 3);
    missions.tick(WS).unwrap();
    turn(&missions, "run_coord_2", false);
    let say = |call: &str, message: &str| tools::call_in_run(&missions, WS, Some("run_coord_2"), call, "missions_message_agent",
        &args(json!({"agent": id, "message": message, "mode": "queue"})));
    assert_eq!(say("empty", " ")["ok"], false);
    assert_eq!(request_of(&missions, &id).as_deref(), Some("run_coord_1"), "nothing was sent");
    assert_eq!(say("more", "Add the date.")["ok"], true);
    assert_eq!(request_of(&missions, &id).as_deref(), Some("run_coord_2"));
}

/// The owner moved on; the wake about the first request's agent starts one more for it.
#[test]
fn a_wake_works_for_the_request_of_the_agents_it_tells_about_after_a_restart_too() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let (first, first_run) = agent(&missions, "run_coord_1", "Invoices");
    turn(&missions, "run_coord_2", false);
    fake.set("run_coord_2", Phase::Finished, "Noted.", 2);
    fake.set(&first_run, Phase::Finished, "Built.", 3);
    missions.tick(WS).unwrap();
    fake.advance_for_tests(31_000);
    missions.tick(WS).unwrap();
    let wake = missions.store.project(WS).unwrap().unwrap().coordinator_run_id.unwrap();
    assert_ne!(wake, "run_coord_2", "the coordinator was woken");
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    assert_eq!(missions.request_of_run(WS, &wake).unwrap(), request_of(&missions, &first));
    assert_eq!(missions.store.current_request(WS).unwrap().as_deref(), Some("run_coord_2"), "a wake is not the owner writing");
    // The app's own turn that resumes after a restart goes on with the owner's.
    turn(&missions, "run_resumed", true);
    assert_eq!(missions.request_of_run(WS, "run_resumed").unwrap().as_deref(), Some("run_coord_2"));
}

#[test]
fn an_earlier_turn_that_ends_late_answers_for_its_own_request() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    turn(&missions, "run_coord_2", false);
    let (first, first_run) = agent(&missions, "run_coord_2", "Invoices");
    turn(&missions, "run_coord_3", false);
    let (second, second_run) = agent(&missions, "run_coord_3", "Logo");
    fake.set(&second_run, Phase::Finished, "Drawn.", 3);
    missions.tick(WS).unwrap();
    let checked = tools::call_in_run(&missions, WS, Some("run_coord_3"), "check", "missions_verify_agent",
        &args(json!({"agent": second, "outcome": "passed", "note": "Seen.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(checked["ok"], true, "{checked}");
    let early = finish(&missions, "run_coord_2");
    assert!(early["error"].as_str().is_some_and(|e| e.contains("Invoices")), "the newer request is complete, this one is not: {early}");

    fake.set(&first_run, Phase::Finished, "Built.", 3);
    missions.tick(WS).unwrap();
    let newer = finish(&missions, "run_coord_3");
    assert_eq!(newer["requestComplete"], true, "{newer}");
    assert!(newer["note"].as_str().unwrap().contains("1 result(s) of other requests are not verified"), "{newer}");
    // Work the earlier turn starts now is still that request's.
    let (late, _) = agent(&missions, "run_coord_2", "Receipts");
    assert_eq!((request_of(&missions, &late), request_of(&missions, &first)), (Some("run_coord_2".into()), Some("run_coord_2".into())));
}

#[test]
fn a_verifiers_own_work_is_not_a_result_to_verify() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    turn(&missions, "run_coord_2", false);
    let (id, run) = agent(&missions, "run_coord_2", "Invoices");
    let (checker, checker_run) = agent(&missions, "run_coord_2", "Invoices again");
    let of = id.clone();
    missions.store.update_project(WS, move |p| { p.settings.verifiers.insert(checker, json!({"of": of})); Ok(()) }).unwrap();
    fake.set(&run, Phase::Finished, "Built.", 3);
    missions.tick(WS).unwrap();
    let checked = tools::call_in_run(&missions, WS, Some("run_coord_2"), "check", "missions_verify_agent",
        &args(json!({"agent": id, "outcome": "passed", "note": "Seen.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(checked["ok"], true, "{checked}");
    assert_eq!(finish(&missions, "run_coord_2")["ok"], false, "the verifier still works");
    fake.set(&checker_run, Phase::Finished, "The same.", 3);
    missions.tick(WS).unwrap();
    let project = missions.store.project(WS).unwrap().unwrap();
    let ended = missions.store.agents(WS).unwrap().into_iter().find(|a| a.title == "Invoices again").unwrap();
    assert_eq!(crate::views::owner_status(&project, &ended).0, "can_close", "a check is not itself work to check");
    let done = finish(&missions, "run_coord_2");
    assert_eq!((done["requestComplete"].as_bool(), done["agents"]["to_verify"].is_null()), (Some(true), true), "{done}");
}

/// F01: a word that starts no work leaves the request the owner is on; words that do open their own.
#[test]
fn only_a_turn_with_work_becomes_the_request_the_owner_is_on() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let shown = || missions.store.request_at_work(WS).unwrap();
    turn(&missions, "run_coord_2", false);
    assert_eq!(shown().as_deref(), Some("run_coord_2"), "no work yet: the latest words");
    let (first, _) = agent(&missions, "run_coord_2", "Invoices");
    turn(&missions, "run_coord_3", false);
    assert_eq!(shown().as_deref(), Some("run_coord_2"), "how is it going?");
    agent(&missions, "run_coord_3", "Logo");
    assert_eq!(shown().as_deref(), Some("run_coord_3"));
    agent(&missions, "run_coord_2", "Receipts");
    assert_eq!(shown().as_deref(), Some("run_coord_3"), "an earlier request going on does not come back in front");
    turn(&missions, "run_coord_4", false);
    let said = tools::call_in_run(&missions, WS, Some("run_coord_4"), "more", "missions_message_agent",
        &args(json!({"agent": first, "message": "Add the date.", "mode": "queue"})));
    assert_eq!(said["ok"], true, "{said}");
    assert_eq!(shown().as_deref(), Some("run_coord_4"), "words sent to an agent are work");
}

/// F05-16: the summary of an absence says which request each change belongs to.
#[test]
fn each_change_of_the_summary_names_the_request_it_belongs_to() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let (first, first_run) = agent(&missions, "run_coord_1", "Invoices");
    let (old, old_run) = agent(&missions, "run_coord_1", "Old work");
    missions.visit_changes(WS, "cwc_coord").unwrap();
    turn(&missions, "run_coord_2", false);
    let (second, second_run) = agent(&missions, "run_coord_2", "Logo");

    // Asked and withdrawn under the first request; the agent then goes on with the second one.
    fake.w().requests.insert(first_run.clone(), json!({"kind": "approval", "runId": first_run, "approvalId": "appr_1", "command": "npm publish"}));
    fake.set(&first_run, Phase::Waiting, "", 4);
    missions.tick(WS).unwrap();
    let request = |visit: &Value, identity: &str| visit["changes"].as_array().unwrap().iter()
        .find(|c| c["identity"].as_str().unwrap().contains(identity)).unwrap_or_else(|| panic!("{identity} in {visit}"))["request"].clone();
    let asked = missions.visit_changes(WS, "cwc_coord").unwrap();
    assert_eq!((request(&asked, "appr_1")["id"].as_str(), request(&asked, "appr_1")["current"].as_bool()), (Some("run_coord_1"), Some(false)), "{asked}");
    fake.w().requests.remove(&first_run);
    for run in [&first_run, &second_run, &old_run] {
        fake.set(run, Phase::Finished, "Done.", 5);
    }
    missions.tick(WS).unwrap();
    missions.store.set_request_of(WS, &first, Some("run_coord_2")).unwrap();

    let visit = missions.visit_changes(WS, "cwc_coord").unwrap();
    let of = |identity: &str| { let r = request(&visit, identity); (r["id"].as_str().map(str::to_owned), r["current"].as_bool(), r["atMs"].is_i64()) };
    assert_eq!(of("appr_1"), (Some("run_coord_1".into()), Some(false), true), "a decision keeps the request it was asked under");
    assert_eq!(of(&first), (Some("run_coord_1".into()), Some(false), true), "so does the work");
    assert_eq!(of(&second), (Some("run_coord_2".into()), Some(true), true), "{visit}");
    assert_eq!(of(&old), (Some("run_coord_1".into()), Some(false), true));

    // What is sent back when it was read is the state alone, so an older reading still matches.
    let change = visit["changes"].as_array().unwrap().iter().find(|c| c["identity"].as_str().unwrap().contains(&second)).unwrap();
    assert!(change["state"].get("request").is_none(), "{change}");
}

#[test]
fn a_change_from_before_requests_were_recorded_names_none() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let (id, run) = agent(&missions, "run_coord_1", "Old work");
    missions.visit_changes(WS, "cwc_coord").unwrap();
    missions.store.set_request_of(WS, &id, None).unwrap();
    let gone = run.clone();
    missions.store.transaction(move |c, _| Ok(c.execute("UPDATE missions_turns SET facts_json = json_remove(facts_json, '$.request') WHERE run_id = ?1", [gone])?)).unwrap();
    fake.set(&run, Phase::Finished, "Done.", 5);
    missions.tick(WS).unwrap();
    let visit = missions.visit_changes(WS, "cwc_coord").unwrap();
    assert!(visit["changes"][0].is_object() && visit["changes"][0].get("request").is_none(), "{visit}");
}

/// Which request the owner is on is not known (none of their turns was recorded yet): nothing is called "another" one.
#[test]
fn with_no_request_at_work_no_change_is_said_to_be_of_another_one() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let (id, run) = agent(&missions, "run_coord_1", "Nightly report");
    missions.visit_changes(WS, "cwc_coord").unwrap();
    // As after an update, when only a scheduled turn started work.
    missions.store.transaction(|c, _| Ok(c.execute("DELETE FROM missions_watch_state WHERE key = 'request' OR key LIKE 'coordinator-turn:%'", [])?)).unwrap();
    assert_eq!((missions.store.request_at_work(WS).unwrap(), request_of(&missions, &id).as_deref()), (None, Some("run_coord_1")));
    fake.set(&run, Phase::Finished, "Done.", 5);
    missions.tick(WS).unwrap();
    let visit = missions.visit_changes(WS, "cwc_coord").unwrap();
    assert!(visit["changes"][0].is_object() && visit["changes"][0].get("request").is_none(), "{visit}");
}

/// A decision of a run the ledger does not have: its agent's request of today says nothing about it.
#[test]
fn a_decision_of_an_unrecorded_run_names_no_request() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let (id, _) = agent(&missions, "run_coord_1", "Invoices");
    let decisions = json!({"items": [{"decisionId": "d1", "destination": {"runId": "run_before_the_ledger"}}]});
    let mut changes = vec![json!({"decisionId": "d1", "author": {"kind": "worker", "agentId": id}})];
    missions.name_requests(WS, &mut changes, &decisions, &json!({"workers": []})).unwrap();
    assert!(changes[0].get("request").is_none(), "{}", changes[0]);
}

#[test]
fn original_owner_messages_survive_reuse_steer_queue_and_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let (id, run) = agent(&missions, "run_coord_1", "Invoices");
    fake.w().steer_ok = true;
    turn(&missions, "run_coord_2", false);
    let say = |owner: &str, mode: &str| tools::call_in_run(&missions, WS, Some(owner), "same-call", "missions_message_agent",
        &args(json!({"agent": id, "message": "Use blue.", "mode": mode})));
    assert_eq!(say("run_coord_2", "correction")["delivery"], "delivered_now");
    turn(&missions, "run_coord_3", false);
    assert_eq!(say("run_coord_3", "queue")["ok"], true);
    assert_eq!(say("run_coord_3", "queue")["ok"], true);
    let pending = missions.store.pending_inbox(WS, &id).unwrap();
    assert_eq!(pending.len(), 1);
    let queued = format!("missions-queued:{}", pending[0].id);
    let intent = crate::steering::message_intent(WS, &id, "run_coord_2\0same-call");
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let mut view = json!({"tasks":[{"assignmentId":id},{"assignmentId":"other"}]});
    missions.mark_requests(WS, &mut view);
    let task = &view["tasks"][0];
    assert_eq!(task["requestId"], "run_coord_3");
    let origins = task["requestOrigins"].as_array().expect("historical links");
    assert_eq!(origins.len(), 3, "{origins:?}");
    assert!(origins.contains(&json!({"run":run,"requestId":"run_coord_1"})));
    assert!(origins.contains(&json!({"row":format!("missions-delivered:{run}:{intent}"),"requestId":"run_coord_2"})));
    assert!(origins.contains(&json!({"row":queued,"requestId":"run_coord_3"})));
    assert!(view["tasks"][1]["requestOrigins"].is_null());
    // An older row without attestation does not inherit the latest request.
    missions.store.clear_watch_value(WS, "coordinator-turn:run_coord_1").unwrap();
    missions.mark_requests(WS, &mut view);
    assert_eq!(view["tasks"][0]["requestOrigins"].as_array().unwrap().len(), 2);
}

fn progress(m: &Missions, request: &str) -> Value {
    let mut view = json!({"tasks":[]});
    m.mark_requests(WS, &mut view);
    view["messageReceipts"].as_array().expect("message receipts").iter()
        .find(|row| row["requestId"] == request).cloned().unwrap_or(Value::Null)
}

#[test]
fn message_receipts_count_actual_threads_once_and_keep_requests_apart() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    let (a, ar) = agent(&m, "run_coord_1", "Numbers");
    let (b, br) = agent(&m, "run_coord_1", "Risks");
    turn(&m, "run_coord_2", false);
    f.set("run_coord_2", Phase::Running, "", 1);
    f.w().steer_ok = false;
    let say = |key: &str, agent: &str| tools::call_in_run(&m, WS, Some("run_coord_2"), key, "missions_message_agent",
        &args(json!({"agent": agent,"mode":"correction","message":"Use the new figure."})));
    for (key, id) in [("first",&a),("second",&b),("second",&b)] {
        assert_eq!(say(key,id)["delivery"],"queued_next_turn");
    }
    let before = progress(&m, "run_coord_2");
    assert_eq!((before["received"].as_u64(), before["total"].as_u64()), (Some(0),Some(2)));
    f.set(&ar, Phase::Finished, "Old report.", 2);
    m.tick(WS).unwrap();
    assert_eq!(progress(&m,"run_coord_2")["received"],1);
    turn(&m,"run_coord_3",false);
    f.w().steer_ok = true;
    let live = tools::call_in_run(&m, WS, Some("run_coord_3"), "third", "missions_message_agent",
        &args(json!({"agent": a,"mode":"correction","message":"Change only the label."})));
    assert_eq!(live["delivery"],"delivered_now","{live}");
    assert_eq!(progress(&m,"run_coord_3")["received"],1);
    drop(m);
    let m = Missions::new(open(&dir), Arc::new(f.clone()));
    assert_eq!(progress(&m,"run_coord_2")["received"],1);
    f.set(&br, Phase::Finished, "Late old report.", 3);
    m.tick(WS).unwrap();
    let after=progress(&m,"run_coord_2");
    assert_eq!((after["received"].as_u64(),after["total"].as_u64()),(Some(2),Some(2)));
    let next=progress(&m,"run_coord_3");
    assert_eq!((next["received"].as_u64(),next["total"].as_u64()),(Some(1),Some(1)));
    assert!(progress(&m,"run_coord_1").is_null(), "starting a task is not a correction");
    assert!(!after.to_string().contains("report"));
}

#[test]
fn withdrawing_one_queued_message_does_not_remove_its_recipient_or_imply_receipt() {
    let dir = tempfile::tempdir().unwrap();
    let (m, f) = setup(&dir);
    let (a, _) = agent(&m, "run_coord_1", "Numbers");
    let (b, _) = agent(&m, "run_coord_1", "Risks");
    turn(&m, "run_coord_2", false);
    for (call, id, accepted) in [("a",&a,true),("b",&b,false)] {
        f.w().steer_ok = accepted;
        let result=tools::call_in_run(&m, WS, Some("run_coord_2"), call, "missions_message_agent",
            &args(json!({"agent": id,"mode":"correction","message":"Use the correction."})));
        assert_eq!(result["ok"],true);
    }
    let id=m.store.pending_inbox(WS,&b).unwrap()[0].id;
    m.store.discard_pending(WS,&b).unwrap();
    assert_eq!(m.store.mark_delivered(vec![id],Some("old-run".into())).unwrap(),0);
    drop(m);
    let m=Missions::new(open(&dir), Arc::new(f));
    let row=progress(&m,"run_coord_2");
    assert_eq!(row["total"],2);
    assert_eq!(row["received"],1);
    assert!(row["recipients"].as_array().unwrap().iter().any(|r| r["agentId"]==b && r["state"]=="failed"));
}
