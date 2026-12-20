//! "What is running right now": `buildCodevalancheAgentRunningWork`
//! (`codevalancheAgentRunningWork.ts`) over the same core facts as the history
//! row, plus the presentation facts a live row reads (attention, plan, child
//! counts, cancellation) from `createCodevalancheChatPresentationState`.
//!
//! Pure: no clock of its own. `now_ms` is the server's presentation clock and
//! the worker-lease probe is injected by the route.
use super::history::{by_seq, native_approval_revision, pending_remote_approval, running_work_core};
use super::redaction::projection_text;
use crate::{
    projection::{array, js_trim, text, truthy},
    AgentResult,
};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::LazyLock;
#[path = "history_running_plan.rs"]
mod plan;
use plan::{plan_envelope, Plan};

pub const STALE_AFTER_MS: i64 = 10 * 60 * 1000;
const LISTED: [&str; 8] = [
    "running",
    "running_external_agent",
    "waiting_approval",
    "waiting_remote_approval",
    "waiting_user_input",
    "cancel_requested",
    "interrupted",
    "external_diff_ready",
];
const CHILD_FORMATS: [&str; 2] = ["codevalanche.child_activity.v1", "creator.child_activity.v1"];
static CODEX_ITEM: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r#"^\{"schema":"(?:codevalanche|creator)\.harness_semantic_event\.v1","harnessId":"codex","eventType":"item[/.](?:started|completed)""#).unwrap()
});

/// P04: a run-ending event, by the kernel's one classification.
fn ends_run(event: &Value) -> bool {
    crate::kernel::EventKind::of(event).is_some_and(crate::kernel::EventKind::ends_run)
}

fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `isBoundedText`.
fn bounded(value: &Value, max: usize) -> Option<&str> {
    let s = value.as_str()?;
    let n = utf16_len(js_trim(s));
    (n > 0 && n <= max).then_some(s)
}

/// `isIsoTimestamp`: `new Date(Date.parse(v)).toISOString() === v`.
fn iso(value: &Value) -> bool {
    value.as_str().is_some_and(|s| {
        chrono::DateTime::parse_from_rfc3339(s).is_ok_and(|t| {
            t.with_timezone(&chrono::Utc)
                .format("%Y-%m-%dT%H:%M:%S%.3fZ")
                .to_string()
                == s
        })
    })
}

fn parse_ms(value: &Value) -> Option<i64> {
    let s = value.as_str()?;
    chrono::DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|t| t.timestamp_millis())
}

/// The wire a JSON line carries (`normalizeCodevalancheChatEvent`).
fn wire_of(line: Option<&str>) -> Value {
    line.map(js_trim)
        .filter(|l| !l.is_empty())
        .and_then(|l| serde_json::from_str(l).ok())
        .unwrap_or(Value::Null)
}

/// A string wire is parsed once more, as the envelope parsers do.
fn record(wire: &Value) -> Option<Value> {
    let parsed = match wire {
        Value::String(s) => {
            let line = js_trim(s);
            if line.is_empty() {
                return None;
            }
            serde_json::from_str(line).ok()?
        }
        other => other.clone(),
    };
    parsed.is_object().then_some(parsed)
}

/// f64: the task list a run leaves for its conversation -- the last plan
/// envelope with steps among its stdout lines. Only lines naming the plan
/// format are parsed, so a run without one costs a substring test per line.
pub(super) fn run_tasks(sorted: &[Value]) -> Value {
    let mut last: Option<Plan> = None;
    for event in sorted {
        if text(&event["kind"]) != "tool.stdout" {
            continue;
        }
        let Some(line) = output_text(event).filter(|l| l.contains("codevalanche.agent_plan.v1")) else { continue };
        if let Some(next) = plan_envelope(&wire_of(Some(line))).filter(|p| !p.steps.is_empty()) {
            last = Some(next);
        }
    }
    plan::tasks(last.as_ref())
}

/// `readCodevalancheAgentToolOutputText`.
fn output_text(event: &Value) -> Option<&str> {
    let payload = &event["payload"];
    match text(&event["kind"]) {
        "tool.stdout" => payload["chunk"].as_str(),
        "evidence.added" if payload["stdoutLine"] == true => payload["content"].as_str(),
        _ => None,
    }
}

/// `parseCodevalancheAgentChildActivityEnvelope`, as `(childId, status)`.
fn child_envelope(wire: &Value) -> Option<(String, String)> {
    let p = record(wire)?;
    if !p["format"].as_str().is_some_and(|f| CHILD_FORMATS.contains(&f))
        || !matches!(text(&p["source"]), "claude_cli" | "codex_app_server")
    {
        return None;
    }
    let child = bounded(&p["childId"], 200)?;
    bounded(&p["label"], 160)?;
    if !p["parentChildId"].is_null() {
        bounded(&p["parentChildId"], 200)?;
    }
    if !p["role"].is_null() {
        bounded(&p["role"], 80)?;
    }
    let status = text(&p["status"]);
    if !matches!(status, "working" | "finished" | "failed" | "stopped") {
        return None;
    }
    let present = |k: &str| p.as_object().is_some_and(|o| o.contains_key(k));
    for (key, max) in [
        ("rootRunId", 200),
        ("detail", 200),
        ("resultPreview", 4000),
        ("correlationId", 160),
        ("goalId", 200),
    ] {
        if present(key) {
            bounded(&p[key], max)?;
        }
    }
    for key in ["startedAt", "updatedAt"] {
        if present(key) && !iso(&p[key]) {
            return None;
        }
    }
    if present("inheritedProfile") {
        let profile = &p["inheritedProfile"];
        if !profile.is_object() || profile["evidence"] != "root_thread_configuration" {
            return None;
        }
        bounded(&profile["modelId"], 160)?;
        bounded(&profile["reasoningEffort"], 40)?;
    }
    Some((js_trim(child).to_owned(), status.to_owned()))
}

/// The ordered child map: insertion position is kept on overwrite (JS `Map`).
#[derive(Default)]
struct Children {
    order: Vec<String>,
    by_key: HashMap<String, (String, bool)>,
}

impl Children {
    fn set(&mut self, key: &str, child_id: String, working: bool) {
        if !self.by_key.contains_key(key) {
            self.order.push(key.to_owned());
        }
        self.by_key.insert(key.to_owned(), (child_id, working));
    }
    /// `[...children.values()].slice(-24)` then `collectLatestChildActivities`.
    fn counts(&self) -> (usize, usize) {
        let tail = &self.order[self.order.len().saturating_sub(24)..];
        let mut latest = Children::default();
        for key in tail {
            let (id, working) = &self.by_key[key];
            latest.set(id, id.clone(), *working);
        }
        let active = latest.by_key.values().filter(|(_, w)| *w).count();
        (active, latest.order.len())
    }
}

fn normalize_key(value: &str) -> String {
    value
        .chars()
        .filter(|c| !matches!(c, '_' | '-') && !super::history_verification::js_space(*c))
        .collect::<String>()
        .to_lowercase()
}

fn read_str(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).map(js_trim).unwrap_or("")
}

/// `createCodevalancheCodexSubagentFold`, reduced to thread ids and status.
#[derive(Default)]
struct CodexFold {
    order: Vec<String>,
    running: HashMap<String, bool>,
}

impl CodexFold {
    fn ensure(&mut self, id: &str, changed: &mut Vec<String>) -> bool {
        if self.running.contains_key(id) {
            return true;
        }
        if self.order.len() >= 64 {
            return false;
        }
        self.order.push(id.to_owned());
        self.running.insert(id.to_owned(), true);
        changed.push(id.to_owned());
        true
    }
    fn set(&mut self, id: &str, running: bool, changed: &mut Vec<String>) {
        if self.running.get(id) != Some(&running) {
            self.running.insert(id.to_owned(), running);
            changed.push(id.to_owned());
        }
    }
    /// Returns whether anything changed (the fold's non-empty `changed`).
    fn accept(&mut self, item: &Map<String, Value>) -> bool {
        let mut changed = vec![];
        let kind = normalize_key(read_str(item.get("type")));
        // Status is reduced to running / not running: a row reads `working`
        // only, and any change at all already marks the fold as seen.
        if kind == "subagentactivity" {
            let id = read_str(item.get("agentThreadId"));
            let path = read_str(item.get("agentPath"));
            let segments: Vec<&str> = path.split('/').map(js_trim).filter(|s| !s.is_empty()).collect();
            let root = segments.len() == 1 && segments[0] == "root";
            if !id.is_empty() && !root && self.ensure(id, &mut changed) {
                if !path.is_empty() {
                    // A path change is a change even when the status is not.
                    changed.push(id.to_owned());
                }
                match normalize_key(read_str(item.get("kind"))).as_str() {
                    "started" | "interacted" => self.set(id, true, &mut changed),
                    "completed" | "interrupted" => self.set(id, false, &mut changed),
                    _ => {}
                }
            }
        } else if kind == "collabagenttoolcall" {
            let tool = normalize_key(read_str(item.get("tool")));
            let mut receivers: Vec<String> = vec![];
            for r in item.get("receiverThreadIds").map(array).unwrap_or(&[]) {
                let r = read_str(Some(r));
                if !r.is_empty() && !receivers.iter().any(|x| x == r) {
                    receivers.push(r.to_owned());
                }
            }
            match tool.as_str() {
                "spawnagent" => {
                    for id in &receivers {
                        self.ensure(id, &mut changed);
                    }
                }
                "sendinput" | "sendmessage" | "followuptask" | "resumeagent" => {
                    for id in &receivers {
                        if self.ensure(id, &mut changed) {
                            self.set(id, true, &mut changed);
                        }
                    }
                }
                "interruptagent" | "closeagent" => {
                    for id in &receivers {
                        if self.running.get(id) == Some(&true) {
                            self.set(id, false, &mut changed);
                        }
                    }
                }
                _ => {}
            }
            if let Some(states) = item.get("agentsStates").and_then(Value::as_object) {
                for (raw, value) in states {
                    let id = js_trim(raw);
                    if id.is_empty() || !value.is_object() {
                        continue;
                    }
                    let running = match normalize_key(read_str(value.get("status"))).as_str() {
                        "pendinginit" | "running" => true,
                        "completed" | "errored" | "interrupted" | "shutdown" => false,
                        _ => continue,
                    };
                    if self.ensure(id, &mut changed) {
                        self.set(id, running, &mut changed);
                    }
                }
            }
        }
        !changed.is_empty()
    }
}

/// `createCodevalancheAgentNativeSubagentReader` + activity state, reduced to
/// child ids and whether each still works (a candidate run has not ended).
struct NativeSignals {
    harness_given: bool,
    harness: Option<String>,
    agents: Vec<(String, bool)>,
    pending_line: String,
    skipping: bool,
    order: Vec<String>,
    working: HashMap<String, bool>,
}

impl NativeSignals {
    fn new(harness: Option<&Value>) -> Self {
        Self {
            harness_given: harness.is_some(),
            harness: harness
                .and_then(Value::as_str)
                .map(js_trim)
                .filter(|h| !h.is_empty())
                .map(str::to_owned),
            agents: vec![],
            pending_line: String::new(),
            skipping: false,
            order: vec![],
            working: HashMap::new(),
        }
    }

    fn remember(&mut self, id: &str, background: bool) {
        if let Some(entry) = self.agents.iter_mut().find(|(a, _)| a == id) {
            entry.1 = background || entry.1;
        } else {
            self.agents.push((id.to_owned(), background));
        }
        if self.agents.len() > 256 {
            self.agents.remove(0);
        }
    }

    fn agent(&self, id: &str) -> Option<bool> {
        self.agents.iter().find(|(a, _)| a == id).map(|(_, b)| *b)
    }

    /// One signal: `agent`/`step`/`step_result` keep a child working; `ended`
    /// ends a working one.
    fn signal(&mut self, child: &str, ended: bool) {
        if !self.working.contains_key(child) {
            self.order.push(child.to_owned());
            self.working.insert(child.to_owned(), true);
        }
        if ended && self.working[child] {
            self.working.insert(child.to_owned(), false);
        }
    }

    fn accept(&mut self, event: &Value) {
        let kind = text(&event["kind"]);
        if ends_run(event) {
            return;
        }
        if kind == "run.started" {
            if !self.harness_given {
                self.harness = event["payload"]["engine"]["modelChoice"]["harnessId"]
                    .as_str()
                    .map(js_trim)
                    .filter(|h| !h.is_empty())
                    .map(str::to_owned);
            }
            return;
        }
        if kind != "evidence.added" && kind != "tool.stdout" {
            return;
        }
        if self
            .harness
            .as_deref()
            .is_some_and(|h| h != "zcode" && h != "gemini-cli")
        {
            return;
        }
        let payload = &event["payload"];
        if kind == "evidence.added" {
            let content = if payload["kind"] == "stream_json" {
                payload["content"].as_str().unwrap_or("")
            } else {
                ""
            };
            if content.starts_with("{\"harnessId\":\"zcode\"") {
                self.zcode(content);
            }
            return;
        }
        if self.harness.as_deref() == Some("gemini-cli") {
            if let Some(chunk) = payload["chunk"].as_str() {
                self.gemini_chunk(chunk);
            }
        }
    }

    fn zcode(&mut self, content: &str) {
        if !content.contains("\"tool.updated\"") && !content.contains("\"tool_call\"") {
            return;
        }
        let Ok(Value::Object(line)) = serde_json::from_str::<Value>(content) else {
            return;
        };
        let Some(payload) = line.get("payload").and_then(Value::as_object) else {
            return;
        };
        let get = |k: &str| payload.get(k);
        let line_type = line.get("type").and_then(Value::as_str).unwrap_or("");
        let call = read_str(get("toolCallId")).to_owned();
        let input_background = get("input")
            .and_then(Value::as_object)
            .is_some_and(|i| i.get("run_in_background") == Some(&Value::Bool(true)));
        let background = input_background || get("background") == Some(&Value::Bool(true));
        if line_type == "model.streaming" {
            let agent_call = get("kind").and_then(Value::as_str) == Some("tool_call")
                && read_str(get("toolName")).to_lowercase() == "agent";
            if agent_call && !call.is_empty() {
                self.remember(&call, background);
                self.signal(&call, false);
            }
            return;
        }
        if line_type != "tool.updated" {
            return;
        }
        let kind = read_str(get("kind"));
        if get("source").and_then(Value::as_str) == Some("subagent") {
            let child = read_str(get("parentToolCallId"));
            let step = read_str(get("childToolCallId"));
            let step = if step.is_empty() { call.as_str() } else { step };
            if child.is_empty() || step.is_empty() {
                return;
            }
            let described = !read_str(get("agentType")).is_empty() || !read_str(get("description")).is_empty();
            if described || matches!(kind, "scheduled" | "result" | "error") {
                self.signal(child, false);
            }
            return;
        }
        if call.is_empty() {
            return;
        }
        if kind == "scheduled" {
            let is_agent = read_str(get("toolName")).to_lowercase() == "agent"
                || !read_str(get("agentId")).is_empty()
                || !read_str(get("childSessionId")).is_empty();
            if is_agent {
                self.remember(&call, background);
                self.signal(&call, false);
            }
            return;
        }
        let Some(known_background) = self.agent(&call) else {
            return;
        };
        if kind == "result" {
            if known_background || get("background") == Some(&Value::Bool(true)) {
                return;
            }
            self.signal(&call, true);
        } else if kind == "error" {
            self.signal(&call, true);
        }
    }

    fn gemini_chunk(&mut self, chunk: &str) {
        let mut text = chunk;
        if self.skipping {
            let Some(end) = text.find('\n') else {
                return;
            };
            text = &text[end + 1..];
            self.skipping = false;
        }
        let joined = format!("{}{}", self.pending_line, text);
        let mut lines: Vec<&str> = joined.split('\n').collect();
        self.pending_line = lines.pop().unwrap_or("").to_owned();
        if utf16_len(&self.pending_line) > 2 * 1024 * 1024 {
            self.pending_line.clear();
            self.skipping = true;
        }
        for line in lines {
            self.gemini_line(js_trim(line));
        }
    }

    fn gemini_line(&mut self, line: &str) {
        let call = line.contains("\"invoke_agent\"");
        let result = !self.agents.is_empty() && line.contains("\"tool_result\"");
        if (!call && !result) || utf16_len(line) > 2 * 1024 * 1024 {
            return;
        }
        let Ok(Value::Object(frame)) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let id = read_str(frame.get("tool_id")).to_owned();
        if id.is_empty() {
            return;
        }
        let frame_type = frame.get("type").and_then(Value::as_str);
        if frame_type == Some("tool_use") && frame.get("tool_name").and_then(Value::as_str) == Some("invoke_agent") {
            self.remember(&id, false);
            self.signal(&id, false);
            return;
        }
        if frame_type != Some("tool_result") || self.agent(&id).is_none() {
            return;
        }
        self.signal(&id, true);
    }
}

/// The presentation facts a running row reads.
struct Facts {
    plan: Option<Plan>,
    active_children: usize,
    children: usize,
}

fn facts(state: &Value, sorted: &[Value]) -> Facts {
    let harness = if truthy(&state["engine"]) {
        Some(state["engine"]["modelChoice"]["harnessId"].clone())
    } else {
        None
    };
    // `options.harnessId`: given (possibly null) whenever the run has an engine.
    let harness_text = harness.as_ref().and_then(Value::as_str).filter(|h| !h.is_empty());
    let read_evidence_wire = harness_text.is_none_or(|h| h == "codex");
    let mut envelopes = Children::default();
    let mut codex = CodexFold::default();
    let mut codex_seen = false;
    let mut native = NativeSignals::new(harness.as_ref());
    let mut plan = None;
    for event in sorted {
        let kind = text(&event["kind"]);
        let payload = &event["payload"];
        let wire = match kind {
            "tool.stdout" => wire_of(output_text(event)),
            "evidence.added" if read_evidence_wire => {
                let line = if payload["kind"] == "stream_json" {
                    payload["content"].as_str()
                } else {
                    output_text(event)
                };
                wire_of(line)
            }
            _ => Value::Null,
        };
        native.accept(event);
        let chunk = if kind == "evidence.added" && harness_text.is_some_and(|h| h != "codex") {
            None
        } else {
            output_text(event)
        };
        if let Some(chunk) = chunk {
            let item = wire["raw"]["item"].as_object().filter(|_| wire.is_object() && wire["raw"].is_object());
            let codex_item = CODEX_ITEM.is_match(chunk)
                && (chunk.contains("\"subAgentActivity\"") || chunk.contains("\"collabAgentToolCall\""))
                && item.is_some_and(|i| {
                    matches!(
                        normalize_key(i.get("type").and_then(Value::as_str).unwrap_or("")).as_str(),
                        "subagentactivity" | "collabagenttoolcall"
                    )
                });
            if codex_item {
                if codex.accept(item.unwrap()) {
                    codex_seen = true;
                }
            } else if let Some((id, status)) = child_envelope(&wire) {
                envelopes.set(&id, id.clone(), status == "working");
            }
        }
        if kind == "tool.stdout" {
            if let Some(next) = plan_envelope(&wire) {
                plan = Some(next);
            }
        }
    }
    let mut children = envelopes;
    if codex_seen {
        for id in &codex.order {
            // `boundCodexSubagentText(threadId, 200)`.
            let trimmed = js_trim(id);
            let child_id = if utf16_len(trimmed) > 200 {
                let units: Vec<u16> = trimmed.encode_utf16().take(199).collect();
                format!("{}…", js_trim_end(&String::from_utf16_lossy(&units)))
            } else {
                trimmed.to_owned()
            };
            children.set(id, child_id, codex.running[id]);
        }
    }
    for id in &native.order {
        let child_id: String = String::from_utf16_lossy(&id.encode_utf16().take(200).collect::<Vec<_>>());
        children.set(&child_id.clone(), child_id, native.working[id]);
    }
    let (active_children, children) = children.counts();
    Facts {
        plan,
        active_children,
        children,
    }
}

fn js_trim_end(s: &str) -> &str {
    s.trim_end_matches(super::history_verification::js_space)
}

/// The displayed approval and its exact native request revision, when known.
fn pending_approval(state: &Value, sorted: &[Value]) -> Option<(String, Option<u64>)> {
    let pending: Vec<_> = array(&state["pendingApprovalIds"]).iter().filter_map(Value::as_str).collect();
    if pending.is_empty() {
        return None;
    }
    for (position, event) in sorted.iter().enumerate().rev() {
        if event["kind"] != "approval.requested" {
            continue;
        }
        let payload = &event["payload"];
        let scope = text(&payload["scope"]);
        if !matches!(scope, "fs.write" | "remote.execute" | "terminal.exec" | "plugin.execute") {
            continue;
        }
        let id = payload["approvalId"].as_str().unwrap_or("");
        if !pending.contains(&id) {
            continue;
        }
        if scope == "plugin.execute" {
            let risk = payload["riskKey"].as_str();
            if payload["capabilityId"] != "mcp.call"
                || !payload["toolCallId"].is_string()
                || !risk.is_some_and(|r| r.starts_with("mcp.call:v1:"))
            {
                continue;
            }
            let call = array(&state["toolCalls"]).iter().find(|t| {
                t["toolCallId"] == payload["toolCallId"]
                    && t["capabilityId"] == "mcp.call"
                    && t["providerId"] == payload["providerId"]
                    && t["status"] == "requested"
            });
            let input = call.map(|c| &c["input"]);
            if !input.is_some_and(|i| i["serverId"].is_string() && i["toolName"].is_string()) {
                continue;
            }
        }
        return Some((projection_text(id), native_approval_revision(sorted, position)));
    }
    pending
        .iter()
        .find(|id| {
            id.contains("fs_write")
                || id.contains("remote_execute")
                || id.contains("terminal_exec")
                || id.contains("native_codex")
        })
        .map(|id| (projection_text(id), None))
}

/// `buildCodevalancheAgentRunningWorkRow`: the row seed, or null when the run
/// is terminal or replays to a status this surface does not list.
fn row_seed(run_id: &str, events: &[Value], journal_verified: bool) -> AgentResult<Option<Value>> {
    if events.iter().any(|e| ends_run(e)) {
        return Ok(None);
    }
    let sorted = by_seq(events);
    let (core, status) = running_work_core(&sorted, journal_verified)?;
    if !LISTED.contains(&status) {
        return Ok(None);
    }
    let state = &core.state;
    let facts = facts(state, &sorted);
    let last = sorted.last();
    let started = sorted
        .iter()
        .find(|e| e["kind"] == "run.started")
        .map(|e| e["ts"].clone())
        .filter(|ts| !ts.is_null())
        .unwrap_or(Value::Null);
    let root_ref = if truthy(&state["workspace"]["rootRef"]) {
        state["workspace"]["rootRef"].clone()
    } else {
        Value::Null
    };
    let root = root_ref.as_str().and_then(|r| {
        let local = r.strip_prefix("local:").unwrap_or(r);
        let local = js_trim(local);
        (!local.is_empty()).then(|| local.to_owned())
    });
    let (attention, attention_id, attention_revision) = if let Some((id, revision)) = pending_approval(state, &sorted) {
        (json!("approval"), json!(id), revision)
    } else if let Some(id) = pending_remote_approval(state, &sorted) {
        (json!("approval"), json!(id), None)
    } else if state["pendingUserQuestion"].is_object() && state["pendingUserQuestion"]["status"] == "waiting" {
        (json!("question"), state["pendingUserQuestion"]["requestId"].clone(), None)
    } else {
        (Value::Null, Value::Null, None)
    };
    let step_title = facts.plan.as_ref().and_then(|plan| {
        let current = plan.current.as_ref()?;
        let title = &plan.steps.iter().find(|(id, ..)| id == current)?.1;
        let title = js_trim(title);
        (!title.is_empty()).then(|| title.to_owned())
    });
    let or_null = |v: &Value| if truthy(v) { v.clone() } else { Value::Null };
    let cancellation_requested = status != "cancelled"
        && (truthy(&state["cancelRequested"]) || status == "cancel_requested");
    let mut row = json!({
        "runId": run_id,
        "origin": "conversation",
        "automationId": null,
        "status": status,
        "summary": core.summary,
        "workspaceId": or_null(&state["workspace"]["id"]),
        "workspaceRoot": root,
        "workspaceRootRef": root_ref,
        "conversationId": or_null(&state["workspace"]["conversationId"]),
        "engineLabel": or_null(&state["engine"]["selectedModelId"]),
        "startedAt": started,
        "needsAttention": attention,
        "attentionId": attention_id,
        "currentActivity": facts.plan.as_ref().map_or(Value::Null, |p| p.activity.clone()),
        "currentStepTitle": step_title,
        "activeChildCount": facts.active_children,
        "childCount": facts.children,
        "cancelRequested": cancellation_requested || status == "cancel_requested",
        "lastTs": last.map_or(json!(""), |l| if truthy(&l["ts"]) { l["ts"].clone() } else { json!("") }),
        "lastSeq": last.map_or(json!(0), |l| if truthy(&l["seq"]) { l["seq"].clone() } else { json!(0) }),
    });
    if let Some(revision) = attention_revision {
        row["attentionRevision"] = json!(revision);
    }
    Ok(Some(plan::with_progress(facts.plan.as_ref(), row)))
}

/// `buildCodevalancheAgentRunningWork(events, {nowMs, isWorkerActive})` with a
/// constant lease answer (the shared presentation oracle's form).
pub fn running(events: &[Value], now_ms: i64, worker_active: bool) -> AgentResult<Value> {
    running_with(events, now_ms, STALE_AFTER_MS, &|_| worker_active)
}

pub fn running_with(
    events: &[Value],
    now_ms: i64,
    stale_after_ms: i64,
    worker_active: &dyn Fn(&str) -> bool,
) -> AgentResult<Value> {
    let mut order: Vec<String> = vec![];
    let mut by_run: HashMap<String, Vec<Value>> = HashMap::new();
    for event in events {
        if !truthy(&event["runId"]) {
            continue;
        }
        let id = crate::projection::js_string(&event["runId"]);
        by_run
            .entry(id.clone())
            .or_insert_with(|| {
                order.push(id.clone());
                vec![]
            })
            .push(event.clone());
    }
    let mut seeds = vec![];
    let mut replayed = 0;
    for id in &order {
        let run = &by_run[id];
        if run.iter().any(|e| ends_run(e)) {
            continue;
        }
        replayed += 1;
        if let Some(seed) = row_seed(id, run, false)? {
            seeds.push(seed);
        }
    }
    Ok(compose(seeds, order.len(), replayed, now_ms, stale_after_ms, worker_active))
}

/// The durable index's per-run summary facts the indexed snapshot source reads
/// (`recordCodevalancheAgentDurableRunSummaryEvent` and
/// `foldCodevalancheAgentDurableRunSummaryAttention`), folded in journal order.
struct Summary {
    last_seq: Value,
    last_ts: Value,
    started_at: Value,
    workspace_id: Value,
    root_ref: Value,
    conversation_id: Value,
    pending_approvals: Vec<String>,
    pending_question: Option<String>,
}

fn summary_of(events: &[Value]) -> Option<Summary> {
    events.first()?;
    let nonempty = |v: &Value| match v.as_str() {
        Some(s) if !s.is_empty() => v.clone(),
        _ => Value::Null,
    };
    let mut summary = Summary {
        last_seq: Value::Null,
        last_ts: Value::Null,
        started_at: Value::Null,
        workspace_id: Value::Null,
        root_ref: Value::Null,
        conversation_id: Value::Null,
        pending_approvals: vec![],
        pending_question: None,
    };
    for (i, event) in events.iter().enumerate() {
        summary.last_seq = event["seq"].clone();
        summary.last_ts = event["ts"].clone();
        let kind = text(&event["kind"]);
        let started = kind == "run.started";
        if i == 0 || started {
            let workspace = &event["payload"]["workspace"];
            summary.started_at = if started { event["ts"].clone() } else { Value::Null };
            summary.workspace_id = if started { nonempty(&workspace["id"]) } else { Value::Null };
            summary.root_ref = if started { nonempty(&workspace["rootRef"]) } else { Value::Null };
            summary.conversation_id =
                if started { nonempty(&workspace["conversationId"]) } else { Value::Null };
        }
        if matches!(kind, "approval.requested" | "approval.granted" | "approval.rejected" | "approval.batched") {
            let id = event["payload"]["approvalId"].as_str().map(js_trim).unwrap_or("");
            if id.is_empty() {
                continue;
            }
            if kind == "approval.requested" {
                if !summary.pending_approvals.iter().any(|p| p == id) {
                    summary.pending_approvals.push(id.to_owned());
                }
            } else {
                summary.pending_approvals.retain(|p| p != id);
            }
        } else if matches!(
            kind,
            "user_question.requested"
                | "user_question.answered"
                | "user_question.resume_started"
                | "user_question.cancelled"
                | "user_question.timed_out"
        ) {
            let id = event["payload"]["requestId"].as_str().map(js_trim).unwrap_or("");
            if id.is_empty() {
                continue;
            }
            if kind == "user_question.requested" {
                summary.pending_question = Some(id.to_owned());
            } else if summary.pending_question.as_deref() == Some(id) {
                summary.pending_question = None;
            }
        }
    }
    Some(summary)
}

/// `isSummaryProvablyStale`: no pending affordance, the journal tail older
/// than the bound and the worker lease answering "not active".
fn summary_provably_stale(
    run_id: &str,
    summary: &Summary,
    now_ms: i64,
    stale_after_ms: i64,
    worker_active: &dyn Fn(&str) -> bool,
) -> bool {
    if !summary.pending_approvals.is_empty() || summary.pending_question.is_some() {
        return false;
    }
    let Some(last) = parse_ms(&summary.last_ts) else {
        return false;
    };
    if (now_ms - last).max(0) <= stale_after_ms {
        return false;
    }
    !worker_active(run_id)
}

/// `buildStaleSummaryRow`: what the indexed source lists for a run it can prove
/// stale without replaying it.
fn stale_summary_row(run_id: &str, summary: &Summary) -> Value {
    let root = summary
        .root_ref
        .as_str()
        .and_then(|r| r.strip_prefix("local:"))
        .map(js_trim)
        .filter(|r| !r.is_empty())
        .map_or(Value::Null, |r| json!(r));
    json!({
        "runId": run_id,
        "origin": "conversation",
        "automationId": null,
        "status": "interrupted",
        "summary": "",
        "workspaceId": summary.workspace_id,
        "workspaceRoot": root,
        "workspaceRootRef": summary.root_ref,
        "conversationId": summary.conversation_id,
        "engineLabel": null,
        "startedAt": summary.started_at,
        "needsAttention": null,
        "attentionId": null,
        "currentActivity": null,
        "currentStepTitle": null,
        "activeChildCount": 0,
        "childCount": 0,
        "cancelRequested": false,
        "lastTs": summary.last_ts,
        "lastSeq": summary.last_seq,
    })
}

/// The indexed `resolveCodevalancheRunningWorkSnapshot` over the store's
/// non-terminal candidates: stale runs are summarized, the rest are replayed.
pub(super) fn running_from_candidates(
    candidates: Vec<(String, Vec<Value>)>,
    total_runs: usize,
    now_ms: i64,
    stale_after_ms: i64,
    worker_active: &dyn Fn(&str) -> bool,
    journal_verified: bool,
) -> AgentResult<Value> {
    let mut seeds = vec![];
    let mut active = 0;
    for (id, events) in &candidates {
        if events.iter().any(|e| ends_run(e)) {
            continue;
        }
        let Some(summary) = summary_of(events) else {
            continue;
        };
        active += 1;
        if summary_provably_stale(id, &summary, now_ms, stale_after_ms, worker_active) {
            seeds.push(stale_summary_row(id, &summary));
            continue;
        }
        if let Some(seed) = row_seed(id, events, journal_verified)? {
            seeds.push(seed);
        }
    }
    Ok(compose(seeds, total_runs, active, now_ms, stale_after_ms, worker_active))
}

/// `buildCodevalancheAgentRunningWorkAnswerEtag`: the digest of the answer
/// without the three clock-derived fields. `stringify` is the caller's exact
/// `JSON.stringify` (the legacy UTF-16 encoder for store-derived strings).
pub fn running_etag(payload: &Value, stringify: &dyn Fn(&Value) -> String) -> String {
    let runs: Vec<Value> = array(&payload["runs"])
        .iter()
        .map(|run| {
            let mut copy = run.clone();
            if let Some(object) = copy.as_object_mut() {
                object.shift_remove("elapsedMs");
                object.shift_remove("lastEventAgeMs");
            }
            copy
        })
        .collect();
    let subject = json!({
        "staleAfterMs": payload["staleAfterMs"],
        "counts": payload["counts"],
        "scanned": payload["scanned"],
        "runs": runs,
    });
    let digest = super::history::sha256_hex(&stringify(&subject));
    format!("\"cvrw-{}\"", &digest[..32])
}

/// `composeCodevalancheAgentRunningWorkSnapshot`.
pub fn compose(
    seeds: Vec<Value>,
    runs: usize,
    replayed: usize,
    now_ms: i64,
    stale_after_ms: i64,
    worker_active: &dyn Fn(&str) -> bool,
) -> Value {
    let mut items: Vec<Value> = seeds
        .into_iter()
        .map(|mut item| {
            let elapsed = parse_ms(&item["startedAt"]).map(|t| (now_ms - t).max(0));
            let age = parse_ms(&item["lastTs"]).map(|t| (now_ms - t).max(0));
            let (liveness, rescued) = match age {
                Some(age) if age <= stale_after_ms => ("live", false),
                _ if worker_active(text(&item["runId"])) => ("live", true),
                _ => ("stale", false),
            };
            item["elapsedMs"] = json!(elapsed);
            item["lastEventAgeMs"] = json!(age);
            item["liveness"] = json!(liveness);
            item["rescuedByWorkerLease"] = json!(rescued);
            item
        })
        .collect();
    items.sort_by(|left, right| {
        let live = |v: &Value| (v["liveness"] == "live") as i32;
        let attention = |v: &Value| truthy(&v["needsAttention"]) as i32;
        let elapsed = |v: &Value| v["elapsedMs"].as_i64().unwrap_or(-1);
        (live(right) - live(left))
            .cmp(&0)
            .then((attention(right) - attention(left)).cmp(&0))
            .then((elapsed(right) - elapsed(left)).cmp(&0))
            .then_with(|| locale_compare(text(&left["runId"]), text(&right["runId"])))
    });
    let live = items.iter().filter(|i| i["liveness"] == "live").count();
    json!({
        "serverNowMs": now_ms,
        "items": items,
        "staleAfterMs": stale_after_ms,
        "counts": {"live": live, "stale": items.len() - live},
        "scanned": {"runs": runs, "replayed": replayed},
    })
}

/// `String.prototype.localeCompare` under the root collation, for the ASCII
/// ids runs carry: primary order (punctuation, symbols, digits, then letters
/// without case), then lower case before upper case. A non-ASCII pair falls
/// back to UTF-16 order.
pub fn locale_compare(left: &str, right: &str) -> std::cmp::Ordering {
    const VARIABLE: &str = "\t\n\x0B\x0C\r _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";
    if !left.is_ascii() || !right.is_ascii() {
        return left.encode_utf16().cmp(right.encode_utf16());
    }
    let primary = |c: char| -> u32 {
        if let Some(i) = VARIABLE.find(c) {
            return i as u32;
        }
        if c.is_ascii_digit() {
            return 100 + c as u32 - '0' as u32;
        }
        if c.is_ascii_alphabetic() {
            return 200 + c.to_ascii_lowercase() as u32 - 'a' as u32;
        }
        300 + c as u32
    };
    left.chars()
        .map(primary)
        .cmp(right.chars().map(primary))
        .then_with(|| {
            left.chars()
                .map(|c| c.is_ascii_uppercase())
                .cmp(right.chars().map(|c| c.is_ascii_uppercase()))
        })
}
