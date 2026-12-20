use super::CompactionOptions;
use crate::{steps::route::respond, JournalConfig, RuntimeStore};
use serde_json::{json, Value};

#[test]
fn producer_generation_reopens_in_steps_with_resend_and_stop_facts() {
    let dir = tempfile::tempdir_in(std::env::var_os("FN3_TEST_ROOT").unwrap()).unwrap();
    let ts = "2026-01-01T00:00:00Z";
    let open = || {
        RuntimeStore::open(JournalConfig {
            root_dir: dir.path().join("journal"),
            owner_id: "synthetic".into(),
            external_key: None,
            created_at: ts.into(),
        })
        .unwrap()
    };
    let store = open();
    let run = "stopped";
    let append = |kind, p| {
        store.append(run, kind, &p, ts).unwrap();
    };
    append(
        "run.started",
        json!({"actor":{"id":"u","kind":"local_user"},"workspace":{"id":"w"},"permissionSnapshot":[]}),
    );
    let tool = json!({"toolCallId":"agent","capabilityId":"external_agent.run","providerId":"claude-cli"});
    let mut request = tool.clone();
    request["input"] = json!({"prompt":"original request","selectedModelId":"synthetic"});
    request["cancelPolicy"] = json!("reversible");
    append("tool.requested", request);
    append("tool.started", tool.clone());
    let mut plan = tool.clone();
    plan["chunk"] = json!(r#"{"format":"codevalanche.agent_plan.v1","planId":"plan","steps":[]}"#);
    let structured = r#"{"type":"assistant","message":{"content":[{"type":"text","text":"original step"}]}}"#;
    let mut message = tool.clone();
    message["chunk"] = json!(structured);
    append("tool.stdout", plan);
    append("tool.stdout", message);
    let mut counter = tool.clone();
    counter["kind"] = json!("stream_json");
    for n in 0..64 {
        counter["content"] = json!(json!({
            "type":"system","subtype":"thinking_tokens","tokens":n,
            "session_id":"11111111-1111-4111-8111-111111111111","parent_tool_use_id":null
        }).to_string());
        append("evidence.added", counter.clone());
    }
    counter["content"] = json!(json!({
        "type":"system","subtype":"status","status":"requesting",
        "session_id":"11111111-1111-4111-8111-111111111111",
        "uuid":"22222222-2222-4222-8222-222222222222"
    }).to_string());
    append("evidence.added", counter.clone());
    // A counter-shaped extension can carry data the retention policy does
    // not understand. Archive its bytes and preserve them during cleanup.
    counter["content"] = json!(json!({
        "type":"system","subtype":"thinking_tokens","tokens":64,
        "message":"Keep unknown frame content"
    }).to_string());
    append("evidence.added", counter);
    let mut result = tool;
    result["output"] = json!({"assistantMessage":"partial answer","stdout":structured});
    append("tool.resolved", result);
    append("run.cancel.requested", json!({"reason":"user"}));
    append("run.cancelled", json!({"summary":"stopped"}));
    let expected = store.read_run_full(run).unwrap();
    let options = CompactionOptions {
        force: true,
        ..Default::default()
    };
    assert_eq!(store.compact_journal(options.clone()).unwrap().reason, "archived");
    let steps = |s: &RuntimeStore| {
        let response = respond(s, run, &[]).unwrap();
        assert_eq!(response.status, 200);
        serde_json::from_slice::<Value>(&response.body).unwrap()["steps"].clone()
    };
    let expected_steps = steps(&store);
    assert!(expected_steps.get("detailsExpired").is_none());
    assert_eq!(
        store
            .compact_journal(CompactionOptions {
                threshold_bytes: 1,
                ..options
            })
            .unwrap()
            .reason,
        "archive_details_expired"
    );
    drop(store);
    let reopened = open();
    let history = reopened.read_run_full(run).unwrap();
    assert_eq!(expected.len(), history.len());
    for (before, after) in expected.iter().zip(&history) {
        if before["kind"] == "evidence.added"
            && !before["payload"]["content"].as_str().unwrap().contains("Keep unknown frame content")
        {
            assert_eq!(before["seq"], after["seq"]);
            assert_eq!(after["payload"]["content"], "");
        } else {
            assert_eq!(before, after);
        }
    }
    let mut actual_steps = steps(&reopened);
    assert_eq!(actual_steps.as_object_mut().unwrap().remove("detailsExpired"), Some(json!(true)));
    assert_eq!(actual_steps, expected_steps);
}
