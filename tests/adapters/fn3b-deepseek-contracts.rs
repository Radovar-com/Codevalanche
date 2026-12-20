use codevalanche_deepseek_launcher::{
    model_tag, permission_mode, safe_child_environment, DeepseekProjection,
};
use serde_json::json;

#[test]
fn only_local_selected_model_ids_are_forwarded_without_rewriting() {
    assert_eq!(
        model_tag(Some(" creator-local: qwen:small ")),
        Some("qwen:small".into())
    );
    assert_eq!(model_tag(Some("grok-build:a:b")), Some("a:b".into()));
    for input in [
        None,
        Some("creator-local: "),
        Some("openai:gpt"),
        Some("qwen:small"),
    ] {
        assert_eq!(model_tag(input), None);
    }
}

#[test]
fn permission_mode_does_not_preanswer_tool_questions() {
    assert_eq!(permission_mode(Some("full")), "danger-full-access");
    assert_eq!(permission_mode(Some("edit")), "workspace-write");
    assert_eq!(permission_mode(Some("auto")), "workspace-write");
    assert_eq!(permission_mode(Some("unknown")), "read-only");
}

#[test]
fn windows_overlay_strips_app_values_preserves_user_values_and_has_one_dsh_spelling() {
    let env = json!({"Path":"test-bin", "CUSTOM_VARIABLE":"mine", "GITHUB_TOKEN":"user-owned",
        "CODEVALANCHE_DESKTOP_SESSION_TOKEN":"app-only", "NODE_OPTIONS":"--bad", "DSH_MODEL_ID":"old", "dsh_model_id":"alias"});
    let overlay = json!({"DSH_MODEL_ID":"qwen"});
    let actual = safe_child_environment(&env, &overlay, true, &json!({})).unwrap();
    assert_eq!(
        actual,
        json!({"Path":"test-bin", "CUSTOM_VARIABLE":"mine", "GITHUB_TOKEN":"user-owned", "DSH_MODEL_ID":"qwen"})
    );
}

#[test]
fn deepseek_keeps_legacy_text_rules_and_tool_order_verbatim() {
    let mut projector = DeepseekProjection::new(Some("run-1"));
    let tool = json!({"sessionId":"s","update":{"sessionUpdate":"tool_call","content":{"text":"tool not answer"},"toolCallId":"t","rawInput":{"path":"file.txt"}}});
    assert_eq!(projector.update(&tool)[0]["kind"], "evidence");
    assert!(projector.assistant_text().is_empty());
    let message = json!({"update":{"content":{"text":"Salut ✓"}}});
    let events = projector.update(&message);
    assert_eq!(
        events[0],
        json!({"kind":"stdout","value":{"format":"codevalanche.assistant_delta.v1","source":"deepseek_harness","itemId":"run-1","text":"Salut ✓","done":false}})
    );
    assert_eq!(projector.assistant_text(), "Salut ✓");
    assert!(projector
        .update(&json!({"update":{"content":{"text":""}}}))
        .is_empty());
}

#[test]
fn permission_question_keeps_tool_input_and_maps_scope() {
    let mut projector = DeepseekProjection::new(None);
    let events = projector.permission(&json!({"toolCall":{"title":"Edit","kind":"write","rawInput":{"path":"note.txt"},"locations":[{"path":"note.txt"}]}}));
    assert_eq!(events["scope"], "fs.write");
    assert_eq!(
        events["commandPreview"],
        "{\"path\":\"note.txt\"} — note.txt"
    );
    assert_eq!(projector.permission_count(), 1);
}
