//! The tokens of a run are those of every turn Claude Code ran for it.
use codevalanche_claude_adapter::{Collector, StreamFlow};
use serde_json::{json, Value};

const SESSION: &str = "11111111-1111-4111-8111-111111111111";

fn collector() -> Collector {
    let mut collector = Collector::new(json!({}));
    // As in a run: a result with work still going does not end it.
    let mut flow = StreamFlow::new(false, false);
    collector.set_turn_result_policy(move |state| flow.on_turn_result(state, 0));
    feed(&mut collector, json!({"type":"system","subtype":"init","session_id":SESSION,"model":"fixture-model"}));
    collector
}
fn feed(collector: &mut Collector, frame: Value) {
    collector.ingest_stdout(&format!("{frame}\n"));
}
/// A helper still going: the run waits for it past the first result.
fn helper_working(collector: &mut Collector) {
    feed(collector, json!({"type":"system","subtype":"task_started","task_id":"background","is_backgrounded":true,"task_type":"local_agent"}));
}
/// A `result` as Claude Code 2.1.357 writes it: `usage` is the main
/// conversation's, `model_usage_since_last_result` also has its helpers.
fn result(input: u64, output: u64, helpers: Option<u64>) -> Value {
    let mut frame = json!({"type":"result","subtype":"success","is_error":false,"num_turns":1,"result":"answer","session_id":SESSION,
        "usage":{"input_tokens":input,"output_tokens":output,"cache_read_input_tokens":10,"cache_creation_input_tokens":0}});
    if let Some(helpers) = helpers {
        frame["model_usage_since_last_result"] = json!({
            "main": {"inputTokens":input,"outputTokens":output,"cacheReadInputTokens":10,"cacheCreationInputTokens":0},
            "small": {"inputTokens":helpers,"outputTokens":1,"cacheReadInputTokens":0,"cacheCreationInputTokens":0},
        });
    }
    frame
}

#[test]
fn every_result_of_a_run_counts_not_only_the_last() {
    let mut run = collector();
    helper_working(&mut run);
    feed(&mut run, result(300, 21, Some(500)));
    feed(&mut run, result(40, 2, Some(0)));
    let usage = run.snapshot()["usage"].clone();
    assert_eq!((&usage["inputTokens"], &usage["outputTokens"], &usage["cacheReadInputTokens"]), (&json!(340.0), &json!(23.0), &json!(20.0)));
    assert_eq!(usage["withHelpers"], json!({"inputTokens":840.0,"outputTokens":25.0,"cacheReadInputTokens":20.0,"cacheCreationInputTokens":0.0}));
}

#[test]
fn a_result_sent_again_counts_once_and_an_equal_one_counts_too() {
    let named = |uuid: &str| {
        let mut frame = result(150, 21, Some(5));
        frame["uuid"] = json!(uuid);
        frame
    };
    let (first, second) = (named("22222222-2222-4222-8222-222222222222"), named("33333333-3333-4333-8333-333333333333"));
    let mut run = collector();
    helper_working(&mut run);
    feed(&mut run, first.clone());
    feed(&mut run, first.clone());
    let once = run.snapshot();
    assert_eq!((&once["usage"]["inputTokens"], &once["usage"]["withHelpers"]["inputTokens"], &once["turnCount"]), (&json!(150.0), &json!(155), &json!(1)));
    assert_eq!(run.take_usage_rows().len(), 1);
    assert_eq!(run.late_usage(&first)["inputTokens"], json!(150.0));
    // Another turn with the very same numbers is another turn.
    assert_eq!(run.late_usage(&second)["inputTokens"], json!(300.0));
    assert_eq!(run.late_usage(&second)["inputTokens"], json!(300.0));
    assert_eq!(run.late_usage(&first)["inputTokens"], json!(300.0));
    // Without an id nothing says it is the same one: no real use is dropped.
    run.late_usage(&result(150, 21, Some(5)));
    assert_eq!(run.late_usage(&result(150, 21, Some(5)))["inputTokens"], json!(600.0));
}

#[test]
fn a_version_that_does_not_count_the_helpers_never_claims_it_did() {
    let mut run = collector();
    helper_working(&mut run);
    feed(&mut run, result(300, 21, None));
    feed(&mut run, result(40, 2, Some(7)));
    let usage = run.snapshot()["usage"].clone();
    assert_eq!(usage["inputTokens"], json!(340.0));
    assert!(usage.get("withHelpers").is_none(), "{usage}");
}

#[test]
fn a_stopped_turn_s_own_result_adds_its_tokens_and_changes_nothing_else() {
    let mut run = collector();
    helper_working(&mut run);
    feed(&mut run, result(300, 21, Some(0)));
    let before = run.snapshot();
    let usage = run.late_usage(&result(40, 2, Some(5)));
    assert_eq!((&usage["inputTokens"], &usage["withHelpers"]["inputTokens"]), (&json!(340.0), &json!(345.0)));
    let after = run.snapshot();
    assert_eq!((&before["answer"], &before["turnCount"], &before["terminal"]), (&after["answer"], &after["turnCount"], &after["terminal"]));
}
