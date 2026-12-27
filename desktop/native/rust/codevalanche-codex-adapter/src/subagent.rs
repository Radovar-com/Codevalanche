use serde_json::{json, Value};
#[derive(Default)]
pub struct SubagentForwarder {
    agents: Vec<String>,
    helpers: Vec<String>,
    waiting: Vec<(String, Vec<Value>)>,
}
impl SubagentForwarder {
    pub fn is_agent(&self, thread_id: &str) -> bool {
        self.agents.iter().any(|s| s == thread_id)
    }
    pub fn observe_root(&mut self, method: &str, params: &Value) -> Vec<Value> {
        let mut out = Vec::new();
        if ["item/started", "item/completed"].contains(&method) {
            self.observe_item(&params["item"], &mut out);
        }
        out
    }
    pub fn forward(&mut self, method: &str, params: &Value, thread_id: &str) -> Vec<Value> {
        let mut out = Vec::new();
        if thread_id.is_empty() || self.helpers.iter().any(|s| s == thread_id) {
            return out;
        }
        if method == "thread/started" {
            let kind = classify_thread(&params["thread"]);
            if kind == "internal" && !self.agents.iter().any(|s| s == thread_id) {
                remember(&mut self.helpers, thread_id);
                self.waiting.retain(|(s, _)| s != thread_id);
                return out;
            }
            if kind == "spawned" {
                self.learn(thread_id, &mut out);
            }
        }
        let Some(event) = project_event(method, params, thread_id) else {
            return out;
        };
        if self.agents.iter().any(|s| s == thread_id) {
            self.send(event, &mut out);
        } else {
            if !self.waiting.iter().any(|(s, _)| s == thread_id) {
                if self.waiting.len() >= 16 {
                    self.waiting.remove(0);
                }
                self.waiting.push((thread_id.into(), Vec::new()));
            }
            if let Some((_, events)) = self.waiting.iter_mut().find(|(s, _)| s == thread_id) {
                if events.len() < 64 {
                    events.push(event);
                }
            }
        }
        out
    }
    fn learn(&mut self, id: &str, out: &mut Vec<Value>) {
        if id.is_empty() || self.agents.iter().chain(&self.helpers).any(|s| s == id) {
            return;
        }
        remember(&mut self.agents, id);
        if let Some(index) = self.waiting.iter().position(|(s, _)| s == id) {
            let (_, held) = self.waiting.remove(index);
            for event in held {
                self.send(event, out);
            }
        }
    }
    fn send(&mut self, event: Value, out: &mut Vec<Value>) {
        let item = event["item"].clone();
        out.push(event);
        self.observe_item(&item, out);
    }
    fn observe_item(&mut self, item: &Value, out: &mut Vec<Value>) {
        let key: String = item["type"]
            .as_str()
            .unwrap_or("")
            .chars()
            .filter(char::is_ascii_alphabetic)
            .flat_map(char::to_lowercase)
            .collect();
        // The newer agent tools name the agent here, and only here: they send no `thread/started` for it.
        if key == "subagentactivity" && text(&item["agentPath"]).is_none_or(|path| path.trim_matches('/') != "root") {
            self.learn(text(&item["agentThreadId"]).unwrap_or(""), out);
        }
        if key != "collabagenttoolcall" {
            return;
        }
        if let Some(ids) = item["receiverThreadIds"].as_array() {
            for id in ids.iter().filter_map(Value::as_str) {
                self.learn(id.trim(), out);
            }
        }
    }
}
fn remember(set: &mut Vec<String>, id: &str) {
    if !set.iter().any(|s| s == id) {
        set.push(id.into());
    }
    if set.len() > 256 {
        set.remove(0);
    }
}
fn text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}
fn number(value: &Value) -> Value {
    if value.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0) {
        value.clone()
    } else {
        Value::Null
    }
}
fn classify_thread(thread: &Value) -> &'static str {
    if !thread.is_object() {
        return "unknown";
    }
    if let Some(sub) = thread["source"]
        .get("subAgent")
        .or_else(|| thread["source"].get("subagent"))
    {
        return if sub.is_object() && sub["thread_spawn"].is_object() {
            "spawned"
        } else {
            "internal"
        };
    }
    if thread["source"].is_object() || thread["source"].is_string() {
        return "internal";
    }
    if text(&thread["parentThreadId"]).is_some() {
        "spawned"
    } else {
        "unknown"
    }
}
fn cut(text: &str, start: usize, count: usize) -> String {
    String::from_utf16_lossy(
        &text
            .encode_utf16()
            .skip(start)
            .take(count)
            .collect::<Vec<_>>(),
    )
}
fn bound(value: &Value, depth: usize, key: Option<&str>) -> Value {
    if let Some(s) = value.as_str() {
        let len = s.encode_utf16().count();
        return if key == Some("aggregatedOutput") && len > 40000 {
            json!(format!(
                "{}\n…\n{}",
                cut(s, 0, 20000),
                cut(s, len - 20000, 20000)
            ))
        } else if len > 32000 {
            json!(format!("{}…", cut(s, 0, 32000)))
        } else {
            value.clone()
        };
    }
    if depth >= 6 {
        return if value.is_object() || value.is_array() {
            Value::Null
        } else {
            value.clone()
        };
    }
    if let Some(array) = value.as_array() {
        return json!(array
            .iter()
            .take(200)
            .map(|v| bound(v, depth + 1, None))
            .collect::<Vec<_>>());
    }
    if let Some(object) = value.as_object() {
        return Value::Object(
            object
                .iter()
                .map(|(key, value)| (key.clone(), bound(value, depth + 1, Some(key))))
                .collect(),
        );
    }
    value.clone()
}
fn project_event(method: &str, params: &Value, id: &str) -> Option<Value> {
    let mut out = json!({"threadId":id,"method":method});
    match method {
        "item/started" | "item/completed" => {
            if !params["item"].is_object() {
                return None;
            }
            let mut item = bound(&params["item"], 0, None);
            if params["item"]["type"].as_str().is_some_and(|s| {
                s.replace(['_', '-'], "")
                    .eq_ignore_ascii_case("imagegeneration")
            }) && params["item"]["result"].is_string()
            {
                item["result"] = params["item"]["result"].clone();
            }
            out["turnId"] = json!(text(&params["turnId"]));
            out["item"] = item;
            out[if method == "item/started" {
                "startedAtMs"
            } else {
                "completedAtMs"
            }] = number(
                &params[if method == "item/started" {
                    "startedAtMs"
                } else {
                    "completedAtMs"
                }],
            );
        }
        "turn/started" | "turn/completed" => {
            let turn = &params["turn"];
            out["turn"] = json!({"id":text(&turn["id"]),"status":text(&turn["status"]),"durationMs":number(&turn["durationMs"])});
            if method == "turn/completed" {
                out["error"] = text(&turn["error"]["message"])
                    .map_or(Value::Null, |s| json!({"message":cut(s,0,32000)}));
            }
        }
        "thread/started" => {
            let t = &params["thread"];
            let spawn = &t["source"]["subAgent"]["thread_spawn"];
            out["thread"] = json!({"parentThreadId":text(&t["parentThreadId"]).or_else(||text(&spawn["parent_thread_id"])),"agentNickname":text(&t["agentNickname"]).or_else(||text(&spawn["agent_nickname"])),"agentRole":text(&t["agentRole"]).or_else(||text(&spawn["agent_role"]))});
        }
        "thread/tokenUsage/updated" => {
            let total = number(&params["tokenUsage"]["total"]["totalTokens"]);
            if total.is_null() {
                return None;
            }
            out["turnId"] = json!(text(&params["turnId"]));
            out["tokenUsage"] = json!({"total":{"totalTokens":total}});
        }
        _ => return None,
    }
    Some(out)
}
