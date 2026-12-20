use super::*;

// 18 Oct 2026: Automatic has no separate output ceiling (the hidden 32,768
// cap is gone); the request budget still leaves room for the prompt.
#[test]
fn automatic_cap_is_the_real_window_with_no_hidden_ceiling() {
    for window in [2_048, 8_192, 16_384, 32_768, 65_536, 131_072, 262_144, 1_048_576] {
        assert_eq!(auto_response_cap(window), window, "window {window}");
    }
}

#[test]
fn the_policy_keeps_the_old_shape_without_a_cap_and_adds_only_local_request_budget() {
    assert_eq!(request_budget_policy(None), json!({"version":1,"margin":256}));
    assert_eq!(request_budget_policy(Some(16_384)), json!({"version":1,"margin":256,"localRequestBudget":16_384}));
}

#[test]
fn a_saved_cap_binds_to_the_exact_artifact_and_must_be_in_range() {
    let digest = "a".repeat(64);
    let key = format!("m@sha256:{digest}");
    let document = json!({"responseTokenCaps": {key.clone(): 4096}});
    assert_eq!(saved_response_cap(&document, "m", &digest), Some(4096));
    assert_eq!(saved_response_cap(&document, "other", &digest), None);
    assert_eq!(saved_response_cap(&document, "m", &"b".repeat(64)), None);
    for bad in [json!(0), json!(255), json!(1_048_577), json!("4096"), json!(-1), json!(1.5)] {
        assert_eq!(saved_response_cap(&json!({"responseTokenCaps": {key.clone(): bad}}), "m", &digest), None);
    }
    assert_eq!(saved_response_cap(&json!({}), "m", &digest), None);
}

#[test]
fn the_kill_switch_reads_like_the_desktop_shell() {
    let state = |features: Value| json!({"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":1,"features":features}).to_string();
    assert!(feature_disabled_in_state(state(json!({"localResponseCap":{"disabled":true}})).as_bytes()));
    assert!(!feature_disabled_in_state(state(json!({"localResponseCap":{"disabled":false}})).as_bytes()));
    assert!(!feature_disabled_in_state(state(json!({"trayIcon":{"disabled":true}})).as_bytes()));
    assert!(!feature_disabled_in_state(state(json!({"localResponseCap":"damaged"})).as_bytes()));
    assert!(!feature_disabled_in_state(b"not json"));
    assert!(!feature_disabled_in_state(br#"{"schema":"other","computerUseDisabled":false,"features":{"localResponseCap":{"disabled":true}}}"#));
}

#[test]
fn an_obvious_loop_is_caught_and_ordinary_long_text_is_not() {
    let mut looped = RepetitionDetector::default();
    let block = "I will now read the file again to check the import. ";
    let mut caught_at = None;
    for i in 0..400 {
        if looped.observe(block) {
            caught_at = Some(i);
            break;
        }
    }
    let caught_at = caught_at.expect("a sentence repeated hundreds of times is a loop");
    assert!(caught_at * block.len() < 8 * 1024, "caught early: {caught_at}");

    // A long answer with no exact repeated block (numbered lines, code-like text).
    let mut ordinary = RepetitionDetector::default();
    for i in 0..3_000 {
        let line = format!("line {i}: let value_{i} = compute({i}, {});\n", i * 7 % 13);
        assert!(!ordinary.observe(&line), "false positive at line {i}");
    }
    // Short legitimate repetition (a table rule, a few identical lines) is not a loop.
    let mut short = RepetitionDetector::default();
    let mut seed: u64 = 42;
    let prose: String = (0..5000).map(|_| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        char::from(b'a' + ((seed >> 33) % 26) as u8)
    }).collect();
    let table = "| --- | --- | --- |\n".repeat(40) + &prose;
    assert!(!short.observe(&table));
    assert!(!tail_is_repetition_loop(("| --- | --- | --- |\n".repeat(40)).as_bytes()));
}

#[test]
fn a_single_character_or_newline_flood_is_a_loop() {
    assert!(tail_is_repetition_loop("\n".repeat(5000).as_bytes()));
    assert!(!tail_is_repetition_loop("\n".repeat(4000).as_bytes()));
    assert!(tail_is_repetition_loop(&("intro ".to_string() + &"ab".repeat(3000)).into_bytes()));
}

#[test]
fn a_stall_counts_only_after_generation_started() {
    let start = Instant::now();
    let mut guard = StreamGuard::with_stall_after(true, Duration::from_secs(10));
    // Prefill: minutes without a token are not a stall.
    assert_eq!(guard.on_idle(start + Duration::from_secs(600)), None);
    assert_eq!(guard.on_frame([Some("first")], start + Duration::from_secs(600)), None);
    assert_eq!(guard.on_idle(start + Duration::from_secs(605)), None);
    // A frame with no text (timings only) after the first token is progress too.
    assert_eq!(guard.on_frame([None], start + Duration::from_secs(608)), None);
    assert_eq!(guard.on_idle(start + Duration::from_secs(617)), None);
    assert_eq!(guard.on_idle(start + Duration::from_secs(618)), Some(STALLED_CODE));
}

#[test]
fn a_switched_off_guard_never_stops_anything() {
    let start = Instant::now();
    let mut guard = StreamGuard::with_stall_after(false, Duration::from_secs(1));
    for _ in 0..500 {
        assert_eq!(guard.on_frame([Some("again and again "), None], start), None);
    }
    assert_eq!(guard.on_idle(start + Duration::from_secs(3600)), None);
    let mut on = StreamGuard::new(true);
    let mut stopped = None;
    for _ in 0..500 {
        stopped = stopped.or(on.on_frame([Some("again and again ")], start));
    }
    assert_eq!(stopped, Some(REPETITION_CODE));
}

#[test]
fn a_stopped_answer_is_a_failure_with_its_own_code_and_keeps_partial_output() {
    for (code, reason) in [(REPETITION_CODE, "repetition"), (STALLED_CODE, "stalled")] {
        let mut document = json!({"status":"completed","output":[{"type":"message","content":[{"text":"partial"}]}],"usage":{"output_tokens":9}});
        settle_stopped(&mut document, code);
        assert_eq!(document["status"], "failed");
        assert_ne!(document["status"], "completed");
        assert_eq!(document["error"]["code"], code);
        assert_eq!(document["incomplete_details"]["reason"], reason);
        assert_eq!(document["output"][0]["status"], "incomplete");
        assert_eq!(document["output"][0]["content"][0]["text"], "partial");
        let failure = stream_failure(if code == STALLED_CODE { STALLED_CODE } else { REPETITION_CODE });
        assert!(!failure.retryable);
        assert!(failure.message.ends_with(&format!("({code})")));
    }
}

#[test]
fn every_stated_output_limit_intersects_and_the_native_policy_travels() {
    let project = |body: Value, cap: Option<u64>| { let mut body = body; project_request_budget(&mut body, cap).map(|()| body) };
    let none = project(json!({}), None).unwrap();
    assert!(none.get("max_tokens").is_none());
    assert_eq!(none["codevalanche_request_budget"], json!({"version":1,"margin":0,"mode":"native_context"}));
    let capped = project(json!({"max_tokens":100}), Some(4096)).unwrap();
    assert_eq!(capped["max_tokens"], 100);
    assert_eq!(capped["codevalanche_request_budget"]["localRequestBudget"], 4096);
    let completion = project(json!({"max_completion_tokens":5000}), Some(4096)).unwrap();
    assert_eq!(completion["max_tokens"], 4096);
    assert!(completion.get("max_completion_tokens").is_none());
    assert_eq!(project(json!({"max_tokens":-1}), None).unwrap()["max_tokens"], -1);
    assert_eq!(project(json!({"max_tokens":-1}), Some(4096)).unwrap()["max_tokens"], 4096);
    let ollama = project(json!({"options":{"num_predict":50}}), Some(4096)).unwrap();
    assert_eq!((ollama["max_tokens"].clone(), ollama["options"]["num_predict"].clone()), (json!(50), json!(50)));
    for bad in [json!(0), json!(-3), json!("10"), json!(2.5)] {
        assert_eq!(project(json!({"max_tokens":bad.clone()}), Some(4096)).unwrap_err(), "chat_output_limit_invalid", "{bad}");
    }
}
