//! 22 Dec 2026: what an agent does must reach the Coordinator when it matters.
//! Each test is a case in which the project stood still, or the owner's choice
//! was not kept, with nothing on screen saying why.

use serde_json::{json, Value};

use crate::engine_tests::{args, setup, Fake, WS};
use crate::{tools, Agent, AgentState, Missions, Phase, COORDINATOR};

fn start(missions: &Missions, call: &str, agents: Value) -> Vec<String> {
    let answer = tools::call(missions, WS, call, "missions_start_agents", &args(json!({ "agents": agents })));
    assert_eq!(answer["ok"], true, "{answer}");
    answer["agents"].as_array().unwrap().iter().map(|a| a["id"].as_str().unwrap().to_owned()).collect()
}

fn agent(missions: &Missions, id: &str) -> Agent {
    missions.store.agent(id).unwrap().unwrap()
}

/// The Coordinator ended its turn; only a wake starts it again.
fn idle_coordinator(fake: &Fake) {
    fake.set("run_coord_1", Phase::Finished, "Started them.", 2);
}

/// The prompts of the Coordinator's wakes so far.
fn wakes(fake: &Fake) -> Vec<String> {
    fake.w().started.iter().filter(|(_, s)| s.role == crate::engine::Role::Coordinator).map(|(_, s)| s.prompt.clone()).collect()
}

fn told(missions: &Missions) -> String {
    missions.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter().map(|i| i.body).collect::<Vec<_>>().join("\n---\n")
}

#[test]
fn a_second_question_in_the_same_turn_reaches_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let ids = start(&missions, "call_a", json!([{"title": "A", "instructions": "Build the API."}]));
    let run = agent(&missions, &ids[0]).run_id.unwrap();
    fake.set("run_coord_1", Phase::Running, "", 2);
    let mut heard = 0;
    for (n, request) in ["q_1", "q_2"].into_iter().enumerate() {
        let seq = 10 * (n as u64 + 1);
        fake.w().requests.insert(run.clone(), json!({"kind": "question", "requestId": request, "question": "Which one?"}));
        fake.set(&run, Phase::Waiting, "", seq);
        missions.tick(WS).unwrap();
        missions.tick(WS).unwrap();
        let now = missions.store.pending_inbox(WS, COORDINATOR).unwrap().iter()
            .filter(|i| i.event == Some(crate::model::EventKind::QuestionUnanswered)).count();
        assert_eq!(now, heard + 1, "question {request} is told once: {}", told(&missions));
        heard = now;
        fake.w().requests.remove(&run);
        fake.set(&run, Phase::Running, "", seq + 5);
        missions.tick(WS).unwrap();
    }
    let answered = missions.store.pending_inbox(WS, COORDINATOR).unwrap().iter()
        .filter(|i| i.event == Some(crate::model::EventKind::QuestionAnswered)).count();
    assert_eq!(answered, 2, "each answer is told");
}

/// F06-D5: a question that waits behind an approval of the same turn is still the Coordinator's at once, and it can
/// answer it; the approval stays the owner's.
#[test]
fn a_question_beside_a_pending_approval_reaches_the_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let ids = start(&missions, "call_a", json!([{"title": "A", "instructions": "Build the API."}]));
    let run = agent(&missions, &ids[0]).run_id.unwrap();
    fake.set("run_coord_1", Phase::Running, "", 2);
    fake.w().requests.insert(run.clone(), json!([{"kind": "approval", "approvalId": "appr_1"}, {"kind": "question", "requestId": "q_1"}]));
    fake.set(&run, Phase::Waiting, "", 10);
    missions.tick(WS).unwrap();
    missions.tick(WS).unwrap();
    let asked = missions.store.pending_inbox(WS, COORDINATOR).unwrap().iter()
        .filter(|i| i.event == Some(crate::model::EventKind::QuestionUnanswered)).count();
    assert_eq!(asked, 1, "the question only: {}", told(&missions));
    missions.answer_agent(WS, &ids[0], &args(json!({"q": {"text": "Yes."}}))).unwrap().unwrap();
    assert_eq!(fake.w().answered[0].1, "q_1");
}

#[test]
fn a_second_refused_start_is_told_too() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 2);
    fake.w().refuse_start = true;
    tools::call(&missions, WS, "call_a", "missions_start_agents", &args(json!({"agents": [{"title": "A", "instructions": "Build the API."}]})));
    missions.tick(WS).unwrap();
    let ids = [missions.store.agents(WS).unwrap()[0].agent_id.clone()];
    assert_eq!(agent(&missions, &ids[0]).state, AgentState::Failed);
    let count = || missions.store.pending_inbox(WS, COORDINATOR).unwrap().iter()
        .filter(|i| i.event == Some(crate::model::EventKind::AgentFailed)).count();
    assert_eq!((count(), fake.posts_len()), (1, 1));
    missions.message_agent(WS, &ids[0], "Try again.", false).unwrap();
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &ids[0]).state, AgentState::Failed);
    assert_eq!((count(), fake.posts_len()), (2, 2), "the second refusal has its own row and its own event");
    missions.tick(WS).unwrap();
    assert_eq!((count(), fake.posts_len()), (2, 2), "and is said once");
}

#[test]
fn an_agent_the_owner_stopped_before_it_ran_stays_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner = Some(crate::engine::OwnerMessage { text: "Build it.".into(), at_ms: Some(900_000), replies_since: 0 });
    let ids = start(&missions, "call_ab", json!([
        {"title": "A", "instructions": "Build the API."},
        {"title": "B", "instructions": "Build the page.", "after": ["A"]},
    ]));
    missions.stop_agent(WS, &ids[1], true).unwrap();
    let answer = tools::call(&missions, WS, "again", "missions_message_agent", &args(json!({"agent": ids[1], "message": "Go on."})));
    assert_eq!(answer["ok"], false, "the owner has not written since the stop: {answer}");
    assert_eq!(agent(&missions, &ids[1]).state, AgentState::Cancelled);
    // F04: the owner's next words to the coordinator do not lift it either; their own Reopen does.
    fake.w().owner = Some(crate::engine::OwnerMessage { text: "How is A doing?".into(), at_ms: Some(2_000_000), replies_since: 0 });
    let answer = tools::call(&missions, WS, "again2", "missions_message_agent", &args(json!({"agent": ids[1], "message": "Go on."})));
    assert_eq!(answer["ok"], false, "{answer}");
    missions.reopen_agent(WS, &ids[1], None, None).unwrap();
    let answer = tools::call(&missions, WS, "again3", "missions_message_agent", &args(json!({"agent": ids[1], "message": "Go on."})));
    assert_eq!(answer["ok"], true, "{answer}");
}

#[test]
fn an_approval_after_a_usage_limit_is_shown_as_an_approval() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let ids = start(&missions, "call_a", json!([{"title": "A", "instructions": "Build the API."}]));
    let run = agent(&missions, &ids[0]).run_id.unwrap();
    fake.set(&run, Phase::QuotaPaused, "", 5);
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &ids[0]).waiting_reason.as_deref(), Some("quota"));
    fake.set(&run, Phase::Waiting, "", 8);
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &ids[0]).waiting_reason.as_deref(), Some("approval"));
    assert_eq!(fake.posts_len(), 1, "its row is in the chat");
}

#[test]
fn a_routine_answer_does_not_hold_back_the_updates_of_a_running_turn() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let ids = start(&missions, "call_a", json!([{"title": "A", "instructions": "Build the API."}]));
    fake.w().steer_ok = true;
    fake.set("run_coord_1", Phase::Running, "", 2);
    let proposal = missions.propose_routine(WS, None, "Morning check", "Check the build.",
        &json!({"preset": "daily", "time": "09:00"})).unwrap();
    missions.answer_routine_proposal(WS, &proposal.request_id, false).unwrap();
    fake.set(&agent(&missions, &ids[0]).run_id.unwrap(), Phase::Finished, "The API is built.", 9);
    missions.tick(WS).unwrap();
    let steers = fake.w().steers.clone();
    assert!(steers.iter().any(|(run, text)| run == "run_coord_1" && text.contains("The API is built.")), "{steers:?}");
}

#[test]
fn an_agent_another_one_waits_for_wakes_the_coordinator_when_it_ends() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let ids = start(&missions, "call_ab", json!([
        {"title": "A", "instructions": "Build the API."},
        {"title": "B", "instructions": "Build the page on the API.", "after": ["A"]},
        {"title": "C", "instructions": "Write the docs."},
    ]));
    idle_coordinator(&fake);
    fake.set(&agent(&missions, &ids[0]).run_id.unwrap(), Phase::Finished, "The API is built.", 9);
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &ids[1]).state, AgentState::Queued, "B waits for A's check");
    let wakes = wakes(&fake);
    assert_eq!(wakes.len(), 1, "only the Coordinator's check lets B start, so it hears now, not at the 10-minute reminder");
    assert!(wakes[0].contains("The API is built."), "{}", wakes[0]);
}

#[test]
fn an_agent_nobody_waits_for_still_waits_for_its_siblings() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let ids = start(&missions, "call_ab", json!([
        {"title": "A", "instructions": "Build the API."}, {"title": "C", "instructions": "Write the docs."},
    ]));
    idle_coordinator(&fake);
    fake.set(&agent(&missions, &ids[0]).run_id.unwrap(), Phase::Finished, "The API is built.", 9);
    missions.tick(WS).unwrap();
    assert!(wakes(&fake).is_empty(), "one wake for the whole call");
}

#[test]
fn a_result_is_heard_when_the_last_sibling_ends_without_a_report() {
    for how in ["coordinator stop", "deleted"] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        let ids = start(&missions, "call_ab", json!([
            {"title": "A", "instructions": "Build the API."}, {"title": "C", "instructions": "Write the docs."},
        ]));
        idle_coordinator(&fake);
        fake.set(&agent(&missions, &ids[0]).run_id.unwrap(), Phase::Finished, "The API is built.", 9);
        missions.tick(WS).unwrap();
        assert!(wakes(&fake).is_empty());
        if how == "deleted" {
            missions.on_conversation_deleted(WS, &agent(&missions, &ids[1]).conversation_id).unwrap();
        } else {
            missions.stop_agent(WS, &ids[1], false).unwrap();
        }
        missions.tick(WS).unwrap();
        missions.tick(WS).unwrap();
        let wakes = wakes(&fake);
        assert_eq!(wakes.len(), 1, "{how}: nothing else of that call will end, so A's result is due");
        assert!(wakes[0].contains("The API is built."), "{how}: {}", wakes[0]);
    }
}

#[test]
fn a_chained_agents_copy_never_holds_up_stop_and_messages() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.set_launch_on_poll(true);
    fake.set("run_coord_1", Phase::Running, "", 2);
    let ids = start(&missions, "call_ab", json!([
        {"title": "A", "instructions": "Build the API.", "isolation": "folder"},
        {"title": "B", "instructions": "Build the page on the API.", "isolation": "worktree", "after": ["A"]},
    ]));
    missions.tick(WS).unwrap();
    fake.finish(&agent(&missions, &ids[0]).run_id.unwrap());
    missions.tick(WS).unwrap();
    assert_eq!(agent(&missions, &ids[1]).worktree_path, None, "no copy before A is checked: it would miss A's work");
    let checked = tools::call(&missions, WS, "check", "missions_verify_agent", &args(json!({"agent": ids[0], "outcome": "passed",
        "note": "Read it.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(checked["ok"], true, "{checked}");
    missions.tick(WS).unwrap();
    let b = agent(&missions, &ids[1]);
    assert_eq!(b.state, AgentState::Working);
    assert!(b.worktree_path.is_some());
    assert_eq!(fake.w().worktrees_under_lock, 0, "a copy of a large repository takes minutes");
}

fn group_of(missions: &Missions, id: &str) -> (Value, Value) {
    let project = missions.store.project(WS).unwrap().unwrap();
    let status = crate::views::owner_status_json(&project, &agent(missions, id));
    (status["group"].clone(), status["ownerNeed"].clone())
}

/// A finished agent, and the check the Coordinator's summary keeps of it,
/// against what the app reads from the check's proof today.
fn checked_as(missions: &Missions, id: &str, said: &'static str, reads: &'static str) {
    let key = id.to_owned();
    missions.store.update_project(WS, move |p| {
        p.settings.agent_checks.insert(key.clone(), json!({"outcome": said, "round": 1}));
        Ok(())
    }).unwrap();
    // As the store fills it when the project is read.
    let mut project = missions.store.project(WS).unwrap().unwrap();
    project.settings.check_verification.insert(id.to_owned(), reads.into());
    let status = crate::views::owner_status_json(&project, &agent(missions, id));
    assert_eq!(status["check"], reads);
    if said == "passed" {
        assert_eq!((status["group"].clone(), status["ownerNeed"].clone()), (json!("can_close"), Value::Null),
            "the Coordinator accepted it: an older proof the app finds thin is not the owner's to settle");
    } else {
        assert_eq!(status["ownerNeed"], "accept_or_send_back");
    }
}

#[test]
fn work_the_coordinator_passed_never_waits_on_the_owner_for_a_thin_proof() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 2);
    let ids = start(&missions, "call_a", json!([{"title": "A", "instructions": "Write the report."}]));
    fake.finish(&agent(&missions, &ids[0]).run_id.unwrap());
    missions.tick(WS).unwrap();
    checked_as(&missions, &ids[0], "passed", "unable");
    checked_as(&missions, &ids[0], "unable", "unable");
}

#[test]
fn closing_an_unchecked_agent_from_the_sidebar_takes_it_off_waiting_on_you() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Running, "", 2);
    let ids = start(&missions, "call_a", json!([{"title": "A", "instructions": "Write the report."}]));
    fake.finish(&agent(&missions, &ids[0]).run_id.unwrap());
    missions.tick(WS).unwrap();
    let id = ids[0].clone();
    missions.store.update_project(WS, move |p| {
        p.settings.agent_checks.insert(id.clone(), json!({"outcome": "unable", "round": 1}));
        Ok(())
    }).unwrap();
    assert_eq!(group_of(&missions, &ids[0]).1, "accept_or_send_back");
    missions.task_action(WS, &ids[0], None, "owner_closed", None).unwrap();
    assert_eq!(group_of(&missions, &ids[0]), (json!("closed"), Value::Null));
    missions.task_action(WS, &ids[0], None, "owner_reopened", None).unwrap();
    assert_eq!(agent(&missions, &ids[0]).state, AgentState::Idle, "reopening it brings it back as it was");
}

#[test]
fn an_agent_left_unchecked_comes_up_again_when_the_owner_writes() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().steer_ok = true;
    let ids = start(&missions, "call_a", json!([{"title": "A", "instructions": "Build the API."}]));
    fake.finish(&agent(&missions, &ids[0]).run_id.unwrap());
    idle_coordinator(&fake);
    missions.tick(WS).unwrap();
    let mut turn = 0;
    let mut owner_writes = |hours: i64| {
        fake.advance_for_tests(hours * 60 * 60_000);
        let started = fake.w().started.clone();
        for (run, start) in started {
            if start.role == crate::engine::Role::Coordinator {
                fake.set(&run, Phase::Finished, "ok", 9);
            }
        }
        turn += 1;
        let run = format!("run_owner_{turn}");
        fake.set(&run, Phase::Running, "", 1);
        missions.on_coordinator_turn(crate::engine::CoordinatorTurn {
            workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
            run_id: run.clone(), model_id: Some("anthropic/claude".into()), words: "How is it going?".into(), by_missions: false,
        }).unwrap();
        let (posts, started) = (fake.posts_len(), fake.started_len());
        missions.tick(WS).unwrap();
        let heard = fake.w().steers.iter().filter(|(r, text)| *r == run && text.contains("not checked when the owner wrote")).count();
        assert_eq!((fake.posts_len(), fake.started_len()), (posts, started), "no row and no turn of its own");
        fake.set(&run, Phase::Finished, "ok", 2);
        missions.tick(WS).unwrap();
        heard
    };
    assert_eq!(owner_writes(30), 1, "said in the owner's own turn");
    assert_eq!(owner_writes(1), 0, "not at every message");
    assert_eq!(owner_writes(24), 1, "again the next day, while nobody checked it");
    let checked = tools::call(&missions, WS, "check", "missions_verify_agent", &args(json!({"agent": ids[0], "outcome": "passed",
        "note": "Read it.", "covers": "its task", "check": {"kind": "read"}})));
    assert_eq!(checked["ok"], true, "{checked}");
    assert_eq!(owner_writes(48), 0, "checked: nothing left to say");
}

#[test]
fn the_unchecked_note_never_starts_a_turn_when_the_owners_turn_cannot_take_it() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let ids = start(&missions, "call_a", json!([{"title": "A", "instructions": "Build the API."}]));
    fake.finish(&agent(&missions, &ids[0]).run_id.unwrap());
    idle_coordinator(&fake);
    for _ in 0..4 {
        missions.tick(WS).unwrap();
        fake.advance_for_tests(15 * 60_000);
        let started = fake.w().started.clone();
        for (run, start) in started {
            if start.role == crate::engine::Role::Coordinator {
                fake.set(&run, Phase::Finished, "ok", 9);
            }
        }
    }
    fake.set("run_owner", Phase::Running, "", 1);
    missions.on_coordinator_turn(crate::engine::CoordinatorTurn {
        workspace_id: WS.into(), tenant_id: "t".into(), owner_id: "o".into(), coordinator_conversation_id: "cwc_coord".into(),
        run_id: "run_owner".into(), model_id: Some("anthropic/claude".into()), words: "Hello".into(), by_missions: false,
    }).unwrap();
    let noted = missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap();
    assert!(noted.iter().any(|i| i.body.contains("not checked when the owner wrote")), "{noted:?}");
    let started = fake.started_len();
    missions.tick(WS).unwrap();
    fake.set("run_owner", Phase::Finished, "ok", 2);
    for _ in 0..6 {
        fake.advance_for_tests(30 * 60_000);
        missions.tick(WS).unwrap();
    }
    assert_eq!(fake.started_len(), started, "the note waits for the next wake");
    let waiting = missions.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap();
    assert!(waiting.iter().any(crate::unverified::is_recall), "it is kept, not lost: {waiting:?}");
}
