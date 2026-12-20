//! Structural composer facts and the incumbent small-action fallback policy.
use serde_json::{json, Value};
pub fn parse(body: &str) -> Option<Value> {
    if body.encode_utf16().count() > 512 {
        return None;
    }
    let value: Value = serde_json::from_str(body).ok()?;
    let object = value.as_object()?;
    if object.len() != 3
        || !matches!(
            value["tests"].as_str(),
            Some("failed" | "passed" | "unknown")
        )
    {
        return None;
    }
    Some(
        json!({"tests":value["tests"],"changed":value["changed"].as_bool()?,"failed":value["failed"].as_bool()?}),
    )
}
pub fn rule(facts: &Value) -> &'static str {
    if facts["tests"] == "failed" {
        "fix_tests"
    } else if facts["failed"] == true {
        "review"
    } else if facts["changed"] == true {
        if facts["tests"] == "passed" {
            "commit"
        } else {
            "run_tests"
        }
    } else {
        "review"
    }
}
pub fn resolve(facts: &Value, predicted: &Value) -> &'static str {
    if predicted == "commit"
        && (facts["tests"] != "passed" || facts["changed"] != true || facts["failed"] == true)
    {
        return rule(facts);
    }
    match predicted.as_str() {
        Some("fix_tests") => "fix_tests",
        Some("run_tests") => "run_tests",
        Some("commit") => "commit",
        Some("review") => "review",
        _ => rule(facts),
    }
}
pub fn availability(preference: Option<bool>, tags: &[String]) -> Value {
    json!({"installed":!tags.is_empty(),"enabled":!tags.is_empty()&&preference!=Some(false)})
}
