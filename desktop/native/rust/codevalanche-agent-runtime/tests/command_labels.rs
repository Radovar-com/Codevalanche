//! A command in the list of steps keeps its words, and a password written in it does not show.
use codevalanche_agent_runtime::steps::fold_run_steps;
use serde_json::{json, Value};

fn label(command: &str) -> (String, String) {
    let line = json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex","eventType":"item/completed","raw":{"type":"item/completed",
        "item":{"id":"quote_fixture","type":"commandExecution","command":command,"status":"completed","aggregatedOutput":"done\n","exitCode":0}}})
    .to_string();
    let tool = json!({"toolCallId":"external_quote","capabilityId":"external_agent.run","providerId":"external-agent"});
    let with = |more: Value| {
        let mut payload = tool.clone();
        payload.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        payload
    };
    let events: Vec<Value> = [
        ("run.started", json!({"actor":{"id":"local-user","kind":"local_user"},"workspace":{"id":"quote_fixture","rootRef":"local:C:/r08-quote-fixture"},"permissionSnapshot":[]})),
        ("tool.requested", with(json!({"input":{"prompt":"Inspect fixture"}}))),
        ("tool.started", tool.clone()),
        ("evidence.added", with(json!({"kind":"stream_json","content":line}))),
        ("tool.resolved", with(json!({"output":{"assistantMessage":"Done."}}))),
    ]
    .into_iter()
    .enumerate()
    .map(|(at, (kind, payload))| json!({"v":1,"runId":"run_quote","seq":at + 1,"ts":"2026-10-02T15:30:00.000Z","kind":kind,"payloadV":1,"payload":payload}))
    .collect();
    let steps = serde_json::to_value(fold_run_steps(&events).unwrap()).unwrap();
    let rows = steps["steps"].as_array().unwrap();
    assert_eq!(rows.len(), 1, "{steps}");
    assert_eq!(rows[0]["status"], "done");
    (rows[0]["label"].as_str().unwrap().to_owned(), steps.to_string())
}

#[test]
fn a_search_for_an_empty_password_stays_whole_and_a_real_one_is_hidden() {
    for command in [r#"findstr /n "password=" config.ini"#, r#"grep -rn "API_KEY=" .env.example"#] {
        assert_eq!(label(command).0, command);
    }
    for command in [r#"bash -lc "export DB_PASSWORD=\"syntheticCanaryValue\"""#, "API_TOKEN=syntheticCanaryValue npm run deploy"] {
        let (label, steps) = label(command);
        assert!(!steps.contains("syntheticCanaryValue"), "{steps}");
        assert!(label.contains("DB_PASSWORD=") || label.contains("API_TOKEN="), "{label}");
    }
}
