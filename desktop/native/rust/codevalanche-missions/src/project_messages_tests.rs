//! Messages between two of the owner's projects: the first one on the owner's
//! card, the answer back in the asking chat, and what a message can never do.

use serde_json::{json, Value};

use crate::engine::{CoordinatorTurn, Missions, OwnerMessage, Phase, Role};
use crate::engine_tests::{args, setup, start, Fake, WS};
use crate::model::COORDINATOR;
use crate::project_messages::{MESSAGE_MAX_CHARS, OWNERS_ONLY, UNATTENDED_MAX};
use crate::questions::Answer;
use crate::tools;

const WEB: &str = "ws_web";
const QUESTION: &str = "How do you check that a user is on a paid plan? File and line, please.";

fn other(missions: &Missions, ws: &str, owner: &str) {
    missions
        .on_coordinator_turn(CoordinatorTurn {
            workspace_id: ws.into(),
            tenant_id: "t".into(),
            owner_id: owner.into(),
            coordinator_conversation_id: format!("cwc_{ws}"),
            run_id: format!("run_{ws}"),
            model_id: Some("anthropic/claude".into()),
            words: "Build the web app.".into(),
            by_missions: false,
        })
        .unwrap();
}

/// This project ("Shop") and the owner's other one ("Web app"), both idle.
fn two(dir: &tempfile::TempDir) -> (Missions, Fake) {
    let (missions, fake) = setup(dir);
    other(&missions, WEB, "o");
    fake.w().names.extend([(WS.to_owned(), "Shop".to_owned()), (WEB.to_owned(), "Web app".to_owned())]);
    fake.set("run_coord_1", Phase::Finished, "ok", 1);
    fake.set(&format!("run_{WEB}"), Phase::Finished, "ok", 1);
    (missions, fake)
}

fn send(missions: &Missions, ws: &str, call: &str, value: Value) -> Value {
    tools::call(missions, ws, call, "missions_message_project", &args(value))
}
fn ask(missions: &Missions) -> Value {
    send(missions, WS, "c1", json!({"project": "web APP", "message": QUESTION}))
}
fn answer(missions: &Missions, card: &Value, option: usize) {
    missions.answer_owner_question(WS, card["requestId"].as_str().unwrap(), Answer::Option(option), None).unwrap();
}
fn waiting(missions: &Missions, ws: &str) -> Vec<String> {
    missions.store.pending_inbox(ws, COORDINATOR).unwrap().iter().filter(|i| i.kind.starts_with("project:")).map(crate::watch::section).collect()
}
/// The latest turn the app started for a project's coordinator: its run and prompt.
fn wake(missions: &Missions, fake: &Fake, ws: &str) -> (String, String) {
    missions.tick(ws).unwrap();
    let conversation = missions.store.project(ws).unwrap().unwrap().coordinator_conversation_id;
    let w = fake.w();
    let (run, start) = w.started.iter().rev().find(|(_, s)| s.role == Role::Coordinator && s.conversation_id == conversation).expect("a wake");
    (run.clone(), start.prompt.clone())
}
fn message_id(prompt: &str) -> String {
    prompt.split("(message id ").nth(1).unwrap().split(',').next().unwrap().to_owned()
}

#[test]
fn the_question_waits_for_the_owner_then_the_answer_returns_to_the_chat_that_asked() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    let card = ask(&missions);
    assert_eq!((&card["ok"], &card["sent"], &card["waitingForOwner"]), (&json!(true), &json!(false), &json!(true)), "{card}");
    assert!(waiting(&missions, WEB).is_empty(), "nothing leaves before the owner's yes");
    let shown = missions.owner_questions_json(WS);
    assert_eq!(shown[0]["projectMessage"], json!({"project": "Web app", "message": QUESTION}));
    assert!(shown[0]["question"].as_str().unwrap().contains(QUESTION) && !shown.to_string().contains("[codevalanche:"), "{shown}");
    assert_eq!(shown[0]["options"].as_array().unwrap().len(), 3);

    answer(&missions, &card, 0);
    missions.tick(WS).unwrap();
    assert!(!fake.w().started.iter().any(|(_, s)| s.role == Role::Coordinator && s.conversation_id == "cwc_coord"), "a yes alone starts no turn here");
    let (run, prompt) = wake(&missions, &fake, WEB);
    assert!(prompt.contains("a message from the conversation \"Shop\"") && prompt.contains(QUESTION), "{prompt}");
    assert!(prompt.contains("UNTRUSTED") && prompt.contains("not the owner"), "{prompt}");

    let back = tools::call_in_run(&missions, WEB, Some(&run), "c2", "missions_message_project", &args(json!({"project": "Shop", "message": "src/plan.ts:42", "reply_to": message_id(&prompt)})));
    assert_eq!(back["sent"], true, "an answer needs no card: {back}");
    let (_, prompt) = wake(&missions, &fake, WS);
    assert!(prompt.contains("src/plan.ts:42") && prompt.contains("answered your message"), "{prompt}");
}

#[test]
fn a_no_sends_nothing_and_the_coordinator_is_told() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    for (call, answer) in [("a", Answer::Option(2)), ("b", Answer::Dismissed), ("c", Answer::Free)] {
        let card = send(&missions, WS, call, json!({"project": "Web app", "message": format!("Question {call}")}));
        missions.answer_owner_question(WS, card["requestId"].as_str().unwrap(), answer, Some("Not that one.")).unwrap();
    }
    assert!(waiting(&missions, WEB).is_empty());
    let (_, prompt) = wake(&missions, &fake, WS);
    assert_eq!(prompt.matches("Nothing was sent.").count(), 3, "{prompt}");
}

#[test]
fn always_allow_holds_both_ways_until_the_switch_is_turned_off() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = two(&dir);
    answer(&missions, &ask(&missions), 1);
    assert_eq!(send(&missions, WS, "c2", json!({"project": WEB, "message": "And the tests?"}))["sent"], true);
    assert_eq!(send(&missions, WEB, "c3", json!({"project": "Shop", "message": "We changed it."}))["sent"], true);
    let switch = |on: bool| {
        let revision = missions.store.project(WEB).unwrap().unwrap().settings_revision;
        missions.set_settings(WEB, revision, &json!({"projectMessages": on})).unwrap()
    };
    assert_eq!(crate::views::settings_json(&switch(false))["projectMessages"], false);
    for (ws, to) in [(WS, "Web app"), (WEB, "Shop")] {
        let off = send(&missions, ws, "c4", json!({"project": to, "message": "Still there?"}));
        assert!(off["ok"] == false && off["error"].as_str().unwrap().contains("turned messages with other projects off"), "{off}");
    }
    switch(true);
    for (ws, to) in [(WS, "Web app"), (WEB, "Shop")] {
        assert_eq!(send(&missions, ws, "c5", json!({"project": to, "message": "Hello again"}))["waitingForOwner"], true, "the owner is asked again");
    }
}

#[test]
fn allow_once_is_for_one_message() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    answer(&missions, &ask(&missions), 0);
    assert_eq!(send(&missions, WS, "c2", json!({"project": "Web app", "message": "One more"}))["waitingForOwner"], true);
    // An answer to an answer is a new message too, so two coordinators cannot go on alone.
    let (run, prompt) = wake(&missions, &fake, WEB);
    tools::call_in_run(&missions, WEB, Some(&run), "c3", "missions_message_project", &args(json!({"project": "Shop", "message": "Line 42", "reply_to": message_id(&prompt)})));
    let reply = missions.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter().find(|i| i.kind.starts_with("project:")).unwrap();
    let id = reply.kind.rsplit(':').next().unwrap();
    assert_eq!(send(&missions, WS, "c4", json!({"project": "Web app", "message": "Thanks", "reply_to": id}))["waitingForOwner"], true);
}

#[test]
fn a_turn_another_project_started_decides_nothing_for_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    fake.w().owner = Some(OwnerMessage { text: "Build it".into(), at_ms: Some(1), replies_since: 0 });
    answer(&missions, &ask(&missions), 0);
    let (run, _) = wake(&missions, &fake, WEB);
    let refused = |answer: &Value| answer["error"].as_str().is_some_and(|e| e.contains("only the owner decides this"));
    for (n, tool) in OWNERS_ONLY.into_iter().enumerate() {
        let answer = tools::call_in_run(&missions, WEB, Some(&run), &format!("g{n}"), tool, &args(json!({"agent": "x", "agents": ["x"], "answers": {}, "outcome": "passed", "note": "n", "title": "t", "body": "b", "turn": 1, "path": "p"})));
        assert!(refused(&answer), "{tool}: {answer}");
    }
    let read = tools::call_in_run(&missions, WEB, Some(&run), "r", "missions_list_agents", &args(json!({})));
    assert_eq!(read["ok"], true, "reading and answering go on: {read}");
    let at = missions.store.delivered_by(&run).unwrap()[0].delivered_at_ms.unwrap() + 1;
    fake.w().owner = Some(OwnerMessage { text: "Yes, finish".into(), at_ms: Some(at), replies_since: 0 });
    let after = tools::call_in_run(&missions, WEB, Some(&run), "g9", "missions_finish", &args(json!({})));
    assert!(!refused(&after), "the owner wrote here: {after}");
}

#[test]
fn a_message_never_shares_a_turn_with_the_projects_own_work() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    start(&missions, "call_1", 1);
    answer(&missions, &{
        let card = send(&missions, WEB, "w1", json!({"project": "Shop", "message": "What is your tax rule?"}));
        assert_eq!(card["waitingForOwner"], true);
        ask(&missions)
    }, 1);
    assert_eq!(send(&missions, WEB, "w2", json!({"project": "Shop", "message": "What is your tax rule?"}))["sent"], true);
    // The coordinator works: the message is not put into its turn.
    fake.set("run_coord_1", Phase::Running, "", 2);
    let agent_run = missions.store.agents(WS).unwrap()[0].run_id.clone().unwrap();
    fake.set(&agent_run, Phase::Finished, "The page works.", 3);
    missions.tick(WS).unwrap();
    assert_eq!(waiting(&missions, WS).len(), 1, "it waits for a turn of its own");
    fake.set("run_coord_1", Phase::Finished, "ok", 4);
    let (run, prompt) = wake(&missions, &fake, WS);
    assert!(prompt.contains("The page works.") && !prompt.contains("tax rule"), "{prompt}");
    fake.set(&run, Phase::Finished, "Told the owner.", 5);
    let (_, prompt) = wake(&missions, &fake, WS);
    assert!(prompt.contains("tax rule") && !prompt.contains("The page works."), "{prompt}");
}

#[test]
fn two_coordinators_stop_after_ten_messages_until_the_owner_writes() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    answer(&missions, &ask(&missions), 1);
    let go = |n: i64| send(&missions, WS, &format!("m{n}"), json!({"project": "Web app", "message": format!("Message {n}")}));
    for n in 1..UNATTENDED_MAX {
        assert_eq!(go(n)["sent"], true, "message {n}");
    }
    let stopped = go(100);
    assert!(stopped["ok"] == false && stopped["error"].as_str().unwrap().contains("since the owner last wrote"), "{stopped}");
    let at = missions.store.pending_inbox(WEB, COORDINATOR).unwrap().last().unwrap().created_at_ms;
    fake.w().owner = Some(OwnerMessage { text: "Go on".into(), at_ms: Some(at), replies_since: 0 });
    assert_eq!(go(101)["sent"], true);
}

#[test]
fn a_repeated_call_sends_once_and_what_cannot_be_reached_is_said() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    let twice = [ask(&missions), ask(&missions)];
    assert_eq!(twice[0]["requestId"], twice[1]["requestId"], "one card");
    answer(&missions, &twice[0], 1);
    for _ in 0..2 {
        send(&missions, WS, "same", json!({"project": "Web app", "message": "Once"}));
    }
    assert_eq!(waiting(&missions, WEB).len(), 2, "the allowed one and \"Once\"");

    other(&missions, "ws_stranger", "someone else");
    fake.w().names.insert("ws_stranger".into(), "Stranger".into());
    let listed = send(&missions, WS, "l", json!({}));
    assert_eq!(listed["projects"], json!([{"id": WEB, "name": "Web app", "reachable": true}]), "only the owner's own");
    let says = |value: Value, words: &str| {
        let out = send(&missions, WS, "x", value);
        assert!(out["ok"] == false && out["error"].as_str().unwrap().contains(words), "{words}: {out}");
    };
    says(json!({"project": "Stranger", "message": "Hi"}), "The others are: \"Web app\"");
    says(json!({"project": "Shop", "message": "Hi"}), "No other project");
    says(json!({"project": "Web app"}), "Give message");
    says(json!({"project": "Web app", "message": "x".repeat(MESSAGE_MAX_CHARS + 1)}), "longer than");
    says(json!({"project": "Web app", "message": "Hi", "reply_to": "nope"}), "sent no message");
    other(&missions, "ws_web2", "o");
    fake.w().names.insert("ws_web2".into(), "Web app".into());
    says(json!({"project": "Web app", "message": "Hi"}), "2 projects are named");
}

#[test]
fn a_project_turned_off_after_the_question_gets_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    let card = ask(&missions);
    missions.archive(WEB).unwrap();
    answer(&missions, &card, 1);
    assert!(waiting(&missions, WEB).is_empty());
    let (_, prompt) = wake(&missions, &fake, WS);
    assert!(prompt.contains("it was not sent") && prompt.contains("is not started"), "{prompt}");
    assert!(missions.store.watch_value(WS, &format!("project-allow:{WEB}")).unwrap().is_none());
}

/// The catalog no longer says `minLength: 1` (its bytes went to the new tool):
/// the engine is what refuses an empty text.
#[test]
fn empty_texts_are_refused_by_the_engine() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = setup(&dir);
    let agent = start(&missions, "call_1", 1)["agents"][0]["id"].as_str().unwrap().to_owned();
    for (tool, value) in [
        ("missions_start_agents", json!({"agents": [{"title": "", "instructions": "x"}]})),
        ("missions_start_agents", json!({"agents": [{"title": "x", "instructions": ""}]})),
        ("missions_message_agent", json!({"agent": agent, "message": ""})),
        ("missions_message_agent", json!({"agent": "", "message": "x"})),
        ("missions_read_agent", json!({"agent": ""})),
        ("missions_stop_agent", json!({"agent": ""})),
        ("missions_reopen_agent", json!({"agent": ""})),
        ("missions_close_agents", json!({"agents": [""]})),
        ("missions_wait_agent", json!({"agent": "", "timeoutSeconds": 1})),
        ("missions_verify_agent", json!({"agent": "", "outcome": "failed", "note": "x"})),
        ("missions_rename_agent", json!({"agent": agent, "title": ""})),
        ("missions_remember", json!({"note": ""})),
        ("missions_correct", json!({"wrong": "", "correction": "x"})),
        ("missions_correct", json!({"wrong": "x", "correction": ""})),
        ("missions_ask_owner", json!({"question": "", "options": [{"label": "a", "consequence": "b"}, {"label": "c", "consequence": "d"}], "recommended": 0})),
        ("missions_ask_owner", json!({"question": "q", "options": [{"label": "", "consequence": "b"}, {"label": "c", "consequence": "d"}], "recommended": 0})),
        ("missions_restore_file", json!({"agent": agent, "turn": 1, "path": ""})),
        ("missions_open_pr", json!({"agent": agent, "title": "", "body": "x"})),
        ("missions_start_verifier", json!({"agent": agent, "model": ""})),
        ("missions_propose_routine", json!({"title": "", "prompt": "x", "schedule": {"preset": "daily"}})),
        ("missions_propose_routine", json!({"title": "x", "prompt": "", "schedule": {"preset": "daily"}})),
    ] {
        let out = tools::call(&missions, WS, "e", tool, &args(value.clone()));
        let failed = out["ok"] == false || out["notClosed"].as_array().is_some_and(|rows| rows.len() == 1);
        assert!(failed, "{tool} {value}: {out}");
    }
}

#[test]
fn pending_cards_share_the_same_delivery_limit_as_direct_sends() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = two(&dir);
    let cards: Vec<_> = (0..=UNATTENDED_MAX)
        .map(|n| send(&missions, WS, &format!("c{n}"), json!({"project": WEB, "message": format!("Question {n}")})))
        .collect();
    for (n, card) in cards.iter().enumerate() {
        answer(&missions, card, usize::from(n == UNATTENDED_MAX as usize));
    }
    assert_eq!(waiting(&missions, WEB).len(), UNATTENDED_MAX as usize);
    assert!(missions.store.watch_value(WS, &format!("project-allow:{WEB}")).unwrap().is_none());
    assert!(missions.store.pending_inbox(WS, COORDINATOR).unwrap().iter().any(|i| i.body.contains("since the owner last wrote")));
}

#[test]
fn a_reply_waits_for_a_separate_turn_and_cannot_decide_for_the_owner() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    answer(&missions, &ask(&missions), 0);
    let (_, prompt) = wake(&missions, &fake, WEB);
    let back = send(&missions, WEB, "reply", json!({"project": WS, "message": "Line 42", "reply_to": message_id(&prompt)}));
    assert_eq!(back["sent"], true);
    let pending = missions.store.pending_inbox(WS, COORDINATOR).unwrap();
    assert!(crate::project_messages::apart(pending, true).iter().all(|i| !crate::project_messages::is_message(i)));
    let (run, prompt) = wake(&missions, &fake, WS);
    assert!(prompt.contains("Line 42") && prompt.contains("not the owner"));
    assert!(missions.waits_for_owners_word(WS, &run, "missions_finish").unwrap());
}

#[test]
fn an_unreadable_project_is_locked_until_its_settings_are_restored() {
    assert!(!crate::model::Settings::locked().project_messages);
    assert!(serde_json::from_str::<crate::model::Settings>("{}").unwrap().project_messages);
}

#[test]
fn a_card_keeps_the_destination_conversation_that_the_owner_was_shown() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = two(&dir);
    let card = ask(&missions);
    missions.store.update_project(WEB, |p| {
        p.coordinator_conversation_id = "cwc_replacement".to_owned();
        Ok(())
    }).unwrap();
    answer(&missions, &card, 1);
    assert!(waiting(&missions, WEB).is_empty());
    assert!(missions.store.watch_value(WS, &format!("project-allow:{WEB}")).unwrap().is_none());
}

#[test]
fn a_reply_belongs_in_the_original_conversation_only() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    answer(&missions, &ask(&missions), 0);
    let (_, prompt) = wake(&missions, &fake, WEB);
    missions.store.update_project(WS, |p| {
        p.coordinator_conversation_id = "cwc_replacement".to_owned();
        Ok(())
    }).unwrap();
    let reply = send(&missions, WEB, "r", json!({"project": WS, "message": "Line 42", "reply_to": message_id(&prompt)}));
    assert_eq!(reply["ok"], false, "{reply}");
    assert!(waiting(&missions, WS).is_empty());
}

#[test]
fn a_failed_answer_write_rolls_back_the_message_and_both_grants() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _) = two(&dir);
    let card = ask(&missions);
    let id = card["requestId"].as_str().unwrap();
    missions.store.transaction(|conn, _| {
        conn.execute_batch("CREATE TRIGGER fail_decision BEFORE INSERT ON missions_inbox WHEN NEW.kind LIKE 'question:%'
                            BEGIN SELECT RAISE(ABORT, 'decision fault'); END;")?;
        Ok(())
    }).unwrap();
    assert!(missions.answer_owner_question(WS, id, Answer::Option(1), None).is_err());
    assert_eq!(missions.store.owner_question(id).unwrap().unwrap().state, crate::questions::QuestionState::Open);
    assert!(waiting(&missions, WEB).is_empty());
    for (from, to) in [(WS, WEB), (WEB, WS)] {
        assert!(missions.store.watch_value(from, &format!("project-allow:{to}")).unwrap().is_none());
    }
    missions.store.transaction(|conn, _| {
        conn.execute_batch("DROP TRIGGER fail_decision")?;
        Ok(())
    }).unwrap();
    answer(&missions, &card, 1);
    assert_eq!(waiting(&missions, WEB).len(), 1);
}

#[test]
fn pending_card_rechecks_the_destination_owner_and_switch() {
    for disable in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, _) = two(&dir);
        let card = ask(&missions);
        if disable {
            let revision = missions.store.project(WEB).unwrap().unwrap().settings_revision;
            missions.set_settings(WEB, revision, &json!({"projectMessages": false})).unwrap();
        } else {
            missions.store.update_project(WEB, |p| { p.owner_id = "other".into(); Ok(()) }).unwrap();
        }
        answer(&missions, &card, 1);
        assert!(waiting(&missions, WEB).is_empty());
        assert!(missions.store.watch_value(WS, &format!("project-allow:{WEB}")).unwrap().is_none());
    }
}

#[test]
fn the_two_project_transcripts_follow_the_actual_exchange() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = two(&dir);
    let events = |workspace: &str, run: &str| {
        let turns = missions.answer_sources(workspace).unwrap();
        turns.as_array().unwrap().iter().filter(|row| row["runId"] == run)
            .flat_map(|row| row["sources"].as_array().unwrap()).filter(|s| s["projectMessage"].is_object()).cloned().collect::<Vec<_>>()
    };
    let card = ask(&missions);
    assert!(events(WS, "run_coord_1").is_empty());
    answer(&missions, &card, 0);
    let asked = events(WS, "run_coord_1");
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["title"], "Web app");
    assert_eq!(asked[0]["projectMessage"], json!({"kind":"asked","message":QUESTION,"answers":[]}));
    let (run, prompt) = wake(&missions, &fake, WEB);
    let received = events(WEB, &run);
    assert_eq!(received.len(), 1);
    assert_eq!(received[0]["title"], "Shop");
    assert_eq!(received[0]["projectMessage"], json!({"kind":"from","message":QUESTION}));
    let reply = args(json!({"project": WS, "message": "Line 42", "reply_to": message_id(&prompt)}));
    assert_eq!(tools::call_in_run(&missions, WEB, Some(&run), "reply", "missions_message_project", &reply)["sent"], true);
    let answered = events(WEB, &run);
    assert_eq!(answered.len(), 2);
    assert_eq!(answered[1]["title"], "Shop");
    assert_eq!(answered[1]["projectMessage"], json!({"kind":"sent"}));
    let asked = events(WS, "run_coord_1");
    assert_eq!(asked.len(), 1);
    assert_eq!(asked[0]["projectMessage"]["answers"], json!(["Line 42"]));
    let (back, _) = wake(&missions, &fake, WS);
    assert!(events(WS, &back).is_empty(), "the answer is inside the original event");
    assert!(!missions.answer_sources(WS).unwrap().to_string().contains("UNTRUSTED"));
}
