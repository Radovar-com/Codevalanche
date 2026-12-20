//! FN-3 L4a: messaging between conversations in a native run
//! (`codevalanche_list_tasks`, `codevalanche_read_task`,
//! `codevalanche_read_inbox`, `codevalanche_send_message`). The host and the
//! words are `codevalanche_agent_runtime::peers`; this module fills its ports
//! with the shell's stores: the run journal (run states), FN-4 (conversations,
//! transcripts and the chat lines), the coordination ledger and the
//! recipient's prompt queue (the woken turn, whose settle wake is the queue's
//! own `owner.wake`).
//!
//! The host is resolved for every call (and once more when the Claude bridge
//! is prepared), with the run's own scope as the binding and its actor as the
//! caller: the checks Node makes once per run are made each time. The Codex
//! offer itself is decided before the run has an id, from the app owner's
//! switches alone (`CODEVALANCHE_DESKTOP_PEER_MESSAGING`,
//! `CODEVALANCHE_DESKTOP_PEER_WORKSPACE_IDS`); a call the per-run checks
//! refuse gets the router's unowned answer, as a tool Node never offered would.
//!
//! Not ported: the run-trace lines (`peer_host.*`, `peer_message.sent`), as for
//! the browser and preview tools; the Projects workspace tools (L6).
use super::agents_tools::ToolCall;
use codevalanche_agent_runtime::{
    kernel,
    peers::{coordination, service, turn},
    runtime::{NativeRuntime, RunScope},
    workspace::ports::QueueRunOwner,
    RuntimeStore,
};
use codevalanche_conversations::messages::{self, AppendAuthority, Message};
use codevalanche_projects::{registry, ProjectsContext, ProjectsError};
use serde_json::{json, Value};
use std::sync::Arc;

/// Whether the app owner's switches leave messaging on for this workspace
/// (the resolver's first two refusals).
pub fn offer(enabled: &service::Enablement, workspace_id: &str) -> bool {
    enabled.messaging || enabled.workspace_ids.iter().any(|id| id == workspace_id)
}

/// The runs a host reads: replayed states and the started runs of a workspace.
pub trait RunStates {
    fn state(&self, run_id: &str) -> Value;
    fn started(&self, workspace_id: &str) -> Vec<String>;
}
impl RunStates for RuntimeStore {
    fn state(&self, run_id: &str) -> Value {
        let events = self.read_run(run_id).unwrap_or_default();
        kernel::replay(&events).unwrap_or(Value::Null)
    }
    /// Node lists every run with a `run.started` and keeps this workspace's;
    /// the summary index's latest `run.started` scope narrows it first.
    fn started(&self, workspace_id: &str) -> Vec<String> {
        self.run_summary_scopes()
            .unwrap_or_default()
            .into_iter()
            .filter(|s| !s["startedAt"].is_null() && s["workspaceId"] == workspace_id)
            .filter_map(|s| s["runId"].as_str().map(str::to_owned))
            .collect()
    }
}

/// The ports over the shell's stores, for one workspace.
pub struct ShellPorts<'a> {
    pub projects: ProjectsContext,
    pub workspace_id: String,
    pub runs: &'a dyn RunStates,
    pub owner: &'a dyn QueueRunOwner,
}
fn now_iso() -> String {
    use codevalanche_agent_runtime::clock::RuntimeClock;
    codevalanche_agent_runtime::clock::RealClock.now()
}
fn message(error: ProjectsError) -> String {
    error.message
}
impl ShellPorts<'_> {
    /// The context at this moment (ledger and queue timestamps).
    fn ctx(&self) -> ProjectsContext {
        let mut ctx = self.projects.clone();
        ctx.now = now_iso();
        ctx
    }
    fn manifest(&self, ctx: &ProjectsContext) -> Result<Value, String> {
        registry::read_manifest(ctx, &self.workspace_id).map_err(message)
    }
    fn store(ctx: &ProjectsContext) -> codevalanche_conversations::Context {
        codevalanche_conversations::Context::new(ctx.clone())
    }
}
impl service::PeerPorts for ShellPorts<'_> {
    fn run_state(&self, run_id: &str) -> Value {
        self.runs.state(run_id)
    }
    fn started_runs(&self) -> Vec<String> {
        self.runs.started(&self.workspace_id)
    }
    fn workspace_root(&self) -> Result<String, String> {
        let ctx = self.ctx();
        let manifest = self.manifest(&ctx)?;
        Ok(ctx.root(&manifest).map_err(message)?.to_string_lossy().into_owned())
    }
    fn conversations(&self) -> Result<Vec<coordination::Conversation>, String> {
        let ctx = self.ctx();
        let rows = codevalanche_conversations::conversations::list(&Self::store(&ctx), &self.workspace_id, "").map_err(|e| e.message.clone())?;
        Ok(rows
            .iter()
            .map(|row| coordination::Conversation { id: row["id"].as_str().unwrap_or("").into(), title: row["title"].as_str().unwrap_or("").into() })
            .collect())
    }
    fn messages(&self, conversation_id: &str) -> Result<Vec<Value>, String> {
        let ctx = self.ctx();
        let rows = messages::list(&Self::store(&ctx), &self.workspace_id, conversation_id).map_err(|e| e.message.clone())?;
        Ok(rows.iter().filter_map(|m| serde_json::to_value(m).ok()).collect())
    }
    fn inbox(&self) -> Result<Vec<Value>, String> {
        let ctx = self.ctx();
        coordination::list(&ctx, &self.manifest(&ctx)?).map_err(message)
    }
    /// `deliverAgentConversationCoordinationMessages`: the ledger first, then
    /// each entry's line in the recipient's chat and, when asked, the
    /// sender's.
    fn publish(&self, delivery: &coordination::Delivery) -> Result<(), String> {
        let ctx = self.ctx();
        let manifest = self.manifest(&ctx)?;
        let conversations = self.conversations()?;
        let delivered = coordination::deliver(&ctx, &manifest, delivery, &conversations, &ctx.now).map_err(message)?;
        let store = Self::store(&ctx);
        for entry in &delivered {
            for row in coordination::chat_lines(entry, &conversations, delivery.sender_line) {
                let conversation = row["conversationId"].as_str().unwrap_or("").to_owned();
                let line: Message = serde_json::from_value(row).map_err(|_| "coordination_message_invalid".to_owned())?;
                messages::append(&store, &self.workspace_id, &conversation, &[line], AppendAuthority::Runtime).map_err(|e| e.message.clone())?;
            }
        }
        // Between two agents of a project, the coordinator sees it too (SPEC-SINCRONIZARE).
        if let Some(engine) = super::missions::engine() {
            for entry in &delivered {
                let side = |key: &str| entry[key].as_str().unwrap_or("").to_owned();
                let _ = engine.peer_line(&self.workspace_id, &side("fromConversationId"), &side("toConversationId"), &side("body"));
            }
        }
        Ok(())
    }
    fn read_inbox(&self, conversation_id: &str, run_id: &str) -> Result<Value, String> {
        let ctx = self.ctx();
        let manifest = self.manifest(&ctx)?;
        coordination::read_inbox(&ctx, &manifest, conversation_id, run_id, &ctx.now).map_err(message)
    }
    fn wake(&self, request: &service::WakeRequest) -> Result<service::WakeOutcome, String> {
        let ctx = self.ctx();
        let manifest = self.manifest(&ctx)?;
        turn::queue_peer_turn(&ctx, &manifest, request, &ctx.now, self.owner).map_err(message)
    }
}

/// The run's host now, over the given stores; `None` when the app owner's
/// switches or the run's own checks refuse (or its workspace cannot be read).
pub fn resolve<'a>(enabled: &service::Enablement, scope: &RunScope, run_id: &str, ports: ShellPorts<'a>) -> Option<service::PeerHost<ShellPorts<'a>>> {
    let binding = service::Binding {
        run_id: run_id.into(),
        workspace_id: scope.workspace_id.clone(),
        conversation_id: scope.conversation_id.clone(),
        workspace_root: scope.workspace_root.to_string_lossy().into_owned(),
    };
    service::resolve(ports, binding, enabled, Some(&scope.actor_id), service::LoopGuard::shared()).ok().flatten()
}

/// The composed runtime's stores for a run of `scope`.
pub fn shell_ports<'a>(runtime: &'a Arc<NativeRuntime>, projects: &ProjectsContext, scope: &RunScope) -> ShellPorts<'a> {
    ShellPorts { projects: projects.clone(), workspace_id: scope.workspace_id.clone(), runs: runtime.store.as_ref(), owner: runtime.as_ref() }
}

/// `executeCodevalanchePeerTool` for one call: Node's `{ ok, result }` /
/// `{ ok: false, error }`, or `Err` for what it throws.
pub fn execute(host: &service::PeerHost<ShellPorts<'_>>, call: &ToolCall) -> Result<Value, String> {
    if call.tool == codevalanche_missions::steps::STEP_TOOL {
        return Ok(step_done(call));
    }
    let request = service::Request {
        run_id: call.run_id.clone(),
        workspace_root: call.workspace_root.to_string_lossy().into_owned(),
        call_id: call.call_id.clone(),
        tool: call.tool.clone(),
        arguments: call.arguments.clone(),
    };
    host.execute(&request, (call.cancelled)())
}

/// A project agent ticks one of its coordinator's steps (`codevalanche_missions::steps`).
pub fn step_done(call: &ToolCall) -> Value {
    match super::missions::engine() {
        Some(engine) => codevalanche_missions::steps::agent_call(&engine, &call.workspace_id, &call.conversation_id, &call.arguments),
        None => json!({"ok": false, "error": "Projects are not running in this app, so there are no steps to tick."}),
    }
}

/// The Codex projection; a throw is answered as the router's catch does.
pub fn codex(outcome: Result<Value, String>, tool: &str) -> Value {
    let result = outcome.unwrap_or_else(|error| json!({"ok":false,"error":error}));
    service::codex_result(&result, tool, &codevalanche_agent_runtime::peers::text::envelope_id())
}
/// The MCP projection; a throw stays a throw (the bridge answers it).
pub fn mcp(outcome: Result<Value, String>, tool: &str) -> Result<Value, String> {
    outcome.map(|result| service::mcp_result(&result, tool, &codevalanche_agent_runtime::peers::text::envelope_id()))
}

/// Node's `String(id)` of the Codex request id.
pub fn request_id(id: &Value) -> String {
    match id {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// `readCodevalancheGeminiPeerDefaults`: the installed Gemini CLI's
/// `system-defaults.json` (beside its system settings unless
/// `GEMINI_CLI_SYSTEM_DEFAULTS_PATH` names it, relative to the project), read
/// and never changed; none is `{}`. Comments are allowed; anything but an
/// object of at most 1 MiB (with `mcpServers`, if any, an object) refuses.
pub fn gemini_defaults(settings_path: Option<&str>, defaults_path: Option<&str>, workspace_root: &std::path::Path) -> Result<Value, ()> {
    let system = settings_path.map(str::to_owned).unwrap_or_else(|| {
        if cfg!(windows) {
            "C:\\ProgramData\\gemini-cli\\settings.json".into()
        } else if cfg!(target_os = "macos") {
            "/Library/Application Support/GeminiCli/settings.json".into()
        } else {
            "/etc/gemini-cli/settings.json".into()
        }
    });
    let named = match defaults_path {
        Some(path) => std::path::PathBuf::from(path),
        None => std::path::Path::new(&system).parent().unwrap_or(std::path::Path::new("")).join("system-defaults.json"),
    };
    // `path.resolve(workspaceRoot, file)`: lexical, against the project.
    let mut file = std::path::PathBuf::new();
    for part in workspace_root.join(named).components() {
        match part {
            std::path::Component::ParentDir => {
                file.pop();
            }
            std::path::Component::CurDir => {}
            other => file.push(other.as_os_str()),
        }
    }
    let meta = match std::fs::metadata(&file) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(json!({})),
        Err(_) => return Err(()),
    };
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return Err(());
    }
    let text = std::fs::read_to_string(&file).map_err(|_| ())?;
    let settings: Value = serde_json::from_str(&strip_json_comments(&text)).map_err(|_| ())?;
    match settings.get("mcpServers") {
        _ if !settings.is_object() => Err(()),
        Some(servers) if !servers.is_object() => Err(()),
        _ => Ok(settings),
    }
}

/// `strip-json-comments`: `//` and `/* */` comments outside strings become
/// spaces (line breaks kept).
pub fn strip_json_comments(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let (mut i, mut in_string) = (0, false);
    while i < chars.len() {
        let c = chars[i];
        if in_string {
            out.push(c);
            if c == '\\' {
                if let Some(next) = chars.get(i + 1) {
                    out.push(*next);
                    i += 1;
                }
            } else if c == '"' {
                in_string = false;
            }
            i += 1;
        } else if c == '"' {
            in_string = true;
            out.push(c);
            i += 1;
        } else if c == '/' && chars.get(i + 1) == Some(&'/') {
            while i < chars.len() && chars[i] != '\n' && !(chars[i] == '\r' && chars.get(i + 1) == Some(&'\n')) {
                out.push(' ');
                i += 1;
            }
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            out.push_str("  ");
            i += 2;
            while i < chars.len() && !(chars[i] == '*' && chars.get(i + 1) == Some(&'/')) {
                out.push(if chars[i].is_whitespace() { chars[i] } else { ' ' });
                i += 1;
            }
            if i < chars.len() {
                out.push_str("  ");
                i += 2;
            }
        } else {
            out.push(c);
            i += 1;
        }
    }
    out
}

#[cfg(test)]
#[path = "agents_tools_peer_tests.rs"]
mod tests;
