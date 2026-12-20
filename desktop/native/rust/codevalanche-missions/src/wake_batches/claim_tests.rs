use super::ToolClaim;
use crate::engine_tests::{setup, WS};
use serde_json::json;

#[test]
fn partial_start_transfers_the_original_key_and_refuses_a_late_result() {
    let dir = tempfile::tempdir().unwrap();
    let (m, _) = setup(&dir);
    let claim = |run: &str, keys: &[String]| {
        m.store.claim_tool_call(WS, "batch", run, "missions_start_agents", keys).unwrap()
    };
    let keys = ["new".to_owned(), "first".to_owned()];
    assert_eq!(claim("a", &keys[1..]), ToolClaim::Mine);
    assert_eq!(claim("a", &keys[1..]), ToolClaim::Unknown);
    let saved = json!({"partial":true,"agents":[{"id":"one"}]});
    m.store.finish_tool_call("first", "a", Some(&saved)).unwrap();
    let takeover = ToolClaim::TakeOver { key: "first".into(), agents: vec![json!({"id":"one"})] };
    assert_eq!(claim("b", &keys), takeover);
    m.store.finish_tool_call("first", "a", Some(&json!({"late":true}))).unwrap();
    assert_eq!(claim("b", &keys), takeover);
    let done = json!({"ok":true,"agents":[{"id":"one"},{"id":"two"}]});
    m.store.finish_tool_call("first", "b", Some(&done)).unwrap();
    assert_eq!(claim("c", &keys), ToolClaim::Done(done));
}
