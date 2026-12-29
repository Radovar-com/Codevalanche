//! The person's own OpenAI-compatible endpoint against the frozen answers.
use super::*;
use compatible_cloud::{endpoint::normalize_base_url, project};
use serde_json::json;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/compatible-cloud-node.json"));

#[test]
fn every_frozen_exchange_is_answered_the_same() {
    let fixture: Value = serde_json::from_str(&text_replay::with_changes(FIXTURE, "compatible-cloud-node.json")).unwrap();
    // These rows were taken in their own shape; the replay reads the shared one.
    let exchanges: Vec<Value> = fixture["rows"].as_array().unwrap().iter().map(|row| {
        let script = &row["script"];
        let body = if script["json"].is_null() { script["text"].clone() } else { json!(script["json"].to_string()) };
        let requests: Vec<Value> = row["requests"].as_array().unwrap().iter().map(|request| json!({
            "url": request["url"], "method": request["method"], "body": request["body"],
            "headers": {"authorization": request["authorization"], "content-type": request["contentType"]},
        })).collect();
        let mut outcome = row["outcome"].clone();
        if let Some(mut partial) = outcome.get("partial").cloned() {
            partial["name"] = json!("TextModelPartialOutputError");
            partial["message"] = json!("");
            outcome = json!({"error": partial});
        }
        json!({
            "direct": true, "name": row["name"], "options": row["options"], "observe": row["stream"], "frames": row["setup"]["frames"], "requests": requests, "deltas": row["deltas"], "outcome": outcome,
            "served": {
                "status": script["status"], "headers": script["headers"], "body": body, "chunks": script["chunks"], "fence": script["fenceInFetch"],
                "throws": if script["throwInFetch"] == true { json!("plain") } else { Value::Null },
            },
        })
    }).collect();
    text_replay::replay_value(json!({"frames": [fixture["initial"]], "exchanges": exchanges}), |_| ("", String::new(), String::new()));
}

#[test]
fn every_frozen_address_and_redaction_is_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    for row in fixture["endpoints"].as_array().unwrap() {
        match normalize_base_url(row["value"].as_str()) {
            Ok(address) => assert_eq!(row["ok"], address, "{row}"),
            Err(code) => assert_eq!(row["error"], code, "{row}"),
        }
    }
    let key = fixture["redaction"]["key"].as_str().unwrap();
    let wrong: Vec<String> = fixture["redaction"]["rows"].as_array().unwrap().iter().filter_map(|row| {
        let text = row["text"].as_str().unwrap();
        let native = json!({"lines": project::lines(text, key), "plain": project::plain(text, key)});
        (row["lines"] != native["lines"] || row["plain"] != native["plain"]).then(|| format!("{row}\n  native {native}"))
    }).collect();
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[test]
fn every_frozen_capability_refusal_and_count_is_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let models = text_replay::offline();
    let code = |error: TextError| if let TextError::Code(code) = error { code } else { panic!("{error:?}") };
    let frozen = &fixture["invokers"];
    assert_eq!(frozen["jsonSchema"]["error"], code(models.cloud.invoke_json_schema()));
    assert_eq!(frozen["toolCalling"]["error"], code(models.cloud.invoke_tool_calling()));
    for row in frozen["tokens"].as_array().unwrap() {
        assert_eq!(row["count"], models.cloud.count_tokens(row["text"].as_str().unwrap()), "{row}");
    }
}
