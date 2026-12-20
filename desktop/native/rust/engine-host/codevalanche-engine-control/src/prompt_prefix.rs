//! W6-CACHE (UPF wave 6, items 5-6): the local engine keeps a conversation's
//! prompt prefix in its KV cache from one request to the next.
//!
//! Every agent step a harness (Claude Code, Codex) sends through a facade
//! repeats the same leading bytes: its system prompt, its tools and the
//! conversation so far. llama-server re-evaluates only the delta when the
//! request asks it to keep the prompt (`cache_prompt`). The native
//! Codevalanche dialect (`translate_codevalanche_native_chat_body`) has always
//! asked; the facade path (`openai_chat_upstream`, every harness-driven local
//! run) relied on llama-server's own default. This module makes that request
//! explicit there too, so prefix reuse never depends on a server build's
//! default.
//!
//! What it never does: change a byte of what the harness sent (messages,
//! tools, sampling) or override a `cache_prompt` a caller stated itself.
//!
//! Kill switch: the signed remote feature `promptPrefixCache`
//! (`lib/desktop/codevalancheRemoteFeatureRegistry.ts`). The sidecar keeps the
//! last verified statement in `<user data>/remote-kill-switch.json`; this
//! process reads that file (it is started with `CODEVALANCHE_DESKTOP_USER_DATA_DIR`)
//! and, when the feature is switched off, forwards the body exactly as before.
//! "Off" is a rollback to the pre-W6 request bytes, NOT a switch that turns KV
//! prefix reuse off: llama-server builds whose `cache_prompt` default is true
//! (b11302 among them) keep caching without the field, as they did before
//! this module existed.
//! Semantics match the sidecar and the desktop shell (`remote_features.rs`):
//! no file, an unreadable file or a damaged entry leave the feature ON (only
//! Computer Use fails closed, and this is not Computer Use).

use serde_json::Value;
use std::path::Path;

pub(crate) const PROMPT_PREFIX_CACHE_FEATURE_ID: &str = "promptPrefixCache";
const REMOTE_KILL_SWITCH_FILE_NAME: &str = "remote-kill-switch.json";
const REMOTE_KILL_SWITCH_SCHEMA: &str = "codevalanche.remote-kill-switch@1";

/// Whether a verified signed feed switched `feature_id` off, from the state
/// file's bytes. Anything the sidecar's loader would not accept reads as "on".
pub(crate) fn feature_disabled_in_kill_switch_state(bytes: &[u8], feature_id: &str) -> bool {
    let Ok(text) = std::str::from_utf8(bytes) else { return false };
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Ok(value) = serde_json::from_str::<Value>(text) else { return false };
    let Some(object) = value.as_object() else { return false };
    if object.get("schema").and_then(Value::as_str) != Some(REMOTE_KILL_SWITCH_SCHEMA) {
        return false;
    }
    object
        .get("features")
        .and_then(Value::as_object)
        .and_then(|features| features.get(feature_id))
        .and_then(Value::as_object)
        .and_then(|entry| entry.get("disabled"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// The prefix-cache request is on unless the kill switch under `user_data_dir`
/// says otherwise. No directory (a test, a misconfigured spawn) means on.
pub(crate) fn prompt_prefix_cache_enabled_under(user_data_dir: Option<&Path>) -> bool {
    let Some(root) = user_data_dir else { return true };
    match std::fs::read(root.join(REMOTE_KILL_SWITCH_FILE_NAME)) {
        Ok(bytes) => !feature_disabled_in_kill_switch_state(&bytes, PROMPT_PREFIX_CACHE_FEATURE_ID),
        Err(_) => true,
    }
}

/// The same decision for this process, read per request so a switch applied
/// while the engine runs takes effect on the next request.
pub(crate) fn prompt_prefix_cache_enabled() -> bool {
    let root = std::env::var("CODEVALANCHE_DESKTOP_USER_DATA_DIR")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    prompt_prefix_cache_enabled_under(root.as_deref().map(Path::new))
}

/// Ask llama-server to keep this request's prompt for the next one. Adds
/// `cache_prompt: true` only when the body does not already state it; with the
/// feature off the body is left untouched.
pub(crate) fn request_prompt_prefix_reuse(forward: &mut Value, enabled: bool) {
    if !enabled {
        return;
    }
    if let Some(object) = forward.as_object_mut() {
        if !object.contains_key("cache_prompt") {
            object.insert("cache_prompt".to_string(), Value::Bool(true));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_facade_body_asks_the_engine_to_keep_the_prompt() {
        let mut body = json!({ "model": "m", "messages": [{ "role": "user", "content": "hi" }], "stream": true });
        request_prompt_prefix_reuse(&mut body, true);
        assert_eq!(body["cache_prompt"], json!(true));
        assert_eq!(body["messages"], json!([{ "role": "user", "content": "hi" }]), "the harness's bytes are untouched");
    }

    #[test]
    fn a_caller_stated_cache_prompt_is_never_overridden() {
        let mut body = json!({ "model": "m", "messages": [], "cache_prompt": false });
        request_prompt_prefix_reuse(&mut body, true);
        assert_eq!(body["cache_prompt"], json!(false));
    }

    #[test]
    fn switched_off_the_body_is_forwarded_exactly_as_before() {
        let original = json!({ "model": "m", "messages": [{ "role": "system", "content": "s" }], "tools": [] });
        let mut body = original.clone();
        request_prompt_prefix_reuse(&mut body, false);
        assert_eq!(body.to_string(), original.to_string());
    }

    #[test]
    fn the_kill_switch_state_turns_the_feature_off_only_when_a_valid_file_says_so() {
        let off = br#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":1,"features":{"promptPrefixCache":{"disabled":true}}}"#;
        let on = br#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":1,"features":{"promptPrefixCache":{"disabled":false}}}"#;
        let other = br#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":true,"issuedAtMs":1,"features":{"trayIcon":{"disabled":true}}}"#;
        assert!(feature_disabled_in_kill_switch_state(off, PROMPT_PREFIX_CACHE_FEATURE_ID));
        assert!(!feature_disabled_in_kill_switch_state(on, PROMPT_PREFIX_CACHE_FEATURE_ID));
        assert!(!feature_disabled_in_kill_switch_state(other, PROMPT_PREFIX_CACHE_FEATURE_ID));
        // Damaged state: on (only Computer Use fails closed).
        assert!(!feature_disabled_in_kill_switch_state(b"not json", PROMPT_PREFIX_CACHE_FEATURE_ID));
        assert!(!feature_disabled_in_kill_switch_state(br#"{"schema":"other","features":{"promptPrefixCache":{"disabled":true}}}"#, PROMPT_PREFIX_CACHE_FEATURE_ID));
        assert!(!feature_disabled_in_kill_switch_state(br#"{"schema":"codevalanche.remote-kill-switch@1","features":{"promptPrefixCache":{"disabled":"yes"}}}"#, PROMPT_PREFIX_CACHE_FEATURE_ID));
        let bom = [&[0xEF, 0xBB, 0xBF][..], &off[..]].concat();
        assert!(feature_disabled_in_kill_switch_state(&bom, PROMPT_PREFIX_CACHE_FEATURE_ID));
    }

    #[test]
    fn the_switch_is_read_from_the_user_data_directory() {
        let root = std::env::temp_dir().join(format!("cv-w6-cache-{}-{}", std::process::id(), line!()));
        std::fs::create_dir_all(&root).expect("temp root");
        assert!(prompt_prefix_cache_enabled_under(None));
        assert!(prompt_prefix_cache_enabled_under(Some(&root)), "no file: on");
        std::fs::write(root.join(REMOTE_KILL_SWITCH_FILE_NAME),
            br#"{"schema":"codevalanche.remote-kill-switch@1","computerUseDisabled":false,"issuedAtMs":null,"features":{"promptPrefixCache":{"disabled":true}}}"#).expect("write");
        assert!(!prompt_prefix_cache_enabled_under(Some(&root)));
        let _ = std::fs::remove_dir_all(&root);
    }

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
}
