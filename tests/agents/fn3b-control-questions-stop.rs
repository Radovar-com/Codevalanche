use codevalanche_agent_control::{
    canonical_json,
    questions::{answer_text, valid_answers, LiveQuestions},
    stop::{AnsweredAtStop, AnsweredRuns},
};
use serde_json::json;

fn question() -> serde_json::Value {
    json!({"requestId":"request","questions":[{"id":"q","prompt":"Choose","multiSelect":false,"allowOther":false,"options":[{"id":"a","label":"A"}]}]})
}

#[test]
fn live_identity_is_one_shot_and_a_new_process_uses_the_deferred_path() {
    let mut waiters = LiveQuestions::default();
    waiters
        .register(
            Some("run"),
            &question(),
            "tc",
            "codex",
            "2026-10-10T00:00:00.000Z",
            false,
        )
        .unwrap();
    assert_eq!(
        waiters
            .register(
                Some("run"),
                &question(),
                "tc",
                "codex",
                "2026-10-10T00:00:00.000Z",
                false
            )
            .unwrap_err(),
        "ask_user_question_already_pending"
    );
    let answers = json!({"q":{"selectedOptionIds":["a"]}});
    assert!(waiters
        .deliver(Some("other"), "request", &answers)
        .is_none());
    assert_eq!(
        waiters.deliver(Some("run"), "request", &answers),
        Some(answers.clone())
    );
    assert!(waiters.deliver(Some("run"), "request", &answers).is_none());
    let mut after_restart = LiveQuestions::default();
    assert!(after_restart
        .deliver(Some("run"), "request", &answers)
        .is_none());
    assert_eq!(
        answer_text(
            &json!({"requestId":"request","questions":question()["questions"],"answers":answers}),
            "codex"
        )
        .unwrap(),
        "Choose: A"
    );
}

#[test]
fn abort_journals_only_the_matching_waiting_question() {
    let mut waiters = LiveQuestions::default();
    waiters
        .register(
            Some("run"),
            &question(),
            "tc",
            "codex",
            "2026-10-10T00:00:00.000Z",
            false,
        )
        .unwrap();
    assert_eq!(
        waiters.withdraw(
            Some("run"),
            "request",
            true,
            Some(&json!({"requestId":"request","status":"waiting"}))
        ),
        Some(json!({"requestId":"request","toolCallId":"tc","providerId":"codex"}))
    );
    assert!(waiters
        .withdraw(Some("run"), "request", true, None)
        .is_none());
}

#[test]
fn live_card_enforces_other_and_multiselect_while_deferred_text_preserves_its_existing_contract() {
    let questions = question()["questions"].clone();
    let answers = json!({"q":{"freeText":"own words"}});
    assert!(!valid_answers(&questions, &answers));
    assert_eq!(
        answer_text(
            &json!({"requestId":"request","questions":questions,"answers":answers}),
            "codex"
        )
        .unwrap(),
        "Choose: own words"
    );
}

#[test]
fn answered_stop_is_bounded_refreshed_and_stable_after_abort() {
    let mut runs = AnsweredRuns::default();
    for n in 0..64 {
        runs.note(&format!("run-{n}"))
    }
    runs.note(" run-0 ");
    runs.note("run-64");
    assert!(runs.contains("run-0"));
    assert!(!runs.contains("run-1"));
    assert!(runs.contains("run-64"));
    let mut snapshot = AnsweredAtStop::watch(false);
    assert!(!snapshot.answered_at_stop());
    assert!(!snapshot.abort(true, false));
    assert!(!snapshot.abort(true, true));
    assert!(!snapshot.answered_at_stop());
}

#[test]
fn canonical_json_orders_keys_by_javascript_utf16_units() {
    assert_eq!(
        canonical_json(&json!({"\u{e000}":1,"\u{10000}":2,"a":3})),
        "{\"a\":3,\"𐀀\":2,\"\":1}"
    );
    assert_eq!(
        canonical_json(&json!({"\n\u{0000}\"\\":1})),
        "{\"\\n\\u0000\\\"\\\\\":1}"
    );
}

#[test]
fn failed_question_journal_append_leaves_no_waiter_and_duplicate_does_not_append() {
    use codevalanche_agent_control::questions::QuestionContext;
    let mut waiters = LiveQuestions::default();
    let context = QuestionContext {
        tool_call_id: "tc",
        provider_id: "codex",
        now: "2026-10-10T00:00:00.000Z",
    };
    assert_eq!(
        waiters
            .register_with_journal(Some("run"), &question(), &context, false, |_| Err(
                "journal_unavailable".into()
            ))
            .unwrap_err(),
        "journal_unavailable"
    );
    assert!(waiters
        .deliver(
            Some("run"),
            "request",
            &json!({"q":{"freeText":"unseen answer"}})
        )
        .is_none());
    let mut appends = 0;
    waiters
        .register_with_journal(Some("run"), &question(), &context, false, |_| {
            appends += 1;
            Ok(())
        })
        .unwrap();
    assert_eq!(
        waiters
            .register_with_journal(Some("run"), &question(), &context, false, |_| {
                appends += 1;
                Ok(())
            })
            .unwrap_err(),
        "ask_user_question_already_pending"
    );
    assert_eq!(appends, 1);
}
