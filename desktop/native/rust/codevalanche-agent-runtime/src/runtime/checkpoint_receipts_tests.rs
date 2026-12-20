use super::*;

fn fixture() -> Value {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/fixtures/fn3-agent-runtime/checkpoint-receipts-node.json"
    );
    serde_json::from_str(&std::fs::read_to_string(path).expect("node fixture")).expect("fixture json")
}

#[test]
fn the_fixture_covers_partial_and_corrupt_and_unavailable() {
    let fixture = fixture();
    let states: Vec<String> = fixture["cases"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|c| ["toolApproval", "runtimeGeneration", "mcpOperations"].map(|k| c["expected"][k]["state"].to_string()))
        .collect();
    for state in ["\"partial\"", "\"corrupt\"", "\"not-collected\""] {
        assert!(states.iter().any(|s| s == state), "{state} not covered");
    }
}

#[test]
fn budget_updates_classify_as_usage() {
    let events = vec![
        json!({"runId":"r1","seq":1,"kind":"run.started","payload":{"workspace":{"rootRef":"local:/w"}}}),
        json!({"runId":"r1","seq":2,"kind":"budget.updated","payload":{}}),
    ];
    let classified = classify("r1", &events);
    assert!(classified.usage_budget && !classified.tool_approval && !classified.mcp_operations);
    assert_eq!(classified.artifact["itemCount"], 2);
}

#[test]
fn canonical_json_sorts_keys_like_locale_compare_at_every_depth() {
    let value = json!({"b":1,"a":{"z":[{"y":true,"x":null}],"_":"é\n"},"B":2});
    // localeCompare puts `_` first and case-folds before code points.
    assert_eq!(canonical_json(&value), r#"{"a":{"_":"é\n","z":[{"x":null,"y":true}]},"b":1,"B":2}"#);
}

#[test]
fn roots_normalize_as_node_does() {
    assert_eq!(normalize_root("/a//b/./c/../").as_deref(), Some("posix:/a/b"));
    assert_eq!(normalize_root("/").as_deref(), Some("posix:/"));
    assert_eq!(normalize_root(" C:\\Users\\X\\ ").as_deref(), Some("windows:c:/users/x"));
    assert_eq!(normalize_root("c:/").as_deref(), Some("windows:c:/"));
    assert_eq!(normalize_root("\\\\srv\\share\\p\\..").as_deref(), Some("windows://srv/share/"));
    assert_eq!(normalize_root("relative/path"), None);
    assert_eq!(normalize_root("   "), None);
}
