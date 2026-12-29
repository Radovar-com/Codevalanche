//! "A command holds the turn": the row the person reads while a long command runs.
use codevalanche_claude_adapter::Collector;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};

fn system(mut frame: Value) -> String {
    frame["type"] = json!("system");
    format!("{frame}\n")
}
fn started(id: &str) -> String {
    system(json!({"subtype":"task_started","task_id":id,"task_type":"local_bash","is_backgrounded":false,"description":"node server.mjs --key fixture-secret"}))
}
fn told(c: &Collector) -> Vec<Value> {
    c.events().iter().filter(|e| e["content"]["format"] == "codevalanche.harness_background_work.v1").map(|e| e["content"].clone()).collect()
}
fn states(c: &Collector) -> Vec<String> {
    told(c).iter().map(|e| e["state"].as_str().unwrap().to_owned()).collect()
}

#[test]
fn a_command_that_holds_the_turn_is_named_once_and_its_end_too() {
    static NOW: AtomicU64 = AtomicU64::new(1_000);
    let mut c = Collector::with_clock(json!({"knownSecrets":["fixture-secret"]}), || NOW.load(Ordering::SeqCst));
    let at = |c: &mut Collector, ms: u64| { NOW.store(1_000 + ms, Ordering::SeqCst); c.poll_delta_window(); };
    c.ingest_stdout(&started("cmd-1"));
    at(&mut c, 0);
    at(&mut c, 74_999);
    assert!(told(&c).is_empty(), "a command of a minute needs no word");
    at(&mut c, 75_000);
    at(&mut c, 110_000);
    let seen = told(&c);
    assert_eq!(seen.len(), 1, "{seen:?}");
    assert_eq!((&seen[0]["source"], &seen[0]["state"], &seen[0]["taskCount"], &seen[0]["tasks"][0]["id"]),
        (&json!("claude_cli"), &json!("foreground_command"), &json!(1), &json!("cmd-1")));
    let description = seen[0]["tasks"][0]["description"].as_str().unwrap();
    assert!(description.starts_with("node server.mjs") && !description.contains("fixture-secret"), "{description}");
    c.ingest_stdout(&system(json!({"subtype":"task_updated","task_id":"cmd-1","patch":{"is_backgrounded":true}})));
    at(&mut c, 110_001);
    at(&mut c, 110_002);
    // The exact line, byte for byte: saved runs hold it too.
    assert_eq!(told(&c)[1].to_string(), concat!(r#"{"format":"codevalanche.harness_background_work.v1","source":"claude_cli","#,
        r#""state":"foreground_command_ended","taskCount":0,"tasks":[{"id":"ID","description":null}]}"#).replace("ID", told(&c)[0]["tasks"][0]["id"].as_str().unwrap()));
    assert_eq!(states(&c), ["foreground_command", "foreground_command_ended"]);
    // The next one is timed from its own start.
    c.ingest_stdout(&started("cmd-2"));
    at(&mut c, 120_000);
    at(&mut c, 190_000);
    assert_eq!(states(&c).len(), 2);
    at(&mut c, 195_000);
    assert_eq!(told(&c)[2]["tasks"][0]["id"], "cmd-2");
}

#[test]
fn a_command_that_ended_in_time_and_a_turn_that_is_over_say_nothing() {
    static NOW: AtomicU64 = AtomicU64::new(1_000);
    let mut c = Collector::with_clock(json!({}), || NOW.load(Ordering::SeqCst));
    c.ingest_stdout(&started("quick"));
    c.poll_delta_window();
    c.ingest_stdout(&system(json!({"subtype":"task_notification","task_id":"quick","status":"completed"})));
    NOW.store(200_000, Ordering::SeqCst);
    c.poll_delta_window();
    c.ingest_stdout(&started("left"));
    c.poll_delta_window();
    c.ingest_stdout("{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"result\":\"done\"}\n");
    NOW.store(400_000, Ordering::SeqCst);
    c.poll_delta_window();
    assert!(told(&c).is_empty(), "{:?}", told(&c));
}
