//! What a finished ZCode turn said.
use super::*;

/// `assistantText`: the current turn's answer in a session snapshot.
pub(super) fn assistant_text(snapshot: &Value, baseline: &HashSet<String>, user_message_id: Option<&str>) -> String {
    let Some(messages) = snapshot["messages"].as_array() else { return String::new() };
    for message in messages.iter().rev() {
        if message["role"] != "assistant" && message["info"]["role"] != "assistant" {
            continue;
        }
        let info = &message["info"];
        let Some(id) = info["messageId"].as_str() else { continue };
        if baseline.contains(id) || user_message_id.is_some_and(|u| info["parentMessageId"] != u) {
            continue;
        }
        if let Some(content) = message["content"].as_str() {
            return content.to_owned();
        }
        let parts = message["parts"].as_array().or_else(|| message["content"].as_array());
        let joined: String = parts
            .into_iter()
            .flatten()
            .map(|p| if p["type"] == "text" { p["text"].as_str().unwrap_or("") } else { "" })
            .collect();
        if !joined.is_empty() {
            return joined;
        }
    }
    String::new()
}
