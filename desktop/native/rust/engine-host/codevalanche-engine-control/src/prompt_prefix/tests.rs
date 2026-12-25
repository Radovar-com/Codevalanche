use super::request_prompt_prefix_reuse;
use serde_json::json;

/// Two consecutive agent steps of one Claude Code conversation: the second
/// request's chat body starts with the first one's bytes (system, earlier
/// turns) and carries the same tools, so the engine's KV prefix is reusable.
#[test]
fn consecutive_claude_steps_share_a_byte_identical_prefix() {
    let system = json!([{ "type": "text", "text": "Stable harness system prompt." }]);
    let tools = json!([{ "name": "Read", "description": "read a file", "input_schema": { "type": "object", "properties": { "path": { "type": "string" } } } }]);
    let turn1 = json!({ "model": "m", "max_tokens": 64, "system": system, "tools": tools,
        "messages": [{ "role": "user", "content": "first question" }] });
    let turn2 = json!({ "model": "m", "max_tokens": 64, "system": system, "tools": tools,
        "messages": [
            { "role": "user", "content": "first question" },
            { "role": "assistant", "content": "first answer" },
            { "role": "user", "content": "second question" }
        ] });
    let first = crate::facade_anthropic::translate_messages_request(&turn1).expect("turn 1");
    let second = crate::facade_anthropic::translate_messages_request(&turn2).expect("turn 2");
    let a = first["messages"].as_array().expect("messages");
    let b = second["messages"].as_array().expect("messages");
    assert_eq!(a[0]["role"], "system");
    for (index, message) in a.iter().enumerate() {
        assert_eq!(message.to_string(), b[index].to_string(), "message {index} must be byte-identical");
    }
    assert_eq!(first["tools"].to_string(), second["tools"].to_string());
    let mut forward = second.clone();
    request_prompt_prefix_reuse(&mut forward, true);
    assert_eq!(forward["cache_prompt"], json!(true));
}

/// The bytes the facade path actually forwards to llama-server.
#[test]
fn the_facade_forwarder_asks_llama_server_to_keep_the_prompt() {
    let chat = json!({ "model": "m", "stream": true, "messages": [
        { "role": "system", "content": "Stable." }, { "role": "user", "content": "hi" }] });
    let forward = crate::runtime::llama_facade_forward_body(chat.clone(), true);
    assert_eq!(forward["cache_prompt"], json!(true));
    assert_eq!(forward["messages"], chat["messages"]);
}

#[test]
fn switched_off_the_facade_forwarder_sends_the_previous_bytes() {
    let chat = json!({ "model": "m", "stream": true, "messages": [
        { "role": "developer", "content": "d" }, { "role": "user", "content": "hi" }] });
    let forward = crate::runtime::llama_facade_forward_body(chat, false);
    assert!(forward.get("cache_prompt").is_none());
    assert_eq!(forward["messages"][0]["role"], "system", "the existing normalization is unchanged");
}

/// A system turn a harness adds later lands AFTER the stable leading text:
/// the earlier system bytes stay the prefix (single leading message kept).
#[test]
fn a_later_system_turn_is_appended_after_the_stable_leading_system_text() {
    let body = json!({ "model": "m", "max_tokens": 8, "system": "Stable.",
        "messages": [{ "role": "user", "content": "hi" }, { "role": "system", "content": "Late note." }] });
    let translated = crate::facade_anthropic::translate_messages_request(&body).expect("translates");
    let lead = translated["messages"][0]["content"].as_str().expect("system text");
    assert!(lead.starts_with("Stable."), "the stable system text stays first: {lead:?}");
}

/// The same for Codex through the Responses facade.
#[test]
fn consecutive_codex_steps_share_a_byte_identical_prefix() {
    let turn1 = json!({ "model": "m", "instructions": "Stable Codex instructions.", "stream": true,
        "input": [
            { "type": "message", "role": "developer", "content": [{ "type": "input_text", "text": "permissions" }] },
            { "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "first" }] }
        ] });
    let mut turn2 = turn1.clone();
    let items = turn2["input"].as_array_mut().expect("input");
    items.push(json!({ "type": "message", "role": "assistant", "content": [{ "type": "output_text", "text": "answer" }] }));
    items.push(json!({ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": "second" }] }));
    let first = crate::facade_responses::translate_responses_request(&turn1).unwrap_or_else(|_| panic!("turn 1"));
    let second = crate::facade_responses::translate_responses_request(&turn2).unwrap_or_else(|_| panic!("turn 2"));
    let a = first["messages"].as_array().expect("messages");
    let b = second["messages"].as_array().expect("messages");
    for (index, message) in a.iter().enumerate() {
        assert_eq!(message.to_string(), b[index].to_string(), "message {index} must be byte-identical");
    }
}
