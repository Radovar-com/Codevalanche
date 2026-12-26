//! Faithful native reader of the incumbent Gemini headless stream-json contract.
use serde_json::{json, Value};
use std::collections::BTreeMap;
pub const MAX_MESSAGE_CHARS: usize = 4 * 1024 * 1024;
pub const MAX_LINE_CHARS: usize = 2 * 1024 * 1024;
pub const MAX_TOOL_ACTIVITY: usize = 512;
fn count(v: &Value) -> Option<u64> {
    let n = v.as_f64()?;
    if n.is_finite() && n >= 0.0 && n <= 9_007_199_254_740_991.0 && n.fract() == 0.0 {
        Some(n as u64)
    } else {
        None
    }
}
pub fn read_usage(value: &Value) -> Value {
    if !value.is_object() {
        return Value::Null;
    }
    let (Some(total), Some(input), Some(output)) = (
        count(&value["total_tokens"]),
        count(&value["input_tokens"]),
        count(&value["output_tokens"]),
    ) else {
        return Value::Null;
    };
    let mut per_model = vec![];
    if let Some(models) = value["models"].as_object() {
        for (id, model) in models {
            if id.is_empty() || !model.is_object() {
                continue;
            }
            if let (Some(total), Some(input), Some(output)) = (
                count(&model["total_tokens"]),
                count(&model["input_tokens"]),
                count(&model["output_tokens"]),
            ) {
                per_model.push(json!({"modelId":id,"totalTokens":total,"inputTokens":input,"outputTokens":output,"cachedTokens":count(&model["cached"]).unwrap_or(0)}));
            }
        }
    }
    json!({"totalTokens":total,"inputTokens":input,"outputTokens":output,"cachedTokens":count(&value["cached"]).unwrap_or(0),"durationMs":count(&value["duration_ms"]),"toolCalls":count(&value["tool_calls"]),"perModel":per_model})
}
fn js_trim(value: &str) -> &str {
    value.trim_matches(|c|matches!(c,'\u{0009}'..='\u{000d}'|'\u{0020}'|'\u{00a0}'|'\u{1680}'|'\u{2000}'..='\u{200a}'|'\u{2028}'|'\u{2029}'|'\u{202f}'|'\u{205f}'|'\u{3000}'|'\u{feff}'))
}
fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}
fn utf16_slice(value: &str, start: usize, end: usize) -> String {
    String::from_utf16_lossy(
        &value
            .encode_utf16()
            .skip(start)
            .take(end.saturating_sub(start))
            .collect::<Vec<_>>(),
    )
}
pub struct Collector {
    pending: String,
    diagnostic_only: bool,
    state: Value,
    tool_index: BTreeMap<String, usize>,
    deltas: Vec<String>,
    tool_began: bool,
}
impl Collector {
    pub fn new(diagnostic_only: bool) -> Self {
        Self {
            pending: String::new(),
            diagnostic_only,
            state: json!({"sessionId":null,"executedModel":null,"assistantMessage":"","assistantMessageTruncated":false,"toolActivity":[],"toolActivityTruncated":false,"errors":[],"warnings":[],"resultStatus":null,"resultError":null,"usage":null,"eventCount":0,"unparsedLines":0}),
            tool_index: BTreeMap::new(),
            deltas: vec![],
            tool_began: false,
        }
    }
    pub fn snapshot(&self) -> Value {
        self.state.clone()
    }
    pub fn take_deltas(&mut self) -> Vec<String> {
        std::mem::take(&mut self.deltas)
    }
    /// Whether a tool began since this was last asked.
    pub fn take_tool_began(&mut self) -> bool {
        std::mem::take(&mut self.tool_began)
    }
    pub fn push(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.pending.push_str(chunk);
        if !self.pending.contains('\n') && utf16_len(&self.pending) > MAX_LINE_CHARS {
            self.pending.clear();
            self.unparsed();
            return;
        }
        while let Some(at) = self.pending.find('\n') {
            let tail = self.pending.split_off(at + 1);
            let line = std::mem::replace(&mut self.pending, tail);
            self.line(&line[..at]);
        }
    }
    pub fn end(&mut self) {
        if !self.pending.is_empty() {
            let pending = std::mem::take(&mut self.pending);
            self.line(&pending)
        }
    }
    fn unparsed(&mut self) {
        self.state["unparsedLines"] = json!(self.state["unparsedLines"].as_u64().unwrap() + 1)
    }
    fn line(&mut self, line: &str) {
        let line = js_trim(line);
        if line.is_empty() {
            return;
        }
        if utf16_len(line) > MAX_LINE_CHARS {
            self.unparsed();
            return;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(value) if value.is_object() => self.event(&value),
            _ => self.unparsed(),
        }
    }
    fn event(&mut self, event: &Value) {
        let kind = event["type"].as_str().unwrap_or("");
        if self.diagnostic_only && !matches!(kind, "error" | "result") {
            return;
        }
        if !matches!(
            kind,
            "init" | "message" | "tool_use" | "tool_result" | "error" | "result"
        ) {
            self.unparsed();
            return;
        }
        self.state["eventCount"] = json!(self.state["eventCount"].as_u64().unwrap() + 1);
        match kind {
            "init" => {
                if event["session_id"].is_string() {
                    self.state["sessionId"] = event["session_id"].clone()
                }
                if event["model"].is_string() {
                    self.state["executedModel"] = event["model"].clone()
                }
            }
            "message" => {
                if event["role"] != "assistant" {
                    return;
                }
                let Some(content) = event["content"].as_str() else {
                    return;
                };
                let previous = self.state["assistantMessage"].as_str().unwrap();
                let before = utf16_len(previous);
                let replace = event["delta"] != true;
                let next = if replace {
                    content.into()
                } else {
                    format!("{previous}{content}")
                };
                let length = utf16_len(&next);
                let answer = if length > MAX_MESSAGE_CHARS {
                    self.state["assistantMessageTruncated"] = json!(true);
                    utf16_slice(&next, 0, MAX_MESSAGE_CHARS)
                } else {
                    next
                };
                let after = utf16_len(&answer);
                if !replace && after > before {
                    self.deltas.push(utf16_slice(&answer, before, after));
                }
                self.state["assistantMessage"] = json!(answer);
            }
            "tool_use" => {
                self.tool_began = true;
                let (Some(id), Some(name)) =
                    (event["tool_id"].as_str(), event["tool_name"].as_str())
                else {
                    return;
                };
                if self.tool_index.contains_key(id) {
                    return;
                }
                let list = self.state["toolActivity"].as_array_mut().unwrap();
                if list.len() >= MAX_TOOL_ACTIVITY {
                    self.state["toolActivityTruncated"] = json!(true);
                    return;
                }
                self.tool_index.insert(id.into(), list.len());
                list.push(json!({"toolId":id,"toolName":name,"status":null}));
            }
            "tool_result" => {
                let (Some(id), Some(status)) =
                    (event["tool_id"].as_str(), event["status"].as_str())
                else {
                    return;
                };
                if !matches!(status, "success" | "error") {
                    return;
                }
                let list = self.state["toolActivity"].as_array_mut().unwrap();
                if let Some(index) = self.tool_index.get(id) {
                    list[*index]["status"] = json!(status)
                } else {
                    if list.len() >= MAX_TOOL_ACTIVITY {
                        self.state["toolActivityTruncated"] = json!(true);
                        return;
                    }
                    self.tool_index.insert(id.into(), list.len());
                    list.push(json!({"toolId":id,"toolName":"","status":status}));
                }
            }
            "error" => {
                if let Some(message) = event["message"].as_str() {
                    let field = if event["severity"] == "warning" {
                        "warnings"
                    } else {
                        "errors"
                    };
                    self.state[field]
                        .as_array_mut()
                        .unwrap()
                        .push(json!(message));
                }
            }
            _ => {
                if event["status"] == "success" || event["status"] == "error" {
                    self.state["resultStatus"] = event["status"].clone()
                }
                if let Some(message) = event["error"]["message"].as_str() {
                    self.state["resultError"] = json!({"type":event["error"]["type"].as_str().unwrap_or("error"),"message":message})
                }
                let usage = read_usage(&event["stats"]);
                if !usage.is_null() {
                    self.state["usage"] = usage;
                }
            }
        }
    }
}
pub fn project_wire_line(raw: &str, known: &[String]) -> String {
    let newline = raw.ends_with('\n');
    let raw = raw.strip_suffix('\n').unwrap_or(raw);
    let projected = codevalanche_agent_process::redaction::owner(raw, known);
    let Ok(frame) = serde_json::from_str::<Value>(raw) else {
        return format!("{projected}{}", if newline { "\n" } else { "" });
    };
    let special = frame["type"] == "error"
        || (frame["type"] == "result"
            && (frame["status"] == "error" || frame.get("error").is_some()))
        || (frame["type"] == "tool_result" && frame.get("error").is_some());
    if !special {
        return format!("{projected}{}", if newline { "\n" } else { "" });
    }
    let mut output = serde_json::from_str::<Value>(&projected).unwrap_or_else(|_| frame.clone());
    for key in ["error", "message", "reason"] {
        if let Some(value) = frame.get(key) {
            output[key] = known_diagnostic_value(value, known);
        }
    }
    // The acquired known-secret list is the final boundary: no public field
    // is reconstructed from an unredacted original after it. Decoded strings
    // are scrubbed, so JSON escapes and embedded newlines cannot hide a value.
    scrub_known(&mut output, known);
    format!("{output}{}", if newline { "\n" } else { "" })
}
fn has_known(known: &[String]) -> bool {
    known.iter().any(|s| !s.is_empty())
}
/// Replaces acquired known secrets inside every decoded string value.
pub fn scrub_known(value: &mut Value, known: &[String]) {
    if !has_known(known) {
        return;
    }
    match value {
        Value::String(text) => *text = known_only(text, known),
        Value::Array(items) => items.iter_mut().for_each(|v| scrub_known(v, known)),
        Value::Object(map) => map.values_mut().for_each(|v| scrub_known(v, known)),
        _ => {}
    }
}
/// Diagnostic structure redaction of one raw diagnostic value, with the
/// owner's acquired known secrets removed both before and after it. Without
/// acquired secrets this is exactly the incumbent diagnostic projection.
pub fn known_diagnostic_value(value: &Value, known: &[String]) -> Value {
    let mut source = value.clone();
    scrub_known(&mut source, known);
    let encoded = codevalanche_agent_process::redaction::diagnostic(&source.to_string());
    let mut output = serde_json::from_str(&encoded).unwrap_or_else(|_| json!("[redacted]"));
    scrub_known(&mut output, known);
    output
}
/// Removes only the acquired known secrets (no generic pattern policy).
pub fn known_only(value: &str, known: &[String]) -> String {
    let mut out = value.to_string();
    for secret in known.iter().filter(|s| !s.is_empty()) {
        out = out.replace(secret.as_str(), "[REDACTED]");
    }
    out
}
/// A diagnostic message string projected for public summaries and verdicts.
pub fn known_diagnostic_text(message: &str, known: &[String]) -> String {
    use codevalanche_agent_process::redaction::diagnostic;
    if !has_known(known) {
        return diagnostic(message);
    }
    known_only(&diagnostic(&known_only(message, known)), known)
}
/// Wire error projection retains partial lines; overlong frames are withheld
/// until the next newline exactly as the incumbent projection does.
#[derive(Default)]
pub struct WireProjection {
    pending: String,
    overflow: bool,
    /// The answer's text across its frames: a key cut between two is masked.
    shown: codevalanche_agent_process::redaction::AnswerStream,
}
impl WireProjection {
    fn line(&mut self, raw: &str, known: &[String]) -> String {
        let frame = serde_json::from_str::<Value>(raw).unwrap_or_default();
        let piece = (frame["type"] == "message" && frame["role"] == "assistant" && frame["delta"] == true)
            .then(|| frame["content"].as_str())
            .flatten();
        let Some(content) = piece else {
            // The answer pauses or ends here: what waited comes before.
            return self.rest(known) + &project_wire_line(raw, known);
        };
        let shown = self.shown.push(&known_only(content, known));
        if shown == content {
            return project_wire_line(raw, known);
        }
        let mut frame = frame.clone();
        frame["content"] = json!(shown);
        project_wire_line(&format!("{frame}{}", if raw.ends_with('\n') { "\n" } else { "" }), known)
    }
    fn rest(&mut self, known: &[String]) -> String {
        match self.shown.flush() {
            rest if rest.is_empty() => rest,
            rest => project_wire_line(&format!("{}\n", json!({"type":"message","role":"assistant","content":rest,"delta":true})), known),
        }
    }
    pub fn push(&mut self, text: &str, known: &[String]) -> String {
        let mut output = String::new();
        let pieces = text.split('\n').collect::<Vec<_>>();
        for (index, part) in pieces.iter().enumerate() {
            if !self.overflow {
                self.pending.push_str(part);
                if utf16_len(&self.pending) > MAX_LINE_CHARS {
                    self.overflow = true;
                    self.pending.clear();
                }
            }
            if index + 1 < pieces.len() {
                if !self.overflow {
                    let line = format!("{}\n", std::mem::take(&mut self.pending));
                    output.push_str(&self.line(&line, known));
                }
                self.overflow = false;
            }
        }
        output
    }
    pub fn end(&mut self, known: &[String]) -> String {
        if self.overflow {
            self.overflow = false;
            self.pending.clear();
            return String::new();
        }
        let line = std::mem::take(&mut self.pending);
        self.line(&line, known)
    }
}
