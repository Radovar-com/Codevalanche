use codevalanche_agent_process::redaction::{provider, AnswerStream};
use serde_json::{json, Map, Value};
use std::collections::HashSet;

#[derive(Default)]
pub struct DeepseekProjection {
    run_id: Option<String>,
    text: String,
    /// The same answer as it is shown, chunk by chunk, with no key in it.
    shown: AnswerStream,
    permission_requests: usize,
}
impl DeepseekProjection {
    pub fn new(run_id: Option<&str>) -> Self {
        Self {
            run_id: run_id.map(str::to_owned),
            ..Self::default()
        }
    }
    pub fn assistant_text(&self) -> &str {
        &self.text
    }
    pub fn permission_count(&self) -> usize {
        self.permission_requests
    }
    /// The `stream_json` evidence body of a tool call update:
    /// `projectCodevalancheHarnessSemanticEvent({harnessId, raw: {type: "session/update", ...params}})`
    /// through the provider redaction. Shared with the ACP actor.
    pub fn semantic_content(harness_id: &str, params: &Value) -> String {
        let mut raw = Map::new();
        raw.insert("type".into(), "session/update".into());
        if let Some(params) = params.as_object() {
            raw.extend(params.clone());
        }
        Self::semantic_event_content(harness_id, &Value::Object(raw))
    }
    /// `projectCodevalancheHarnessSemanticEvent({harnessId, raw})` for a non-Codex harness,
    /// through the provider redaction. `raw` is the harness's own frame, unchanged.
    pub fn semantic_event_content(harness_id: &str, raw: &Value) -> String {
        let event_type = raw["type"]
            .as_str()
            .map(crate::trim_js)
            .filter(|s| !s.is_empty())
            .unwrap_or("unknown");
        let label = if event_type == "unknown" {
            format!("New event from {harness_id}").into()
        } else {
            format!("New {harness_id} event: {event_type}")
        };
        let semantic = json!({"schema":"codevalanche.harness_semantic_event.v1", "harnessId":harness_id,
                "eventType": event_type, "raw": raw, "presentation":{"kind":"generic","component":"generic_event","label":label},
                "links": explicit_links(raw)});
        let content = provider(&serde_json::to_string(&semantic).unwrap_or_default());
        content
    }
    pub fn update(&mut self, params: &Value) -> Vec<Value> {
        let update = &params["update"];
        if matches!(
            update["sessionUpdate"].as_str(),
            Some("tool_call" | "tool_call_update")
        ) {
            let content = Self::semantic_content("deepseek-harness", params);
            // What was written before the tool is shown before it.
            let mut events = self.rest();
            events.push(json!({"kind":"evidence","value":{"kind":"stream_json","content":content}}));
            return events;
        }
        if let Some(text) = update["content"]["text"].as_str().filter(|s| !s.is_empty()) {
            self.text.push_str(text);
            let shown = self.shown.push(text);
            return self.delta(shown);
        }
        Vec::new()
    }
    /// The answer pauses or ends here: what waited is shown.
    pub fn rest(&mut self) -> Vec<Value> {
        let shown = self.shown.flush();
        self.delta(shown)
    }
    fn delta(&self, text: String) -> Vec<Value> {
        if text.is_empty() {
            return Vec::new();
        }
        vec![
            json!({"kind":"stdout","value":{"format":"codevalanche.assistant_delta.v1","source":"deepseek_harness",
                "itemId":self.run_id,"text":text,"done":false}}),
        ]
    }
    pub fn permission(&mut self, params: &Value) -> Value {
        self.permission_requests += 1;
        let tool = &params["toolCall"];
        let kind = tool["kind"].as_str().unwrap_or("unknown");
        let scope = match kind.to_lowercase().as_str() {
            "edit" | "write" | "delete" | "move" => "fs.write",
            "execute" | "bash" | "shell" | "terminal" => "terminal.exec",
            _ => "remote.execute",
        };
        let mut question = json!({"title":tool["title"].as_str().unwrap_or("Use a tool"),"method":kind,"scope":scope});
        let mut parts = Vec::new();
        if let Some(raw) = tool["rawInput"]
            .as_str()
            .filter(|s| !crate::trim_js(s).is_empty())
        {
            parts.push(crate::trim_js(raw).to_owned());
        } else if tool["rawInput"].is_object() || tool["rawInput"].is_array() {
            parts.push(serde_json::to_string(&tool["rawInput"]).unwrap_or_default());
        }
        if let Some(locations) = tool["locations"].as_array() {
            let paths: Vec<_> = locations
                .iter()
                .filter_map(|value| {
                    if value.is_object() {
                        value["path"].as_str()
                    } else {
                        value.as_str()
                    }
                })
                .filter(|s| !crate::trim_js(s).is_empty())
                .collect();
            if !paths.is_empty() {
                parts.push(paths.join(", "));
            }
        }
        if !parts.is_empty() {
            let preview = provider(&parts.join(" — "));
            let units: Vec<_> = preview.encode_utf16().take(2000).collect();
            let mut shown = String::from_utf16_lossy(&units);
            if shown.len() < preview.len() {
                shown.push('…');
            }
            question["commandPreview"] = shown.into();
        }
        question
    }
}

fn explicit_links(raw: &Value) -> Vec<Value> {
    fn visit(value: &Value, depth: usize, links: &mut Vec<Value>, seen: &mut HashSet<String>) {
        if depth > 4 || links.len() >= 16 {
            return;
        }
        let Some(object) = value.as_object() else {
            return;
        };
        for (key, entry) in object {
            if ["url", "html_url", "web_url"].contains(&key.as_str()) && entry.is_string() {
                if let Ok(url) = url::Url::parse(entry.as_str().unwrap()) {
                    if !["http", "https"].contains(&url.scheme()) || !seen.insert(url.to_string()) {
                        continue;
                    }
                    let github = url
                        .host_str()
                        .is_some_and(|host| host.eq_ignore_ascii_case("github.com"));
                    links.push(json!({"url":url.to_string(),"kind":if github {"github"} else {"web"},
                        "label":if github {"Open on GitHub"} else {"Open link"},"icon":if github {"github"} else {"link"}}));
                }
            } else if let Some(array) = entry.as_array() {
                for child in array.iter().take(32) {
                    visit(child, depth + 1, links, seen);
                }
            } else {
                visit(entry, depth + 1, links, seen);
            }
        }
    }
    let mut links = Vec::new();
    visit(raw, 0, &mut links, &mut HashSet::new());
    links
}

#[cfg(test)]
mod tests {
    use super::*;
    /// V13: a vendor key cut at any character is never shown, and what waited is
    /// shown before a tool and at the end.
    #[test]
    fn a_vendor_key_cut_between_updates_is_never_shown() {
        let text = |events: Vec<Value>| events.iter().filter_map(|e| e["value"]["text"].as_str()).collect::<String>();
        let chunk = |text: &str| json!({"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}});
        for (prefix, length) in [("sk-", 48), ("xai-", 80), ("AIza", 35)] {
            let body: String = "aB3xQ9mK2pL7vR4t".chars().cycle().take(length).collect();
            let whole = format!("Use {prefix}{body} and then go on.");
            for cut in 1..whole.len() {
                let mut projection = DeepseekProjection::new(Some("run"));
                let mut shown = text(projection.update(&chunk(&whole[..cut])));
                shown.push_str(&text(projection.update(&chunk(&whole[cut..]))));
                shown.push_str(&text(projection.rest()));
                assert!(!shown.contains(&body[length - 10..]), "{prefix} cut at {cut}: {shown}");
                assert!(shown.starts_with("Use ") && shown.ends_with(" and then go on."), "{shown}");
            }
        }
        let mut projection = DeepseekProjection::new(Some("run"));
        assert!(projection.update(&chunk("sk-")).is_empty());
        let events = projection.update(&json!({"update":{"sessionUpdate":"tool_call"}}));
        assert_eq!(events[0]["value"]["text"], "sk-");
        assert_eq!(events[1]["kind"], "evidence");
    }
}
