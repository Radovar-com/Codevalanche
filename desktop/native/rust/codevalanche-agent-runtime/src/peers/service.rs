//! The peer host (`_runtimePeerTools.ts` `createCodevalancheDesktopPeerHostResolver`)
//! and the tools' argument checks (`codevalancheDesktopPeerTools.ts`
//! `executeCodevalanchePeerTool`), over ports the shell fills with FN-4, the
//! coordination ledger, the prompt queue and the run journal.
//!
//! A host is resolved once per run: the run must be the one that asked, by
//! the person who owns it, on the workspace and conversation it was started
//! for, at the root the harness was spawned in. Each call then answers
//! Node's `{ ok, result }` or `{ ok: false, error }`.
use super::text::{self, js_trim, len16};
use crate::kernel::RunStatus;
use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

/// The four tools (`CodevalanchePeerToolName`).
pub const TOOLS: [&str; 4] = ["codevalanche_list_tasks", "codevalanche_read_task", "codevalanche_read_inbox", "codevalanche_send_message"];

/// `hasCodevalancheAgentRunStatusCapability(status, "mayStillAct")`: working
/// or held at a gate (the one status table).
pub fn may_still_act(status: &Value) -> bool {
    matches!(RunStatus::from_wire(status), Some(RunStatus::Running | RunStatus::WaitingApproval | RunStatus::WaitingUserInput))
}

/// The binding a run's host is resolved for.
#[derive(Clone, Debug)]
pub struct Binding {
    pub run_id: String,
    pub workspace_id: String,
    pub conversation_id: String,
    pub workspace_root: String,
}

/// One call, as the harness made it.
#[derive(Clone, Debug)]
pub struct Request {
    pub run_id: String,
    pub workspace_root: String,
    pub call_id: String,
    pub tool: String,
    pub arguments: Map<String, Value>,
}

/// What the woken turn's queue write answered (`CodevalanchePeerMessageWakeOutcome`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WakeOutcome {
    /// `recipient_held`: the project is paused or its owner stopped the recipient (F04).
    Queued { recipient_busy: bool, recipient_paused: bool, recipient_held: bool },
    NotQueued(String),
}

/// The woken turn to queue (`queueCodevalanchePeerMessageTurn`'s input).
#[derive(Clone, Debug)]
pub struct WakeRequest {
    pub workspace_id: String,
    pub conversation_id: String,
    pub message_id: String,
    pub template: Value,
    pub prompt: String,
}

/// The stores the host reads and writes. Errors are Node's thrown messages.
pub trait PeerPorts {
    /// The replayed run state (`replayCodevalancheAgentRun`); `Value::Null` for no events.
    fn run_state(&self, run_id: &str) -> Value;
    /// The ids of every run with a `run.started`, from the run summaries.
    fn started_runs(&self) -> Vec<String>;
    /// `getCodevalancheWorkspace(...).rootDir`.
    fn workspace_root(&self) -> Result<String, String>;
    /// `listWorkspaceConversations({ archived: "exclude" })`: id and title.
    fn conversations(&self) -> Result<Vec<super::coordination::Conversation>, String>;
    /// `listWorkspaceConversationMessages`: id, role, body, createdAt.
    fn messages(&self, conversation_id: &str) -> Result<Vec<Value>, String>;
    /// `listAgentConversationCoordinationMessages`.
    fn inbox(&self) -> Result<Vec<Value>, String>;
    /// `deliverAgentConversationCoordinationMessages` (ledger and both chat lines).
    fn publish(&self, delivery: &super::coordination::Delivery) -> Result<(), String>;
    /// `readAgentConversationCoordinationInbox`.
    fn read_inbox(&self, conversation_id: &str, run_id: &str) -> Result<Value, String>;
    /// `queueCodevalanchePeerMessageTurn`.
    fn wake(&self, request: &WakeRequest) -> Result<WakeOutcome, String>;
    /// `traceCodevalancheRun`.
    fn trace(&self, _run_id: &str, _step: &str, _details: Value) {}
    /// A fresh untrusted-data envelope id (a seam for the replay).
    fn envelope_id(&self) -> String {
        text::envelope_id()
    }
}

/// `PEER_WAKE_LIMIT`: two conversations get at most 8 wakes in 10 minutes.
pub const WAKE_LIMIT: usize = 8;
pub const WAKE_WINDOW: Duration = Duration::from_secs(600);

/// The loop guard's ledger (`globalThis.__codevalanchePeerWakes`).
#[derive(Default)]
pub struct LoopGuard {
    wakes: Mutex<HashMap<String, Vec<Instant>>>,
    /// The resolver's `offTraced`: "peer_host.off" is traced once.
    off_traced: std::sync::atomic::AtomicBool,
}
impl LoopGuard {
    /// The process-wide one.
    pub fn shared() -> Arc<LoopGuard> {
        static GUARD: std::sync::OnceLock<Arc<LoopGuard>> = std::sync::OnceLock::new();
        GUARD.get_or_init(Default::default).clone()
    }
    /// `admitPeerMessageWake`.
    pub fn admit(&self, workspace_id: &str, from: &str, to: &str) -> bool {
        let mut pair = [from, to];
        pair.sort();
        let key = format!("{workspace_id}\0{}\0{}", pair[0], pair[1]);
        let now = Instant::now();
        let mut wakes = self.wakes.lock().unwrap_or_else(|p| p.into_inner());
        let recent: Vec<Instant> = wakes.get(&key).into_iter().flatten().copied().filter(|at| now.duration_since(*at) < WAKE_WINDOW).collect();
        if recent.len() >= WAKE_LIMIT {
            wakes.insert(key, recent);
            return false;
        }
        let mut recent = recent;
        recent.push(now);
        wakes.insert(key, recent);
        true
    }
}

/// Whether the app owner left messaging on, and which projects were named.
#[derive(Clone, Debug, Default)]
pub struct Enablement {
    /// `CODEVALANCHE_DESKTOP_PEER_MESSAGING !== "0"`.
    pub messaging: bool,
    /// `CODEVALANCHE_DESKTOP_PEER_WORKSPACE_IDS`.
    pub workspace_ids: Vec<String>,
}
impl Enablement {
    pub fn from_values(values: &std::collections::BTreeMap<String, String>) -> Self {
        Self {
            messaging: values.get("CODEVALANCHE_DESKTOP_PEER_MESSAGING").map(String::as_str) != Some("0"),
            workspace_ids: values
                .get("CODEVALANCHE_DESKTOP_PEER_WORKSPACE_IDS")
                .map(|ids| ids.split(',').map(js_trim).filter(|id| !id.is_empty()).map(str::to_owned).collect())
                .unwrap_or_default(),
        }
    }
}

/// `sameRoot`.
pub fn same_root(left: &str, right: &str) -> bool {
    let absolute = |p: &str| std::path::Path::new(p).is_absolute();
    let normalize = |p: &str| {
        let s = resolve_lexical(p);
        if cfg!(windows) { s.to_lowercase() } else { s }
    };
    absolute(left) && absolute(right) && normalize(left) == normalize(right)
}
/// `path.resolve` of an absolute path: `.`, `..`, doubled and trailing
/// separators fall away.
fn resolve_lexical(path: &str) -> String {
    use std::path::{Component, PathBuf};
    let mut out = PathBuf::new();
    for part in std::path::Path::new(path).components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out.to_string_lossy().into_owned()
}
fn root_of(state: &Value) -> String {
    state["workspace"]["rootRef"].as_str().and_then(|r| r.strip_prefix("local:")).unwrap_or("").to_owned()
}

/// A run's resolved host (`CodevalancheDesktopPeerHost`).
pub struct PeerHost<P: PeerPorts> {
    pub ports: P,
    pub binding: Binding,
    source: Value,
    guard: Arc<LoopGuard>,
    /// `legacyEnabled`: always true for the hosts this resolver returns.
    pub legacy_enabled: bool,
}

/// `createCodevalancheDesktopPeerHostResolver(...)(binding)`: `Ok(None)` is
/// no host (off, or refused and traced), `Err` is the workspace read's throw.
pub fn resolve<P: PeerPorts>(ports: P, binding: Binding, enabled: &Enablement, caller_tenant_user: Option<&str>, guard: Arc<LoopGuard>) -> Result<Option<PeerHost<P>>, String> {
    let refuse = |ports: &P, reason: &str| {
        ports.trace(&binding.run_id, "peer_host.refused", json!({"reason":reason}));
        Ok(None)
    };
    if !enabled.messaging && enabled.workspace_ids.is_empty() {
        if !guard.off_traced.swap(true, std::sync::atomic::Ordering::Relaxed) {
            ports.trace(&binding.run_id, "peer_host.off", json!({"reason":"no_workspace_opted_in"}));
        }
        return Ok(None);
    }
    if !enabled.messaging && !enabled.workspace_ids.contains(&binding.workspace_id) {
        return refuse(&ports, "workspace_not_enabled");
    }
    if caller_tenant_user.is_none() {
        return refuse(&ports, "caller_missing");
    }
    // 1.1.19 (Node `_runtimePeerTools.ts`, LOT2 0004): the binding is the
    // host's own, so the run's actor, workspace, conversation and root are
    // not re-derived here; a re-derivation that disagreed only took the
    // tools away from a run that was entitled to them.
    // Each step's time is traced on `peer_host.resolved` (Node 1.1.12); there
    // are no Projects hints to wait for natively, so `hintsMs` is 0.
    let started = std::time::Instant::now();
    let source = ports.run_state(&binding.run_id);
    if let Err(error) = ports.workspace_root() {
        ports.trace(&binding.run_id, "peer_host.refused", json!({"reason":"workspace_read_failed"}));
        return Err(error);
    }
    let workspace_ms = started.elapsed().as_millis() as u64;
    ports.trace(&binding.run_id, "peer_host.resolved", json!({"hintsMs":0,"workspaceMs":workspace_ms,"projectsMs":0}));
    Ok(Some(PeerHost { ports, binding, source, guard, legacy_enabled: true }))
}

fn fail(code: &str) -> String {
    code.to_owned()
}
fn is_record(v: &Value) -> bool {
    v.is_object()
}

/// `readCodevalancheWakeTemplateFromRunState`: exactly what the asking run
/// was started with, from its last `external_agent.run` request.
pub fn wake_template(state: &Value) -> Option<Value> {
    let call = state["toolCalls"].as_array()?.iter().rev().find(|c| c["capabilityId"] == "external_agent.run")?;
    let input = call.get("input").filter(|i| is_record(i))?;
    let selected = input["selectedModelId"].as_str().map(js_trim).filter(|s| !s.is_empty());
    let model = match selected {
        Some(m) => m.to_owned(),
        None => state["engine"]["selectedModelId"].as_str().map(js_trim).unwrap_or("").to_owned(),
    };
    // "Automatic" names the account's agent and no model.
    let automatic = input["modelChoice"]["kind"] == "agent_default";
    if model.is_empty() && !automatic {
        return None;
    }
    let mut t = Map::new();
    t.insert("queuePayloadVersion".into(), json!(2));
    t.insert("nativePermission".into(), if is_record(&input["nativePermission"]) { input["nativePermission"].clone() } else { Value::Null });
    if !automatic {
        t.insert("modelId".into(), json!(model));
    }
    if is_record(&input["modelChoice"]) {
        t.insert("modelChoice".into(), input["modelChoice"].clone());
    }
    t.insert("reasoningEffort".into(), input["reasoningEffort"].as_str().map(js_trim).filter(|s| !s.is_empty()).map(|s| json!(s)).unwrap_or(Value::Null));
    let mode = input["mode"].as_str().filter(|m| ["write", "evaluate", "plan", "chat"].contains(m)).unwrap_or("chat");
    t.insert("mode".into(), json!(mode));
    if is_record(&input["executionContext"]) {
        t.insert("executionContext".into(), input["executionContext"].clone());
    }
    Some(Value::Object(t))
}

/// `CODEVALANCHE_WORKSPACE_MODEL_PROMPT_TEXT_MAX_CHARS`.
pub const PROMPT_MAX_CHARS: usize = 80_000;

impl<P: PeerPorts> PeerHost<P> {
    fn source_state(&self) -> Result<Value, String> {
        let state = self.ports.run_state(&self.binding.run_id);
        let active = may_still_act(&state["status"]);
        let degraded = state["degradedEvents"].as_array().is_some_and(|d| !d.is_empty());
        if !active || degraded || state["actor"]["id"] != self.source["actor"]["id"]
            || state["workspace"]["id"].as_str() != Some(self.binding.workspace_id.as_str())
            || state["workspace"]["conversationId"].as_str() != Some(self.binding.conversation_id.as_str())
        {
            return Err(fail("peer_source_run_not_active"));
        }
        Ok(state)
    }
    fn peers(&self) -> Vec<Value> {
        let mut states: Vec<Value> = self
            .ports
            .started_runs()
            .iter()
            .map(|id| self.ports.run_state(id))
            .filter(|s| {
                s["actor"]["id"] == self.source["actor"]["id"]
                    && s["workspace"]["id"].as_str() == Some(self.binding.workspace_id.as_str())
                    && same_root(&root_of(s), &self.binding.workspace_root)
            })
            .collect();
        states.sort_by(|a, b| b["startedAt"].as_str().unwrap_or("").cmp(a["startedAt"].as_str().unwrap_or("")));
        states
    }

    /// `executeCodevalanchePeerTool`'s checks, then the host's request. `Err`
    /// is a thrown error (the transport answers it as Node's catch does).
    pub fn execute(&self, request: &Request, cancelled: bool) -> Result<Value, String> {
        let Some(name) = TOOLS.iter().find(|t| **t == request.tool) else { return Err(fail("peer_tool_unavailable")) };
        let (allowed, required): (&[&str], &[&str]) = match *name {
            "codevalanche_read_task" => (&["conversationId"], &["conversationId"]),
            "codevalanche_send_message" => (&["conversationId", "message"], &["conversationId", "message"]),
            _ => (&[], &[]),
        };
        if request.arguments.keys().any(|k| !allowed.contains(&k.as_str())) {
            return Err(fail("peer_tool_arguments_invalid"));
        }
        for key in required {
            let ok = request.arguments.get(*key).and_then(Value::as_str).is_some_and(|v| {
                !js_trim(v).is_empty() && !v.contains('\0') && len16(v) <= if *key == "message" { 20_000 } else { 2_000 }
            });
            if !ok {
                return Err(fail("peer_tool_arguments_invalid"));
            }
        }
        if request.call_id.is_empty() || len16(&request.call_id) > 200 || request.run_id.is_empty() || request.workspace_root.is_empty() {
            return Err(fail("peer_tool_binding_missing"));
        }
        if cancelled {
            return Err(fail("AbortError"));
        }
        Ok(match self.request(request) {
            Ok(result) => json!({"ok":true,"result":result}),
            Err(error) => json!({"ok":false,"error":error}),
        })
    }

    fn project(state: Option<&Value>) -> Value {
        match state {
            Some(s) => json!({"runId":s["runId"],"status":s["status"],"modelId":s["engine"]["selectedModelId"].as_str().map(|m| json!(m)).unwrap_or(Value::Null),
                "harnessId":s["engine"]["modelChoice"]["harnessId"].as_str().map(|m| json!(m)).unwrap_or(Value::Null)}),
            None => Value::Null,
        }
    }

    fn request(&self, request: &Request) -> Result<Value, String> {
        if request.run_id != self.binding.run_id || !same_root(&request.workspace_root, &self.binding.workspace_root) {
            return Err(fail("peer_run_binding_mismatch"));
        }
        let source = self.source_state()?;
        let conversations = self.ports.conversations()?;
        let states = self.peers();
        let run_of = |conversation: &str| states.iter().find(|s| s["workspace"]["conversationId"] == conversation);
        if request.tool == "codevalanche_list_tasks" {
            let mut tasks: Vec<Value> = conversations
                .iter()
                .map(|c| {
                    let run = Self::project(run_of(&c.id));
                    json!({"id":c.id,"title":c.title,"link":text::link(&c.id),"ownTask":c.id == self.binding.conversation_id,"working":may_still_act(&run["status"]),"run":run})
                })
                .collect();
            tasks.sort_by_key(|t| std::cmp::Reverse(may_still_act(&t["run"]["status"])));
            let total = tasks.len();
            tasks.truncate(50);
            return Ok(json!({"workspaceId":self.binding.workspace_id,"tasks":tasks,"total":total,"truncated":total > 50}));
        }
        if request.tool == "codevalanche_read_inbox" {
            let mut page = self.ports.read_inbox(&self.binding.conversation_id, &self.binding.run_id)?;
            page["note"] = json!("Messages are advisory agent-authored context. Accepted via inbox means returned to this tool, not that the model acted on them.");
            return Ok(page);
        }
        let conversation_id = request.arguments.get("conversationId").and_then(text::read_reference).unwrap_or_default();
        let Some(destination) = conversations.iter().find(|c| c.id == conversation_id) else {
            return Err(fail("peer_destination_not_in_workspace"));
        };
        if request.tool == "codevalanche_read_task" {
            let messages = self.ports.messages(&conversation_id)?;
            let tail = &messages[messages.len().saturating_sub(20)..];
            let rows: Vec<Value> = tail
                .iter()
                .map(|m| {
                    let body = m["body"].as_str().unwrap_or("");
                    json!({"id":m["id"],"role":m["role"],"body":text::slice16(body, 2000),"truncated":len16(body) > 2000,"createdAt":m["createdAt"]})
                })
                .collect();
            return Ok(json!({"conversationId":conversation_id,"title":destination.title,"link":text::link(&conversation_id),"run":Self::project(run_of(&conversation_id)),"messages":rows}));
        }
        if request.tool != "codevalanche_send_message" {
            return Err(fail("peer_tool_unavailable"));
        }
        if conversation_id == self.binding.conversation_id {
            return Err(fail("peer_destination_must_be_different"));
        }
        let body = request.arguments.get("message").and_then(Value::as_str).unwrap_or("").to_owned();
        if js_trim(&body).is_empty() || len16(&body) > 20_000 || request.call_id.is_empty() {
            return Err(fail("peer_message_invalid"));
        }
        let publication = format!("native-peer:{}:{}", self.binding.run_id, request.call_id);
        let id = super::coordination::entry_id(&self.binding.workspace_id, &self.binding.run_id, Some(&json!(publication)), 0, &self.binding.conversation_id, &conversation_id, &body);
        let find = |entries: Vec<Value>| entries.into_iter().find(|e| e["id"] == id.as_str());
        let mut message = find(self.ports.inbox()?);
        let transcript_stored = match &message {
            Some(_) => self.ports.messages(&conversation_id)?.iter().any(|m| m["id"] == format!("agent-coordination:{id}").as_str()),
            None => false,
        };
        if message.is_none() || !transcript_stored {
            self.ports.publish(&super::coordination::Delivery {
                workspace_id: self.binding.workspace_id.clone(),
                from_conversation_id: self.binding.conversation_id.clone(),
                from_run_id: self.binding.run_id.clone(),
                from_driver_run_id: None,
                model_id: source["engine"]["selectedModelId"].as_str().unwrap_or("unknown").to_owned(),
                messages: vec![super::coordination::Draft { to: conversation_id.clone(), body: body.clone() }],
                publication_id: Some(json!(publication)),
                native_delivery: true,
                sender_line: true,
            })?;
            message = find(self.ports.inbox()?);
        }
        let Some(message) = message else { return Err(fail("peer_message_not_persisted")) };
        let recipient = run_of(&conversation_id);
        let template = recipient.and_then(wake_template).or_else(|| wake_template(&source));
        let sender = conversations.iter().find(|c| c.id == self.binding.conversation_id);
        let mut wake = WakeOutcome::NotQueued("selection_unavailable".into());
        if let Some(template) = template {
            if !self.guard.admit(&self.binding.workspace_id, &self.binding.conversation_id, &conversation_id) {
                wake = WakeOutcome::NotQueued("conversation_loop_guard".into());
            } else {
                let from_title = sender.map(|s| s.title.as_str()).filter(|t| !t.is_empty()).unwrap_or("another conversation");
                let prompt = text::peer_prompt(from_title, &self.binding.conversation_id, &body, PROMPT_MAX_CHARS, &self.ports.envelope_id());
                wake = match self.ports.wake(&WakeRequest {
                    workspace_id: self.binding.workspace_id.clone(),
                    conversation_id: conversation_id.clone(),
                    message_id: id.clone(),
                    template,
                    prompt,
                }) {
                    Ok(outcome) => outcome,
                    Err(error) => WakeOutcome::NotQueued(if closed_code(&error) { error } else { "queue_failed".into() }),
                };
            }
        }
        let trace = match &wake {
            WakeOutcome::Queued { .. } => json!({"wake":"queued"}),
            WakeOutcome::NotQueued(reason) => json!({"wake":"not_queued","reason":reason}),
        };
        self.ports.trace(&self.binding.run_id, "peer_message.sent", trace);
        let current = find(self.ports.inbox()?).unwrap_or(message);
        let delivery = match &wake {
            WakeOutcome::Queued { recipient_paused: true, .. } | WakeOutcome::Queued { recipient_held: true, .. } => "paused",
            WakeOutcome::Queued { recipient_busy, .. } if *recipient_busy || recipient.is_some_and(|r| may_still_act(&r["status"])) => "queued",
            WakeOutcome::Queued { .. } => "started",
            WakeOutcome::NotQueued(_) => "stored",
        };
        let note = match (delivery, &wake) {
            ("started", _) => "The recipient was idle and starts a turn with this message now.".to_owned(),
            ("queued", _) => "The recipient is working; this message starts its next turn as soon as the current one ends.".to_owned(),
            ("paused", WakeOutcome::Queued { recipient_held: true, .. }) => "The person paused this project or stopped the recipient; this message is kept and starts its turn only after they resume the project or put the recipient to work again. Do not wait for its answer.".to_owned(),
            ("paused", _) => "The recipient was stopped with messages still waiting; this one waits with them until the person resumes that conversation. Do not wait for its answer.".to_owned(),
            (_, WakeOutcome::NotQueued(reason)) if reason == "conversation_loop_guard" => format!(
                "Stored, but not woken: these two conversations already woke each other {WAKE_LIMIT} times in {} minutes. Stop the exchange and report to the person in your own chat.",
                WAKE_WINDOW.as_secs() / 60
            ),
            _ => "Stored in the recipient's inbox; it was not woken, so it reads the message when its conversation next runs. Stored does not mean the receiving model acted on it.".to_owned(),
        };
        let mut result = Map::new();
        result.insert("messageId".into(), json!(id));
        result.insert("conversationId".into(), json!(conversation_id));
        result.insert("to".into(), json!(text::markdown_link(&conversation_id, Some(&destination.title))));
        result.insert("delivery".into(), json!(delivery));
        if let Some(inbox) = current.get("runtimeDelivery") {
            result.insert("inbox".into(), inbox.clone());
        }
        result.insert("note".into(), json!(note));
        Ok(Value::Object(result))
    }
}

/// `/^[a-z][a-z0-9_]{2,80}$/`: only a closed code crosses into a trace or an answer.
pub fn closed_code(value: &str) -> bool {
    let b = value.as_bytes();
    (3..=81).contains(&b.len()) && b[0].is_ascii_lowercase() && b[1..].iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_')
}

/// `CODEVALANCHE_PEER_UNTRUSTED_DATA_SOURCE`.
pub const UNTRUSTED_SOURCE: &str = "other tasks in this project (their titles, messages and the notes their agents send)";

/// `peerAnswerText`: the answers that carry what other conversations wrote
/// (task list, a task's messages, the inbox) reach the model enveloped; a
/// send receipt and every refusal stay plain JSON.
pub fn answer_text(result: &Value, tool: &str, envelope_id: &str) -> String {
    let answer = codevalanche_projects::fs::json_stringify(result, false);
    let foreign = ["codevalanche_list_tasks", "codevalanche_read_task", "codevalanche_read_inbox"].contains(&tool);
    let has_result = result.get("result").is_some_and(|r| !r.is_null() && r != &json!(false) && r != &json!("") && r != &json!(0));
    if has_result && foreign {
        text::wrap_untrusted(UNTRUSTED_SOURCE, &answer, envelope_id)
    } else {
        answer
    }
}
/// `projectCodevalanchePeerMcpResult`.
pub fn mcp_result(result: &Value, tool: &str, envelope_id: &str) -> Value {
    let mut out = json!({"content":[{"type":"text","text":answer_text(result, tool, envelope_id)}]});
    if result["ok"] != true {
        out["isError"] = json!(true);
    }
    out
}
/// `projectCodevalanchePeerCodexResult`.
pub fn codex_result(result: &Value, tool: &str, envelope_id: &str) -> Value {
    json!({"success":result["ok"] == true,"contentItems":[{"type":"inputText","text":answer_text(result, tool, envelope_id)}]})
}
