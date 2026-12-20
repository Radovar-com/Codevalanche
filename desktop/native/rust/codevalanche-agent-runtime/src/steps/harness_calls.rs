//! `codevalancheAgentRunHarnessToolCalls.ts`: Gemini CLI, ZCode and the
//! DeepSeek harness's tool calls, read as Claude Code's.
use super::js::{self, read_string, WS};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::sync::LazyLock;

pub(crate) const LINE_CHARS: usize = 2 * 1024 * 1024;
pub(crate) const ZCODE_PREFIX: &str = "{\"harnessId\":\"zcode\"";
pub(crate) const DEEPSEEK_HARNESS_ID: &str = "deepseek-harness";
pub(crate) const ACP_SESSION_UPDATE: &str = "session/update";

#[derive(Clone, Debug)]
pub(crate) enum Frame {
    Progress { id: String, output: String },
    Call {
        id: String,
        name: String,
        input: Value,
        description: Option<String>,
        at_ms: Option<f64>,
    },
    Result {
        id: String,
        status: &'static str,
        output: Option<String>,
        at_ms: Option<f64>,
    },
}

pub(crate) fn is_zcode_line(content: &str) -> bool {
    content.starts_with(ZCODE_PREFIX)
}

#[derive(Default)]
pub(crate) struct Reader {
    pending: String,
    skipping: bool,
}
fn get<'a>(m: &'a Map<String, Value>, key: &str) -> &'a Value {
    m.get(key).unwrap_or(&Value::Null)
}
/// `readCount`.
fn read_count(v: &Value) -> Option<f64> {
    js::count(v)
}
impl Reader {
    /// `readGeminiStdout`.
    pub(crate) fn gemini_stdout(&mut self, chunk: &str, at: Option<f64>) -> Vec<Frame> {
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
        let mut frames = vec![];
        for line in lines {
            let trimmed = js::trim(line);
            if trimmed.is_empty() || js::ulen(trimmed) > LINE_CHARS {
                continue;
            }
            if let Some(frame) = gemini_line(trimmed, at) {
                frames.push(frame)
            }
        }
        frames
    }
    /// `readZCodeEvidence`.
    pub(crate) fn zcode(&mut self, content: &str, at: Option<f64>) -> Vec<Frame> {
        if !content.contains("\"tool.updated\"") && !content.contains("\"tool_call\"") {
            return vec![];
        }
        let Some(line) = js::parse_record(content) else {
            return vec![];
        };
        let Some(payload) = line["payload"].as_object() else {
            return vec![];
        };
        if get(payload, "source") == "subagent" {
            return vec![];
        }
        let call = read_string(get(payload, "toolCallId"));
        if call.is_empty() {
            return vec![];
        }
        let id = format!("zcode:{call}");
        let at_ms = read_count(&line["timestamp"]).or(at);
        let kind = read_string(get(payload, "kind"));
        let input = || {
            let i = get(payload, "input");
            if i.is_object() {
                i.clone()
            } else {
                json!({})
            }
        };
        if line["type"] == "model.streaming" {
            let name = read_string(get(payload, "toolName"));
            return if kind == "tool_call" && !name.is_empty() {
                vec![Frame::Call { id, name, input: input(), description: None, at_ms }]
            } else {
                vec![]
            };
        }
        if line["type"] != "tool.updated" {
            return vec![];
        }
        match kind.as_str() {
            "scheduled" => {
                let name = read_string(get(payload, "toolName"));
                if name.is_empty() {
                    vec![]
                } else {
                    vec![Frame::Call { id, name, input: input(), description: None, at_ms }]
                }
            }
            "result" => {
                let result = get(payload, "result").as_object();
                vec![Frame::Result {
                    id,
                    status: if result.is_some_and(|r| get(r, "success") == false) { "failed" } else { "done" },
                    output: result_text(result),
                    at_ms,
                }]
            }
            "error" => {
                let error = get(payload, "error").as_object();
                let e = |k: &str| error.map(|m| read_string(get(m, k))).unwrap_or_default();
                let cancelled = e("type").to_lowercase().contains("cancel") || e("code") == "TOOL_CANCELLED";
                let message = e("message");
                vec![Frame::Result {
                    id,
                    status: if cancelled { "stopped" } else { "failed" },
                    output: (!message.is_empty()).then_some(message),
                    at_ms,
                }]
            }
            _ => vec![],
        }
    }
    /// `readAcpUpdate`.
    pub(crate) fn acp(&mut self, raw: &Map<String, Value>, at: Option<f64>) -> Vec<Frame> {
        let Some(update) = get(raw, "update").as_object() else {
            return vec![];
        };
        let kind = read_string(get(update, "sessionUpdate"));
        let call = read_string(get(update, "toolCallId"));
        if call.is_empty() || (kind != "tool_call" && kind != "tool_call_update") {
            return vec![];
        }
        let id = format!("acp:{call}");
        let mut frames = vec![];
        let title = read_string(get(update, "title"));
        if kind == "tool_call" || !title.is_empty() || update.contains_key("rawInput") {
            let (name, input) = acp_tool(update);
            frames.push(Frame::Call {
                id: id.clone(),
                name,
                input,
                description: (!title.is_empty()).then_some(title),
                at_ms: at,
            });
        }
        let status = read_string(get(update, "status"));
        let mut output = acp_content_text(get(update, "content"));
        if output.is_empty() {
            output = get(update, "rawOutput").as_str().unwrap_or("").to_string();
        }
        if status == "completed" || status == "failed" {
            frames.push(Frame::Result {
                id,
                status: if status == "failed" { "failed" } else { "done" },
                output: (!output.is_empty()).then_some(output),
                at_ms: at,
            });
        } else if !output.is_empty() {
            frames.push(Frame::Progress { id, output });
        }
        frames
    }
}

/// The shell snapshots journaled by Pi, OpenCode and Muse.
pub(crate) fn native_shell(harness: &str, raw: &Value, at: Option<f64>) -> Vec<Frame> {
    let mut frames = Vec::new();
    let command = |frames: &mut Vec<Frame>, id: &str, input: &Value| {
        if !read_string(&input["command"]).is_empty() {
            frames.push(Frame::Call { id: id.into(), name: "Bash".into(), input: input.clone(), description: None, at_ms: at });
        }
    };
    let output = |frames: &mut Vec<Frame>, id: String, text: Option<String>, status: &str| {
        let text = text.filter(|v| !v.is_empty());
        let status = match status {
            "completed" => "done",
            "error" | "failed" => "failed",
            "cancelled" => "stopped",
            _ => {
                if let Some(output) = text { frames.push(Frame::Progress { id, output }); }
                return;
            }
        };
        frames.push(Frame::Result { id, status, output: text, at_ms: at });
    };
    match harness {
        "pi" if !read_string(&raw["toolCallId"]).is_empty() => {
            let id = format!("pi:{}", read_string(&raw["toolCallId"]));
            match raw["type"].as_str() {
                Some("tool_execution_start") if raw["toolName"] == "bash" => command(&mut frames, &id, &raw["args"]),
                Some("tool_execution_update") => output(&mut frames, id, result_text(raw["partialResult"].as_object()), "running"),
                Some("tool_execution_end") => output(&mut frames, id, result_text(raw["result"].as_object()), if raw["isError"] == true { "error" } else { "completed" }),
                _ => {}
            }
        }
        "opencode" if raw["type"] == "opencode.tool" => {
            let part = &raw["part"];
            let state = &part["state"];
            if part["tool"] == "bash" && !read_string(&part["id"]).is_empty() && state.is_object() && state["status"] != "pending" {
                let id = format!("opencode:{}", read_string(&part["id"]));
                command(&mut frames, &id, &state["input"]);
                let text = state["output"].as_str().or(state["error"].as_str()).or(state["metadata"]["output"].as_str());
                output(&mut frames, id, text.map(str::to_owned), &read_string(&state["status"]));
            }
        }
        "muse" if raw["kind"] == "toolCall" && raw["tool"] == "shell" && !read_string(&raw["itemId"]).is_empty() => {
            let id = format!("muse:{}", read_string(&raw["itemId"]));
            let parsed = raw["args"].as_str().and_then(js::parse_record);
            let args = parsed.as_ref().unwrap_or(&raw["args"]);
            command(&mut frames, &id, &json!({"command":args.get("cmd").or(args.get("command"))}));
            output(&mut frames, id, raw["output"].as_str().map(str::to_owned), &read_string(&raw["status"]));
        }
        _ => {}
    }
    frames
}

fn gemini_line(line: &str, at: Option<f64>) -> Option<Frame> {
    if !line.contains("\"tool_use\"") && !line.contains("\"tool_result\"") {
        return None;
    }
    let frame = js::parse_record(line)?;
    let tool = read_string(&frame["tool_id"]);
    if tool.is_empty() {
        return None;
    }
    let at_ms = js::timestamp_ms(&frame["timestamp"]).or(at);
    let id = format!("gemini:{tool}");
    if frame["type"] == "tool_use" {
        let name = read_string(&frame["tool_name"]);
        if name.is_empty() {
            return None;
        }
        let empty = Map::new();
        let parameters = frame["parameters"].as_object().unwrap_or(&empty);
        let (name, input, description) = gemini_tool(&name, parameters);
        return Some(Frame::Call { id, name, input, description, at_ms });
    }
    if frame["type"] != "tool_result" {
        return None;
    }
    let output = match frame["output"].as_str() {
        Some(s) => s.to_string(),
        None => read_string(&frame["error"]["message"]),
    };
    Some(Frame::Result {
        id,
        status: if frame["status"] == "error" { "failed" } else { "done" },
        output: (!output.is_empty()).then_some(output),
        at_ms,
    })
}

const W: &str = r"A-Za-z0-9_\x{17F}\x{212A}";
static URL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r#"(?i)https?://[^{WS}"'<>)]+"#)).unwrap());

/// `/\bhttps?:\/\/[^\s"'<>)]+/iu.exec(prompt)?.[0]`.
fn first_url(prompt: &str) -> Option<String> {
    let word = Regex::new(&format!("[{W}]")).unwrap();
    let mut at = 0;
    while let Some(m) = URL.find_at(prompt, at) {
        let before = prompt[..m.start()].chars().last();
        if before.is_none_or(|c| !word.is_match(&c.to_string())) {
            return Some(m.as_str().to_string());
        }
        at = m.start() + 1;
    }
    None
}

fn gemini_tool(name: &str, p: &Map<String, Value>) -> (String, Value, Option<String>) {
    let file_path = read_string(get(p, "file_path"));
    let dir_path = read_string(get(p, "dir_path"));
    let n = |s: &str| s.to_string();
    match name {
        "run_shell_command" => {
            let d = read_string(get(p, "description"));
            (
                n("Bash"),
                json!({"command": get(p, "command"), "run_in_background": get(p, "is_background") == true}),
                (!d.is_empty()).then_some(d),
            )
        }
        "read_file" => (n("Read"), json!({"file_path": file_path}), None),
        "write_file" => (n("Write"), json!({"file_path": file_path}), None),
        "replace" => (n("Edit"), json!({"file_path": file_path}), None),
        "glob" => (n("Glob"), pattern_path(get(p, "pattern"), &dir_path), None),
        "grep_search" => (n("Grep"), pattern_path(get(p, "pattern"), &dir_path), None),
        "list_directory" => (n("LS"), json!({"path": dir_path}), None),
        "web_fetch" => {
            let prompt = read_string(get(p, "prompt"));
            let url = first_url(&prompt).unwrap_or_else(|| js::uprefix(&prompt, 200));
            (n("WebFetch"), json!({"url": url}), None)
        }
        "google_web_search" => (n("WebSearch"), query(get(p, "query")), None),
        "invoke_agent" => (n("Agent"), description(get(p, "agent_name")), None),
        "read_many_files" => {
            let include: Vec<&str> = get(p, "include")
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            (n(name), json!({"pattern": include.join(", ")}), None)
        }
        _ => (n(name), Value::Object(p.clone()), None),
    }
}
/// An object literal whose value may be `undefined` (then the key is absent to every reader).
fn pattern_path(pattern: &Value, path: &str) -> Value {
    let mut m = Map::new();
    if !pattern.is_null() || false {
        m.insert("pattern".into(), pattern.clone());
    }
    m.insert("path".into(), json!(path));
    Value::Object(m)
}
fn query(v: &Value) -> Value {
    json!({"query": v})
}
fn description(v: &Value) -> Value {
    json!({"description": v})
}

fn acp_tool(update: &Map<String, Value>) -> (String, Value) {
    let empty = Map::new();
    let raw_input = get(update, "rawInput").as_object().unwrap_or(&empty);
    let location = get(update, "locations").as_array().and_then(|a| a.iter().find(|v| v.is_object()));
    let path = [
        location.map(|l| read_string(&l["path"])).unwrap_or_default(),
        read_string(get(raw_input, "path")),
        read_string(get(raw_input, "file_path")),
    ]
    .into_iter()
    .find(|s| !s.is_empty())
    .unwrap_or_default();
    let kind = read_string(get(update, "kind"));
    match kind.as_str() {
        "execute" => ("Bash".into(), json!({"command": get(raw_input, "command")})),
        "read" => ("Read".into(), json!({"file_path": path})),
        "edit" => ("Edit".into(), json!({"file_path": path})),
        "search" => {
            let mut pattern = read_string(get(raw_input, "pattern"));
            if pattern.is_empty() {
                pattern = read_string(get(raw_input, "query"));
            }
            ("Grep".into(), json!({"pattern": pattern, "path": path}))
        }
        "fetch" => ("WebFetch".into(), json!({"url": get(raw_input, "url")})),
        _ => {
            let mut input = raw_input.clone();
            if !path.is_empty() {
                input.insert("path".into(), json!(path));
            }
            (if kind.is_empty() { "tool".into() } else { kind }, Value::Object(input))
        }
    }
}

fn acp_content_text(content: &Value) -> String {
    let Some(entries) = content.as_array() else {
        return String::new();
    };
    entries
        .iter()
        .map(|e| {
            let inner = &e["content"];
            if e.is_object() && inner.is_object() && inner["type"] == "text" {
                inner["text"].as_str().unwrap_or("")
            } else {
                ""
            }
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// `readResultText` (ZCode).
fn result_text(result: Option<&Map<String, Value>>) -> Option<String> {
    let result = result?;
    let content = match result.get("content") {
        Some(v) if !v.is_null() => v,
        _ => get(result, "output"),
    };
    if let Some(s) = content.as_str() {
        return (!s.is_empty()).then(|| s.to_string());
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
    (!text.is_empty()).then_some(text)
}
