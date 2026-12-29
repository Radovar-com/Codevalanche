//! What a person reads from Claude Code's stream: whose answer it is, what
//! failed and in whose words, and what is never invented.
use codevalanche_claude_adapter::{Collector, TurnVerdict};
use serde_json::{json, Value};
use std::{cell::RefCell, rc::Rc};

const SESSION: &str = "7a530610-d5ad-435a-a903-2cf0f63c78a9";
const FOREIGN: &str = "00000000-0000-4000-8000-000000000000";

fn feed(c: &mut Collector, frame: Value) {
    c.ingest_stdout(&format!("{frame}\n"));
}
fn bound(model: &str) -> Collector {
    Collector::new(json!({"expectedIdentity": {"sessionId": SESSION, "modelId": model}}))
}
fn init(model: &str) -> Value {
    json!({"type":"system","subtype":"init","session_id":SESSION,"model":model})
}
fn delta(text: &str) -> Value {
    json!({"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":text}}})
}
fn assistant(id: &str, model: &str, content: Value) -> Value {
    json!({"type":"assistant","session_id":SESSION,"message":{"id":id,"model":model,"role":"assistant","content":content}})
}
/// One message as Claude Code writes it: streamed as deltas, then confirmed whole.
fn message(c: &mut Collector, id: &str, text: &str) {
    feed(c, json!({"type":"stream_event","event":{"type":"message_start","message":{"id":id}}}));
    feed(c, delta(text));
    feed(c, assistant(id, "claude-sonnet-5", json!([{"type":"text","text":text}])));
}
fn result(text: &str) -> Value {
    json!({"type":"result","subtype":"success","is_error":false,"result":text,"session_id":SESSION})
}
fn emitted(c: &Collector, format: &str) -> Vec<Value> {
    c.events().iter().filter(|e| e["type"] == "stdout" && e["content"]["format"] == format).map(|e| e["content"].clone()).collect()
}
fn transport_errors(c: &Collector) -> Vec<Value> {
    emitted(c, "codevalanche.harness_transport_error.v1")
}
fn live_text(c: &mut Collector) -> Vec<(String, String)> {
    c.flush_held();
    emitted(c, "codevalanche.assistant_delta.v1").iter().filter(|d| d["text"].as_str().is_some_and(|t| !t.is_empty()))
        .map(|d| (d["itemId"].as_str().unwrap_or("").into(), d["text"].as_str().unwrap().into())).collect()
}

fn shown(c: &mut Collector) -> String {
    live_text(c).into_iter().map(|(_, text)| text).collect()
}

#[test]
fn control_and_hook_frames_before_init_publish_nothing_and_the_run_binds() {
    let mut c = bound("claude-sonnet-5");
    for frame in [
        json!({"type":"system","subtype":"status","status":"requesting","session_id":SESSION}),
        json!({"type":"system","subtype":"compact_boundary","session_id":SESSION,"compact_metadata":{"trigger":"auto"}}),
        json!({"type":"system","subtype":"hook_started","hook_id":"h1","hook_name":"SessionStart","hook_event":"SessionStart","session_id":SESSION}),
        json!({"type":"system","subtype":"hook_response","hook_id":"h1","hook_name":"SessionStart","hook_event":"SessionStart","output":"","exit_code":0,"outcome":"success"}),
        json!({"type":"system","subtype":"some_future_frame"}),
    ] {
        feed(&mut c, frame);
    }
    assert!(c.snapshot()["identityFailure"].is_null());
    assert!(!c.events().iter().any(|e| e["type"] == "stdout"), "no text before init: {:?}", c.events());
    feed(&mut c, init("claude-sonnet-5"));
    feed(&mut c, delta("identity now bound."));
    assert!(c.snapshot()["identityFailure"].is_null());
    assert_eq!(shown(&mut c), "identity now bound.");
}

#[test]
fn a_foreign_session_is_refused_before_and_after_init_and_none_of_its_text_is_kept() {
    for subtype in ["hook_started", "compact_boundary"] {
        let mut c = bound("claude-sonnet-5");
        feed(&mut c, json!({"type":"system","subtype":subtype,"session_id":FOREIGN}));
        assert_eq!(c.snapshot()["identityFailure"]["code"], "claude_cli_session_id_mismatch");
        assert!(c.has_fatal_identity());
    }
    let mut c = bound("claude-sonnet-5");
    feed(&mut c, init("claude-sonnet-5"));
    let mut foreign = delta("Foreign parent text");
    foreign["parent_tool_use_id"] = Value::Null;
    foreign["session_id"] = json!(FOREIGN);
    feed(&mut c, foreign);
    assert_eq!(c.snapshot()["identityFailure"]["code"], "claude_cli_session_id_mismatch");
    assert_eq!(c.snapshot()["answer"], "");
}

#[test]
fn a_synthetic_notice_names_no_model_and_another_model_is_still_a_mismatch() {
    let mut c = bound("claude-sonnet-5");
    feed(&mut c, init("claude-sonnet-5"));
    feed(&mut c, assistant("synthetic-notice", "<synthetic>", json!([{"type":"text","text":"Conversation compacted."}])));
    assert!(c.snapshot()["identityFailure"].is_null());
    assert_eq!(c.snapshot()["modelId"], "claude-sonnet-5");
    feed(&mut c, assistant("real", "claude-opus-5", json!([{"type":"text","text":"wrong model"}])));
    assert_eq!(c.snapshot()["identityFailure"]["code"], "claude_cli_executed_model_mismatch");
}

#[test]
fn two_models_in_one_run_are_never_reported_as_one() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, json!({"type":"system","subtype":"init","model":"claude-sonnet-5"}));
    feed(&mut c, json!({"type":"assistant","message":{"id":"msg_1","model":"claude-haiku-4-5","content":[]}}));
    assert!(c.snapshot()["failure"].as_str().unwrap_or("").contains("inconsistent model identities"), "{}", c.snapshot()["failure"]);
}

#[test]
fn a_synthetic_api_error_keeps_the_engines_own_reason() {
    let words = "API Error: 503 codevalanche_llama_server_executable_missing";
    let mut c = bound("qwen3.8:27b");
    feed(&mut c, init("qwen3.8:27b"));
    let mut notice = assistant("synthetic-api-error", "<synthetic>", json!([{"type":"text","text":words}]));
    notice["error"] = json!("server_error");
    notice["is_api_error_message"] = json!(true);
    feed(&mut c, notice);
    feed(&mut c, json!({"type":"result","subtype":"success","is_error":true,"terminal_reason":"api_error","api_error_status":503,"session_id":SESSION,"result":words}));
    let s = c.snapshot();
    assert!(s["identityFailure"].is_null());
    assert_eq!(s["modelId"], "qwen3.8:27b");
    assert!(s["failure"].as_str().unwrap().contains("codevalanche_llama_server_executable_missing"));
    assert_eq!(s["success"], false);
}

#[test]
fn the_session_is_known_to_the_app_and_never_written_in_the_evidence() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, json!({"type":"result","is_error":false,"result":"ok","session_id":SESSION,
        "usage":{"input_tokens":11,"output_tokens":7,"cache_creation_input_tokens":13,"cache_read_input_tokens":17,"reasoning_output_tokens":19},
        "duration_ms":1234,"duration_api_ms":1111,"ttft_ms":222,"ttft_stream_ms":333,"time_to_request_ms":44,"time_to_request_from_spawn_ms":55,
        "num_turns":2,"stop_reason":SESSION,"warm_spare_claimed":false}));
    let s = c.snapshot();
    assert_eq!(s["sessionId"], SESSION);
    for (key, value) in [("inputTokens", 11), ("outputTokens", 7), ("cacheCreationInputTokens", 13), ("cacheReadInputTokens", 17),
        ("reasoningOutputTokens", 19), ("durationMs", 1234), ("durationApiMs", 1111), ("ttftMs", 222), ("ttftStreamMs", 333),
        ("timeToRequestMs", 44), ("timeToRequestFromSpawnMs", 55), ("numTurns", 2)] {
        assert_eq!(s["usage"][key].as_f64(), Some(f64::from(value)), "{key}");
    }
    assert!(s["usage"]["totalTokens"].is_null(), "a total the CLI did not give is not added up");
    assert_eq!(s["usage"]["stopReason"], "[codevalanche-provider-session-redacted]");
    assert!(!s["usage"].to_string().contains(SESSION) && !s["events"].to_string().contains(SESSION));
}

#[test]
fn the_answer_is_every_text_block_the_turn_wrote_and_a_result_it_never_streamed() {
    let mut c = Collector::new(json!({}));
    message(&mut c, "msg_1", "I'll read the config, then fix the port.");
    feed(&mut c, assistant("msg_1", "claude-sonnet-5", json!([{"type":"tool_use","id":"toolu_1","name":"Read","input":{"file_path":"a.ts"}}])));
    feed(&mut c, json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"ok"}]}}));
    message(&mut c, "msg_2", "Found it:\n\n```ts\nconst port = 3000\n```");
    message(&mut c, "msg_3", "Done.");
    // Claude Code's `result` is the last text block of the last message only.
    feed(&mut c, result("Done."));
    assert_eq!(c.snapshot()["answer"], "I'll read the config, then fix the port.\n\nFound it:\n\n```ts\nconst port = 3000\n```\n\nDone.");

    let mut c = Collector::new(json!({}));
    feed(&mut c, delta("Intermediate tool-loop commentary."));
    feed(&mut c, result("Final canonical answer."));
    assert_eq!(c.snapshot()["answer"], "Intermediate tool-loop commentary.\n\nFinal canonical answer.");
    assert_eq!(shown(&mut c), "Intermediate tool-loop commentary.");
}

#[test]
fn a_message_written_only_whole_is_shown_live_and_kept_once() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, assistant("msg_whole", "claude-sonnet-5", json!([{"type":"text","text":"Writing fixture.txt."},{"type":"tool_use","id":"toolu_w","name":"Write","input":{}}])));
    message(&mut c, "msg_end", "Wrote fixture.txt.");
    feed(&mut c, result("Wrote fixture.txt."));
    assert_eq!(c.snapshot()["answer"], "Writing fixture.txt.\n\nWrote fixture.txt.");
    assert_eq!(live_text(&mut c), [("msg_whole".into(), "Writing fixture.txt.".into()), ("msg_end".into(), "Wrote fixture.txt.".into())]);
}

#[test]
fn a_result_with_a_message_still_queued_is_a_boundary_and_every_turns_words_stay() {
    let mut c = bound("claude-sonnet-5");
    let queued = Rc::new(RefCell::new(1));
    let left = queued.clone();
    c.set_turn_result_policy(move |_| {
        let more = *left.borrow() > 0;
        *left.borrow_mut() -= 1;
        if more { TurnVerdict::Continue } else { TurnVerdict::Finish }
    });
    feed(&mut c, init("claude-sonnet-5"));
    message(&mut c, "msg_t1a", "First I checked the tests.");
    message(&mut c, "msg_t1b", "They pass.");
    feed(&mut c, result("They pass."));
    assert!(!c.has_terminal_outcome(), "a queued message keeps the run going");
    let mut finished = result("second answer");
    finished["usage"] = json!({"input_tokens":12,"output_tokens":6});
    feed(&mut c, finished);
    assert!(c.has_terminal_outcome());
    assert_eq!(c.snapshot()["answer"], "First I checked the tests.\n\nThey pass.\n\nsecond answer");

    // Stopped in the middle of the next turn: no whole frame, no result.
    let mut c = Collector::new(json!({}));
    c.set_turn_result_policy(|_| TurnVerdict::Continue);
    message(&mut c, "msg_1", "They pass.");
    feed(&mut c, result("They pass."));
    feed(&mut c, json!({"type":"stream_event","event":{"type":"message_start","message":{"id":"msg_2"}}}));
    feed(&mut c, delta("Now adding the second test, which covers"));
    c.finalize();
    assert_eq!(c.snapshot()["answer"], "They pass.\n\nNow adding the second test, which covers");
}

#[test]
fn a_retry_is_shown_with_the_engines_code_and_says_it_will_be_tried_again() {
    let mut c = bound("qwen3.8:27b");
    feed(&mut c, init("qwen3.8:27b"));
    feed(&mut c, json!({"type":"system","subtype":"api_retry","session_id":SESSION,"attempt":1,"status":503,
        "message":"codevalanche_llama_server_executable_missing: The managed llama-server executable is not configured (CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE)."}));
    let errors = transport_errors(&c);
    assert_eq!(errors.len(), 1, "{errors:?}");
    assert_eq!((&errors[0]["source"], &errors[0]["retryable"], &errors[0]["attempt"], &errors[0]["status"]), (&json!("claude_cli"), &json!(true), &json!(1), &json!(503)));
    assert_eq!(errors[0]["code"], "codevalanche_llama_server_executable_missing");
    assert!(errors[0]["reason"].as_str().unwrap().contains("HTTP 503"));
}

#[test]
fn a_terminal_error_is_not_retryable_and_keeps_the_clis_words_status_and_code() {
    let mut c = Collector::new(json!({}));
    feed(&mut c, init("qwen3.8:27b"));
    feed(&mut c, json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":SESSION,"status":503,
        "result":"codevalanche_llama_server_executable_missing: runtime executable missing"}));
    let errors = transport_errors(&c);
    assert_eq!(errors.len(), 1);
    assert_eq!(errors[0]["retryable"], false);
    assert_eq!(errors[0]["code"], "codevalanche_llama_server_executable_missing");

    let mut c = Collector::new(json!({}));
    feed(&mut c, json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":SESSION,
        "errors":["Stream idle timeout - partial response received","Retry budget exhausted"],"api_error_status":529,"api_error_code":"overloaded_error"}));
    assert_eq!(c.snapshot()["failure"], "Stream idle timeout - partial response received\nRetry budget exhausted · HTTP 529 · overloaded_error");
    assert!(c.is_failure_in_cli_words());
    let errors = transport_errors(&c);
    assert_eq!(errors.len(), 1);
    assert_eq!((&errors[0]["retryable"], &errors[0]["status"]), (&json!(false), &json!(529)));
    assert!(errors[0]["reason"].as_str().unwrap().contains("Stream idle timeout - partial response received"));
}

#[test]
fn an_error_result_is_the_failure_and_the_words_before_it_are_the_answer() {
    let words = r#"API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}"#;
    let mut c = Collector::new(json!({}));
    message(&mut c, "msg_1", "Looking at the build output.");
    feed(&mut c, json!({"type":"result","subtype":"success","is_error":true,"result":words,"session_id":SESSION}));
    assert_eq!(c.snapshot()["answer"], "Looking at the build output.");
    assert_eq!(c.snapshot()["failure"], words);
    assert!(c.is_failure_in_cli_words());
}

#[test]
fn a_turn_ended_by_its_own_limit_is_no_connection_error_and_gets_no_invented_sentence() {
    for subtype in ["error_max_turns", "error_max_budget_usd"] {
        let mut c = Collector::new(json!({}));
        message(&mut c, "msg_1", "Working through the list.");
        feed(&mut c, json!({"type":"result","subtype":subtype,"is_error":true,"num_turns":30,"session_id":SESSION}));
        assert!(transport_errors(&c).is_empty(), "{subtype}");
        assert_eq!(c.snapshot()["failure"], subtype);
        assert_eq!(c.snapshot()["answer"], "Working through the list.");
    }
}

#[test]
fn a_speed_is_shown_only_when_the_engine_measured_it() {
    let run = |usage: Value| {
        let mut c = Collector::new(json!({}));
        feed(&mut c, init("qwen3.8:27b"));
        let mut done = result("done");
        done["usage"] = usage;
        feed(&mut c, done);
        emitted(&c, "codevalanche.harness_generation_speed.v1")
    };
    let measured = run(json!({"input_tokens":1204,"output_tokens":96,"codevalanche":{"promptTokens":1204,"promptMs":3010,"predictedTokens":96,"predictedMs":4800}}));
    assert_eq!(measured.len(), 1);
    assert_eq!((&measured[0]["predictedTokens"], &measured[0]["predictedMs"]), (&json!(96), &json!(4800)));
    assert!(run(json!({"input_tokens":1204,"output_tokens":96})).is_empty());
}

#[test]
fn the_context_in_use_is_the_last_requests_input_with_its_cache_and_unknown_stays_unknown() {
    let run = |usage: Value| {
        let mut c = Collector::new(json!({}));
        feed(&mut c, init("opus"));
        let mut done = result("done");
        done["usage"] = usage;
        done["modelUsage"] = json!({"opus":{"contextWindow":200000}});
        feed(&mut c, done);
        c.snapshot()["context"].clone()
    };
    let context = run(json!({"input_tokens":900000,"iterations":[{"input_tokens":1},{"input_tokens":100000,"cache_read_input_tokens":50000,"cache_creation_input_tokens":10000}]}));
    assert_eq!(context, json!({"activeContextTokens":160000,"effectiveWindowTokens":200000}));
    assert!(run(Value::Null).is_null());
}

/// #54: a run launched on Claude Code's own setting reports the mode Claude names.
#[test]
fn the_permission_mode_claude_reports_is_told_only_when_the_app_chose_none() {
    let reported = |options: Value, mode: Value| {
        let mut c = Collector::new(options);
        let mut frame = init("claude-sonnet-5");
        frame["permissionMode"] = mode;
        feed(&mut c, frame);
        emitted(&c, "codevalanche.harness_permission_mode.v1").iter().map(|m| (m["harnessId"].clone(), m["modeId"].clone())).collect::<Vec<_>>()
    };
    assert_eq!(reported(json!({"launchPermissionMode":null}), json!("acceptEdits")), [(json!("claude-code"), json!("acceptEdits"))]);
    assert_eq!(reported(json!({"launchPermissionMode":"codevalanche:harness-default"}), json!("default")), [(json!("claude-code"), json!("default"))]);
    assert!(reported(json!({"launchPermissionMode":"plan"}), json!("plan")).is_empty());
    assert!(reported(json!({}), json!("acceptEdits")).is_empty());
    assert!(reported(json!({"launchPermissionMode":null}), json!(42)).is_empty());
}

#[test]
fn a_question_keeps_its_choices_and_a_second_different_one_joins_the_same_card() {
    let ask = |header: &str, question: &str, options: [&str; 2]| json!({"header":header,"question":question,"multiSelect":false,
        "options":options.map(|label| json!({"label":label,"description":format!("Use {label}.")}))});
    let tool = |id: &str, questions: Value| assistant(id, "claude-sonnet-4-5", json!([{"type":"tool_use","id":id,"name":"AskUserQuestion","input":{"questions":questions}}]));
    let framework = ask("Framework", "Which framework should I use?", ["React", "Vue"]);
    let mut c = Collector::new(json!({}));
    feed(&mut c, tool("ask_native_1", json!([framework])));
    let first = json!({"id":"question_1","header":"Framework","prompt":"Which framework should I use?","multiSelect":false,"allowOther":true,"options":[
        {"id":"option_1","label":"React","description":"Use React."},{"id":"option_2","label":"Vue","description":"Use Vue."}]});
    assert_eq!(c.snapshot()["question"], json!({"requestId":"ask_native_1","questions":[first]}));

    feed(&mut c, tool("ask_native_2", json!([ask("Database", "Which database?", ["SQLite", "Postgres"])])));
    // The same question asked again is one question on the card, in its latest form.
    feed(&mut c, tool("ask_native_3", json!([ask("Framework", "Which framework should I use?", ["React", "Svelte"])])));
    let card = c.snapshot()["question"].clone();
    assert_eq!(card["requestId"], "ask_native_3");
    let rows = card["questions"].as_array().unwrap().iter().map(|q| {
        let labels = q["options"].as_array().unwrap().iter().map(|o| o["label"].as_str().unwrap()).collect::<Vec<_>>().join("/");
        format!("{} {} {labels}", q["id"].as_str().unwrap(), q["prompt"].as_str().unwrap())
    });
    assert_eq!(rows.collect::<Vec<_>>(), ["question_1 Which database? SQLite/Postgres", "question_2 Which framework should I use? React/Svelte"]);
    assert!(c.snapshot()["failure"].is_null());
}

#[test]
fn an_eight_mib_line_in_three_kib_pieces_is_read_as_if_it_came_whole() {
    let big = "x".repeat(8 * 1024 * 1024);
    let text = format!("{}\r\n\n{}\n{}\n{}", init("claude-opus-5"), delta(&big), delta(" short"), delta(" unended"));
    let mut whole = bound("claude-opus-5");
    whole.ingest_stdout(&text);
    whole.finalize();
    let mut pieces = bound("claude-opus-5");
    let started = std::time::Instant::now();
    for piece in text.as_bytes().chunks(3072) {
        pieces.ingest_stdout(std::str::from_utf8(piece).unwrap());
    }
    let elapsed = started.elapsed();
    pieces.finalize();
    // Appending to a held line and searching all of it again took minutes here.
    assert!(elapsed.as_secs() < 20, "{elapsed:?}");
    assert_eq!(pieces.snapshot()["answer"].as_str().unwrap(), format!("{big} short unended"));
    assert_eq!(pieces.snapshot()["answer"], whole.snapshot()["answer"]);
    assert_eq!(pieces.events().len(), whole.events().len());
}

/// A newer CLI may change a field's shape or add a frame: nothing is answered
/// from it, and the words around it still arrive.
#[test]
fn frames_of_an_unknown_shape_say_nothing_and_never_end_the_turn() {
    let mut c = bound("claude-sonnet-5");
    feed(&mut c, init("claude-sonnet-5"));
    message(&mut c, "m1", "before.");
    for frame in [
        json!(null),
        json!([]),
        json!({"type":""}),
        json!({"type":"assistant","session_id":SESSION,"message":{"model":"claude-sonnet-5","content":[{"type":"text","text":6}]}}),
        json!({"type":"stream_event","event":[]}),
        json!({"type":"rate_limit_event","rate_limit_info":[]}),
        json!({"type":"future_vendor_frame","full_text":"never shown","extension":{"nested":[{"text":"never shown"}]}}),
    ] {
        feed(&mut c, frame);
    }
    c.ingest_stdout("not json at all\n");
    assert!(c.snapshot()["identityFailure"].is_null());
    assert!(transport_errors(&c).is_empty(), "{:?}", transport_errors(&c));
    message(&mut c, "m2", "after.");
    feed(&mut c, result("after."));
    assert_eq!(c.snapshot()["terminal"], true, "{}", c.snapshot());
    let shown = shown(&mut c);
    assert!(shown.contains("before.") && shown.contains("after.") && !shown.contains("never shown"), "{shown}");
}
