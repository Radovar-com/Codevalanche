//! The Coordinator watching the project's conversations (Coordinator
//! projects): it is woken only for the cases that need the owner, never in
//! today's Missions, and never more than the owner can read.

use super::*;
use crate::watch::{self, TurnEnd, WatchedTurn};

fn turn(conversation: &str, end: TurnEnd, files: &[&str]) -> WatchedTurn {
    WatchedTurn {
        conversation_id: conversation.into(),
        title: format!("Chat {conversation}"),
        end,
        answer: "I changed the checkout page.".into(),
        changed_files: files.iter().map(|f| f.to_string()).collect(),
    }
}

fn wakes(fake: &Fake) -> Vec<RunStart> {
    fake.w().started.iter().filter(|(_, s)| s.role == Role::Coordinator).map(|(_, s)| s.clone()).collect()
}

/// The last started run ends (the lock is let go before `finish` takes it again).
fn finish_last(fake: &Fake) {
    let run = fake.w().started.last().unwrap().0.clone();
    fake.finish(&run);
}

fn notices(missions: &Missions) -> Vec<InboxItem> {
    missions.store.pending_inbox(WS, COORDINATOR).unwrap().into_iter().filter(watch::is_notice).collect()
}

#[test]
fn requested_result_at_the_boundary_excludes_a_cancelled_watch() {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    fake.w().owner = Some(OwnerMessage {
        text: "Wait for both reports.".into(), at_ms: Some(0), replies_since: 2,
    });
    m.set_watch(WS, None, &["cwc_keep".into(), "cwc_drop".into()], &[]).unwrap();
    for (id, answer) in [("cwc_keep", "Report kept."), ("cwc_drop", "Report withdrawn.")] {
        let mut report = turn(id, TurnEnd::Finished, &[]);
        report.answer = answer.into();
        assert!(m.observe_turn(WS, report).unwrap());
    }
    m.tick(WS).unwrap();
    assert_eq!(notices(&m).len(), 2);
    m.set_watch(WS, None, &[], &["cwc_drop".into()]).unwrap();
    fake.advance_for_tests(watch::WINDOW_MS);
    m.tick(WS).unwrap();
    let remaining = notices(&m);
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].kind, "watch:cwc_keep");
    assert!(wakes(&fake).is_empty());
    fake.w().owner = Some(OwnerMessage { text: "Continue.".into(), at_ms: Some(0), replies_since: 0 });
    assert!(!m.observe_turn(WS, turn("cwc_left", TurnEnd::Finished, &["src/item.ts"])).unwrap());
    assert!(m.observe_turn(WS, turn("cwc_right", TurnEnd::Finished, &["src/item.ts"])).unwrap());
    m.tick(WS).unwrap();
    let delivered = wakes(&fake);
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].prompt.matches("Report kept.").count(), 1);
    assert!(!delivered[0].prompt.contains("Report withdrawn."));
    assert!(notices(&m).is_empty());
}

fn delayed_requested_result(quota: bool) {
    let dir = tempfile::tempdir().unwrap();
    let (m, fake) = setup(&dir);
    m.set_watch(WS, None, &["cwc_report".into()], &[]).unwrap();
    fake.w().owner = Some(OwnerMessage {
        text: "Tell me when the report finishes.".into(), at_ms: Some(0),
        replies_since: if quota { 0 } else { 2 },
    });
    if quota {
        fake.set("run_coord_1", Phase::QuotaPaused, "", 1);
    }
    // The conflict for the same conversation must still expire.
    assert!(!m.observe_turn(WS, turn("cwc_first", TurnEnd::Finished, &["src/old.ts"])).unwrap());
    assert!(m.observe_turn(WS, turn("cwc_report", TurnEnd::Finished, &["src/old.ts"])).unwrap());
    m.tick(WS).unwrap();
    assert!(wakes(&fake).is_empty());
    assert_eq!(notices(&m).len(), 2);
    fake.advance_for_tests(watch::WINDOW_MS + 1);
    if quota {
        fake.set("run_coord_1", Phase::Finished, "", 2);
    } else {
        fake.w().owner = Some(OwnerMessage { text: "I'm back.".into(), at_ms: Some(0), replies_since: 0 });
    }
    for _ in 0..3 {
        m.tick(WS).unwrap();
    }
    // Informational results do not wake the coordinator by themselves.
    assert!(wakes(&fake).is_empty());
    assert_eq!(notices(&m).len(), 1);
    assert!(!m.observe_turn(WS, turn("cwc_one", TurnEnd::Finished, &["src/shared.ts"])).unwrap());
    assert!(m.observe_turn(WS, turn("cwc_two", TurnEnd::Finished, &["src/shared.ts"])).unwrap());
    m.tick(WS).unwrap();
    let delivered = wakes(&fake);
    assert_eq!(delivered.iter().filter(|wake| wake.prompt.contains("cwc_report")
        && wake.prompt.contains("I changed the checkout page.")).count(), 1);
    assert!(notices(&m).is_empty());
    finish_last(&fake);
    m.tick(WS).unwrap();
    assert_eq!(wakes(&fake).iter().filter(|wake| wake.prompt.contains("I changed the checkout page.")).count(), 1);
}

#[test]
fn requested_result_survives_unread_replies() {
    delayed_requested_result(false);
}

#[test]
fn requested_result_survives_a_plan_limit() {
    delayed_requested_result(true);
}

#[test]
fn two_conversations_changing_the_same_uncommitted_file_wake_the_coordinator_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    assert!(!missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &["src/pay.rs", "README.md"])).unwrap());
    assert!(missions.observe_turn(WS, turn("cwc_b", TurnEnd::Finished, &["src/pay.rs"])).unwrap());
    missions.tick(WS).unwrap();
    let wake = wakes(&fake);
    assert_eq!(wake.len(), 1);
    let prompt = &wake[0].prompt;
    assert!(prompt.starts_with("Codevalanche: a message from the conversation \"Chat cwc_b\" (codevalanche://conversation/cwc_b)."), "{prompt}");
    assert!(prompt.contains("\"Chat cwc_a\" (codevalanche://conversation/cwc_a)"), "{prompt}");
    assert!(prompt.contains("both changed src/pay.rs and neither change is committed"), "{prompt}");
    assert!(!prompt.contains("README.md"), "only the shared file: {prompt}");
    assert!(prompt.ends_with(watch::WATCH_TRAILER), "{prompt}");
    assert!(prompt.contains("This message is from the app, not the owner."));
    // The same pair and file again tells nothing new.
    finish_last(&fake);
    missions.tick(WS).unwrap();
    assert!(!missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &["src/pay.rs"])).unwrap());
    assert!(!missions.observe_turn(WS, turn("cwc_b", TurnEnd::Finished, &["src/pay.rs"])).unwrap());
}

#[test]
fn a_change_committed_since_or_older_than_two_hours_is_not_concurrent() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &["src/pay.rs", "src/cart.rs"])).unwrap();
    fake.w().committed.push("src/pay.rs".into());
    assert!(!missions.observe_turn(WS, turn("cwc_b", TurnEnd::Finished, &["src/pay.rs"])).unwrap());
    fake.advance_for_tests(watch::WINDOW_MS);
    assert!(!missions.observe_turn(WS, turn("cwc_c", TurnEnd::Finished, &["src/cart.rs"])).unwrap());
    assert!(notices(&missions).is_empty());
}

#[test]
fn conversations_that_change_a_committed_file_again_are_told_again_once() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let ends = |missions: &Missions, conversation: &str, run: &str| {
        missions.observe_turn_of_run(WS, run, turn(conversation, TurnEnd::Finished, &["src/pay.rs"])).unwrap()
    };
    assert!(!ends(&missions, "cwc_a", "run_a1"));
    assert!(ends(&missions, "cwc_b", "run_b1"));
    fake.advance_for_tests(60_000);
    let now = fake.w().now;
    fake.w().committed_at.insert("src/pay.rs".into(), now);
    fake.advance_for_tests(24 * 60 * 60_000);
    let missions = Missions::new(missions.store.clone(), Arc::new(fake.clone()));
    assert!(!ends(&missions, "cwc_a", "run_a1") && !ends(&missions, "cwc_b", "run_b1"), "the same turns are not news");
    let missions = Missions::new(missions.store.clone(), Arc::new(fake.clone()));
    assert!(!ends(&missions, "cwc_a", "run_a2"));
    assert!(ends(&missions, "cwc_b", "run_b2"), "a new clash after the commit");
    assert!(!ends(&missions, "cwc_b", "run_b2"));
}

#[test]
fn a_conversation_working_on_another_file_does_not_make_its_old_change_recent() {
    const MINUTE: i64 = 60_000;
    for (minutes, other_work, told) in [(119, true, true), (120, true, false), (121, true, false), (119, false, true), (120, false, false)] {
        let dir = tempfile::tempdir().unwrap();
        let (missions, fake) = setup(&dir);
        missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &["src/pay.rs"])).unwrap();
        fake.advance_for_tests(90 * MINUTE);
        if other_work {
            missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &["src/cart.rs"])).unwrap();
        }
        fake.advance_for_tests((minutes - 90) * MINUTE);
        assert_eq!(missions.observe_turn(WS, turn("cwc_b", TurnEnd::Finished, &["src/pay.rs"])).unwrap(), told, "{minutes} minutes, other work: {other_work}");
    }
}

#[test]
fn two_ordinary_failures_in_a_row_are_told_but_limits_sign_in_and_network_are_not() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let failed = |code: &str| missions.observe_turn(WS, turn("cwc_a", TurnEnd::Failed(code.into()), &[])).unwrap();
    assert!(!failed("tool_crashed"));
    // A usage limit or a sign-in problem neither counts nor clears the count.
    assert!(!failed("claude_cli_rate_limited"));
    assert!(!failed("needs_sign_in"));
    assert!(failed("tool_crashed"), "the second ordinary failure in a row is told");
    assert!(!failed("tool_crashed"), "told once");
    let told = notices(&missions);
    assert_eq!(told.len(), 1);
    assert!(watch::section(&told[0]).contains("failed 2 times in a row (last error: tool_crashed)"));
    // A finished turn starts the count again.
    missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &[])).unwrap();
    assert!(!failed("tool_crashed"));
    assert!(failed("tool_crashed"));
}

#[test]
fn ordinary_failures_leave_out_limits_sign_in_and_network() {
    for code in ["claude_cli_rate_limited", "subscription_quota_exhausted", "acp_authentication_required", "needs_sign_in", "Sign in again", "native_credentials_stale", "network error", "request timeout", "429 Too Many Requests"] {
        assert!(!watch::ordinary_failure(code), "{code}");
    }
    for code in ["tool_crashed", "workspace_root_not_authorized", "agent_mutation_authority_mismatch", "boom"] {
        assert!(watch::ordinary_failure(code), "{code}");
    }
}

#[test]
fn a_conversation_the_owner_asked_to_watch_is_told_when_its_turn_ends_with_its_answer() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    let answer = tools::call(&missions, WS, "c", "missions_watch", &args(json!({"watch": ["codevalanche://conversation/cwc_a"]})));
    assert_eq!(answer["ok"], true, "{answer}");
    assert_eq!(answer["watching"], json!(["codevalanche://conversation/cwc_a"]));
    assert!(missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &[])).unwrap());
    assert!(!missions.observe_turn(WS, turn("cwc_a", TurnEnd::Stopped, &[])).unwrap(), "the owner stopped it themselves");
    assert!(!missions.observe_turn(WS, turn("cwc_b", TurnEnd::Finished, &[])).unwrap(), "not watched");
    missions.tick(WS).unwrap();
    // A watched turn's end stays available until the coordinator has a decision to make.
    assert!(wakes(&fake).is_empty());
    fake.advance(crate::engine::INFORM_BATCH_MS);
    missions.tick(WS).unwrap();
    assert!(wakes(&fake).is_empty(), "the former deadline does not wake the coordinator");
    assert!(!missions.observe_turn(WS, turn("cwc_b", TurnEnd::Finished, &["src/shared.ts"])).unwrap());
    assert!(missions.observe_turn(WS, turn("cwc_c", TurnEnd::Finished, &["src/shared.ts"])).unwrap());
    missions.tick(WS).unwrap();
    let started = wakes(&fake);
    assert_eq!(started.len(), 1);
    let prompt = &started[0].prompt;
    assert!(prompt.contains("both changed src/shared.ts and neither change is committed"), "{prompt}");
    assert!(prompt.contains("which the owner asked you to watch, finished its turn"), "{prompt}");
    assert!(prompt.contains("<<<UNTRUSTED source=\"a conversation of this project (its answer)\">>>\nI changed the checkout page."), "{prompt}");
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(missions.playbook_as(&project, true, false).contains("missions_watch"), "the long playbook names it; the short text leaves it to the tool's description");
    // Unwatching stops it; its own conversation cannot be watched.
    tools::call(&missions, WS, "c", "missions_watch", &args(json!({"unwatch": ["cwc_a"]})));
    assert!(!missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &[])).unwrap());
    let own = tools::call(&missions, WS, "c", "missions_watch", &args(json!({"watch": ["cwc_coord"]})));
    assert_eq!(own["ok"], false, "{own}");
}

#[test]
fn watching_only_its_own_conversations_and_its_own_agents_never_produce_notices() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, _fake) = setup(&dir);
    let agent = start(&missions, "call_1", 1)["agents"][0]["conversationId"].as_str().unwrap().to_owned();
    missions.observe_turn(WS, turn(&agent, TurnEnd::Finished, &["src/pay.rs"])).unwrap();
    assert!(!missions.observe_turn(WS, turn("cwc_b", TurnEnd::Finished, &["src/pay.rs"])).unwrap(), "its agents report through their own wake");
    assert!(!missions.observe_turn(WS, turn("cwc_coord", TurnEnd::Failed("boom".into()), &[])).unwrap());
    let answer = tools::call(&missions, WS, "c", "missions_watch", &args(json!({"only_own": true})));
    assert_eq!(answer["onlyOwn"], true, "{answer}");
    let project = missions.store.project(WS).unwrap().unwrap();
    assert!(project.settings.watch_only_own);
    assert_eq!(views::summary(&project, &[], false)["watchOnlyOwn"], true, "the grey line above its composer says so");
    let back = tools::call(&missions, WS, "c", "missions_watch", &args(json!({"only_own": false})));
    assert_eq!(back["onlyOwn"], false, "{back}");
    assert!(views::summary(&missions.store.project(WS).unwrap().unwrap(), &[], false).get("watchOnlyOwn").is_none());
    tools::call(&missions, WS, "c", "missions_watch", &args(json!({"only_own": true})));
    assert!(!missions.observe_turn(WS, turn("cwc_c", TurnEnd::Finished, &["src/pay.rs"])).unwrap());
    assert!(notices(&missions).is_empty());
}

#[test]
fn notices_wait_while_two_replies_are_unanswered_and_are_set_aside_when_old() {
    let dir = tempfile::tempdir().unwrap();
    let (missions, fake) = setup(&dir);
    fake.w().owner = Some(OwnerMessage { text: "Build the shop.".into(), at_ms: Some(0), replies_since: 2 });
    missions.observe_turn(WS, turn("cwc_a", TurnEnd::Finished, &["src/pay.rs"])).unwrap();
    missions.observe_turn(WS, turn("cwc_b", TurnEnd::Finished, &["src/pay.rs"])).unwrap();
    missions.tick(WS).unwrap();
    assert!(wakes(&fake).is_empty(), "the owner has two replies to read first");
    assert_eq!(notices(&missions).len(), 1, "the notice waits");
    // An agent's own result is never held.
    start(&missions, "call_1", 1);
    fake.set("run_1", Phase::Finished, "Done: tests pass.", 5);
    missions.tick(WS).unwrap();
    let wake = wakes(&fake);
    assert_eq!(wake.len(), 1);
    assert!(wake[0].prompt.contains("Done: tests pass.") && !wake[0].prompt.contains("src/pay.rs"), "{}", wake[0].prompt);
    assert_eq!(notices(&missions).len(), 1);
    finish_last(&fake);
    // The owner wrote again: the notice goes now.
    fake.w().owner = Some(OwnerMessage { text: "Thanks".into(), at_ms: Some(0), replies_since: 0 });
    missions.tick(WS).unwrap();
    assert_eq!(wakes(&fake).len(), 2);
    assert!(wakes(&fake)[1].prompt.contains("src/pay.rs"));
    finish_last(&fake);
    // A notice that waited two hours is set aside, not sent late.
    fake.w().owner = Some(OwnerMessage { text: "Thanks".into(), at_ms: Some(0), replies_since: 2 });
    missions.observe_turn(WS, turn("cwc_c", TurnEnd::Finished, &["src/cart.rs"])).unwrap();
    missions.observe_turn(WS, turn("cwc_d", TurnEnd::Finished, &["src/cart.rs"])).unwrap();
    missions.tick(WS).unwrap();
    fake.advance_for_tests(watch::WINDOW_MS);
    fake.w().owner = Some(OwnerMessage { text: "Hi".into(), at_ms: Some(0), replies_since: 0 });
    missions.tick(WS).unwrap();
    // The set-aside notice is not sent late. (D1's "waits for its check"
    // reminder for Task 0 may wake the Coordinator meanwhile: it is not a
    // notice, and before its note named its agent it was dropped unread.)
    assert!(wakes(&fake).iter().skip(2).all(|w| !w.prompt.contains("src/cart.rs")), "nothing sent late");
    assert!(notices(&missions).is_empty());
}
