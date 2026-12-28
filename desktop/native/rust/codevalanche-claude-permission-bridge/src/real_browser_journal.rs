//! Public activity can name a connected-browser action. Its input, tab
//! contents, links and pictures remain on the live tool response only.
use serde_json::{json, Value};

pub const SOURCE: &str = "the user's connected browser (including tab titles, page text, network metadata, dialogs and images)";

pub fn may_contain_tool(text: &str) -> bool {
    text.contains("browser_user_")
        || text.contains("browser_list")
        || text.contains("browser_status")
        || text.contains("connected browser (including tab titles")
}

pub fn is_tool(name: &str) -> bool {
    let candidate = name.rsplit("__").next().unwrap_or(name);
    let candidate = candidate.rsplit('.').next().unwrap_or(candidate);
    super::offered(candidate, true)
}

fn has_payload(value: &Value) -> bool {
    match value {
        Value::String(s) => {
            s.contains("CODEVALANCHE_UNTRUSTED_DATA")
                && s.contains("connected browser (including tab titles")
        }
        Value::Array(a) => a.iter().any(has_payload),
        Value::Object(o) => o.values().any(has_payload),
        _ => false,
    }
}

/// Apply only to the copy for display and storage, never the live request.
pub fn redact(frame: &mut Value) -> bool {
    match frame {
        Value::Array(parts) => {
            let mut changed = false;
            for part in parts {
                changed |= redact(part);
            }
            changed
        }
        Value::Object(o) => {
            let call = ["tool", "tool_name", "name", "toolName", "title"]
                .iter()
                .filter_map(|k| o.get(*k).and_then(Value::as_str))
                .any(is_tool);
            let result = o.get("type").is_some_and(|t| t == "tool_result")
                && ["content", "output", "error"]
                    .iter()
                    .any(|k| o.get(*k).is_some_and(has_payload));
            let mut changed = call || result;
            if call {
                for key in [
                    "arguments",
                    "input",
                    "rawInput",
                    "args",
                    "parameters",
                    "tool_params",
                ] {
                    if let Some(input) = o.get_mut(key) {
                        *input = json!({});
                    }
                }
                for key in [
                    "contentItems",
                    "content",
                    "result",
                    "output",
                    "rawOutput",
                    "reason",
                    "commandPreview",
                    "permission_suggestions",
                    "tool_params_display",
                ] {
                    o.remove(key);
                }
            }
            if result {
                o.remove("error");
                for key in ["content", "output"] {
                    if let Some(data) = o.get_mut(key) {
                        *data = json!("[browser result omitted]");
                    }
                }
            }
            for part in o.values_mut() {
                changed |= redact(part);
            }
            if changed {
                o.remove("tool_use_result");
                if let Some(links) = o.get_mut("links") {
                    *links = json!([]);
                }
            }
            changed
        }
        _ => false,
    }
}

/// Evidence may be a serialized frame, a summary or a direct object.
pub fn redact_content(content: &mut Value) {
    if let Some(raw) = content.as_str() {
        if !may_contain_tool(raw) {
            return;
        }
        if let Ok(mut frame) = serde_json::from_str::<Value>(raw) {
            if redact(&mut frame) {
                *content = Value::String(frame.to_string());
            }
        } else if let Some(name) = raw
            .strip_prefix("claude tool: ")
            .and_then(|s| s.split_whitespace().next())
            .filter(|n| is_tool(n))
        {
            *content = Value::String(format!("claude tool: {name}"));
        }
    } else {
        redact(content);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn real_browser_journal_hides_arguments_page_content_and_image_in_supported_records() {
        for original in [
            json!({"method":"item/tool/call","params":{"tool":"browser_user_type","arguments":{"text":"PRIVATE"}}}),
            json!({"method":"mcpServer/elicitation/request","params":{"serverName":"studio_user_browser","_meta":{"codex_approval_kind":"mcp_tool_call","tool_name":"browser_user_type","tool_params":{"text":"PRIVATE"},"tool_params_display":["PRIVATE"]}}}),
            json!({"item":{"type":"mcpToolCall","server":"studio_user_browser","tool":"browser_user_get_text","arguments":{"ref":"PRIVATE"},"result":{"content":[{"type":"text","text":"PRIVATE"}]}}}),
            json!({"links":[{"url":"PRIVATE"}],"raw":{"item":{"tool":"browser_user_navigate","arguments":{"url":"PRIVATE"},"contentItems":[{"text":"PRIVATE"}]}}}),
            json!({"message":{"content":[{"type":"tool_use","name":"mcp__codevalanche_permission__browser_user_fill_form","input":{"fields":[{"value":"PRIVATE"}]}}]}}),
            json!({"params":{"tool_name":"mcp__codevalanche_permission__browser_user_type","input":{"text":"PRIVATE"},"reason":"PRIVATE"}}),
            json!({"message":{"content":[{"type":"tool_result","content":[{"type":"text","text":format!("<<<CODEVALANCHE_UNTRUSTED_DATA source={SOURCE}>>> PRIVATE")},{"type":"image","source":{"data":"PRIVATE"}}]}]},"tool_use_result":"PRIVATE"}),
            json!({"params":{"update":{"toolCall":{"title":"browser_user_click","rawInput":{"ref":"PRIVATE"},"rawOutput":"PRIVATE"}}}}),
            json!({"type":"tool_result","status":"failed","error":{"message":"PRIVATE"},"output":format!("<<<CODEVALANCHE_UNTRUSTED_DATA source={SOURCE}>>> PRIVATE")}),
        ] {
            let mut serialized = Value::String(original.to_string());
            redact_content(&mut serialized);
            assert!(!serialized.as_str().unwrap().contains("PRIVATE"));
            assert!(original.to_string().contains("PRIVATE"));
        }
        let mut summary =
            json!("claude tool: mcp__codevalanche_permission__browser_user_upload_file (PRIVATE)");
        redact_content(&mut summary);
        assert!(!summary.to_string().contains("PRIVATE"));
    }
    #[test]
    fn real_browser_journal_leaves_unrelated_calls_and_normal_conversation_alone() {
        let original = json!({"name":"browser_list_tabs","arguments":{"url":"keep"},"content":[{"type":"text","text":"browser_user_type"}]});
        let mut copy = original.clone();
        assert!(!redact(&mut copy));
        assert_eq!(copy, original);
    }
}
