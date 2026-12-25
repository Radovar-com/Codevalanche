//! Which copy of a message counts, and whose model wrote it.
use super::*;

pub(super) fn preferred<'a>(left: &'a Message, right: &'a Message) -> &'a Message {
    let take_right = if left.run_id.is_some() != right.run_id.is_some() {
        right.run_id.is_some()
    } else if messages::canonical(&left) != messages::canonical(&right) {
        messages::canonical(&right)
    } else if left.run_status.is_some() != right.run_status.is_some() {
        right.run_status.is_some()
    } else if left.id.starts_with("desktop-run-") != right.id.starts_with("desktop-run-") {
        !right.id.starts_with("desktop-run-")
    } else if left.body.len() != right.body.len() {
        right.body.len() > left.body.len()
    } else {
        right.created_at > left.created_at
    };
    if take_right {
        right
    } else {
        left
    }
}
pub(super) fn provider(model: &str) -> Option<String> {
    let normalized = model.trim().to_lowercase();
    if let Some((prefix, _)) = normalized.split_once(':') {
        let prefix = match prefix {
            "claude" => "anthropic-cli",
            "creator" | "local" => "creator-local",
            p => p,
        };
        if [
            "gemini",
            "grok",
            "openai",
            "anthropic",
            "zai",
            "zai-plan",
            "moonshot",
            "meta",
            "deepseek",
            "creator-local",
            "lmstudio",
            "openai-compatible-local",
        ]
        .contains(&prefix)
            || normalized.starts_with("claude:")
        {
            return Some(prefix.into());
        }
        return None;
    }
    if normalized.starts_with("glm-") {
        Some("zai".into())
    } else if ["gpt-", "chatgpt-", "o1", "o3", "o4"]
        .iter()
        .any(|p| normalized.starts_with(p))
    {
        Some("openai".into())
    } else if normalized.starts_with("claude-") {
        Some("anthropic".into())
    } else if normalized.starts_with("gemini-") {
        Some("gemini".into())
    } else {
        None
    }
}
