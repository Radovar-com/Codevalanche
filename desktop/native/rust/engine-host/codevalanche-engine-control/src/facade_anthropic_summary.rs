//! Detect and budget Claude Code summary requests without changing ordinary turns.
use super::estimate_input_tokens;
use serde_json::{json, Value};

/// Compaction summaries already structure their own `<analysis>` + `<summary>`
/// in the output; disabling `<think>` and capping output at 1,536 tokens keeps
/// local MoE compaction under ~2 min (vs 6.5 min timeout -> infinite retry loop).
const COMPACTION_MAX_REASONING_TOKENS: i64 = 0;
const COMPACTION_MAX_OUTPUT_TOKENS: u64 = 1536;

fn current_text(content: &Value) -> Option<&str> {
    if let Some(text) = content.as_str() { return Some(text.trim()); }
    let block = content.as_array()?.last()?;
    (block["type"] == "text").then(|| block["text"].as_str().map(str::trim)).flatten()
}

const TEXT_ONLY_HEADER: &str = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.";
fn is_claude_compaction_request(body: &Value) -> bool {
    let Some(messages) = body["messages"].as_array() else { return false };
    let Some(last) = messages.last().filter(|m| m["role"] == "user") else { return false };
    let Some(text) = current_text(&last["content"]) else { return false };
    // Claude may keep the full tool list. Only a current summary instruction
    // counts. A quoted XML example or an older summary request is inert.
    let task = |s: &str| {
        // Newer clients prepend a text-only header and a single list of
        // rules. Only the next paragraph can be the summary instruction.
        let candidate = if let Some(rest) = s.strip_prefix(TEXT_ONLY_HEADER) {
            let separator = if rest.starts_with("\r\n") { "\r\n\r\n" } else { "\n\n" };
            let Some((rules, instruction)) = rest.strip_prefix(separator)
                .and_then(|text| text.split_once(separator)) else { return false };
            if rules.len() > 2048 || !rules.starts_with("- Do NOT use ")
                || !rules.lines().all(|line| line.starts_with("- ")) {
                return false;
            }
            instruction
        } else {
            s
        };
        candidate.strip_prefix(super::SUMMARY_TASK_PREFIX).is_some_and(|tail|
            tail.is_empty() || tail.starts_with(['.', ',', '\n', '\r']))
    };
    if task(text) { return true; }
    text == "Summarize." && (current_text(&body["system"]).is_some_and(task)
        || messages.first().filter(|m| m["role"] == "system")
            .and_then(|m| current_text(&m["content"])).is_some_and(task))
}

pub(super) fn prepare_summary_request(incoming: &Value, translated: &mut Value, window: Option<u64>) {
    apply_compaction_speed_caps(incoming, translated);
    let Some(window) = window else { return };
    // A text-only summary cannot call a tool. Preserve all prior calls,
    // results and instructions. Omit only the unused schema advertisement
    // when it would crowd out the summary on this loaded model.
    if !translated["tools"].is_array()
        || !is_claude_compaction_request(incoming)
        || !incoming["messages"].as_array().and_then(|m| m.last())
            .and_then(|m| current_text(&m["content"]))
            .is_some_and(|s| s.starts_with(TEXT_ONLY_HEADER))
        || !(translated["tool_choice"].is_null() || translated["tool_choice"] == "auto"
            || translated["tool_choice"] == "none")
    {
        return;
    }
    let output = translated["max_tokens"].as_u64().unwrap_or(COMPACTION_MAX_OUTPUT_TOKENS);
    if estimate_input_tokens(translated).saturating_add(output) > window {
        if let Some(map) = translated.as_object_mut() {
            map.remove("tools");
            map.remove("tool_choice");
        }
    }
}

/// Resolve the adaptive default after model preferences. Compaction requests
/// always get the tighter caps, including when thinking was explicitly enabled.
pub(super) fn apply_compaction_speed_caps(incoming: &Value, openai_body: &mut Value) {
    if !is_claude_compaction_request(incoming) {
        if incoming["thinking"]["type"] == "adaptive"
            && openai_body["chat_template_kwargs"]["enable_thinking"].is_null()
        {
            openai_body["chat_template_kwargs"]["enable_thinking"] = json!(true);
        }
        return;
    }
    let Some(map) = openai_body.as_object_mut() else {
        return;
    };
    map.insert(
        "reasoning_budget_tokens".to_string(),
        json!(COMPACTION_MAX_REASONING_TOKENS),
    );
    let kwargs = map
        .entry("chat_template_kwargs".to_string())
        .or_insert_with(|| json!({}));
    if let Some(obj) = kwargs.as_object_mut() {
        obj.insert("enable_thinking".to_string(), json!(false));
    } else {
        *kwargs = json!({ "enable_thinking": false });
    }
    let current_max = map.get("max_tokens").and_then(Value::as_u64);
    if current_max.is_none() || current_max.is_some_and(|n| n > COMPACTION_MAX_OUTPUT_TOKENS) {
        map.insert("max_tokens".to_string(), json!(COMPACTION_MAX_OUTPUT_TOKENS));
    }
}
