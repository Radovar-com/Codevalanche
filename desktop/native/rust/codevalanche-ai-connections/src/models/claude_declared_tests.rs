//! The Claude list follows what the installed Claude Code declares: a model it
//! names is offered even when this build has never heard of it.
use super::project_claude_declarations;
use serde_json::{json, Value};

/// Rows as Claude Code 2.1.353 answered `initialize` on 22 Dec 2026 (`opus` and
/// `sonnet` renamed to versions no build ships).
fn declared() -> Value {
    json!({"models":[
        {"value":"default","resolvedModel":"claude-opus-9-1","displayName":"Default (recommended)","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
        {"value":"opus","resolvedModel":"claude-opus-9-1","displayName":"Opus 9.1","supportsEffort":true,"supportedEffortLevels":["low","medium","high","xhigh","max"]},
        {"value":"sonnet[1m]","resolvedModel":"claude-sonnet-9-1[1m]","displayName":"Sonnet (1M context)","supportsEffort":true,"supportedEffortLevels":["low","medium","high"]},
        {"value":"claude-haiku-4-5-20251001","resolvedModel":"claude-haiku-4-5-20251001","displayName":"Haiku 4.5","supportsThinkingOff":true},
        {"value":"claude-opus-4-6","resolvedModel":"claude-opus-4-6","displayName":"Opus 4.6","supportsEffort":true,"supportedEffortLevels":["low","medium","high","max"]},
        {"value":"claude-newfamily-1","resolvedModel":"claude-newfamily-1","displayName":"Newfamily 1"},
        {"value":"claude-bad id","resolvedModel":"claude-bad id","displayName":"Refused"},
        {"value":"gpt-6","resolvedModel":"gpt-6","displayName":"Refused"}
    ],"settings":{"applied":{"ultracodeAvailable":true}}})
}
fn shipped() -> Vec<Value> {
    let row = |id: &str, label: &str, efforts: Value| json!({"id":id,"label":label,"providerId":"anthropic-cli","isLocalOfflineCapable":false,"isStaticPlaceholder":false,"reasoningEfforts":efforts,"defaultReasoningEffort":null});
    vec![
        row("claude:claude-haiku-4-5-20251001", "Haiku 4.5", json!([])),
        row("claude:claude-opus-5-5", "Opus 5.5", json!(["low", "high"])),
    ]
}
fn find<'a>(rows: &'a [Value], id: &str) -> Option<&'a Value> {
    rows.iter().find(|row| row["id"] == id)
}

#[test]
fn a_model_the_cli_declares_is_offered_without_an_app_release() {
    let rows = project_claude_declarations(&shipped(), &declared()).unwrap();
    for (id, label, efforts) in [
        ("claude:claude-opus-9-1", "Opus 9.1", json!(["low", "medium", "high", "xhigh", "max", "ultracode"])),
        ("claude:claude-sonnet-9-1", "Sonnet 9.1", json!(["low", "medium", "high"])),
        ("claude:claude-opus-4-6", "Opus 4.6", json!(["low", "medium", "high", "max"])),
        ("claude:claude-newfamily-1", "Newfamily 1", json!([])),
    ] {
        let row = find(&rows, id).unwrap_or_else(|| panic!("{id} is missing"));
        assert_eq!(row["label"], label);
        assert_eq!(row["reasoningEfforts"], efforts, "{id}");
        assert_eq!(row["descriptorSource"], "live-discovery", "{id}");
        assert_ne!(row["storedOnly"], true, "{id}");
        assert_eq!(row["providerId"], "anthropic-cli");
    }
    assert!(!rows.iter().any(|row| row["label"] == "Refused"));
}

#[test]
fn a_shipped_row_says_whether_the_cli_declared_it_and_an_alias_never_doubles() {
    let rows = project_claude_declarations(&shipped(), &declared()).unwrap();
    assert_eq!(find(&rows, "claude:claude-haiku-4-5-20251001").unwrap()["descriptorSource"], "live-discovery");
    assert_eq!(find(&rows, "claude:claude-opus-5-5").unwrap()["descriptorSource"], "static-snapshot");
    for alias in ["claude:opus", "claude:sonnet[1m]"] {
        assert_eq!(find(&rows, alias).unwrap()["storedOnly"], true, "{alias}");
    }
    let mut ids = rows.iter().map(|row| row["id"].as_str().unwrap()).collect::<Vec<_>>();
    let total = ids.len();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), total);
}

/// Someone who never chose a model starts on the first row that runs. It was
/// Haiku 4.5 for every account, whatever Claude Code itself starts on.
#[test]
fn the_list_opens_on_the_model_claude_code_starts_on() {
    let first = |declared: &Value| project_claude_declarations(&shipped(), declared).unwrap()[0]["id"].clone();
    assert_eq!(first(&declared()), "claude:claude-opus-9-1", "a model this build does not ship");
    assert_eq!(
        first(&json!({"models":[{"value":"sonnet","resolvedModel":"claude-sonnet-5-6"},{"value":"default","resolvedModel":"claude-opus-5-5[1m]"}]})),
        "claude:claude-opus-5-5",
        "a shipped one, wherever the CLI lists it"
    );
    assert_eq!(first(&json!({"models":[{"value":"claude-opus-5-5"},{"value":"claude-haiku-4-5-20251001"}]})), "claude:claude-opus-5-5", "no default declared");
    assert_eq!(first(&json!({"models":[]})), "claude:claude-haiku-4-5-20251001", "nothing declared keeps the shipped order");
}

#[test]
fn the_shipped_list_does_not_open_on_an_old_small_model() {
    let catalog: Value = serde_json::from_str(include_str!("shipped-catalog.json")).unwrap();
    let first = catalog["models"].as_array().unwrap().iter().find(|row| row["providerId"] == "anthropic-cli").unwrap();
    assert_eq!(first["id"], "claude:claude-opus-5-6");
}
