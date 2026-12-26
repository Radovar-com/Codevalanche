//! n10 E2 acceptance (MANDAT-FINAL "E2 — Întrebare structurată către owner
//! și așteptare fără ture arse"): the official `n10_e2_*` tests.
//! `n10_e2_06` follows the integrator's decision Q1 (15 Nov 2026, native
//! rule): an answer on the card creates no approval and changes nothing
//! about how an agent pushes (that stays its CLI's own permission mode).

use super::*;
use crate::model::{EventKind, Priority};
use crate::questions::{Answer, QuestionState};
use crate::turns::{TurnEnd as LedgerEnd, TurnOrigin};

fn options(n: usize) -> Value {
    Value::Array((0..n).map(|i| json!({"label": format!("Option {i}"), "consequence": format!("What option {i} does.")})).collect())
}

fn ask(missions: &Missions, call: &str, question: &str, n: usize, recommended: usize) -> Value {
    tools::call(missions, WS, call, "missions_ask_owner", &args(json!({"question": question, "options": options(n), "recommended": recommended})))
}

fn cards(missions: &Missions) -> Vec<Value> {
    missions.owner_questions_json(WS).as_array().cloned().unwrap_or_default()
}

fn coordinator_wakes(fake: &Fake) -> Vec<RunStart> {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.clone()).collect()
}

/// A free coordinator and one agent idle in the ledger.
fn with_agent(dir: &tempfile::TempDir) -> (Missions, Fake, Agent) {
    let (missions, fake) = setup(dir);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    let agent = missions
        .store
        .insert_agents(vec![NewAgent {
            agent_id: "e2-agent".into(),
            workspace_id: WS.into(),
            conversation_id: "e2-conversation".into(),
            title: "E2 agent".into(),
            instructions: "A generic task".into(),
            state: AgentState::Idle,
            worktree_path: None,
        }])
        .unwrap()
        .remove(0);
    (missions, fake, agent)
}

fn turn(missions: &Missions, agent: &Agent, run: &str) {
    missions.on_agent_turn_started(WS, &agent.conversation_id, run, TurnOrigin::Coordinator, None).unwrap();
    missions.on_agent_turn_finished(WS, &agent.conversation_id, run, LedgerEnd::Finished, "done", None, None, None, json!({})).unwrap();
}

/// X8.
#[test]
fn n10_e2_01_ask_owner_creates_one_card() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let asked = ask(&missions, "c1", "Which database should the shop use?", 3, 1);
    assert_eq!(asked["ok"], true, "{asked}");
    assert_eq!(asked["alreadyAsked"], false);
    let listed = cards(&missions);
    assert_eq!(listed.len(), 1);
    let card = &listed[0];
    assert_eq!(card["requestId"], asked["requestId"]);
    assert_eq!(card["requestId"].as_str().unwrap().len(), 64);
    assert_eq!(card["question"], "Which database should the shop use?");
    assert_eq!(card["options"], options(3));
    assert_eq!(card["recommended"], 1, "the recommended option is marked");
    assert_eq!(card["state"], "open");
    assert!(card.get("chosen").is_none());
}

#[test]
fn n10_e2_02_same_call_twice_one_card() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let first = ask(&missions, "c1", "Ship today?", 2, 0);
    let again = ask(&missions, "c2", "Ship today?", 2, 0);
    assert_eq!(again["ok"], true, "{again}");
    assert_eq!(again["requestId"], first["requestId"]);
    assert_eq!(again["alreadyAsked"], true);
    assert_eq!(cards(&missions).len(), 1);
    // The id is the project, the coordinator turn and the question (E2.2).
    let project = missions.store.project(WS).unwrap().unwrap();
    let expected = crate::questions::request_id(WS, project.coordinator_run_id.as_deref().unwrap(), "Ship today?");
    assert_eq!(first["requestId"], expected.as_str());
}

#[test]
fn n10_e2_03_answer_is_final() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let id = ask(&missions, "c1", "Pick one", 2, 0)["requestId"].as_str().unwrap().to_owned();
    let answered = missions.answer_owner_question(WS, &id, Answer::Option(1), None).unwrap();
    assert_eq!((answered.state, answered.chosen), (QuestionState::Answered, Some(1)));
    for second in [Answer::Option(0), Answer::Dismissed] {
        let refused = missions.answer_owner_question(WS, &id, second, None).unwrap_err();
        assert_eq!((refused.status, refused.code), (409, "missions_question_already_answered"));
        let applied = refused.current.expect("the refusal says what was applied");
        assert_eq!((&applied["state"], &applied["chosen"]), (&serde_json::json!("answered"), &serde_json::json!(1)));
    }
    assert_eq!(missions.store.owner_question(&id).unwrap().unwrap().chosen, Some(1), "the first answer stands");
    assert_eq!(cards(&missions)[0]["chosen"], 1);
}

#[test]
fn n10_e2_04_answer_wakes_coordinator() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = ask(&missions, "c1", "Which layout?", 3, 2)["requestId"].as_str().unwrap().to_owned();
    fake.set("run_coord_1", Phase::Finished, "", 1);
    missions.tick(WS).unwrap();
    assert!(coordinator_wakes(&fake).is_empty(), "an open card wakes nothing");
    missions.answer_owner_question(WS, &id, Answer::Option(2), Some("go with the simple one")).unwrap();
    let pending = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].event, Some(EventKind::OwnerAnswered));
    assert_eq!(pending[0].priority(), Priority::Decide);
    missions.tick(WS).unwrap();
    let wakes = coordinator_wakes(&fake);
    assert_eq!(wakes.len(), 1, "a decide: the coordinator wakes at once");
    assert!(wakes[0].prompt.contains(&id), "{}", wakes[0].prompt);
    assert!(wakes[0].prompt.contains("chose option 3 \"Option 2\""), "{}", wakes[0].prompt);
    assert!(wakes[0].prompt.contains("go with the simple one"));
}

#[test]
fn n10_e2_05_option_count_validated() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    for n in [0, 1, 5] {
        let refused = ask(&missions, &format!("c{n}"), "Too few or too many", n, 0);
        assert_eq!(refused["ok"], false, "{n} options: {refused}");
    }
    let long_label = tools::call(&missions, WS, "c", "missions_ask_owner", &args(json!({"question": "q", "options": [
        {"label": "x".repeat(41), "consequence": "c"}, {"label": "b", "consequence": "c"}], "recommended": 0})));
    assert_eq!(long_label["ok"], false);
    let long_consequence = tools::call(&missions, WS, "c", "missions_ask_owner", &args(json!({"question": "q", "options": [
        {"label": "a", "consequence": "x".repeat(201)}, {"label": "b", "consequence": "c"}], "recommended": 0})));
    assert_eq!(long_consequence["ok"], false);
    let bad_recommended = ask(&missions, "c9", "q", 2, 2);
    assert_eq!(bad_recommended["ok"], false);
    assert!(cards(&missions).is_empty(), "nothing refused made a card");
}

/// Integrator decision Q1 (15 Nov 2026): the answer creates no approval row
/// and changes nothing about the agent's push (its CLI's own mode decides).
#[test]
fn n10_e2_06_answer_is_not_an_approval() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let approvals = |m: &Missions| m.store.read(|c| c.query_row("SELECT COUNT(*) FROM missions_approvals", [], |r| r.get::<_, i64>(0))).unwrap();
    let state = |m: &Missions| {
        let (steers, started) = { let w = fake.w(); (w.steers.len(), w.started.len()) };
        (approvals(m), m.store.project(WS).unwrap().unwrap().settings, steers, started)
    };
    let before = state(&missions);
    let id = ask(&missions, "c1", "Push the branch?", 2, 0)["requestId"].as_str().unwrap().to_owned();
    missions.answer_owner_question(WS, &id, Answer::Option(0), Some("yes")).unwrap();
    let after = state(&missions);
    assert_eq!(after.0, before.0, "no approval row");
    assert_eq!(after.1, before.1, "no setting, autonomy or permission changed");
    assert_eq!((after.2, after.3), (before.2, before.3), "nothing was sent to the agent");
    let section = &missions.store.pending_inbox(WS, model::COORDINATOR).unwrap()[0].body;
    assert!(section.contains("it is not an approval for anything else"), "{section}");
}

#[test]
fn n10_e2_07_wait_returns_at_once_if_turn_ended() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _, agent) = with_agent(&dir);
    for run in ["run_t1", "run_t2", "run_t3"] {
        turn(&missions, &agent, run);
    }
    let started = std::time::Instant::now();
    let waited = tools::call(&missions, WS, "w", "missions_wait_agent", &args(json!({"agent": agent.agent_id, "afterTurn": 2, "timeoutSeconds": 60})));
    assert!(started.elapsed() < std::time::Duration::from_secs(1), "at once");
    assert_eq!(waited["ok"], true, "{waited}");
    assert_eq!(waited["timeout"], false);
    assert_eq!(waited["turn"]["turn"], 3);
    assert_eq!(waited["turn"]["runId"], "run_t3");
    assert!(waited["turn"]["endedAt"].as_str().is_some());
}

#[test]
fn n10_e2_08_wait_times_out_with_state() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _, agent) = with_agent(&dir);
    turn(&missions, &agent, "run_t1");
    missions.on_agent_turn_started(WS, &agent.conversation_id, "run_t2", TurnOrigin::Coordinator, None).unwrap();
    let started = std::time::Instant::now();
    let waited = tools::call(&missions, WS, "w", "missions_wait_agent", &args(json!({"agent": agent.agent_id, "afterTurn": 1, "timeoutSeconds": 2})));
    let took = started.elapsed();
    assert!(took >= std::time::Duration::from_secs(2) && took < std::time::Duration::from_secs(4), "{took:?}");
    assert_eq!(waited["ok"], true, "{waited}");
    assert_eq!(waited["timeout"], true);
    for key in ["execution", "verification", "delivery", "phase"] {
        assert!(waited[key].is_string(), "{key}: {waited}");
    }
    assert_eq!(waited["turn"], 2, "the turn in flight");
}

#[test]
fn n10_e2_09_wait_does_not_hold_engine_lock() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _, agent) = with_agent(&dir);
    turn(&missions, &agent, "run_t1");
    let other = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    std::thread::scope(|scope| {
        let waiting = scope.spawn(|| tools::call(&missions, WS, "w", "missions_wait_agent", &args(json!({"agent": agent.agent_id, "afterTurn": 1, "timeoutSeconds": 30}))));
        std::thread::sleep(std::time::Duration::from_millis(300));
        let t = std::time::Instant::now();
        let listed = tools::call(&missions, WS, "l", "missions_list_agents", &args(json!({})));
        assert_eq!(listed["ok"], true);
        let stopped = tools::call(&missions, WS, "s", "missions_stop_agent", &args(json!({"agent": other})));
        assert_eq!(stopped["ok"], true, "{stopped}");
        missions.tick(WS).unwrap();
        assert!(t.elapsed() < std::time::Duration::from_secs(1), "list, Stop and the poll answer while it waits: {:?}", t.elapsed());
        // The awaited turn ends meanwhile: the wait returns with it.
        turn(&missions, &agent, "run_t2");
        let waited = waiting.join().unwrap();
        assert_eq!(waited["timeout"], false, "{waited}");
        assert_eq!(waited["turn"]["turn"], 2);
    });
}

#[test]
fn n10_e2_10_wait_over_120_refused() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _, agent) = with_agent(&dir);
    for bad in [json!(121), json!(0), json!(-1), json!("10")] {
        let started = std::time::Instant::now();
        let refused = tools::call(&missions, WS, "w", "missions_wait_agent", &args(json!({"agent": agent.agent_id, "timeoutSeconds": bad})));
        assert_eq!(refused["ok"], false, "{bad}: {refused}");
        assert!(started.elapsed() < std::time::Duration::from_secs(1), "refused at once");
    }
}

#[test]
fn n10_e2_11_turn_end_event_has_turn_and_time() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    start(&missions, "call_1", 1);
    let agent = missions.store.agents(WS).unwrap().remove(0);
    let run = agent.run_id.clone().unwrap();
    fake.set(&run, Phase::Finished, "All done.", 5);
    missions.tick(WS).unwrap();
    let delivered: Vec<_> = coordinator_wakes(&fake).iter().map(|w| w.prompt.clone()).collect();
    let pending: Vec<_> = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap().into_iter().map(|i| i.body).collect();
    let all = [delivered, pending].concat().join("\n");
    let turn = missions.store.agent_turns(WS, &agent.agent_id).unwrap().into_iter().find(|t| t.run_id == run);
    let expected = match turn.map(|t| t.turn_no) {
        Some(n) => format!("(turn {n}, runId {run}, ended "),
        None => format!("(runId {run}, ended "),
    };
    assert!(all.contains(&expected), "expected {expected} in {all}");
    let at = &all[all.find(&expected).unwrap() + expected.len()..];
    // 1.1.82 (board): the line also says how long the turn worked, after the time.
    assert!(at.ends_with(')') || at.contains("Z)") || at.contains("Z, worked "), "an RFC 3339 time: {at}");
    assert!(at.starts_with("19") || at.starts_with("20"), "an RFC 3339 time: {at}");
}

#[test]
fn n10_e2_12_dismissed_card_is_final() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.set("run_coord_1", Phase::Finished, "", 1);
    let id = ask(&missions, "c1", "Still needed?", 2, 0)["requestId"].as_str().unwrap().to_owned();
    let dismissed = missions.answer_owner_question(WS, &id, Answer::Dismissed, None).unwrap();
    assert_eq!((dismissed.state, dismissed.chosen), (QuestionState::Dismissed, None));
    let pending = missions.store.pending_inbox(WS, model::COORDINATOR).unwrap();
    assert_eq!(pending[0].priority(), Priority::Decide);
    assert!(pending[0].body.contains("dismissed") && pending[0].body.contains(&id), "{}", pending[0].body);
    let refused = missions.answer_owner_question(WS, &id, Answer::Option(0), None).unwrap_err();
    assert_eq!(refused.code, "missions_question_already_answered");
    assert_eq!(cards(&missions)[0]["state"], "dismissed");
}

#[test]
fn n10_e2_13_card_survives_restart() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let id = ask(&missions, "c1", "Keep it?", 4, 3)["requestId"].as_str().unwrap().to_owned();
    drop(missions);
    let missions = Missions::new(open(&dir), Arc::new(fake.clone()));
    let listed = cards(&missions);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["requestId"], id.as_str());
    assert_eq!(listed[0]["state"], "open");
    assert_eq!(listed[0]["options"], options(4));
    // Still answerable, once, after the restart; nothing expired.
    fake.advance(30 * 24 * 60 * 60_000);
    missions.answer_owner_question(WS, &id, Answer::Option(3), None).unwrap();
    // Archiving ends an open one (E2.3 "the project deleted"), never an answered one.
    let other = ask(&missions, "c2", "Another?", 2, 0)["requestId"].as_str().unwrap().to_owned();
    missions.archive(WS).unwrap();
    assert_eq!(missions.store.owner_question(&other).unwrap().unwrap().state, QuestionState::Deleted);
    assert_eq!(missions.store.owner_question(&id).unwrap().unwrap().state, QuestionState::Answered);
}

/// n10 E2 add-on: `/projects/approvals`, which every tab reads, carries the
/// owner's open questions and the D1 / I3 lists (empty until their sources
/// are integrated), so no tab misses a card that waits for the owner.
#[test]
fn n10_e2_14_approvals_carry_open_questions_and_the_d1_i3_lists() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let empty = missions.approvals_extras(WS);
    assert_eq!(empty, json!({"ownerQuestions": [], "checkRequests": [], "routineProposals": [], "startPlan": null}));
    let open = ask(&missions, "c1", "Which way?", 2, 0)["requestId"].as_str().unwrap().to_owned();
    let answered = ask(&missions, "c2", "Ship today?", 2, 1)["requestId"].as_str().unwrap().to_owned();
    missions.answer_owner_question(WS, &answered, Answer::Option(0), None).unwrap();
    let extras = missions.approvals_extras(WS);
    let questions = extras["ownerQuestions"].as_array().unwrap();
    assert_eq!(questions.len(), 1, "only the questions still waiting for the owner: {extras}");
    assert_eq!(questions[0]["requestId"], open.as_str());
    assert_eq!(questions[0]["state"], "open");
    assert_eq!(questions[0]["options"].as_array().unwrap().len(), 2, "the same shape as the overview");
    assert_eq!(extras["checkRequests"], json!([]));
    assert_eq!(extras["routineProposals"], json!([]));
    assert_eq!(missions.approvals_extras("ws_other")["ownerQuestions"], json!([]), "another project sees none");
}

/// n10 E2 add-on (U-2): a project's tab that is not open reads
/// `/projects/approvals` again on the "approvals" signal, so a question that
/// opens, is answered or is removed with its project sends it.
#[test]
fn n10_e2_15_a_question_opening_or_closing_sends_the_approvals_signal() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let base = fake.w().owner_cards_changes;
    let id = ask(&missions, "c1", "Which way?", 2, 0)["requestId"].as_str().unwrap().to_owned();
    let asked = fake.w().owner_cards_changes;
    assert!(asked > base, "a new question sends the signal");
    ask(&missions, "c1", "Which way?", 2, 0);
    assert_eq!(fake.w().owner_cards_changes, asked, "the same question asked again changes nothing");
    missions.answer_owner_question(WS, &id, Answer::Option(1), None).unwrap();
    let answered = fake.w().owner_cards_changes;
    assert!(answered > asked, "an answer sends the signal");
    ask(&missions, "c2", "Ship today?", 2, 0);
    let before_archive = fake.w().owner_cards_changes;
    missions.archive(WS).unwrap();
    assert!(fake.w().owner_cards_changes > before_archive, "removing the project's open questions sends the signal");
}

/// Plan .28 §5: an open question followed by 50 answered ones stays on the
/// Overview and among the cards that wait for the owner.
#[test]
fn an_open_question_stays_visible_after_fifty_answered_ones() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let two = || vec![
        crate::questions::QuestionOption { label: "Yes".into(), consequence: "Go on.".into() },
        crate::questions::QuestionOption { label: "No".into(), consequence: "Stop.".into() },
    ];
    let (open, _) = missions.ask_owner(WS, Some("run-open"), "Keep the old logo?", &two(), 0).unwrap();
    for i in 0..50 {
        let (q, _) = missions.ask_owner(WS, Some(&format!("run-{i}")), &format!("Question {i}?"), &two(), 0).unwrap();
        missions.answer_owner_question(WS, &q.request_id, Answer::Option(0), None).unwrap();
    }
    let listed = |v: Value| v.as_array().unwrap().iter().any(|q| q["requestId"] == open.request_id.as_str());
    assert!(listed(missions.owner_questions_json(WS)), "on the Overview");
    assert!(listed(missions.approvals_extras(WS)["ownerQuestions"].clone()), "among the cards waiting for the owner");
}

/// Plan .28 §5: the owner's answer and the coordinator's event are one
/// write. A fault between them keeps the question open for another answer,
/// never answered with no word to the coordinator.
#[test]
fn an_answer_and_its_event_for_the_coordinator_are_written_together() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let two = vec![
        crate::questions::QuestionOption { label: "Yes".into(), consequence: "Go on.".into() },
        crate::questions::QuestionOption { label: "No".into(), consequence: "Stop.".into() },
    ];
    let (q, _) = missions.ask_owner(WS, Some("run-a"), "Ship it?", &two, 0).unwrap();
    let events = |m: &Missions| m.store.pending_inbox(WS, crate::model::COORDINATOR).unwrap().into_iter().filter(|i| i.kind.starts_with("question:")).count();
    *crate::questions::FAIL_AFTER_ANSWER_EVENT.lock().unwrap() = Some(q.request_id.clone());
    assert!(missions.answer_owner_question(WS, &q.request_id, Answer::Option(0), None).is_err());
    *crate::questions::FAIL_AFTER_ANSWER_EVENT.lock().unwrap() = None;
    assert_eq!(missions.store.owner_question(&q.request_id).unwrap().unwrap().state, QuestionState::Open, "still open");
    assert_eq!(events(&missions), 0);
    missions.answer_owner_question(WS, &q.request_id, Answer::Option(0), None).unwrap();
    assert_eq!(events(&missions), 1, "one decision for the coordinator");
}
