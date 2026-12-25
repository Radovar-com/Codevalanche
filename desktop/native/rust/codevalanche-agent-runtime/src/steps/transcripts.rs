//! `codevalancheAgentSubagentTranscripts.ts` (with the subagent-thread line
//! reader of `codevalancheAgentCodexSubagentThreadEvents.ts`): what each
//! subagent did, as its own transcript, and every agent's summary.
use super::codex_subagents::{self, Fold as CodexFold, Subagent};
use super::js::{self, read_string, timestamp_ms, LT, WS};
use super::native_subagents::{self, Reader as NativeReader, Signal};
use super::state::StepFold;
use super::text;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub(crate) const FORMAT: &str = "codevalanche.agent_subagent_transcript.v1";
const CHILDREN: usize = 32;
const LABEL_CHARS: usize = 200;
const PROMPT_CHARS: usize = 4_000;
const REPORT_CHARS: usize = 24_000;
const PROGRESS_CHARS: usize = 300;
const MODEL_CHARS: usize = 120;
const THREAD_EVENT_PREFIX: &str = "{\"format\":\"codevalanche.codex_subagent_thread_event.v1\"";
const W: &str = r"A-Za-z0-9_\x{17F}\x{212A}";

fn re(p: &str) -> Regex {
    Regex::new(p).unwrap()
}
static SEMANTIC_CODEX: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"^\{"schema":"(?:codevalanche|creator)\.harness_semantic_event\.v1","harnessId":"codex","eventType":"item[/.](?:started|completed)""#)
});
static AGENT_CALL_NAME: LazyLock<Regex> = LazyLock::new(|| re(r#""name":"(?:Agent|Task)""#));
static DELIVERY: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)report (?:was|has been) delivered"));
static ASYNC: LazyLock<Regex> = LazyLock::new(|| re(&format!(r"(?i)^async agent launched(?:$|[^{W}])")));
static USAGE: LazyLock<Regex> = LazyLock::new(|| re(r"(?s)<usage>(.*?)</usage>"));
static AGENT_ID_LINE: LazyLock<Regex> =
    LazyLock::new(|| re(&format!(r"^[{WS}]*agentId:[{WS}]*[^{WS}]")));
static CONTROL: LazyLock<Regex> = LazyLock::new(|| re(r"[\x00-\x08\x0b-\x1f\x7f]"));

fn is_w(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '\u{17f}' || c == '\u{212a}'
}
/// `DELIVERY_RECEIPT_PATTERN.test(text)` (`\b…\b`, iu).
fn delivery_receipt(text: &str) -> bool {
    let mut at = 0;
    while let Some(m) = DELIVERY.find_at(text, at) {
        let before = text[..m.start()].chars().last();
        let after = text[m.end()..].chars().next();
        if before.is_none_or(|c| !is_w(c)) && after.is_none_or(|c| !is_w(c)) {
            return true;
        }
        at = m.start() + text[m.start()..].chars().next().map_or(1, char::len_utf8);
    }
    false
}
/// `readUsageBlock`.
fn usage_block(text: &str) -> (Option<f64>, Option<f64>, Option<f64>) {
    let block = USAGE.captures(text).map(|c| c[1].to_string()).unwrap_or_default();
    let read = |name: &str| -> Option<f64> {
        let r = re(&format!(r"(?-u:\b){name}:[{WS}]*([0-9]+)"));
        r.captures(&block).and_then(|c| c[1].parse::<f64>().ok())
    };
    (read("total_tokens"), read("duration_ms"), read("tool_uses"))
}
/// `stripReceiptLines`.
fn strip_receipt_lines(text: &str) -> String {
    let without = USAGE.replace_all(text, "");
    let lines: Vec<&str> = without
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .filter(|l| !AGENT_ID_LINE.is_match(l))
        .collect();
    js::trim(&lines.join("\n")).to_string()
}
/// `presentText`.
fn present_text(text: Option<&str>, limit: usize, multiline: bool) -> Option<String> {
    let text = text.filter(|t| !t.is_empty())?;
    let first = if multiline { text::crlf(text) } else { js::collapse_ws(text) };
    let clean = CONTROL.replace_all(&first, "");
    let clean = js::trim(&clean);
    if clean.is_empty() {
        return None;
    }
    Some(js::bound_ellipsis(&text::redact(clean), limit))
}
fn tool_result_text(content: &Value) -> String {
    if let Some(s) = content.as_str() {
        return s.to_string();
    }
    content
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|b| b.as_object().and_then(|o| o.get("text")).and_then(Value::as_str))
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default()
}
fn sum_tokens(usage: &Map<String, Value>) -> Option<f64> {
    let parts: Vec<Option<f64>> = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"]
        .iter()
        .map(|k| js::count(usage.get(*k).unwrap_or(&Value::Null)))
        .collect();
    parts.iter().any(Option::is_some).then(|| parts.iter().fold(0.0, |t, p| t + p.unwrap_or(0.0)))
}
fn first_line(text: Option<&str>) -> String {
    text.unwrap_or("")
        .split('\n')
        .map(|l| js::trim(l.strip_suffix('\r').unwrap_or(l)))
        .find(|l| !l.is_empty())
        .unwrap_or("")
        .to_string()
}
fn model_id(v: &Value) -> Option<String> {
    let m = read_string(v);
    (!m.is_empty() && m != "<synthetic>" && js::ulen(&m) <= 120).then_some(m)
}
fn get<'a>(m: &'a Map<String, Value>, key: &str) -> &'a Value {
    m.get(key).unwrap_or(&Value::Null)
}
fn opt_or(value: String, fallback: Option<String>) -> Option<String> {
    if value.is_empty() {
        fallback
    } else {
        Some(value)
    }
}

struct Child {
    child_id: String,
    parent_child_id: Option<String>,
    source: &'static str,
    label: String,
    role: Option<String>,
    model: Option<String>,
    prompt: Option<String>,
    status: &'static str,
    background: bool,
    started_at_ms: Option<f64>,
    ended_at_ms: Option<f64>,
    reported_duration_ms: Option<f64>,
    reported_tokens: Option<f64>,
    estimated_tokens: Option<f64>,
    tool_uses: Option<f64>,
    handback: Option<String>,
    tool_result: Option<String>,
    progress: Option<String>,
    nickname: Option<String>,
    turn_durations: Option<Vec<(String, f64)>>,
    codex_words: CodexWords,
    fold: Option<StepFold>,
}

/// Codex: which of its thread's messages belong to an earlier task than the one it has now.
#[derive(Default)]
struct CodexWords {
    task: u32,
    /// Each message (as its narration names it) and its turn.
    said: Vec<(String, String)>,
    ended_turns: HashSet<String>,
    past_turns: HashSet<String>,
    past: HashSet<String>,
}
impl CodexWords {
    fn say(&mut self, item: &Value, turn: &str) {
        let id = read_string(&item["id"]);
        if text::normalize_key(&read_string(&item["type"])) != "agentmessage" || id.is_empty() {
            return;
        }
        let id = format!("message:{id}");
        if self.past_turns.contains(turn) {
            self.past.insert(id);
        } else if !self.said.iter().any(|(said, _)| *said == id) {
            self.said.push((id, turn.to_string()));
        }
    }
    /// A later task began; `idle` when the agent had ended the one before.
    fn next_task(&mut self, task: u32, idle: bool) {
        if self.task == task {
            return;
        }
        self.task = task;
        self.past_turns.extend(self.ended_turns.drain());
        for (id, turn) in std::mem::take(&mut self.said) {
            if idle && !turn.is_empty() {
                self.past_turns.insert(turn.clone());
            }
            if idle || self.past_turns.contains(&turn) {
                self.past.insert(id);
            } else {
                self.said.push((id, turn));
            }
        }
    }
}

#[derive(Clone, PartialEq)]
pub(crate) enum StepsFor {
    None,
    Only(String),
}

/// `createCodevalancheAgentSubagentTranscriptFold`.
pub(crate) struct TranscriptFold {
    steps_for: StepsFor,
    order: Vec<String>,
    children: HashMap<String, Child>,
    task_to_child: HashMap<String, String>,
    codex: CodexFold,
    native: NativeReader,
    run_id: Option<Option<Value>>,
    last_seq: f64,
    run_ended: bool,
    workspace_root: Option<String>,
}

fn with_payload(event: &Value, kind: Option<&str>, payload: Value) -> Value {
    let mut e = event.clone();
    if let Some(k) = kind {
        e["kind"] = json!(k);
    }
    e["payload"] = payload;
    e
}
fn payload_with(event: &Value, entries: &[(&str, Value)]) -> Value {
    let mut p = event["payload"].as_object().cloned().unwrap_or_default();
    for (k, v) in entries {
        p.insert(k.to_string(), v.clone());
    }
    Value::Object(p)
}

impl TranscriptFold {
    pub(crate) fn new(steps_for: StepsFor) -> Self {
        Self {
            steps_for,
            order: vec![],
            children: HashMap::new(),
            task_to_child: HashMap::new(),
            codex: CodexFold::default(),
            native: NativeReader::default(),
            run_id: None,
            last_seq: f64::NEG_INFINITY,
            run_ended: false,
            workspace_root: None,
        }
    }
    fn keeps_steps(&self, id: &str) -> bool {
        matches!(&self.steps_for, StepsFor::Only(only) if only == id)
    }
    fn ensure(&mut self, id: &str, source: &'static str, at: Option<f64>) -> &mut Child {
        let mut fold = None;
        if !self.children.contains_key(id) {
            fold = (source == "claude_cli" && self.keeps_steps(id)).then(|| StepFold::new(self.workspace_root.as_deref()));
            while self.children.len() >= CHILDREN {
                let oldest = self
                    .order
                    .iter()
                    .find(|k| self.children[*k].status != "working")
                    .or(self.order.first())
                    .cloned();
                let Some(oldest) = oldest else { break };
                self.children.remove(&oldest);
                self.order.retain(|k| k != &oldest);
            }
            self.order.push(id.to_string());
        }
        self.children.entry(id.to_string()).or_insert_with(|| Child {
            child_id: id.to_string(),
            parent_child_id: None,
            source,
            label: String::new(),
            role: None,
            model: None,
            prompt: None,
            status: "working",
            background: false,
            started_at_ms: at,
            ended_at_ms: None,
            reported_duration_ms: None,
            reported_tokens: None,
            estimated_tokens: None,
            tool_uses: None,
            handback: None,
            tool_result: None,
            progress: None,
            nickname: None,
            turn_durations: None,
            codex_words: CodexWords::default(),
            fold,
        })
    }
    fn end(child: &mut Child, status: &'static str, event: &Value) {
        child.status = status;
        if child.ended_at_ms.is_none() {
            child.ended_at_ms = timestamp_ms(&event["ts"]);
        }
        if let Some(fold) = &mut child.fold {
            fold.accept(&with_payload(event, Some("run.cancelled"), json!({})));
        }
    }

    // ── Claude Code ─────────────────────────────────────────────────────────

    fn agent_tool_uses(&mut self, event: &Value, blocks: &[Value], parent: Option<&str>) {
        for block in blocks {
            let Some(b) = block.as_object() else { continue };
            if get(b, "type") != "tool_use" {
                continue;
            }
            let name = read_string(get(b, "name")).to_lowercase();
            let empty = Map::new();
            let args = get(b, "input").as_object().unwrap_or(&empty);
            if let Some(parent) = parent.filter(|_| name == "subagenthandback") {
                let message = get(args, "message").as_str().map(js::trim).unwrap_or("").to_string();
                if let Some(child) = self.children.get_mut(parent) {
                    if !message.is_empty() {
                        child.handback = Some(message);
                    }
                }
                continue;
            }
            let id = read_string(get(b, "id"));
            if !(name == "agent" || name == "task") || id.is_empty() {
                continue;
            }
            let at = timestamp_ms(&event["ts"]);
            let child = self.ensure(&id, "claude_cli", at);
            child.parent_child_id = parent.map(String::from);
            let description = read_string(get(args, "description"));
            let kind = read_string(get(args, "subagent_type"));
            child.label = if !description.is_empty() {
                description
            } else if !kind.is_empty() {
                kind.clone()
            } else {
                child.label.clone()
            };
            if !kind.is_empty() {
                child.role = Some(kind);
            }
            if let Some(p) = get(args, "prompt").as_str().filter(|p| !js::trim(p).is_empty()) {
                child.prompt = Some(js::trim(p).to_string());
            }
            child.background = child.background || get(args, "run_in_background") == true;
        }
    }
    fn nested_frame(&mut self, event: &Value, content: &str, frame: &Map<String, Value>, parent: &str) {
        let at = timestamp_ms(&event["ts"]);
        let child = self.ensure(parent, "claude_cli", at);
        if let Some(fold) = &mut child.fold {
            let from = format!("\"parent_tool_use_id\":{}", js::stringify(&json!(parent)));
            let own = content.replacen(&from, "\"parent_tool_use_id\":null", 1);
            fold.accept(&with_payload(event, None, payload_with(event, &[("content", json!(own))])));
        }
        let message = get(frame, "message");
        if get(frame, "type") == "assistant" && message.is_object() {
            let usage = &message["usage"];
            let size = usage.as_object().and_then(sum_tokens);
            if size.is_some() && size != child.estimated_tokens {
                child.estimated_tokens = size;
            }
            if let Some(model) = model_id(&message["model"]) {
                if Some(&model) != child.model.as_ref() {
                    child.model = Some(model);
                }
            }
            let blocks = message["content"].as_array().cloned().unwrap_or_default();
            self.agent_tool_uses(event, &blocks, Some(parent));
        } else if get(frame, "type") == "user" {
            // An agent it started itself reports to it, not to the turn.
            self.tool_results(event, frame, Some(parent));
        }
    }
    fn tool_results(&mut self, event: &Value, frame: &Map<String, Value>, parent: Option<&str>) {
        let message = get(frame, "message");
        let blocks: Vec<Value> = if message.is_object() {
            message["content"]
                .as_array()
                .map(|a| a.iter().filter(|b| b.is_object() && b["type"] == "tool_result").cloned().collect())
                .unwrap_or_default()
        } else {
            vec![]
        };
        let meta = if blocks.len() == 1 { get(frame, "tool_use_result").as_object().cloned() } else { None };
        let m = |k: &str| meta.as_ref().map(|m| get(m, k).clone()).unwrap_or(Value::Null);
        for block in &blocks {
            let Some(child) = self.children.get_mut(&read_string(&block["tool_use_id"])) else {
                continue;
            };
            if parent.is_some() && child.parent_child_id.as_deref() != parent {
                continue;
            }
            let text = tool_result_text(&block["content"]);
            if child.model.is_none() {
                child.model = model_id(&m("resolvedModel"));
            }
            if child.role.as_deref().unwrap_or("").is_empty() {
                child.role = opt_or(read_string(&m("agentType")), None);
            }
            if m("status") == "async_launched" || ASYNC.is_match(js::trim(&text)) {
                child.background = true;
                continue;
            }
            let usage = usage_block(&text);
            child.reported_tokens = js::count(&m("totalTokens")).or(usage.0).or(child.reported_tokens);
            child.reported_duration_ms = js::count(&m("totalDurationMs")).or(usage.1).or(child.reported_duration_ms);
            child.tool_uses = js::count(&m("totalToolUseCount")).or(usage.2).or(child.tool_uses);
            let cleaned = strip_receipt_lines(&text);
            child.tool_result = (!cleaned.is_empty() && !delivery_receipt(&cleaned)).then_some(cleaned);
            if child.status == "working" {
                Self::end(child, if block["is_error"] == true { "failed" } else { "finished" }, event);
            }
        }
    }
    fn task_frame(&mut self, event: &Value, frame: &Map<String, Value>) {
        let task = read_string(get(frame, "task_id"));
        let tool_use = read_string(get(frame, "tool_use_id"));
        if !task.is_empty() && !tool_use.is_empty() {
            self.task_to_child.insert(task.clone(), tool_use.clone());
        }
        let key = if !tool_use.is_empty() {
            tool_use
        } else {
            self.task_to_child.get(&task).cloned().unwrap_or_default()
        };
        let Some(child) = self.children.get_mut(&key) else {
            return;
        };
        let usage = get(frame, "usage");
        let u = |k: &str| if usage.is_object() { js::count(&usage[k]) } else { None };
        child.reported_tokens = u("total_tokens").or(child.reported_tokens);
        child.reported_duration_ms = u("duration_ms").or(child.reported_duration_ms);
        child.tool_uses = u("tool_uses").or(child.tool_uses);
        let subtype = get(frame, "subtype");
        if subtype == "task_started" {
            if get(frame, "is_backgrounded") == true {
                child.background = true;
            }
            if child.role.as_deref().unwrap_or("").is_empty() {
                child.role = opt_or(read_string(get(frame, "subagent_type")), None);
            }
        }
        if subtype == "task_progress" {
            child.progress = opt_or(read_string(get(frame, "summary")), child.progress.take());
        }
        if subtype == "task_notification" && child.status == "working" {
            let status = read_string(get(frame, "status"));
            let to = if status == "failed" {
                "failed"
            } else if status == "stopped" || status == "killed" {
                "stopped"
            } else {
                "finished"
            };
            Self::end(child, to, event);
        }
    }
    fn claude_line(&mut self, event: &Value, content: &str) {
        let nested = content.contains("\"parent_tool_use_id\":\"");
        let agent_call = content.contains("\"tool_use\"") && AGENT_CALL_NAME.is_match(content);
        let tool_result = !self.children.is_empty() && content.contains("\"tool_result\"");
        let task = content.contains("\"subtype\":\"task_");
        if !nested && !agent_call && !tool_result && !task {
            return;
        }
        let Some(frame) = js::parse_record(content) else {
            return;
        };
        let frame = frame.as_object().unwrap();
        if let Some(parent) = get(frame, "parent_tool_use_id").as_str().filter(|p| !p.is_empty()) {
            let parent = parent.to_string();
            return self.nested_frame(event, content, frame, &parent);
        }
        let message = get(frame, "message");
        match get(frame, "type").as_str() {
            Some("system") => self.task_frame(event, frame),
            Some("assistant") => {
                let blocks = if message.is_object() { message["content"].as_array().cloned().unwrap_or_default() } else { vec![] };
                self.agent_tool_uses(event, &blocks, None)
            }
            Some("user") => self.tool_results(event, frame, None),
            _ => {}
        }
    }

    // ── Codex ───────────────────────────────────────────────────────────────

    fn codex_line(&mut self, event: &Value, content: &str) {
        if !content.contains("\"subAgentActivity\"") && !content.contains("\"collabAgentToolCall\"") {
            return;
        }
        let Some(parsed) = js::parse_record(content) else { return };
        let raw = &parsed["raw"];
        let Some(item) = (if raw.is_object() { raw["item"].as_object() } else { None }) else {
            return;
        };
        if !codex_subagents::is_subagent_item_type(get(item, "type")) {
            return;
        }
        let changed = self.codex.accept(item, timestamp_ms(&event["ts"]));
        for thread in changed {
            if let Some(sub) = self.codex.get(&thread) {
                let run_ended = self.run_ended;
                let child = self.ensure(&thread, "codex", sub.first_seen_at_ms);
                apply_codex(child, &sub, run_ended);
            }
        }
    }
    fn codex_thread_line(&mut self, event: &Value, content: &str) -> Result<(), String> {
        let Some(parsed) = js::parse_record(content) else { return Ok(()) };
        let thread = read_string(&parsed["threadId"]);
        let method = read_string(&parsed["method"]);
        let methods = ["thread/started", "turn/started", "turn/completed", "item/started", "item/completed", "thread/tokenUsage/updated"];
        if thread.is_empty() || js::ulen(&thread) > 200 || !methods.contains(&method.as_str()) {
            return Ok(());
        }
        let at = timestamp_ms(&event["ts"]);
        let keeps = self.keeps_steps(&thread);
        let root = self.workspace_root.clone();
        let child = self.ensure(&thread, "codex", at);
        let or_null = |k: &str| match parsed.get(k) {
            Some(v) if !v.is_null() => v.clone(),
            _ => Value::Null,
        };
        match method.as_str() {
            "item/started" | "item/completed" => {
                if child.fold.is_none() && keeps {
                    child.fold = Some(StepFold::new(root.as_deref()));
                }
                let Some(fold) = &mut child.fold else { return Ok(()) };
                child.codex_words.say(&parsed["item"], &read_string(&parsed["turnId"]));
                let raw = json!({"type":method,"threadId":thread,"turnId":or_null("turnId"),"item":or_null("item"),"startedAtMs":or_null("startedAtMs"),"completedAtMs":or_null("completedAtMs")});
                let line = js::stringify(&json!({"schema":"codevalanche.harness_semantic_event.v1","harnessId":"codex","eventType":method,"raw":raw}));
                fold.accept(&with_payload(event, None, payload_with(event, &[("kind", json!("stream_json")), ("content", json!(line))])));
            }
            "thread/started" => {
                let t = &parsed["thread"];
                child.nickname = opt_or(read_string(&t["agentNickname"]), child.nickname.take());
                child.role = opt_or(read_string(&t["agentRole"]), child.role.take());
                if child.label.is_empty() {
                    child.label = child.nickname.clone().unwrap_or_default();
                }
                let parent = read_string(&t["parentThreadId"]);
                if !parent.is_empty() && parent != child.child_id && self.children.contains_key(&parent) {
                    self.children.get_mut(&thread).unwrap().parent_child_id = Some(parent);
                }
            }
            "turn/started" => {
                if child.started_at_ms.is_none() {
                    child.started_at_ms = at;
                }
            }
            "turn/completed" => {
                let turn = &parsed["turn"];
                let id = read_string(&turn["id"]);
                if !id.is_empty() {
                    child.codex_words.ended_turns.insert(id.clone());
                }
                let duration = js::count(&turn["durationMs"]);
                let (false, Some(duration)) = (id.is_empty(), duration) else { return Ok(()) };
                let turns = child.turn_durations.get_or_insert_with(Vec::new);
                match turns.iter_mut().find(|(k, _)| *k == id) {
                    Some(entry) => entry.1 = duration,
                    None => turns.push((id, duration)),
                }
                child.reported_duration_ms = Some(turns.iter().fold(0.0, |t, (_, d)| t + d));
            }
            _ => {
                // `own.tokenUsage?.total.totalTokens`: a present usage without `total` throws.
                let usage = parsed.get("tokenUsage").unwrap_or(&Value::Null);
                if !usage.is_null() {
                    let total = &usage["total"];
                    if total.is_null() {
                        let what = if usage.is_object() && usage.get("total").is_some_and(Value::is_null) { "null" } else { "undefined" };
                        return Err(format!("Cannot read properties of {what} (reading 'totalTokens')"));
                    }
                }
                let tokens = js::count(&usage["total"]["totalTokens"]);
                if let Some(tokens) = tokens.filter(|t| Some(*t) != child.reported_tokens) {
                    child.reported_tokens = Some(tokens);
                }
            }
        }
        Ok(())
    }

    // ── every other harness ────────────────────────────────────────────────

    fn native_signal(&mut self, event: &Value, signal: Signal) -> Result<(), String> {
        let at_ms = signal.at_ms();
        let keeps = self.keeps_steps(signal.child_id());
        let root = self.workspace_root.clone();
        let event_at = at_ms.or_else(|| timestamp_ms(&event["ts"]));
        let child = self.ensure(&signal.child_id().to_string(), signal.source(), event_at);
        let mut at = event.clone();
        if let Some(ms) = at_ms {
            at["ts"] = json!(js::iso(ms)?);
        }
        match signal {
            Signal::Agent { label, role, prompt, .. } => {
                if child.label.is_empty() {
                    child.label = label.unwrap_or_default();
                }
                if child.role.is_none() {
                    child.role = role;
                }
                if child.prompt.is_none() {
                    child.prompt = prompt;
                }
            }
            Signal::Ended { status, report, duration_ms, .. } => {
                if child.status != "working" {
                    return Ok(());
                }
                child.tool_result = report.or(child.tool_result.take());
                child.reported_duration_ms = duration_ms.or(child.reported_duration_ms);
                Self::end(child, status, &at);
            }
            other => {
                if child.fold.is_none() && keeps {
                    child.fold = Some(StepFold::new(root.as_deref()));
                }
                let Some(fold) = &mut child.fold else { return Ok(()) };
                let frame = match other {
                    Signal::Step { source, step_id, tool_name, input, .. } => json!({
                        "type": "assistant",
                        "message": {"id": format!("{source}:{step_id}"), "content": [{"type":"tool_use","id":step_id,"name":tool_name,"input":input}]},
                        "parent_tool_use_id": null,
                    }),
                    Signal::StepResult { step_id, output, failed, .. } => json!({
                        "type": "user",
                        "message": {"content": [{"type":"tool_result","tool_use_id":step_id,"content":output.unwrap_or_default(),"is_error":failed}]},
                        "parent_tool_use_id": null,
                    }),
                    _ => unreachable!(),
                };
                let payload = payload_with(event, &[("kind", json!("stream_json")), ("content", json!(js::stringify(&frame)))]);
                fold.accept(&with_payload(&at, Some("evidence.added"), payload));
            }
        }
        Ok(())
    }

    fn settle_run(&mut self, event: &Value) {
        if self.run_ended {
            return;
        }
        self.run_ended = true;
        for id in self.order.clone() {
            let child = self.children.get_mut(&id).unwrap();
            if child.status != "working" || child.background {
                continue;
            }
            Self::end(child, "stopped", event);
        }
    }

    /// `accept(event)`.
    pub(crate) fn accept(&mut self, event: &Value) -> Result<(), String> {
        let Some(seq) = event.get("seq").and_then(Value::as_f64) else {
            return Ok(());
        };
        let run = event.get("runId").cloned();
        match &self.run_id {
            None if run.as_ref().is_some_and(Value::is_string) => self.run_id = Some(run),
            None => {
                if run != Some(Value::Null) {
                    return Ok(());
                }
            }
            Some(id) => {
                if id != &run {
                    return Ok(());
                }
            }
        }
        if seq <= self.last_seq {
            return Ok(());
        }
        self.last_seq = seq;
        for signal in self.native.read(event) {
            self.native_signal(event, signal)?;
        }
        let kind = event["kind"].as_str().unwrap_or("");
        if kind == "run.started" && self.workspace_root.is_none() {
            let workspace = &event["payload"]["workspace"];
            let root_ref = if workspace.is_object() { read_string(&workspace["rootRef"]) } else { String::new() };
            if let Some(local) = root_ref.strip_prefix("local:") {
                self.workspace_root = Some(local.to_string());
            }
        } else if matches!(kind, "run.finished" | "run.failed" | "run.cancelled") {
            self.settle_run(event);
        } else if kind == "evidence.added" {
            let payload = &event["payload"];
            let content = if payload["kind"] == "stream_json" { payload["content"].as_str().unwrap_or("") } else { "" };
            if !content.is_empty() && !native_subagents::is_zcode_line(content) {
                if content.starts_with(THREAD_EVENT_PREFIX) {
                    self.codex_thread_line(event, content)?;
                } else if SEMANTIC_CODEX.is_match(&js::uprefix(content, 160)) {
                    self.codex_line(event, content);
                } else {
                    self.claude_line(event, content);
                }
            }
        }
        Ok(())
    }

    fn summarize(child: &Child) -> Result<Value, String> {
        let measured = match (child.started_at_ms, child.ended_at_ms) {
            (Some(s), Some(e)) if e >= s => Some(e - s),
            _ => None,
        };
        let tokens = child.reported_tokens.or(child.estimated_tokens);
        Ok(json!({
            "childId": child.child_id,
            "parentChildId": child.parent_child_id,
            "source": child.source,
            "label": present_text(Some(&child.label), LABEL_CHARS, false).unwrap_or_default(),
            "role": present_text(child.role.as_deref(), LABEL_CHARS, false),
            "status": child.status,
            "startedAt": child.started_at_ms.map(js::iso).transpose()?,
            "endedAt": child.ended_at_ms.map(js::iso).transpose()?,
            "durationMs": child.reported_duration_ms.or(measured).map(js::num),
            "tokens": tokens.map(js::num),
            "tokensEstimated": child.reported_tokens.is_none() && tokens.is_some(),
            "toolUses": child.tool_uses.map(js::num),
            "model": present_text(child.model.as_deref(), MODEL_CHARS, false),
        }))
    }

    /// `get(childId)`.
    pub(crate) fn get(&self, id: &str) -> Result<Option<Value>, String> {
        let Some(child) = self.children.get(id) else {
            return Ok(None);
        };
        let snapshot = child.fold.as_ref().map(StepFold::snapshot).transpose()?;
        let ended = child.status != "working";
        let last_words: Option<Value> = if ended {
            snapshot.as_ref().and_then(|s| {
                s["narration"].as_array().and_then(|n| {
                    n.iter()
                        .rev()
                        .find(|i| i["kind"] == "message" && !i["id"].as_str().is_some_and(|id| child.codex_words.past.contains(id)))
                        .cloned()
                })
            })
        } else {
            None
        };
        let raw_report = child
            .handback
            .clone()
            .or_else(|| child.tool_result.clone())
            .or_else(|| last_words.as_ref().and_then(|w| w["text"].as_str().map(String::from)));
        let report = present_text(raw_report.as_deref(), REPORT_CHARS, true);
        let steps = snapshot.map(|s| without_handback(s, last_words.as_ref(), raw_report.as_deref(), report.as_deref()));
        let mut value = json!({"format": FORMAT});
        for (k, v) in Self::summarize(child)?.as_object().unwrap() {
            value[k] = v.clone();
        }
        value["prompt"] = json!(present_text(child.prompt.as_deref(), PROMPT_CHARS, true));
        value["report"] = json!(report);
        value["progress"] = json!(if child.status == "working" { present_text(child.progress.as_deref(), PROGRESS_CHARS, false) } else { None });
        value["steps"] = steps.unwrap_or(Value::Null);
        Ok(Some(value))
    }
    /// `summaries()`.
    pub(crate) fn summaries(&self) -> Result<Vec<Value>, String> {
        self.order.iter().map(|id| Self::summarize(&self.children[id])).collect()
    }
}

fn apply_codex(child: &mut Child, sub: &Subagent, run_ended: bool) {
    let name = sub.name.clone().filter(|n| !n.is_empty());
    let nickname = child.nickname.clone().filter(|n| !n.is_empty());
    let first = first_line(sub.task.as_deref());
    child.label = name.or(nickname).unwrap_or_else(|| if first.is_empty() { child.label.clone() } else { first });
    child.prompt = sub.task.clone();
    child.codex_words.next_task(sub.later_tasks, child.status != "working");
    if let Some(m) = sub.model.as_ref().and_then(|m| model_id(&json!(m))) {
        child.model = Some(m);
    }
    child.tool_result = sub.result.clone();
    if sub.first_seen_at_ms.is_some() {
        child.started_at_ms = sub.first_seen_at_ms;
    }
    child.ended_at_ms = sub.ended_at_ms;
    child.status = match sub.status {
        "running" if run_ended => "stopped",
        "running" => "working",
        "done" => "finished",
        other => other,
    };
}

/// `withoutHandback`.
fn without_handback(mut snapshot: Value, last_words: Option<&Value>, raw_report: Option<&str>, report: Option<&str>) -> Value {
    let steps = snapshot["steps"].as_array().cloned().unwrap_or_default();
    let mut next_kept: HashMap<String, Value> = HashMap::new();
    let mut following = Value::Null;
    for step in steps.iter().rev() {
        let id = step["id"].as_str().unwrap_or("").to_string();
        if step["toolName"].as_str().unwrap_or("").to_lowercase() == "subagenthandback" {
            next_kept.insert(id, following.clone());
        } else {
            following = json!(id);
        }
    }
    let kept_steps: Vec<Value> = steps
        .into_iter()
        .filter(|s| !next_kept.contains_key(s["id"].as_str().unwrap_or("")))
        .collect();
    // The last words are one item of this snapshot: the newest message (narration ids are unique).
    let last_words_id = last_words.map(|w| w["id"].clone());
    let narration: Vec<Value> = snapshot["narration"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|item| {
            let is_last = last_words_id.as_ref().is_some_and(|id| &item["id"] == id);
            !is_last || raw_report != last_words.and_then(|w| w["text"].as_str())
        })
        .filter(|item| {
            let Some(report) = report.filter(|r| !r.is_empty()) else { return true };
            item["kind"] != "message" || js::trim(item["text"].as_str().unwrap_or("")) != js::trim(report)
        })
        .map(|mut item| {
            if let Some(before) = item["beforeStepId"].as_str() {
                if let Some(next) = next_kept.get(before) {
                    item["beforeStepId"] = next.clone();
                }
            }
            item
        })
        .collect();
    snapshot["steps"] = Value::Array(kept_steps);
    snapshot["narration"] = Value::Array(narration);
    snapshot
}

#[allow(dead_code)]
const _LT: &str = LT;
