use codevalanche_conversations::routes::{
    resolve, CHAT_UPLOAD_BYTES, OTHER_JSON_BYTES, PRODUCED_UPLOAD_BYTES,
};
#[test]
fn all_twenty_eight_mandated_paths_resolve_to_a_native_owner() {
    let inventory: serde_json::Value =
        serde_json::from_str(include_str!("fn4-route-inventory.json")).unwrap();
    for row in inventory["routes"].as_array().unwrap() {
        let path = row["path"]
            .as_str()
            .unwrap()
            .replace("[workspaceId]", "cws_fixture")
            .replace("[conversationId]", "conversation-fixture");
        let found = resolve(&path).unwrap_or_else(|| panic!("No native owner for {path}"));
        assert_eq!(found.definition.path, row["path"].as_str().unwrap());
        if path.contains("/workspaces/") {
            assert_eq!(found.workspace_id.as_deref(), Some("cws_fixture"));
        }
    }
    assert!(resolve("/api/codevalanche-desktop/agent/runs").is_none());
    assert!(resolve("/api/codevalanche/workspaces/x/conversations/y/harness-turn").is_none());
}
#[test]
fn body_policy_retains_exact_requested_path_caps_and_zero_safe_method_body() {
    let chat = resolve("/api/codevalanche/workspaces/w/chat-attachments").unwrap();
    let produced = resolve("/api/codevalanche/workspaces/w/chat-attachments/produced").unwrap();
    let other = resolve("/api/codevalanche-desktop/import/run").unwrap();
    assert_eq!(CHAT_UPLOAD_BYTES, 14 * 1024 * 1024);
    assert_eq!(PRODUCED_UPLOAD_BYTES, 22 * 1024 * 1024);
    assert_eq!(OTHER_JSON_BYTES, 1024 * 1024);
    assert_eq!(chat.body_limit("POST"), CHAT_UPLOAD_BYTES);
    assert_eq!(produced.body_limit("POST"), PRODUCED_UPLOAD_BYTES);
    assert_eq!(other.body_limit("POST"), OTHER_JSON_BYTES);
    assert_eq!(chat.body_limit("GET"), 0);
    assert_eq!(other.body_limit("HEAD"), 0);
}
#[test]
fn native_path_decoder_preserves_plus_and_decodes_only_parameter_segments() {
    let m = resolve("/api/codevalanche/workspaces/w/conversations/a%2Bb").unwrap();
    assert_eq!(m.conversation_id.as_deref(), Some("a+b"));
    assert!(resolve("/api/codevalanche/workspaces/w/conversations/a/extra").is_none());
}
