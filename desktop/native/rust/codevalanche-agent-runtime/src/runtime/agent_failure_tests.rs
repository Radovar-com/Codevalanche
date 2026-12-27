use super::*;

#[test]
fn the_agents_words_are_found_wherever_it_keeps_them() {
    for (error, expected) in [
        (
            json!({"code":-32000,"message":"Model not available"}),
            Some("Model not available"),
        ),
        (
            json!({"code":-32603,"message":"Internal error","data":{"details":"The model is overloaded"}}),
            Some("The model is overloaded"),
        ),
        (
            json!({"code":-32603,"message":"Internal error"}),
            Some("Internal error"),
        ),
        (
            json!({"message":"Prompt failed","data":"No such session"}),
            Some("Prompt failed: No such session"),
        ),
        (
            json!({"name":"APIError","data":{"message":"Unauthorized","statusCode":401}}),
            Some("Unauthorized"),
        ),
        (json!("plain words"), Some("plain words")),
        (json!({"code":-32000}), None),
        (json!({"message":"  "}), None),
        (Value::Null, None),
    ] {
        assert_eq!(words(&error).as_deref(), expected, "{error}");
    }
}

#[test]
fn a_key_in_the_words_is_masked_even_across_the_cut() {
    let key = format!("sk-ant-api03-{}", "abcdefgh".repeat(4));
    let shown = words(
        &json!({"message": format!("{} Authorization: Bearer {key}", "x".repeat(MAX_WORDS - 40))}),
    )
    .map(cut)
    .unwrap();
    assert!(!shown.contains("abcdefgh"), "{shown}");
    assert!(shown.chars().count() <= MAX_WORDS + 1);
}

#[test]
fn a_spent_limit_is_recognised_for_every_agent_and_nothing_else_is() {
    for code in REPORTED
        .into_iter()
        .chain(["zcode_native_turn_failed:1308"])
    {
        let mut failure = Some(code.to_owned());
        let words = settle(
            &mut failure,
            Some("You have exhausted your quota on this model.".into()),
        );
        assert_eq!(failure.as_deref(), Some(USAGE_LIMIT_CODE), "{code}");
        assert_eq!(
            words.as_deref(),
            Some("You have exhausted your quota on this model.")
        );
    }
    for limit in [
        "Usage limit reached for 5 hour. Your limit will reset at 2026-12-26 18:00:00",
        "Weekly/Monthly Limit Exhausted. Your limit will reset at 2027-01-01",
        "You've reached your weekly (7-day) usage limit.",
        "You've reached your monthly usage limit for this billing cycle.",
        "5-hour usage limit reached and the balance is insufficient for extra usage. It resets at 18:00",
        "You have exhausted your capacity on this model. Your quota will reset after 17h35m2s.",
        "Your quota resets in 17h35m2s.",
        "Your quota resets in 45 minutes.",
        "Your limit resets after 2 days.",
        "Your quota will reset in 3600 seconds.",
    ] {
        assert!(names_a_usage_limit(limit), "{limit}");
    }
    for other in [
        "You exceeded your current quota, please check your plan and billing details.",
        "Your credit balance is too low",
        "429 Too Many Requests",
        "No capacity available for this model",
        "You have exhausted your capacity on this model. Your quota will reset after 2s.",
        "Your quota will reset in 2s.",
        "Your quota resets in 2s.",
        "Your quota resets in 2 seconds.",
        "Your quota resets after 2.5 sec.",
        "Your quota resets in 1 second.",
        "Your limit reset in 30s",
        "Your quota resets in about 2 seconds.",
        "Resource has been exhausted (e.g. check quota).",
        "You've reached your concurrent request limit.",
        "Rate limit reached for requests. It will reset at 18:00",
        "Context limit exceeded",
        "",
    ] {
        assert!(!names_a_usage_limit(other), "{other}");
    }
}

#[test]
fn words_of_an_error_that_did_not_end_the_run_are_dropped() {
    let limit = || Some("You have exhausted your quota on this model.".to_owned());
    for code in [
        "acp_cancelled",
        "acp_process_closed",
        "codex_native_turn_failed",
    ] {
        let mut failure = Some(code.to_owned());
        assert_eq!(settle(&mut failure, limit()), None, "{code}");
        assert_eq!(failure.as_deref(), Some(code));
    }
    assert_eq!(settle(&mut None, limit()), None);
    // ZCode's other refusals keep the sentence its actor wrote.
    let mut failure = Some("zcode_native_session_closed".to_owned());
    assert_eq!(
        settle(&mut failure, Some("ZCode closed.".into())).as_deref(),
        Some("ZCode closed.")
    );
}

#[test]
fn a_known_value_across_the_cut_never_shows_its_start() {
    struct Heard(std::sync::Mutex<Option<String>>);
    impl ActorEventSink for Heard {
        // As the run owner does: the person's own values are masked in what the agent said.
        fn commit(&self, event: Value) -> crate::AgentResult<()> {
            let said = event["message"].as_str().unwrap();
            let shown = codevalanche_agent_process::known_text::complete(said, &["harbour-violet-seventeen".into()]);
            *self.0.lock().unwrap() = Some(shown);
            Ok(())
        }
        fn result(&self, _: crate::actors::ActorResult) -> crate::AgentResult<()> {
            Ok(())
        }
    }
    let sink = Heard(Default::default());
    tell(&sink, &json!({"message": format!("{} harbour-violet-seventeen", "x".repeat(MAX_WORDS - 10))}));
    let shown = settle(&mut Some("pi_turn_failed".into()), sink.0.into_inner().unwrap()).unwrap();
    assert!(!shown.contains("harb"), "{shown}");
    assert!(shown.chars().count() <= MAX_WORDS + 1);
}
