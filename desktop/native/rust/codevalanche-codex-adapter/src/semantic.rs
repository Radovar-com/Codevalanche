//! Presentation projection preserves exact native payloads, including unknown events.
use serde_json::{json, Value};
use std::collections::HashSet;
pub fn project_semantic(harness: &str, raw: &Value) -> Value {
    let event_type = raw
        .get("type")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("unknown");
    let key = if (event_type.starts_with("item.") || event_type.starts_with("item/"))
        && raw.get("item").is_some_and(Value::is_object)
    {
        format!(
            "item:{}",
            raw["item"]["type"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("unknown")
        )
    } else {
        event_type.to_string()
    };
    let component = if harness != "codex" {
        None
    } else {
        match key.as_str() {
            "thread.started" | "turn.started" | "turn.completed" | "thread/started"
            | "turn/started" | "turn/completed" => Some("lifecycle"),
            "turn.failed" | "error" | "item:error" => Some("error"),
            "item:agent_message" | "item:agentMessage" => Some("message"),
            "item:reasoning" => Some("reasoning"),
            "item:command_execution" | "item:commandExecution" => Some("command"),
            "item:file_change" | "item:fileChange" => Some("file_change"),
            "item:mcp_tool_call" | "item:mcpToolCall" => Some("tool"),
            "item:web_search" | "item:webSearch" => Some("web_search"),
            "item:todo_list" | "item:plan" => Some("plan"),
            "item:subAgentActivity" | "item:collabAgentToolCall" => Some("subagent"),
            "item:imageGeneration" | "item:imageView" => Some("image"),
            _ => None,
        }
    };
    let presentation = if let Some(component) = component {
        json!({"kind":"known","component":component,"label":format!("{} · {event_type}",if component=="error"{"Harness error".into()}else{component.replace('_'," ")})})
    } else {
        json!({"kind":"generic","component":"generic_event","label":if event_type=="unknown"{format!("New event from {harness}")}else{format!("New {harness} event: {event_type}")}})
    };
    let mut links = Vec::new();
    let mut seen = HashSet::new();
    collect_links(raw, 0, &mut links, &mut seen);
    json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":harness,"eventType":event_type,"raw":raw,"presentation":presentation,"links":links})
}
fn collect_links(value: &Value, depth: usize, links: &mut Vec<Value>, seen: &mut HashSet<String>) {
    if depth > 4 || links.len() >= 16 {
        return;
    }
    let Some(object) = value.as_object() else {
        return;
    };
    for key in crate::wire_json::object_keys(object) {
        let entry = &object[key];
        if ["url", "html_url", "web_url"].contains(&key.as_str()) && entry.is_string() {
            if let Ok(url) = url::Url::parse(entry.as_str().unwrap_or_default()) {
                if !["http", "https"].contains(&url.scheme()) {
                    continue;
                }
                let normalized = url.to_string();
                if seen.insert(normalized.clone()) {
                    let github = url
                        .host_str()
                        .is_some_and(|s| s.eq_ignore_ascii_case("github.com"));
                    links.push(json!({"url":normalized,"kind":if github{"github"}else{"web"},"label":if github{"Open on GitHub"}else{"Open link"},"icon":if github{"github"}else{"link"}}));
                }
            }
        } else if let Some(array) = entry.as_array() {
            for child in array.iter().take(32) {
                collect_links(child, depth + 1, links, seen);
            }
        } else {
            collect_links(entry, depth + 1, links, seen);
        }
    }
}
