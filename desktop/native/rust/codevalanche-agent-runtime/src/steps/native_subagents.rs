//! `codevalancheAgentNativeSubagentSignals.ts`: ZCode and Gemini CLI agents,
//! read into one provider-agnostic signal.
use super::js::{self, read_string, timestamp_ms};
use serde_json::{json, Map, Value};

const TEXT_CHARS: usize = 32_000;
const LINE_CHARS: usize = 2 * 1024 * 1024;
const AGENTS: usize = 256;
const ZCODE_PREFIX: &str = "{\"harnessId\":\"zcode\"";

#[derive(Clone, Debug)]
pub(crate) enum Signal {
    Agent {
        source: &'static str,
        child_id: String,
        label: Option<String>,
        role: Option<String>,
        prompt: Option<String>,
        at_ms: Option<f64>,
    },
    Step {
        source: &'static str,
        child_id: String,
        step_id: String,
        tool_name: String,
        input: Value,
        at_ms: Option<f64>,
    },
    StepResult {
        source: &'static str,
        child_id: String,
        step_id: String,
        output: Option<String>,
        failed: bool,
        at_ms: Option<f64>,
    },
    Ended {
        source: &'static str,
        child_id: String,
        status: &'static str,
        report: Option<String>,
        duration_ms: Option<f64>,
        at_ms: Option<f64>,
    },
}
impl Signal {
    pub(crate) fn child_id(&self) -> &str {
        match self {
            Signal::Agent { child_id, .. }
            | Signal::Step { child_id, .. }
            | Signal::StepResult { child_id, .. }
            | Signal::Ended { child_id, .. } => child_id,
        }
    }
    pub(crate) fn source(&self) -> &'static str {
        match self {
            Signal::Agent { source, .. }
            | Signal::Step { source, .. }
            | Signal::StepResult { source, .. }
            | Signal::Ended { source, .. } => source,
        }
    }
    pub(crate) fn at_ms(&self) -> Option<f64> {
        match self {
            Signal::Agent { at_ms, .. }
            | Signal::Step { at_ms, .. }
            | Signal::StepResult { at_ms, .. }
            | Signal::Ended { at_ms, .. } => *at_ms,
        }
    }
}

pub(crate) fn is_zcode_line(content: &str) -> bool {
    content.starts_with(ZCODE_PREFIX)
}
fn get<'a>(m: &'a Map<String, Value>, key: &str) -> &'a Value {
    m.get(key).unwrap_or(&Value::Null)
}
fn bound_text(text: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    Some(if js::ulen(text) > TEXT_CHARS {
        format!("{}…", js::uprefix(text, TEXT_CHARS - 1))
    } else {
        text.to_string()
    })
}
fn none_if_empty(s: String) -> Option<String> {
    (!s.is_empty()).then_some(s)
}
fn first_nonempty(values: impl IntoIterator<Item = String>) -> String {
    values.into_iter().find(|s| !s.is_empty()).unwrap_or_default()
}
fn result_text(result: Option<&Map<String, Value>>) -> Option<String> {
    let result = result?;
    let content = match result.get("content") {
        Some(v) if !v.is_null() => v,
        _ => get(result, "output"),
    };
    if let Some(s) = content.as_str() {
        return bound_text(js::trim(s));
    }
    let blocks = content.as_array()?;
    let text = blocks
        .iter()
        .map(|b| {
            if let Some(t) = b.as_object().and_then(|o| o.get("text")).and_then(Value::as_str) {
                t
            } else {
                b.as_str().unwrap_or("")
            }
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    bound_text(js::trim(&text))
}
fn cancelled(error: Option<&Map<String, Value>>) -> bool {
    let e = |k: &str| error.map(|m| read_string(get(m, k))).unwrap_or_default();
    e("type").to_lowercase().contains("cancel") || e("code") == "TOOL_CANCELLED"
}

/// `createCodevalancheAgentNativeSubagentReader()` (no harness given).
#[derive(Default)]
pub(crate) struct Reader {
    harness_id: Option<String>,
    agents: Vec<(String, bool)>,
    pending: String,
    skipping: bool,
}
impl Reader {
    fn agent(&self, id: &str) -> Option<bool> {
        self.agents.iter().find(|(k, _)| k == id).map(|(_, b)| *b)
    }
    fn remember(&mut self, id: &str, background: bool) {
        match self.agents.iter_mut().find(|(k, _)| k == id) {
            Some(entry) => entry.1 = background || entry.1,
            None => self.agents.push((id.to_string(), background)),
        }
        if self.agents.len() > AGENTS {
            self.agents.remove(0);
        }
    }
    fn zcode_agent(&mut self, call: &str, payload: &Map<String, Value>, input: &Map<String, Value>, at: Option<f64>) -> Signal {
        self.remember(call, get(input, "run_in_background") == true || get(payload, "background") == true);
        let role = first_nonempty([read_string(get(input, "subagent_type")), read_string(get(payload, "agentType"))]);
        Signal::Agent {
            source: "zcode",
            child_id: call.to_string(),
            label: none_if_empty(first_nonempty([
                read_string(get(input, "description")),
                read_string(get(payload, "description")),
                role.clone(),
                read_string(get(payload, "toolName")),
            ])),
            role: none_if_empty(role),
            prompt: bound_text(get(input, "prompt").as_str().map(js::trim).unwrap_or("")),
            at_ms: at,
        }
    }
    fn zcode(&mut self, event: &Value, content: &str) -> Vec<Signal> {
        if !content.contains("\"tool.updated\"") && !content.contains("\"tool_call\"") {
            return vec![];
        }
        let Some(line) = js::parse_record(content) else {
            return vec![];
        };
        let Some(payload) = line["payload"].as_object() else {
            return vec![];
        };
        let at = js::count(&line["timestamp"]).or_else(|| timestamp_ms(&event["ts"]));
        let empty = Map::new();
        let input = get(payload, "input").as_object().unwrap_or(&empty).clone();
        if line["type"] == "model.streaming" {
            let is_agent_call = get(payload, "kind") == "tool_call" && read_string(get(payload, "toolName")).to_lowercase() == "agent";
            if !is_agent_call {
                return vec![];
            }
            let call = read_string(get(payload, "toolCallId"));
            if call.is_empty() {
                return vec![];
            }
            return vec![self.zcode_agent(&call, payload, &input, at)];
        }
        if line["type"] != "tool.updated" {
            return vec![];
        }
        let kind = read_string(get(payload, "kind"));
        let call = read_string(get(payload, "toolCallId"));
        if get(payload, "source") == "subagent" {
            return mirrored(payload, &kind, &call, at);
        }
        if call.is_empty() {
            return vec![];
        }
        if kind == "scheduled" {
            let is_agent = read_string(get(payload, "toolName")).to_lowercase() == "agent"
                || !read_string(get(payload, "agentId")).is_empty()
                || !read_string(get(payload, "childSessionId")).is_empty();
            return if is_agent { vec![self.zcode_agent(&call, payload, &input, at)] } else { vec![] };
        }
        let Some(background) = self.agent(&call) else {
            return vec![];
        };
        if kind == "result" {
            if background || get(payload, "background") == true {
                return vec![];
            }
            let result = get(payload, "result").as_object();
            return vec![Signal::Ended {
                source: "zcode",
                child_id: call,
                status: if result.is_some_and(|r| get(r, "success") == false) { "failed" } else { "finished" },
                report: result_text(result),
                duration_ms: js::count(get(payload, "duration")),
                at_ms: at,
            }];
        }
        if kind == "error" {
            let error = get(payload, "error").as_object();
            return vec![Signal::Ended {
                source: "zcode",
                child_id: call,
                status: if cancelled(error) { "stopped" } else { "failed" },
                report: bound_text(&error.map(|e| read_string(get(e, "message"))).unwrap_or_default()),
                duration_ms: None,
                at_ms: at,
            }];
        }
        vec![]
    }
    fn gemini_chunk(&mut self, event: &Value, chunk: &str) -> Vec<Signal> {
        let mut text = chunk;
        if self.skipping {
            let Some(end) = text.find('\n') else {
                return vec![];
            };
            text = &text[end + 1..];
            self.skipping = false;
        }
        let joined = format!("{}{}", self.pending, text);
        let mut lines: Vec<&str> = joined.split('\n').collect();
        self.pending = lines.pop().unwrap_or("").to_string();
        if js::ulen(&self.pending) > LINE_CHARS {
            self.pending.clear();
            self.skipping = true;
        }
        let mut signals = vec![];
        for line in lines {
            if let Some(s) = self.gemini_line(event, js::trim(line)) {
                signals.push(s)
            }
        }
        signals
    }
    fn gemini_line(&mut self, event: &Value, line: &str) -> Option<Signal> {
        let call = line.contains("\"invoke_agent\"");
        let result = !self.agents.is_empty() && line.contains("\"tool_result\"");
        if (!call && !result) || js::ulen(line) > LINE_CHARS {
            return None;
        }
        let frame = js::parse_record(line)?;
        let at = timestamp_ms(&frame["timestamp"]).or_else(|| timestamp_ms(&event["ts"]));
        let id = read_string(&frame["tool_id"]);
        if id.is_empty() {
            return None;
        }
        if frame["type"] == "tool_use" && frame["tool_name"] == "invoke_agent" {
            let empty = Map::new();
            let parameters = frame["parameters"].as_object().unwrap_or(&empty);
            self.remember(&id, false);
            return Some(Signal::Agent {
                source: "gemini_cli",
                child_id: id,
                label: none_if_empty(read_string(get(parameters, "agent_name"))),
                role: None,
                prompt: bound_text(get(parameters, "prompt").as_str().map(js::trim).unwrap_or("")),
                at_ms: at,
            });
        }
        if frame["type"] != "tool_result" || self.agent(&id).is_none() {
            return None;
        }
        let report = match frame["output"].as_str() {
            Some(o) => js::trim(o).to_string(),
            None => read_string(&frame["error"]["message"]),
        };
        Some(Signal::Ended {
            source: "gemini_cli",
            child_id: id,
            status: if frame["status"] == "error" { "failed" } else { "finished" },
            report: bound_text(&report),
            duration_ms: None,
            at_ms: at,
        })
    }
    /// `read(event)`.
    pub(crate) fn read(&mut self, event: &Value) -> Vec<Signal> {
        let kind = event["kind"].as_str().unwrap_or("");
        if kind == "run.started" {
            let engine = &event["payload"]["engine"];
            let choice = if event["payload"].is_object() && engine.is_object() { &engine["modelChoice"] } else { &Value::Null };
            let id = if choice.is_object() { read_string(&choice["harnessId"]) } else { String::new() };
            self.harness_id = none_if_empty(id);
            return vec![];
        }
        if kind != "evidence.added" && kind != "tool.stdout" {
            return vec![];
        }
        if let Some(h) = &self.harness_id {
            if h != "zcode" && h != "gemini-cli" {
                return vec![];
            }
        }
        let payload = &event["payload"];
        if kind == "evidence.added" {
            let content = if payload["kind"] == "stream_json" { payload["content"].as_str().unwrap_or("") } else { "" };
            return if is_zcode_line(content) { self.zcode(event, content) } else { vec![] };
        }
        if self.harness_id.as_deref() == Some("gemini-cli") {
            if let Some(chunk) = payload["chunk"].as_str() {
                return self.gemini_chunk(event, chunk);
            }
        }
        vec![]
    }
}

fn mirrored(payload: &Map<String, Value>, kind: &str, call: &str, at: Option<f64>) -> Vec<Signal> {
    let child = read_string(get(payload, "parentToolCallId"));
    let step = first_nonempty([read_string(get(payload, "childToolCallId")), call.to_string()]);
    if child.is_empty() || step.is_empty() {
        return vec![];
    }
    let mut signals = vec![];
    let role = read_string(get(payload, "agentType"));
    let description = read_string(get(payload, "description"));
    if !role.is_empty() || !description.is_empty() {
        signals.push(Signal::Agent {
            source: "zcode",
            child_id: child.clone(),
            label: none_if_empty(first_nonempty([description, role.clone()])),
            role: none_if_empty(role),
            prompt: None,
            at_ms: at,
        });
    }
    match kind {
        "scheduled" => signals.push(Signal::Step {
            source: "zcode",
            child_id: child,
            step_id: step,
            tool_name: first_nonempty([read_string(get(payload, "toolName")), "tool".into()]),
            input: match payload.get("input") {
                Some(v) if !v.is_null() => v.clone(),
                _ => json!({}),
            },
            at_ms: at,
        }),
        "result" => {
            let result = get(payload, "result").as_object();
            signals.push(Signal::StepResult {
                source: "zcode",
                child_id: child,
                step_id: step,
                output: result_text(result),
                failed: result.is_some_and(|r| get(r, "success") == false),
                at_ms: at,
            })
        }
        "error" => {
            let error = get(payload, "error").as_object();
            signals.push(Signal::StepResult {
                source: "zcode",
                child_id: child,
                step_id: step,
                output: bound_text(&error.map(|e| read_string(get(e, "message"))).unwrap_or_default()),
                failed: true,
                at_ms: at,
            })
        }
        _ => {}
    }
    signals
}
