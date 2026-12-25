//! FN-3 L4a: the agent's own wake-ups in a native run (`wake_after`,
//! `monitor_start`, `wake_cancel`, `wake_list`). The scheduler and the words
//! are `codevalanche_agent_runtime::wakes`; this module is Node's shipped
//! service (`codevalancheDesktopWakeService.ts`) and the run's host
//! (`_runtimeWakeTools.ts`):
//!
//! - the store is `<user data>/agent-wakes.json` (`{version:1,entries}`,
//!   private, replaced atomically); without a profile it is memory only;
//! - a delivery runs as the owner the entry was made for: the context
//!   captured when the tool was called, refreshed by every shell beat
//!   (`attach`, Node's `attachCodevalancheWakeBeatSession`); an owner with no
//!   context in this process waits;
//! - it is an `enqueue` on the conversation's prompt queue under the actor
//!   `codevalanche-wake`, keyed `wake:<payload id>`, whose settle wake is the
//!   queue owner's own; liveness is FN-4's conversation read;
//! - the scheduler's clock is a light ticker thread (once a second, started
//!   with the first use) in place of Node's timers; the beat re-arms what an
//!   earlier process saved.
//!
//! Under the native owner Node's own wake service stands down (its beat
//! attach and its archive-time cancel), so one process holds the store.
//! A conversation the person archives or deletes through FN-4's native route
//! (or the retention sweep archives) takes its wake-ups and monitors with it
//! (`cancel_conversation`, from `fn4_conversation_mutation`). Not ported: the
//! run-trace lines.
use super::{agents_tools::ToolCall, agents_tools_peer::RunStates};
use codevalanche_agent_runtime::{
    peers::{service::wake_template, text::envelope_id},
    runtime::RunScope,
    wakes::{
        regex::Matched,
        scheduler::{Binding, Limits, Live, Outcome, Scheduler, WakePorts},
        tools::{self, Features},
    },
    workspace::ports::QueueRunOwner,
};
use codevalanche_projects::{registry, ProjectsContext};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

/// `CODEVALANCHE_WAKE_STORE_FILE`.
pub const STORE_FILE: &str = "agent-wakes.json";

/// `codevalancheWakeOwnerKey`.
pub fn owner_key(tenant_id: &str, user_id: &str) -> String {
    serde_json::to_string(&json!([tenant_id, user_id])).unwrap_or_default()
}

/// The kill switch as the profile's signed file says (nothing switched off
/// without a profile).
pub fn features(user_data: Option<&Path>) -> Features {
    Features::read(|id| user_data.is_some_and(|dir| crate::remote_features::is_codevalanche_feature_remotely_disabled(dir, id)))
}

/// The service's state: the scheduler and who may deliver for each owner.
pub struct Service {
    pub scheduler: Scheduler,
    pub contexts: HashMap<String, ProjectsContext>,
    pub user_data: Option<PathBuf>,
}

/// The ports over the shell's stores for one scheduler call.
pub struct ShellWakePorts<'a> {
    pub contexts: &'a HashMap<String, ProjectsContext>,
    pub user_data: Option<&'a Path>,
    pub owner: Option<&'a dyn QueueRunOwner>,
}
fn now_iso() -> String {
    use codevalanche_agent_runtime::clock::RuntimeClock;
    codevalanche_agent_runtime::clock::RealClock.now()
}
fn at_now(ctx: &ProjectsContext) -> ProjectsContext {
    let mut ctx = ctx.clone();
    ctx.now = now_iso();
    ctx
}

/// `isEntry`: a damaged row is skipped, the rest still fire.
fn is_entry(v: &Value) -> bool {
    let text = |k: &str| v[k].is_string();
    if !(text("id") && text("ownerKey") && text("workspaceId") && text("workspaceRoot") && text("conversationId") && text("note") && text("createdAt") && v["template"].is_object()) {
        return false;
    }
    if v["kind"] == "timer" {
        return text("dueAt");
    }
    let m = &v["monitor"];
    let t = &m["target"];
    v["kind"] == "monitor"
        && m.is_object()
        && t.is_object()
        && if t["kind"] == "file" { t["path"].is_string() } else { t["kind"] == "process" && t["pid"].is_number() }
        && m["expiresAt"].is_string()
        && m["offset"].is_number()
        && (m["filter"].is_null() || m["filter"].is_string())
}

/// `resolveCodevalancheMonitorFileInsideProject`: judged on real paths (the
/// nearest existing parent's, plus the rest), so a link inside the project
/// cannot point the monitor outside it. The file need not exist yet; a dangling
/// link on the way is refused (P23). The one implementation is the containment
/// crate's, where the escape matrix runs it.
pub fn resolve_inside(workspace_root: &str, target: &str) -> Option<String> {
    codevalanche_contained_fs::resolve_inside_real(workspace_root, target)
}

fn save(path: &std::path::Path, bytes: &[u8]) -> Result<(), ()> {
    codevalanche_projects::fs::write_atomic(path, codevalanche_projects::fs::private_stream(|file| Ok(file.write_all(bytes)?))).map_err(|_| ())
}

impl ShellWakePorts<'_> {
    fn store(&self) -> Option<PathBuf> {
        self.user_data.map(|dir| dir.join(STORE_FILE))
    }
}
impl WakePorts for ShellWakePorts<'_> {
    fn now(&self) -> i64 {
        use codevalanche_agent_runtime::clock::RuntimeClock;
        codevalanche_agent_runtime::clock::RealClock.unix_ms() as i64
    }
    fn load(&self) -> Result<Vec<Value>, ()> {
        let Some(path) = self.store() else { return Ok(vec![]) };
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
            // Not text at all is damage; anything else may pass (a lock, a scanner).
            Err(error) if error.kind() == std::io::ErrorKind::InvalidData => String::new(),
            Err(_) => return Err(()),
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            // Damaged: kept beside the store, never written over; the next read starts afresh.
            let bytes = std::fs::read(&path).map_err(|_| ())?;
            save(&path.with_extension("damaged.json"), &bytes)?;
            self.persist(&[])?;
            return Err(());
        };
        Ok(parsed["entries"].as_array().into_iter().flatten().filter(|e| is_entry(e)).cloned().collect())
    }
    fn persist(&self, entries: &[Value]) -> Result<(), ()> {
        let Some(path) = self.store() else { return Ok(()) };
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let text = codevalanche_projects::fs::json_stringify(&json!({"version":1,"entries":entries}), false);
        save(&path, text.as_bytes())
    }
    /// `createCodevalancheWakeQueueWriter`.
    fn deliver(&self, entry: &Value, text: &str, _reason: &str) -> Outcome {
        let (Some(context), Some(owner)) = (self.contexts.get(entry["ownerKey"].as_str().unwrap_or("")), self.owner) else { return Outcome::Retry };
        let ctx = at_now(context);
        let Ok(manifest) = registry::read_manifest(&ctx, entry["workspaceId"].as_str().unwrap_or("")) else { return Outcome::Retry };
        let conversation = entry["conversationId"].as_str().unwrap_or("");
        let scope = codevalanche_agent_runtime::workspace::ports::Scope { ctx: &ctx, manifest: &manifest, conversation_id: conversation };
        if owner.holds_automatic(&scope) {
            return Outcome::Waits;
        }
        let Some(template) = owner.current_wake_template(&scope, &entry["template"]) else {
            return Outcome::Retry;
        };
        // Named by the wake-up, not by the moment: one whose delivery was not
        // recorded (a crash, a full disk) is the same message, not a second one.
        let at = match entry["monitor"]["batch"].as_str() {
            Some(batch) => batch.to_owned(),
            None => chrono_ms(entry["dueAt"].as_str().unwrap_or("")).to_string(),
        };
        let built = codevalanche_agent_runtime::peers::turn::payload(&template, &format!("{}_{at}", entry["id"].as_str().unwrap_or("")), conversation, &tools::queue_body(text), &ctx.now);
        let Some((payload, false)) = codevalanche_agent_runtime::peers::turn::accepted(built) else { return Outcome::Retry };
        let key = format!("wake:{}", payload["id"].as_str().unwrap_or(""));
        match codevalanche_agent_runtime::peers::turn::enqueue(&ctx, &manifest, conversation, &payload, &key, codevalanche_agent_runtime::peers::turn::WAKE_ACTOR, owner) {
            Ok(codevalanche_agent_runtime::peers::turn::Enqueued::Queued { .. }) => Outcome::Delivered,
            Ok(codevalanche_agent_runtime::peers::turn::Enqueued::Refused(reason)) if reason == "conversation_deleted" => Outcome::Gone,
            _ => Outcome::Retry,
        }
    }
    /// `readCodevalancheWakeConversationLiveness`.
    fn is_live(&self, entry: &Value) -> Live {
        let Some(context) = self.contexts.get(entry["ownerKey"].as_str().unwrap_or("")) else { return Live::Unknown };
        let ctx = at_now(context);
        let store = codevalanche_conversations::Context::new(ctx);
        match codevalanche_conversations::conversations::get(&store, entry["workspaceId"].as_str().unwrap_or(""), entry["conversationId"].as_str().unwrap_or("")) {
            Ok(None) => Live::Gone,
            Ok(Some(row)) if row["archived"] == true || !row["deletedAt"].is_null() => Live::Gone,
            Ok(Some(_)) => Live::Live,
            Err(error) if error.status == 404 || manifest_missing(&error.code, &error.message) => Live::Gone,
            Err(_) => Live::Unknown,
        }
    }
    fn stat_size(&self, path: &str) -> Option<u64> {
        std::fs::metadata(path).ok().filter(|m| m.is_file()).map(|m| m.len())
    }
    fn read_range(&self, path: &str, start: u64, end: u64) -> Option<Vec<u8>> {
        let mut file = std::fs::File::open(path).ok()?;
        file.seek(SeekFrom::Start(start)).ok()?;
        let mut buffer = Vec::with_capacity(end.saturating_sub(start) as usize);
        file.take(end.saturating_sub(start)).read_to_end(&mut buffer).ok()?;
        Some(buffer)
    }
    /// `isCodevalancheProcessAlive`: a process that exists but cannot be
    /// queried counts as alive (Node's EPERM).
    fn process_alive(&self, pid: i64) -> bool {
        u32::try_from(pid).ok().is_some_and(|pid| codevalanche_projects::recovery::process_alive(pid).unwrap_or(true))
    }
    fn resolve_path(&self, workspace_root: &str, file: &str) -> Option<String> {
        resolve_inside(workspace_root, file)
    }
    fn features(&self) -> Features {
        features(self.user_data)
    }
    fn new_id(&self, prefix: &str) -> String {
        format!("{prefix}_{}", envelope_id())
    }
    fn match_lines(&self, source: &str, lines: &[String]) -> Matched {
        codevalanche_agent_runtime::wakes::regex::match_lines(source, lines)
    }
}
/// `isWorkspaceManifestNotFoundError`: `ENOENT`, or a message saying the
/// workspace or the file is not there.
fn manifest_missing(code: &str, message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    let workspace_not_found = lower.find("workspace ").is_some_and(|at| lower[at + 10..].contains("not found"));
    code == "ENOENT" || code == "workspace_not_found" || workspace_not_found || lower.contains("enoent") || lower.contains("no such file")
}
fn chrono_ms(iso: &str) -> i64 {
    codevalanche_agent_runtime::wakes::scheduler::parse_ms(&json!(iso))
}

/// The process's one service and the queue owner its deliveries use.
struct Cell {
    service: Mutex<Service>,
    owner: Arc<dyn QueueRunOwner>,
}
static CELL: OnceLock<Cell> = OnceLock::new();

/// The service, created with the composed runtime as its queue owner.
fn cell(user_data: Option<&Path>) -> Option<&'static Cell> {
    if let Some(cell) = CELL.get() {
        return Some(cell);
    }
    let owner: Arc<dyn QueueRunOwner> = super::agents::composed_runtime()?;
    let _ = CELL.set(Cell {
        service: Mutex::new(Service { scheduler: Scheduler::new(Limits::default()), contexts: HashMap::new(), user_data: user_data.map(Path::to_path_buf) }),
        owner,
    });
    start_ticker();
    CELL.get()
}

/// One scheduler call over the shell's ports.
fn run<R>(user_data: Option<&Path>, f: impl FnOnce(&mut Scheduler, &ShellWakePorts<'_>) -> R) -> Option<R> {
    let cell = cell(user_data)?;
    let mut guard = cell.service.lock().unwrap_or_else(|p| p.into_inner());
    let Service { scheduler, contexts, user_data } = &mut *guard;
    let ports = ShellWakePorts { contexts, user_data: user_data.as_deref(), owner: Some(cell.owner.as_ref()) };
    Some(f(scheduler, &ports))
}
fn remember(user_data: Option<&Path>, key: &str, ctx: &ProjectsContext) {
    if let Some(cell) = cell(user_data) {
        cell.service.lock().unwrap_or_else(|p| p.into_inner()).contexts.insert(key.into(), ctx.clone());
    }
}

/// The ticker: what is due runs about once a second.
fn start_ticker() {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    let _ = std::thread::Builder::new().name("fn3-wake-ticker".into()).spawn(|| loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let _ = run(None, |scheduler, ports| {
            if scheduler.next_due().is_some_and(|due| due <= ports.now()) {
                scheduler.tick(ports);
            }
        });
    });
}

/// `cancelCodevalancheWakesForConversation`: the conversation's pending
/// wake-ups and monitors go now, not at their next check; what an earlier
/// process saved is loaded first, so it goes too. Runs whatever the kill
/// switch says (it only removes) and never fails; without the composed
/// runtime this process holds no store, and nothing is touched.
pub fn cancel_conversation(user_data: Option<&Path>, workspace_id: &str, conversation_id: &str) -> usize {
    run(user_data, |scheduler, ports| cancel_in(scheduler, ports, workspace_id, conversation_id)).unwrap_or(0)
}
fn cancel_in(scheduler: &mut Scheduler, ports: &ShellWakePorts<'_>, workspace_id: &str, conversation_id: &str) -> usize {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| scheduler.cancel_conversation(ports, workspace_id, conversation_id))).unwrap_or(0)
}

/// `attachCodevalancheWakeBeatSession`: the beat's owner may deliver, and
/// what an earlier process saved is re-armed. Never fails the beat.
pub fn attach(user_data: Option<&Path>, base: &ProjectsContext) {
    if !features(user_data).wake_tool {
        return;
    }
    remember(user_data, &owner_key(&base.tenant_id, &base.owner_id), base);
    let _ = run(user_data, |scheduler, ports| scheduler.resume(ports));
}

/// The run's host (`createCodevalancheDesktopWakeHostResolver`): `None` when
/// the kill switch, the binding checks or a missing selection refuse.
pub struct WakeHost {
    pub monitors_offered: bool,
    binding: Binding,
    run_id: String,
    template: Value,
}
pub fn resolve(user_data: Option<&Path>, projects: &ProjectsContext, runs: &dyn RunStates, scope: &RunScope, run_id: &str) -> Option<WakeHost> {
    let features = features(user_data);
    // The caller is the run's own projects context (Node's run caller).
    if !features.wake_tool || scope.conversation_id.is_empty() || projects.owner_id.is_empty() {
        return None;
    }
    // 1.1.19 (Node `_runtimeWakeTools.ts`, LOT2 0004): the run's actor,
    // workspace, conversation and root are not re-derived; the binding is the
    // host's own and a missing selection is the only refusal left.
    let source = runs.state(run_id);
    let root = scope.workspace_root.to_string_lossy().into_owned();
    let template = wake_template(&source)?;
    let key = owner_key(&projects.tenant_id, &projects.owner_id);
    remember(user_data, &key, projects);
    Some(WakeHost {
        monitors_offered: features.process_monitor,
        binding: Binding { owner_key: key, workspace_id: scope.workspace_id.clone(), workspace_root: root, conversation_id: scope.conversation_id.clone() },
        run_id: run_id.into(),
        template,
    })
}

/// `executeCodevalancheWakeTool` then the host's request: Node's
/// `{ ok, result }` / `{ ok: false, error }`, or `Err` for what it throws.
pub fn execute(user_data: Option<&Path>, host: &WakeHost, call: &ToolCall) -> Result<Value, String> {
    let root = call.workspace_root.to_string_lossy().into_owned();
    tools::check(&call.tool, &call.arguments, host.monitors_offered, &call.run_id, &root, (call.cancelled)())?;
    if call.run_id != host.run_id || !codevalanche_agent_runtime::peers::service::same_root(&root, &host.binding.workspace_root) {
        return Ok(json!({"ok":false,"error":"wake_tool_binding_mismatch"}));
    }
    let answer = run(user_data, |scheduler, ports| match call.tool.as_str() {
        "wake_after" => scheduler.schedule_timer(ports, &host.binding, &host.template, &call.arguments),
        "monitor_start" => scheduler.start_monitor(ports, &host.binding, &host.template, &call.arguments),
        "wake_cancel" => scheduler.cancel(ports, &host.binding, call.arguments.get("id")),
        _ => scheduler.list(ports, &host.binding),
    });
    Ok(answer.unwrap_or_else(|| json!({"ok":false,"error":"wake_tool_unavailable"})))
}

#[cfg(test)]
#[path = "agents_tools_wake_tests.rs"]
mod tests;
