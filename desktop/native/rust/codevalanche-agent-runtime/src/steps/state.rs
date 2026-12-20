//! `codevalancheChatStepsState.ts` and `codevalancheAgentRunSteps.ts`: the
//! steps of one agent turn, folded from its journal.
use super::codex_subagents::{self, Fold as CodexFold};
use super::describe::{self, Seed};
use super::harness_calls::{self, Frame, Reader as HarnessReader};
use super::js::{self, read_string, timestamp_ms};
use super::output::{mode_for, Mode, OutputBuffer};
use super::text::{self, normalize_key, RootPattern};
use super::LIMITS;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub(crate) const FORMAT: &str = "codevalanche.agent_run_steps.v1";
const STEER_DELIVERED_PREFIX: &str = "{\"format\":\"codevalanche.harness_steer_delivered.v1\"";
const ANSWER_MARK_CHARS: usize = 80;

static SEMANTIC_PREFIX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\{"schema":"(?:codevalanche|creator)\.harness_semantic_event\.v1","harnessId":"([^"]*)","eventType":"([^"]*)""#).unwrap()
});
static CLAUDE_FILE_CREATED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^File created successfully at:").unwrap());
static BACKGROUND_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|[^A-Za-z0-9_])ID:[\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}]*([A-Za-z0-9_\-]{1,200})").unwrap());
static TASK_ENDED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:completed|failed|stopped|killed)$").unwrap());

#[derive(Clone, Debug)]
struct Question {
    questions: Vec<(String, String, Vec<(String, String)>)>,
    answers: Option<HashMap<String, (Vec<String>, String)>>,
}

#[derive(Clone, Debug)]
struct Step {
    id: String,
    kind: &'static str,
    file_action: Option<&'static str>,
    raw_label: String,
    tool_name: Option<String>,
    status: &'static str,
    started_at_ms: Option<f64>,
    ended_at_ms: Option<f64>,
    reported_duration_ms: Option<f64>,
    exit_code: Option<f64>,
    output: Option<OutputBuffer>,
    output_final: bool,
    output_hidden: bool,
    subagent: Option<(Option<String>, Option<String>, Option<String>)>,
    review: Option<(String, Option<String>)>,
    raw_description: String,
    background: Option<&'static str>,
    question: Option<Question>,
}

#[derive(Clone, Debug)]
pub(crate) struct Narration {
    pub id: String,
    pub kind: &'static str,
    pub text: String,
    pub message_id: Option<String>,
    pub before_step_id: Option<String>,
    pub run_limit: Option<Value>,
}

/// `createCodevalancheChatStepsState`.
pub(crate) struct StepsState {
    root: Option<String>,
    root_pattern: Option<RootPattern>,
    run_id: Option<String>,
    settled: bool,
    omitted_step_count: usize,
    arena: Vec<Step>,
    steps: HashMap<String, usize>,
    order: Vec<usize>,
    retired: HashSet<String>,
    settled_kind: Option<String>,
    settled_by_interruption: bool,
    narr: Vec<Narration>,
    narration: Vec<usize>,
    narration_by_id: HashMap<String, usize>,
    steer_by_message_id: HashMap<String, usize>,
    pending: Vec<usize>,
    omitted_narration: usize,
    last_message_id: Option<String>,
    codex_prompt_seen: bool,
    codex_subagents: CodexFold,
    claude_answer_ids: HashSet<String>,
    claude_text_ids: HashMap<String, Vec<String>>,
    last_claude_message_key: Option<String>,
    kept: Option<(String, String)>,
    claude_background: HashMap<String, usize>,
    harness: HarnessReader,
    harness_id: String,
    codex_tokens: Option<f64>,
    codex_at_compaction: HashMap<String, Option<f64>>,
    warnings_said: HashSet<String>,
    wire: Value,
}

fn empty() -> &'static Map<String, Value> {
    static EMPTY: LazyLock<Map<String, Value>> = LazyLock::new(Map::new);
    &EMPTY
}
fn get<'a>(m: &'a Map<String, Value>, key: &str) -> &'a Value {
    m.get(key).unwrap_or(&Value::Null)
}
fn flatten_words(text: &str) -> String {
    js::trim(&js::collapse_ws(text)).to_string()
}
/// `String(number)` for a finite number.
pub(crate) fn number_string(v: &Value) -> String {
    match v {
        Value::Number(_) => js::stringify(v),
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        _ => "undefined".into(),
    }
}

/// `readCodevalancheNativeHarnessWarning`.
fn native_warning(event_type: &str, raw: &Map<String, Value>) -> Option<String> {
    let t = |k: &str| get(raw, k).as_str().map(|s| js::trim(s).to_string()).unwrap_or_default();
    let message = if event_type == "configWarning" || event_type == "deprecationNotice" {
        [t("summary"), t("details")].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n")
    } else {
        t("message")
    };
    if message.is_empty() {
        return None;
    }
    if event_type == "guardianWarning" {
        if let Some(rest) = message.strip_prefix("Automatic approval review approved") {
            let next = rest.chars().next();
            // `\b` (u flag, no i): an ASCII word character continues the word.
            if next.is_none_or(|c| !(c.is_ascii_alphanumeric() || c == '_')) {
                return None;
            }
        }
    }
    // f105 (20 Nov 2026): Codex's note that it has no catalogue entry for the
    // model (a local server, a custom provider) is for its own log, not a step.
    if fallback_model_metadata(&message) {
        return None;
    }
    Some(message)
}
/// `/^Model metadata for `[^`\n]*` not found\b/u`.
fn fallback_model_metadata(message: &str) -> bool {
    let Some(rest) = message.strip_prefix("Model metadata for `") else { return false };
    let Some(end) = rest.find(['`', '\n']) else { return false };
    if rest.as_bytes()[end] != b'`' {
        return false;
    }
    let Some(after) = rest[end + 1..].strip_prefix(" not found") else { return false };
    after.chars().next().is_none_or(|c| !(c.is_alphanumeric() || c == '_'))
}
#[cfg(test)]
mod fallback_model_metadata_tests {
    use super::native_warning;
    use serde_json::{json, Map, Value};
    fn raw(message: &str) -> Map<String, Value> {
        json!({"threadId": "t", "message": message}).as_object().unwrap().clone()
    }
    #[test]
    fn f105_codex_fallback_model_metadata_note_is_not_a_step() {
        let note = "Model metadata for `f6-synthetic-provider` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
        assert_eq!(native_warning("warning", &raw(note)), None);
        assert_eq!(native_warning("warning", &raw("The workspace configuration could not be loaded.")).as_deref(), Some("The workspace configuration could not be loaded."));
        // Only that note: other words about model metadata are still said.
        assert!(native_warning("warning", &raw("Model metadata for `x` not foundation.")).is_some());
        assert!(native_warning("warning", &raw("Model metadata for `x\n` not found.")).is_some());
    }
}
/// `formatCodevalancheNativeCompactionNote`.
pub(crate) fn compaction_note(trigger: Option<&str>, before: Option<f64>, after: Option<f64>) -> String {
    let n = |v: f64| number_string(&js::num(v));
    let before = match before {
        Some(b) => n(b),
        None if after.is_none() => String::new(),
        None => "-".into(),
    };
    let after = after.map(n).unwrap_or_default();
    js::trim(&[trigger.unwrap_or("unknown").to_string(), before, after].join(" ")).to_string()
}
/// `parseCodevalancheNativeCompactionNote` over `String(trigger) String(pre) String(post)`.
fn claude_compact_note(frame: &Map<String, Value>) -> Option<String> {
    if get(frame, "type") != "system" || get(frame, "subtype") != "compact_boundary" {
        return None;
    }
    let meta = get(frame, "compact_metadata");
    let s = |v: &Value| match v {
        Value::Null if !meta.is_object() => "undefined".to_string(),
        _ => js_string_of(v),
    };
    let text = format!("{} {} {}", s(&meta["trigger"]), s(&meta["pre_tokens"]), s(&meta["post_tokens"]));
    let parts: Vec<&str> = js::trim(&text).split(|c| js::is_ws(c)).filter(|p| !p.is_empty()).collect();
    let count = |p: Option<&&str>| -> Option<f64> {
        let n = js_number(p?);
        (n.fract() == 0.0 && n.abs() <= 9007199254740991.0 && n > 0.0).then_some(n)
    };
    let trigger = parts.first().copied().filter(|t| *t == "auto" || *t == "manual");
    Some(compaction_note(trigger, count(parts.get(1)), count(parts.get(2))))
}
/// `String(value)` for a JSON value read off an object (absent reads `undefined`).
fn js_string_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(_) => js::stringify(v),
        Value::Bool(b) => b.to_string(),
        Value::Null => "null".into(),
        Value::Array(a) => a.iter().map(|e| if e.is_null() { String::new() } else { js_string_of(e) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
/// `Number(text)` for a whitespace-free token.
fn js_number(text: &str) -> f64 {
    if text.is_empty() {
        return 0.0;
    }
    let lower = text.to_ascii_lowercase();
    if let Some(hex) = lower.strip_prefix("0x") {
        return u64::from_str_radix(hex, 16).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if let Some(b) = lower.strip_prefix("0b") {
        return u64::from_str_radix(b, 2).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if let Some(o) = lower.strip_prefix("0o") {
        return u64::from_str_radix(o, 8).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if matches!(text, "Infinity" | "+Infinity") {
        return f64::INFINITY;
    }
    if text == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    let valid = text.chars().all(|c| c.is_ascii_digit() || matches!(c, '.' | 'e' | 'E' | '+' | '-'));
    if !valid || lower.contains("inf") || lower.contains("nan") {
        return f64::NAN;
    }
    text.parse::<f64>().unwrap_or(f64::NAN)
}
/// `readCodevalancheAgentBudgetNote`.
fn budget_note(payload: &Map<String, Value>) -> Option<Value> {
    fn run_note(p: &Map<String, Value>, budget_id: &Value) -> Option<Value> {
        let metric = if budget_id == "run.steps" {
            "steps"
        } else if budget_id == "run.tokens" {
            "tokens"
        } else {
            return None;
        };
        let severity = get(p, "severity").as_str().filter(|s| *s == "warning" || *s == "blocked")?;
        let current = js::finite(get(p, "current"))?;
        let limit = js::finite(get(p, "limit"))?;
        Some(json!({"metric":metric,"severity":severity,"current":js::num(current),"limit":js::num(limit)}))
    }
    if let Some(note) = run_note(payload, get(payload, "budgetId")) {
        return Some(note);
    }
    if get(payload, "budgetId") != "workspace.tokens" {
        return None;
    }
    let mut note = run_note(payload, &json!("run.tokens"))?;
    note["scope"] = json!("workspace");
    Some(note)
}

impl StepsState {
    pub(crate) fn new(workspace_root: Option<&str>) -> Self {
        let root = text::normalize_root(workspace_root);
        let root_pattern = text::root_pattern(root.as_deref());
        Self {
            root,
            root_pattern,
            run_id: None,
            settled: false,
            omitted_step_count: 0,
            arena: vec![],
            steps: HashMap::new(),
            order: vec![],
            retired: HashSet::new(),
            settled_kind: None,
            settled_by_interruption: false,
            narr: vec![],
            narration: vec![],
            narration_by_id: HashMap::new(),
            steer_by_message_id: HashMap::new(),
            pending: vec![],
            omitted_narration: 0,
            last_message_id: None,
            codex_prompt_seen: false,
            codex_subagents: CodexFold::default(),
            claude_answer_ids: HashSet::new(),
            claude_text_ids: HashMap::new(),
            last_claude_message_key: None,
            kept: None,
            claude_background: HashMap::new(),
            harness: HarnessReader::default(),
            harness_id: String::new(),
            codex_tokens: None,
            codex_at_compaction: HashMap::new(),
            warnings_said: HashSet::new(),
            wire: Value::Null,
        }
    }

    fn step(&mut self, id: &str) -> Option<&mut Step> {
        let i = *self.steps.get(id)?;
        Some(&mut self.arena[i])
    }
    fn relative(&self) -> impl Fn(&str) -> String + '_ {
        move |p: &str| text::relative_path(p, self.root.as_deref())
    }

    fn open_step(&mut self, id: &str, seed: &Seed, started_at_ms: Option<f64>) -> Option<usize> {
        if self.retired.contains(id) {
            return None;
        }
        if let Some(i) = self.steps.get(id) {
            return Some(*i);
        }
        let step = Step {
            id: id.to_string(),
            kind: seed.kind,
            file_action: seed.file_action,
            raw_label: seed.label.clone(),
            tool_name: seed.tool_name.clone(),
            status: if self.settled { "stopped" } else { "running" },
            started_at_ms,
            ended_at_ms: None,
            reported_duration_ms: None,
            exit_code: None,
            output: None,
            output_final: false,
            output_hidden: seed.output_hidden,
            subagent: None,
            review: None,
            raw_description: seed.description.clone().unwrap_or_default(),
            background: seed.background.then_some("running"),
            question: None,
        };
        let index = self.arena.len();
        self.arena.push(step);
        self.steps.insert(id.to_string(), index);
        self.order.push(index);
        for n in std::mem::take(&mut self.pending) {
            self.narr[n].before_step_id = Some(id.to_string());
        }
        self.trim_steps();
        // A row trimmed at once is retired (never when it is running).
        self.steps.get(id).copied()
    }
    fn trim_steps(&mut self) {
        while self.order.len() > LIMITS.steps {
            let position = self
                .order
                .iter()
                .position(|i| self.arena[*i].status != "running")
                .unwrap_or(0);
            let dropped = self.order.remove(position);
            let id = self.arena[dropped].id.clone();
            self.steps.remove(&id);
            self.retired.insert(id);
            self.omitted_step_count += 1;
        }
    }

    // ── narration ─────────────────────────────────────────────────────────

    fn record_narration(&mut self, item: Narration) {
        let index = self.narr.len();
        if let Some(m) = &item.message_id {
            self.steer_by_message_id.insert(m.clone(), index);
        }
        self.narration_by_id.insert(item.id.clone(), index);
        self.narr.push(item);
        self.narration.push(index);
        self.pending.push(index);
        while self.narration.len() > LIMITS.narration_items {
            let dropped = self.narration.remove(0);
            let id = self.narr[dropped].id.clone();
            self.narration_by_id.remove(&id);
            if let Some(m) = self.narr[dropped].message_id.clone() {
                self.steer_by_message_id.remove(&m);
            }
            self.pending.retain(|p| *p != dropped);
            self.omitted_narration += 1;
        }
    }
    fn narration_item(id: String, kind: &'static str, text: String, message_id: Option<String>) -> Narration {
        Narration {
            id,
            kind,
            text,
            message_id,
            before_step_id: None,
            run_limit: None,
        }
    }
    fn codex_message(&mut self, item: &Map<String, Value>) -> bool {
        let item_id = read_string(get(item, "id"));
        let text = get(item, "text").as_str().map(|s| js::trim(s).to_string()).unwrap_or_default();
        if item_id.is_empty() || text.is_empty() {
            return false;
        }
        let id = format!("message:{item_id}");
        self.last_message_id = Some(id.clone());
        if let Some(i) = self.narration_by_id.get(&id).copied() {
            if self.narr[i].text == text {
                return false;
            }
            self.narr[i].text = text;
            return true;
        }
        self.record_narration(Self::narration_item(id, "message", text, None));
        true
    }
    fn newest_steer(&self, matches: impl Fn(&Narration) -> bool) -> Option<usize> {
        self.narration
            .iter()
            .rev()
            .copied()
            .find(|i| self.narr[*i].kind == "steer" && matches(&self.narr[*i]))
    }
    fn codex_user_message(&mut self, item: &Map<String, Value>) -> bool {
        let item_id = read_string(get(item, "id"));
        let client_id = read_string(get(item, "clientId"));
        if client_id.is_empty() && !self.codex_prompt_seen {
            self.codex_prompt_seen = true;
            return false;
        }
        let mut text = codex_user_message_text(get(item, "content"));
        if text.is_empty() {
            text = read_string(get(item, "text"));
        }
        let existing = self
            .narration_by_id
            .get(&format!("steer:item:{item_id}"))
            .copied()
            .or_else(|| {
                if !client_id.is_empty() {
                    self.steer_by_message_id.get(&client_id).copied()
                } else {
                    self.newest_steer(|s| s.message_id.is_some() && s.text.is_empty())
                }
            });
        if let Some(i) = existing {
            if client_id.is_empty() && !item_id.is_empty() {
                self.narration_by_id.insert(format!("steer:item:{item_id}"), i);
            }
            if text.is_empty() || self.narr[i].text == text {
                return false;
            }
            self.narr[i].text = text;
            return true;
        }
        let id = if client_id.is_empty() {
            format!("steer:item:{item_id}")
        } else {
            format!("steer:{client_id}")
        };
        let message_id = (!client_id.is_empty()).then_some(client_id);
        self.record_narration(Self::narration_item(id, "steer", text, message_id));
        true
    }
    fn claude_text(&mut self, message_id: &str, value: &Value) -> bool {
        let text = value.as_str().map(|s| js::trim(s).to_string()).unwrap_or_default();
        if text.is_empty() {
            return false;
        }
        let key = if message_id.is_empty() {
            format!("anonymous:{}", self.narration.len())
        } else {
            message_id.to_string()
        };
        let ids = self.claude_text_ids.get(&key).cloned().unwrap_or_default();
        if ids
            .iter()
            .any(|id| self.narration_by_id.get(id).is_some_and(|i| self.narr[*i].text == text))
        {
            return false;
        }
        let id = format!("message:claude:{key}:{}", ids.len());
        let mut ids = ids;
        ids.push(id.clone());
        self.claude_text_ids.insert(key.clone(), ids);
        self.last_claude_message_key = Some(key);
        self.last_message_id = Some(id.clone());
        self.record_narration(Self::narration_item(id, "message", text, None));
        true
    }
    fn claude_turn_result(&mut self, result: &Map<String, Value>) -> bool {
        let ok = get(result, "is_error") != true
            && get(result, "result").as_str().is_some_and(|r| !js::trim(r).is_empty());
        if !ok {
            return false;
        }
        let Some(key) = self.last_claude_message_key.take() else {
            return false;
        };
        let mut changed = false;
        for id in self.claude_text_ids.get(&key).cloned().unwrap_or_default() {
            if self.claude_answer_ids.insert(id) {
                changed = true;
            }
        }
        changed
    }
    fn steer_delivered(&mut self) -> bool {
        let message_id = read_string(&self.wire["messageId"]);
        if message_id.is_empty() || self.steer_by_message_id.contains_key(&message_id) {
            return false;
        }
        if let Some(i) = self.newest_steer(|s| s.message_id.is_none()) {
            self.narr[i].message_id = Some(message_id.clone());
            self.steer_by_message_id.insert(message_id, i);
            return true;
        }
        self.record_narration(Self::narration_item(
            format!("steer:{message_id}"),
            "steer",
            String::new(),
            Some(message_id),
        ));
        true
    }

    // ── Codex subagents ───────────────────────────────────────────────────

    fn codex_subagent_item(&mut self, event: &Value, item: &Map<String, Value>) -> bool {
        let changed_threads = self.codex_subagents.accept(item, timestamp_ms(&event["ts"]));
        let mut changed = false;
        for thread in changed_threads {
            let Some(sub) = self.codex_subagents.get(&thread) else {
                continue;
            };
            let label = describe::subagent_label(sub.name.as_deref(), sub.task.as_deref());
            let seed = Seed {
                kind: "subagent",
                label: label.clone(),
                ..Seed::default()
            };
            let Some(i) = self.open_step(&format!("subagent:{thread}"), &seed, sub.first_seen_at_ms) else {
                continue;
            };
            let settled = self.settled;
            let step = &mut self.arena[i];
            step.raw_label = label;
            step.subagent = Some((sub.path.clone(), sub.task.clone(), sub.result.clone()));
            if sub.first_seen_at_ms.is_some() {
                step.started_at_ms = sub.first_seen_at_ms;
            }
            if sub.status == "running" {
                if !settled {
                    step.status = "running";
                    step.ended_at_ms = None;
                }
            } else {
                finish(step, sub.status, sub.ended_at_ms);
            }
            changed = true;
        }
        changed
    }

    // ── kernel events ─────────────────────────────────────────────────────

    fn native_tool(&mut self, event: &Value, kind: &str, payload: &Map<String, Value>) -> bool {
        let capability = read_string(get(payload, "capabilityId"));
        let tool_call = read_string(get(payload, "toolCallId"));
        if capability == "external_agent.run" && (kind == "tool.resolved" || kind == "tool.failed") {
            return self.keep_answer(get(payload, "output"));
        }
        if tool_call.is_empty() || capability == "external_agent.run" || capability == "planner.propose" {
            return false;
        }
        let id = format!("tool:{tool_call}");
        let at = timestamp_ms(&event["ts"]);
        if kind == "tool.requested" {
            let seed = describe::native_tool(&capability, get(payload, "input"), &self.relative());
            return self.open_step(&id, &seed, at).is_some();
        }
        let Some(step) = self.step(&id) else {
            return false;
        };
        if step.kind == "command" && step.status == "stopped" { return false; }
        match kind {
            "tool.started" => {
                step.started_at_ms = timestamp_ms(&json!(read_string(get(payload, "startedAt"))))
                    .or(at)
                    .or(step.started_at_ms);
                true
            }
            "tool.stdout" | "tool.stderr" => {
                let chunk = get(payload, "chunk").as_str().unwrap_or("");
                if chunk.is_empty() || step.output_hidden {
                    return false;
                }
                let mode = mode_for(step.kind);
                step.output.get_or_insert_with(|| OutputBuffer::new(mode)).append(chunk);
                true
            }
            "tool.exited" => match js::integer(get(payload, "exitCode")) {
                Some(code) => {
                    step.exit_code = Some(code);
                    true
                }
                None => false,
            },
            "tool.resolved" => {
                let failed = step.exit_code.is_some_and(|c| c != 0.0);
                finish(step, if failed { "failed" } else { "done" }, at);
                true
            }
            "tool.failed" => {
                let error = get(payload, "error");
                let mut message = if error.is_object() { read_string(&error["message"]) } else { String::new() };
                if message.is_empty() {
                    message = read_string(error);
                }
                if !message.is_empty() && !step.output_hidden {
                    let output = step.output.get_or_insert_with(|| OutputBuffer::new(Mode::Tail));
                    let lead = if output.has_text() { "\n" } else { "" };
                    output.append(&format!("{lead}{message}\n"));
                }
                finish(step, "failed", at);
                true
            }
            _ => false,
        }
    }
    fn keep_answer(&mut self, output: &Value) -> bool {
        let raw = if output.is_object() {
            output["assistantMessage"].as_str().map(|s| js::trim(s).to_string()).unwrap_or_default()
        } else {
            String::new()
        };
        if raw.is_empty() || self.kept.as_ref().is_some_and(|k| k.0 == raw) {
            return false;
        }
        let flat = flatten_words(&raw);
        self.kept = Some((raw, flat));
        true
    }
    fn kept_holds(&self, text: &str) -> bool {
        let flat = flatten_words(text);
        self.kept.as_ref().is_some_and(|k| !flat.is_empty() && k.1.contains(&flat))
    }
    fn approval(&mut self, event: &Value, kind: &str, payload: &Map<String, Value>) -> bool {
        let approval = read_string(get(payload, "approvalId"));
        if approval.is_empty() {
            return false;
        }
        let id = format!("approval:{approval}");
        let at = timestamp_ms(&event["ts"]);
        if kind == "approval.requested" {
            let native = get(payload, "nativeRequest");
            let native = native.as_object().unwrap_or(empty());
            let computer = get(native, "computerUse");
            let preview = read_string(get(native, "commandPreview"));
            let label = if !preview.is_empty() {
                super::shell::describe(&json!(preview), None)
            } else if computer.is_object() {
                read_string(&computer["application"])
            } else {
                String::new()
            };
            let seed = Seed {
                kind: "approval",
                label,
                ..Seed::default()
            };
            return self.open_step(&id, &seed, at).is_some();
        }
        let Some(step) = self.step(&id) else {
            return false;
        };
        if step.status != "running" {
            return false;
        }
        finish(step, if kind == "approval.rejected" { "failed" } else { "done" }, at);
        true
    }
    fn question(&mut self, event: &Value, kind: &str, payload: &Map<String, Value>) -> bool {
        let request = read_string(get(payload, "requestId"));
        if request.is_empty() {
            return false;
        }
        let id = format!("question:{request}");
        let at = timestamp_ms(&event["ts"]);
        if kind == "user_question.requested" {
            let (label, record) = read_question(get(payload, "questions"));
            let seed = Seed {
                kind: "question",
                label,
                ..Seed::default()
            };
            return match self.open_step(&id, &seed, at) {
                Some(i) => {
                    self.arena[i].question = Some(record);
                    true
                }
                None => false,
            };
        }
        if kind == "user_question.resume_started" {
            return false;
        }
        let Some(step) = self.step(&id) else {
            return false;
        };
        if step.status != "running" {
            return false;
        }
        if kind == "user_question.answered" {
            if let Some(q) = &mut step.question {
                q.answers = read_answers(get(payload, "answers"));
            }
        }
        finish(step, if kind == "user_question.answered" { "done" } else { "failed" }, at);
        true
    }

    // ── harness evidence ──────────────────────────────────────────────────

    fn evidence(&mut self, event: &Value, payload: &Map<String, Value>) -> bool {
        if get(payload, "kind") != "stream_json" {
            return false;
        }
        let content = get(payload, "content").as_str().unwrap_or("");
        if content.is_empty() {
            return false;
        }
        if self.wire["format"] == "codevalanche.claude_command_tail.v1" {
            let id = format!("claude:{}", read_string(&self.wire["toolUseId"]));
            let Some(text) = self.wire["output"].as_str() else { return false };
            return self.harness_tool_calls(vec![Frame::Progress { id, output: text.into() }]);
        }
        let at = timestamp_ms(&event["ts"]);
        if harness_calls::is_zcode_line(content) {
            let frames = self.harness.zcode(content, at);
            return self.harness_tool_calls(frames);
        }
        let head = js::uprefix(content, 200);
        if let Some(c) = SEMANTIC_PREFIX.captures(&head) {
            let harness = c[1].to_string();
            let event_type = c[2].to_string();
            if harness == harness_calls::DEEPSEEK_HARNESS_ID && event_type == harness_calls::ACP_SESSION_UPDATE {
                let Some(raw) = self.wire.get("raw").and_then(Value::as_object).cloned() else {
                    return false;
                };
                let frames = self.harness.acp(&raw, at);
                return self.harness_tool_calls(frames);
            }
            // The app's own ACP connection journals tool calls under "acp"
            // (acp_connection.rs). Only shell calls become rows, as for Pi, OpenCode and Muse.
            if harness == "acp" && event_type == harness_calls::ACP_SESSION_UPDATE {
                let Some(raw) = self.wire.get("raw").and_then(Value::as_object).cloned() else {
                    return false;
                };
                let frames = self
                    .harness
                    .acp(&raw, at)
                    .into_iter()
                    .filter(|f| !matches!(f, Frame::Call { name, .. } if name != "Bash"))
                    .collect();
                return self.harness_tool_calls(frames);
            }
            if harness != "codex" {
                return self.harness_tool_calls(harness_calls::native_shell(&harness, &self.wire["raw"], at));
            }
            if event_type == "thread/tokenUsage/updated" {
                self.codex_tokens = text::codex_context_tokens(content).or(self.codex_tokens);
                return false;
            }
            let item_event = matches!(
                event_type.as_str(),
                "item/started" | "item/completed" | "item.started" | "item.updated" | "item.completed"
            );
            let warning = matches!(
                event_type.as_str(),
                "guardianWarning" | "configWarning" | "warning" | "deprecationNotice"
            );
            if !item_event
                && event_type != "item/commandExecution/outputDelta"
                && event_type != "item/autoApprovalReview/completed"
                && !warning
            {
                return false;
            }
            let Some(raw) = self.wire.get("raw").and_then(Value::as_object).cloned() else {
                return false;
            };
            if event_type == "item/commandExecution/outputDelta" {
                return self.codex_output_delta(&raw);
            }
            if event_type == "item/autoApprovalReview/completed" {
                return self.codex_auto_review(event, &raw);
            }
            if warning {
                let text = native_warning(&event_type, &raw);
                let text = self.warning_once(&event_type, text);
                return self.note(event, "warning", text, None);
            }
            return self.codex_item(event, &event_type, &raw);
        }
        let claude_text = content.starts_with("{\"type\":\"assistant\"") && content.contains("\"text\"");
        let claude_result = content.starts_with("{\"type\":\"result\"");
        if !claude_text
            && !claude_result
            && !content.contains("\"compact_boundary\"")
            && !content.contains("\"tool_use\"")
            && !content.contains("\"tool_result\"")
            && !content.contains("\"task_")
        {
            return false;
        }
        let Some(parsed) = self.wire.as_object().cloned() else {
            return false;
        };
        if !get(&parsed, "parent_tool_use_id").is_null() {
            return false;
        }
        if get(&parsed, "type") == "result" {
            return self.claude_turn_result(&parsed);
        }
        if get(&parsed, "type") == "system" {
            if self.claude_background_task(&parsed) {
                return true;
            }
            let note = claude_compact_note(&parsed);
            return self.note(event, "compaction", note, None);
        }
        let message = get(&parsed, "message");
        let blocks: Vec<Value> = if message.is_object() {
            message["content"].as_array().cloned().unwrap_or_default()
        } else {
            vec![]
        };
        let mut changed = false;
        if get(&parsed, "type") == "assistant" {
            let message_id = read_string(&message["id"]);
            for block in &blocks {
                let Some(b) = block.as_object() else { continue };
                if get(b, "type") == "tool_use" {
                    changed = self.claude_tool_use(event, b) || changed;
                } else if get(b, "type") == "text" {
                    changed = self.claude_text(&message_id, get(b, "text")) || changed;
                }
            }
        } else if get(&parsed, "type") == "user" {
            for block in &blocks {
                let Some(b) = block.as_object() else { continue };
                if get(b, "type") == "tool_result" {
                    changed = self.claude_tool_result(event, b) || changed;
                }
            }
        }
        changed
    }
    fn warning_once(&mut self, event_type: &str, text: Option<String>) -> Option<String> {
        let text = text?;
        if event_type == "guardianWarning" {
            return Some(text);
        }
        let key = js::trim(&js::collapse_ws(&text)).to_string();
        if !self.warnings_said.insert(key) {
            return None;
        }
        Some(text)
    }
    fn codex_output_delta(&mut self, raw: &Map<String, Value>) -> bool {
        let item = read_string(get(raw, "itemId"));
        let delta = get(raw, "delta").as_str().unwrap_or("");
        if item.is_empty() || delta.is_empty() {
            return false;
        }
        let Some(step) = self.step(&format!("codex:{item}")) else {
            return false;
        };
        if step.status != "running" || step.output_final || step.output_hidden {
            return false;
        }
        let mode = mode_for(step.kind);
        step.output.get_or_insert_with(|| OutputBuffer::new(mode)).append(delta);
        true
    }
    fn codex_auto_review(&mut self, event: &Value, raw: &Map<String, Value>) -> bool {
        let target = read_string(get(raw, "targetItemId"));
        let review = get(raw, "review");
        let status = if review.is_object() { read_string(&review["status"]) } else { String::new() };
        if target.is_empty() || status.is_empty() {
            return false;
        }
        let id = format!("codex:{target}");
        let verdict = normalize_key(&status);
        if verdict == "approved" || verdict == "inprogress" {
            let Some(step) = self.step(&id) else {
                return false;
            };
            if step.review.is_none() {
                return false;
            }
            step.review = None;
            return true;
        }
        let at = timestamp_ms(&event["ts"]);
        let seed = describe::codex_review_action(get(raw, "action"));
        let Some(i) = self.open_step(&id, &seed, at) else {
            return false;
        };
        let rationale = read_string(&review["rationale"]);
        let step = &mut self.arena[i];
        step.review = Some((status, (!rationale.is_empty()).then_some(rationale)));
        if step.status == "running" {
            finish(step, "failed", at);
        }
        true
    }
    fn note(&mut self, event: &Value, kind: &'static str, text: Option<String>, run_limit: Option<Value>) -> bool {
        let Some(text) = text.filter(|t| !t.is_empty()) else {
            return false;
        };
        let id = format!("{kind}:{}", number_string(&event["seq"]));
        let mut item = Self::narration_item(id, kind, text, None);
        item.run_limit = run_limit;
        self.record_narration(item);
        true
    }
    fn codex_item(&mut self, event: &Value, event_type: &str, raw: &Map<String, Value>) -> bool {
        let Some(item) = get(raw, "item").as_object() else {
            return false;
        };
        let item_id = read_string(get(item, "id"));
        if item_id.is_empty() {
            return false;
        }
        let completed = event_type == "item/completed" || event_type == "item.completed";
        let item_type = normalize_key(&read_string(get(item, "type")));
        if item_type == "agentmessage" {
            return completed && self.codex_message(item);
        }
        if item_type == "contextcompaction" {
            if !completed {
                if !self.codex_at_compaction.contains_key(&item_id) {
                    self.codex_at_compaction.insert(item_id, self.codex_tokens);
                }
                return false;
            }
            let before = self.codex_at_compaction.get(&item_id).copied().flatten();
            let after = if self.codex_at_compaction.contains_key(&item_id) && self.codex_tokens.is_some() && self.codex_tokens != before {
                self.codex_tokens
            } else {
                None
            };
            let note = compaction_note(None, before, after);
            return self.note(event, "compaction", Some(note), None);
        }
        if item_type == "usermessage" {
            return completed && self.codex_user_message(item);
        }
        if codex_subagents::is_subagent_item_type(get(item, "type")) {
            return self.codex_subagent_item(event, item);
        }
        let Some(seed) = describe::codex_item(item, &self.relative()) else {
            return false;
        };
        let started = js::finite(get(raw, "startedAtMs")).or_else(|| timestamp_ms(&event["ts"]));
        let id = format!("codex:{item_id}");
        if seed.kind == "command" && (self.settled || self.steps.get(&id).is_some_and(|i| self.arena[*i].status == "stopped")) {
            return false;
        }
        let Some(i) = self.open_step(&id, &seed, started) else {
            return false;
        };
        let step = &mut self.arena[i];
        describe_patch(step, &seed);
        let status = codex_item_status(get(item, "status"));
        let exit = js::integer(get(item, "exitCode")).or_else(|| js::integer(get(item, "exit_code")));
        if exit.is_some() {
            step.exit_code = exit;
        }
        let duration = js::finite(get(item, "durationMs")).or_else(|| js::finite(get(item, "duration_ms")));
        if let Some(d) = duration.filter(|d| *d >= 0.0) {
            step.reported_duration_ms = Some(d);
        }
        if let Some(final_output) = describe::codex_item_output(item) {
            if !step.output_hidden && (completed || step.output.is_none()) {
                let mut buffer = OutputBuffer::new(mode_for(step.kind));
                buffer.append(&final_output);
                step.output = Some(buffer);
                step.output_final = completed;
            }
        }
        if completed || status == Some("failed") || (status == Some("done") && event_type != "item/started") {
            let ended = js::finite(get(raw, "completedAtMs")).or_else(|| timestamp_ms(&event["ts"]));
            let failed = status == Some("failed") || exit.is_some_and(|c| c != 0.0) || get(item, "success") == false;
            finish(step, if failed { "failed" } else { "done" }, ended);
        }
        true
    }
    fn claude_tool_use(&mut self, event: &Value, block: &Map<String, Value>) -> bool {
        let id = read_string(get(block, "id"));
        let name = read_string(get(block, "name"));
        if id.is_empty() || name.is_empty() {
            return false;
        }
        let Some(seed) = describe::claude_tool(&name, get(block, "input"), &self.relative()) else {
            return false;
        };
        self.open_step(&format!("claude:{id}"), &seed, timestamp_ms(&event["ts"])).is_some()
    }
    fn claude_tool_result(&mut self, event: &Value, block: &Map<String, Value>) -> bool {
        let tool_use = read_string(get(block, "tool_use_id"));
        if tool_use.is_empty() {
            return false;
        }
        let Some(i) = self.steps.get(&format!("claude:{tool_use}")).copied() else {
            return false;
        };
        let text = describe::claude_tool_result_text(get(block, "content"));
        let is_error = get(block, "is_error") == true;
        let denied = is_error && denied_action_text(text.as_deref());
        let step = &mut self.arena[i];
        if step.kind == "command" && step.status == "stopped" { return false; }
        if let Some(t) = text.as_deref().filter(|t| !t.is_empty()) {
            if !step.output_hidden && !denied {
                let mut buffer = OutputBuffer::new(mode_for(step.kind));
                buffer.append(t);
                step.output = Some(buffer);
                step.output_final = true;
            }
        }
        if step.file_action == Some("write")
            && !is_error
            && CLAUDE_FILE_CREATED.is_match(js::trim(text.as_deref().unwrap_or("")))
        {
            step.file_action = Some("create");
        }
        let background_task = if step.background.is_some() {
            BACKGROUND_ID
                .captures(text.as_deref().unwrap_or(""))
                .map(|c| c[1].to_string())
        } else {
            None
        };
        finish(step, if is_error { "failed" } else { "done" }, timestamp_ms(&event["ts"]));
        if let Some(task) = background_task {
            self.claude_background.insert(task, i);
        }
        true
    }
    fn claude_background_task(&mut self, frame: &Map<String, Value>) -> bool {
        let task = read_string(get(frame, "task_id"));
        if task.is_empty() {
            return false;
        }
        if get(frame, "subtype") == "task_started" {
            let id = format!("claude:{}", read_string(get(frame, "tool_use_id")));
            if let Some(i) = self.steps.get(&id).copied() {
                if self.arena[i].background.is_some() {
                    self.claude_background.insert(task, i);
                }
            }
            return false;
        }
        let patch = get(frame, "patch");
        let ended = get(frame, "subtype") == "task_notification"
            || (get(frame, "subtype") == "task_updated"
                && patch.is_object()
                && TASK_ENDED.is_match(&read_string(&patch["status"])));
        let Some(i) = ended.then(|| self.claude_background.get(&task).copied()).flatten() else {
            return false;
        };
        if self.arena[i].background != Some("running") {
            return false;
        }
        self.arena[i].background = Some("ended");
        true
    }
    fn harness_tool_calls(&mut self, frames: Vec<Frame>) -> bool {
        if self.settled { return false; }
        let mut changed = false;
        for frame in frames {
            match frame {
                Frame::Progress { id, output } => {
                    let Some(step) = self.step(&id) else { continue };
                    if step.kind != "command" || step.status != "running" || step.raw_label.is_empty() || step.output_hidden { continue; }
                    let mut buffer = OutputBuffer::new(Mode::Tail);
                    buffer.append(&output);
                    step.output = Some(buffer);
                }
                Frame::Result { id, status, output, at_ms } => {
                    let Some(step) = self.step(&id) else { continue };
                    if let Some(o) = output.filter(|o| !o.is_empty()) {
                        if !step.output_hidden {
                            let mut buffer = OutputBuffer::new(mode_for(step.kind));
                            buffer.append(&o);
                            step.output = Some(buffer);
                            step.output_final = true;
                        }
                    }
                    finish(step, status, at_ms);
                }
                Frame::Call { id, name, input, description, at_ms } => {
                    let Some(seed) = describe::claude_tool(&name, &input, &self.relative()) else {
                        continue;
                    };
                    let description = seed
                        .description
                        .clone()
                        .filter(|d| !d.is_empty())
                        .or(description.filter(|d| !d.is_empty()))
                        .unwrap_or_default();
                    let Some(i) = self.steps.get(&id).copied() else {
                        let seed = Seed {
                            description: Some(description),
                            ..seed
                        };
                        changed = self.open_step(&id, &seed, at_ms).is_some() || changed;
                        continue;
                    };
                    let step = &mut self.arena[i];
                    if (!step.raw_label.is_empty() || seed.label.is_empty())
                        && (!step.raw_description.is_empty() || description.is_empty())
                    {
                        continue;
                    }
                    if step.raw_label.is_empty() {
                        describe_patch(step, &seed);
                    }
                    if step.raw_description.is_empty() {
                        step.raw_description = description;
                    }
                }
            }
            changed = true;
        }
        changed
    }

    fn settle(&mut self, event: &Value, kind: &str) -> bool {
        if self.settled {
            if !self.settled_by_interruption {
                return false;
            }
            self.settled_by_interruption = false;
            self.settled_kind = Some(kind.to_string());
            return true;
        }
        self.settled = true;
        self.settled_kind = Some(kind.to_string());
        let at = timestamp_ms(&event["ts"]);
        for i in self.order.clone() {
            if self.arena[i].status == "running" {
                finish(&mut self.arena[i], "stopped", at);
            }
        }
        true
    }
    fn resume_after_interruption(&mut self, payload: &Map<String, Value>) -> bool {
        if !self.settled_by_interruption || !read_string(get(payload, "handoffRunId")).is_empty() {
            return false;
        }
        let decision = read_string(get(payload, "decision"));
        if decision != "continue" && decision != "repeat" {
            return false;
        }
        self.settled = false;
        self.settled_by_interruption = false;
        self.settled_kind = None;
        true
    }
    fn route(&mut self, event: &Value) -> bool {
        let payload = event["payload"].as_object().cloned().unwrap_or_default();
        let kind = event["kind"].as_str().unwrap_or("");
        match kind {
            "run.started" => {
                if self.root.is_none() {
                    let workspace = get(&payload, "workspace");
                    let root_ref = if workspace.is_object() { read_string(&workspace["rootRef"]) } else { String::new() };
                    if let Some(local) = root_ref.strip_prefix("local:") {
                        self.root = text::normalize_root(Some(local));
                        self.root_pattern = text::root_pattern(self.root.as_deref());
                    }
                }
                let engine = get(&payload, "engine");
                let choice = if engine.is_object() { &engine["modelChoice"] } else { &Value::Null };
                let harness = if choice.is_object() { read_string(&choice["harnessId"]) } else { String::new() };
                if !harness.is_empty() {
                    self.harness_id = harness;
                }
                false
            }
            "run.finished" | "run.failed" | "run.cancelled" => self.settle(event, kind),
            "budget.updated" => {
                let severity = get(&payload, "severity");
                if severity == "warning" || severity == "blocked" {
                    let text = get(&payload, "message").as_str().map(|m| js::trim(m).to_string()).filter(|m| !m.is_empty());
                    let note = budget_note(&payload);
                    self.note(event, "warning", text, note)
                } else {
                    false
                }
            }
            "tool.stdout" => {
                if let Some(chunk) = get(&payload, "chunk").as_str() {
                    if chunk.starts_with(STEER_DELIVERED_PREFIX) {
                        return self.steer_delivered();
                    }
                    if (self.harness_id == "gemini-cli" || self.harness_id.is_empty())
                        && get(&payload, "capabilityId") == "external_agent.run"
                    {
                        let frames = self.harness.gemini_stdout(chunk, timestamp_ms(&event["ts"]));
                        return self.harness_tool_calls(frames);
                    }
                }
                self.native_tool(event, kind, &payload)
            }
            "tool.failed" => {
                let error = get(&payload, "error");
                if error.is_object() && error["code"] == "external_agent_interrupted_by_runtime_restart" {
                    if self.settled {
                        return false;
                    }
                    self.settle(event, kind);
                    self.settled_by_interruption = true;
                    return true;
                }
                self.native_tool(event, kind, &payload)
            }
            "run.recovery.decision" => self.resume_after_interruption(&payload),
            "tool.requested" | "tool.started" | "tool.stderr" | "tool.exited" | "tool.resolved" => {
                self.native_tool(event, kind, &payload)
            }
            "approval.requested" | "approval.granted" | "approval.batched" | "approval.rejected" => {
                self.approval(event, kind, &payload)
            }
            "user_question.requested"
            | "user_question.answered"
            | "user_question.resume_started"
            | "user_question.cancelled"
            | "user_question.timed_out" => self.question(event, kind, &payload),
            "evidence.added" => self.evidence(event, &payload),
            _ => false,
        }
    }

    /// `apply(normalized)`.
    pub(crate) fn apply(&mut self, event: &Value, wire: Value) -> bool {
        if self.run_id.is_none() {
            if let Some(id) = event["runId"].as_str() {
                self.run_id = Some(id.to_string());
            }
        }
        self.wire = wire;
        self.route(event)
    }

    // ── the public row ────────────────────────────────────────────────────

    fn present(&self, step: &Step, output_allowed: bool) -> Result<Value, String> {
        let root = self.root_pattern.as_ref();
        let duration = step.reported_duration_ms.or_else(|| match (step.started_at_ms, step.ended_at_ms) {
            (Some(s), Some(e)) if step.status != "running" && e >= s => Some(e - s),
            _ => None,
        });
        let mut value = json!({
            "id": step.id,
            "kind": step.kind,
            "fileAction": step.file_action,
            "label": text::label(&step.raw_label, root, LIMITS.label_chars),
            "toolName": step.tool_name.as_ref().map(|t| text::label(t, None, 120)),
            "status": step.status,
            "startedAt": match step.started_at_ms { Some(ms) => Value::String(js::iso(ms)?), None => Value::Null },
            "durationMs": duration.map(js::num),
            "exitCode": step.exit_code.map(js::num),
            "output": if output_allowed && !step.output_hidden {
                step.output.as_ref().and_then(|o| o.present(root))
            } else { None },
            "outputHidden": step.output_hidden,
        });
        let m = value.as_object_mut().unwrap();
        if !step.raw_description.is_empty() {
            m.insert("description".into(), json!(text::label(&step.raw_description, root, LIMITS.label_chars)));
        }
        if let Some(b) = step.background {
            m.insert("background".into(), json!(b));
        }
        if let Some(q) = &step.question {
            m.insert("questions".into(), present_question(q, &|t| text::label(t, root, LIMITS.label_chars)));
        }
        if step.kind == "subagent" {
            if let Some((path, task, result)) = &step.subagent {
                m.insert(
                    "subagent".into(),
                    json!({
                        "path": path.as_ref().map(|p| text::label(p, None, LIMITS.label_chars)),
                        "task": text::prose(task.as_deref(), root, LIMITS.subagent_text_chars),
                        "result": text::prose(result.as_deref(), root, LIMITS.subagent_text_chars),
                    }),
                );
            }
        }
        if let Some((status, rationale)) = &step.review {
            m.insert(
                "review".into(),
                json!({
                    "reviewer": "codex_auto_review",
                    "status": text::label(status, None, 64),
                    "rationale": text::prose(rationale.as_deref(), root, LIMITS.review_rationale_chars),
                }),
            );
        }
        Ok(value)
    }

    fn present_narration(&self) -> (Vec<Value>, usize, Vec<Value>) {
        let finished = self.settled_kind.as_deref() == Some("run.finished");
        let is_answer = |n: &Narration| {
            (finished && (Some(&n.id) == self.last_message_id.as_ref() || self.claude_answer_ids.contains(&n.id)))
                || (n.kind == "message" && self.kept_holds(&n.text))
        };
        let items: Vec<&Narration> = self.narration.iter().map(|i| &self.narr[*i]).collect();
        let shown: Vec<&Narration> = items
            .iter()
            .copied()
            .filter(|n| !is_answer(n) && (n.kind == "steer" || !n.text.is_empty()))
            .collect();
        // Answer marks: where the answer's words sat between the steps.
        let mut marks = vec![];
        let mut after: Option<String> = None;
        for n in &items {
            if !is_answer(n) {
                if n.kind == "steer" || !n.text.is_empty() {
                    after = Some(n.id.clone());
                }
                continue;
            }
            if n.kind != "message" {
                continue;
            }
            let presented = text::narration(&n.text, usize::MAX);
            let chars: Vec<char> = presented.chars().collect();
            if chars.is_empty() {
                continue;
            }
            let head: String = chars.iter().take(ANSWER_MARK_CHARS).collect();
            let tail: String = chars[chars.len().saturating_sub(ANSWER_MARK_CHARS)..].iter().collect();
            marks.push(json!({"head":head,"tail":tail,"beforeStepId":n.before_step_id,"afterNarrationId":after}));
        }
        let mut budget = LIMITS.snapshot_narration_chars as isize;
        let mut kept: Vec<Value> = vec![];
        for n in shown.iter().rev() {
            let text = text::narration(&n.text, LIMITS.narration_chars);
            let length = js::ulen(&text) as isize;
            let mut value = json!({"id":n.id,"kind":n.kind,"text":text,"beforeStepId":n.before_step_id});
            if n.kind == "steer" {
                if let Some(m) = &n.message_id {
                    value["messageId"] = json!(m);
                }
            }
            if let Some(r) = &n.run_limit {
                value["runLimit"] = r.clone();
            }
            if !kept.is_empty() && budget - length < 0 {
                break;
            }
            budget -= length;
            kept.push(value);
        }
        kept.reverse();
        let omitted = self.omitted_narration + (shown.len() - kept.len());
        (kept, omitted, marks)
    }

    /// `snapshot()`.
    pub(crate) fn snapshot(&self) -> Result<Value, String> {
        let mut budget = LIMITS.snapshot_output_chars as isize;
        let mut presented = vec![Value::Null; self.order.len()];
        for (index, i) in self.order.iter().enumerate().rev() {
            let value = self.present(&self.arena[*i], budget > 0)?;
            if let Some(lines) = value["output"]["lines"].as_array() {
                budget -= lines.iter().map(|l| js::ulen(l.as_str().unwrap_or("")) as isize + 1).sum::<isize>();
            }
            presented[index] = value;
        }
        let (narration, omitted, marks) = self.present_narration();
        let mut value = json!({
            "format": FORMAT,
            "runId": self.run_id,
            "steps": presented,
            "totalStepCount": self.order.len() + self.omitted_step_count,
            "omittedStepCount": self.omitted_step_count,
            "settled": self.settled,
            "narration": narration,
            "omittedNarrationCount": omitted,
        });
        if !marks.is_empty() {
            value["answerMarks"] = Value::Array(marks);
        }
        Ok(value)
    }
}

fn finish(step: &mut Step, status: &'static str, ended: Option<f64>) {
    step.status = status;
    if ended.is_some() {
        step.ended_at_ms = ended;
    }
}
fn describe_patch(step: &mut Step, seed: &Seed) {
    if !seed.kind.is_empty() {
        step.kind = seed.kind;
    }
    if !seed.label.is_empty() {
        step.raw_label = seed.label.clone();
    }
    if seed.file_action.is_some() {
        step.file_action = seed.file_action;
    }
    if let Some(t) = seed.tool_name.as_ref().filter(|t| !t.is_empty()) {
        step.tool_name = Some(t.clone());
    }
    if seed.output_hidden {
        step.output_hidden = true;
    }
}
/// `normalizeCodevalancheCodexItemStatus`.
fn codex_item_status(v: &Value) -> Option<&'static str> {
    let status = v.as_str().map(|s| normalize_key(js::trim(s))).unwrap_or_default();
    match status.as_str() {
        "inprogress" | "started" | "pending" => Some("running"),
        "completed" | "success" | "succeeded" => Some("done"),
        "failed" | "declined" | "error" | "cancelled" => Some("failed"),
        _ => None,
    }
}
/// `readCodevalancheCodexUserMessageText`.
fn codex_user_message_text(content: &Value) -> String {
    let Some(parts) = content.as_array() else {
        return String::new();
    };
    let text = parts
        .iter()
        .filter_map(|p| {
            let o = p.as_object()?;
            (get(o, "type") == "text").then(|| get(o, "text").as_str()).flatten()
        })
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    js::trim(&text).to_string()
}
/// `isCodevalancheHarnessDeniedActionText`.
fn denied_action_text(text: Option<&str>) -> bool {
    let value = js::trim(text.unwrap_or(""));
    value.starts_with("The user doesn't want to proceed with this tool use.")
        || value.starts_with("Permission for this tool use was denied.")
        || value.ends_with("The user denied this action in Codevalanche.")
}
fn read_question(value: &Value) -> (String, Question) {
    let text = |v: &Value| v.as_str().map(|s| js::trim(s).to_string()).unwrap_or_default();
    let questions: Vec<(String, String, Vec<(String, String)>)> = value
        .as_array()
        .map(|a| a.iter().filter(|q| q.is_object()).take(4).collect::<Vec<_>>())
        .unwrap_or_default()
        .into_iter()
        .enumerate()
        .map(|(index, q)| {
            let id = text(&q["id"]);
            let prompt = text(&q["prompt"]);
            let options = q["options"]
                .as_array()
                .map(|o| o.iter().filter(|o| o.is_object()).take(12).collect::<Vec<_>>())
                .unwrap_or_default()
                .into_iter()
                .map(|o| (text(&o["id"]), text(&o["label"])))
                .filter(|(_, label)| !label.is_empty())
                .collect();
            (
                if id.is_empty() { index.to_string() } else { id },
                if prompt.is_empty() { text(&q["header"]) } else { prompt },
                options,
            )
        })
        .collect();
    let label = questions.first().map(|q| q.1.clone()).unwrap_or_default();
    (label, Question { questions, answers: None })
}
fn read_answers(value: &Value) -> Option<HashMap<String, (Vec<String>, String)>> {
    let record = value.as_object()?;
    let mut answers = HashMap::new();
    for (id, answer) in js::entries(record) {
        let Some(a) = answer.as_object() else { continue };
        let selected = get(a, "selectedOptionIds")
            .as_array()
            .map(|s| s.iter().filter_map(|v| v.as_str().map(String::from)).collect())
            .unwrap_or_default();
        let free = get(a, "freeText").as_str().map(|s| js::trim(s).to_string()).unwrap_or_default();
        answers.insert(id.clone(), (selected, free));
    }
    Some(answers)
}
fn present_question(q: &Question, present: &dyn Fn(&str) -> String) -> Value {
    Value::Array(
        q.questions
            .iter()
            .map(|(id, prompt, options)| {
                let answer = q.answers.as_ref().and_then(|a| a.get(id));
                let chosen = answer.map(|(selected, free)| {
                    let mut out: Vec<String> = options
                        .iter()
                        .filter(|(oid, _)| selected.contains(oid))
                        .map(|(_, label)| present(label))
                        .collect();
                    if !free.is_empty() {
                        out.push(present(free));
                    }
                    out.into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>()
                });
                json!({
                    "prompt": present(prompt),
                    "options": options.iter().map(|(_, l)| present(l)).filter(|s| !s.is_empty()).collect::<Vec<_>>(),
                    "answer": chosen,
                })
            })
            .collect(),
    )
}

// ── the fold over a journal ──────────────────────────────────────────────

/// `normalizeCodevalancheChatEvent(event, {readWire:true, readOutput:false, readAllEvidence:false}).wire`.
pub(crate) fn read_wire(event: &Value) -> Value {
    let kind = event["kind"].as_str().unwrap_or("");
    let payload = &event["payload"];
    let line = if kind == "evidence.added" && payload["kind"] == "stream_json" && payload["content"].is_string() {
        payload["content"].as_str()
    } else if kind == "tool.stdout" {
        payload["chunk"].as_str()
    } else if kind == "evidence.added" && payload["stdoutLine"] == true {
        payload["content"].as_str()
    } else {
        None
    };
    match line.map(js::trim).filter(|l| !l.is_empty()) {
        Some(l) => js::parse(l).unwrap_or(Value::Null),
        None => Value::Null,
    }
}

/// `createCodevalancheAgentRunStepFold`: the first run id wins and only a strictly newer seq is folded.
pub(crate) struct StepFold {
    pub state: StepsState,
    /// None: no run yet; Some(None): `undefined`; Some(Some(v)): that run id value.
    gate: Option<Option<Value>>,
    last_seq: f64,
    pub version: u64,
}
impl StepFold {
    pub(crate) fn new(workspace_root: Option<&str>) -> Self {
        Self {
            state: StepsState::new(workspace_root),
            gate: None,
            last_seq: f64::NEG_INFINITY,
            version: 0,
        }
    }
    pub(crate) fn accept(&mut self, event: &Value) -> bool {
        let Some(seq) = event.get("seq").and_then(Value::as_f64) else {
            return false;
        };
        let run = event.get("runId").cloned();
        let rejected = match &self.gate {
            None => false,
            Some(gate) => gate != &run,
        };
        if rejected || seq <= self.last_seq {
            return false;
        }
        if self.gate.is_none() && run != Some(Value::Null) {
            self.gate = Some(run);
        }
        self.last_seq = seq;
        let wire = read_wire(event);
        let changed = self.state.apply(event, wire);
        if changed {
            self.version += 1;
        }
        changed
    }
    pub(crate) fn snapshot(&self) -> Result<Value, String> {
        self.state.snapshot()
    }
}

/// `foldCodevalancheAgentRunSteps`.
pub(crate) fn fold_steps(events: &[Value], workspace_root: Option<&str>) -> Result<Value, String> {
    let mut fold = StepFold::new(workspace_root);
    for event in super::by_seq(events) {
        fold.accept(event);
    }
    fold.snapshot()
}
