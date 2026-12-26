//! FN-3's `workspace.browser` owner: the embedded-browser broker the Studio
//! serves (`browser-agent`), ported from
//! `lib/desktop/codevalancheDesktopEmbeddedBrowserBroker.ts`.
//!
//! The Studio registers once per project on screen, holds one ask open while
//! a run of that project is live, claims one command at a time, and posts
//! `begin` and `complete` back. The run side ([`EmbeddedBrowserBroker::request`])
//! queues a command and waits for its answer under Node's bounds: 30 s for the
//! Studio to take it, then 30 s to answer it, 128 commands at most. One broker
//! per process ([`broker`]); the route owner and any run-side producer share it.
//!
//! The run-side host (`createCodevalancheEmbeddedBrowserHost`: per-site
//! consent and `expectedUrl` bookkeeping) is `agents_tools_browser`.
use codevalanche_agent_runtime::workspace::ports::BrowserOwner;
use codevalanche_projects::{ProjectsContext, ProjectsError, ProjectsResult};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Condvar, Mutex, MutexGuard, OnceLock,
    },
    time::{Duration, Instant},
};

/// `COMMAND_CLAIM_MS`: how long the Studio has to take a command.
pub const COMMAND_CLAIM: Duration = Duration::from_millis(30_000);
/// `COMMAND_ACTION_MS`: how long, once taken, it has to answer it.
pub const COMMAND_ACTION: Duration = Duration::from_millis(30_000);
/// `CODEVALANCHE_EMBEDDED_BROWSER_MAX_WAIT_MS`: the longest one ask is held.
pub const MAX_WAIT_MS: u64 = 25_000;
/// `broker.commands.size >= 128`: the queue's bound.
pub const MAX_COMMANDS: usize = 128;
/// `CODEVALANCHE_BROWSER_SCREENSHOT_MAX_BASE64_CHARS`.
pub const SCREENSHOT_MAX_BASE64: usize = 2_097_152;
/// How often a held wait looks at its request's cancellation flag.
const POLL: Duration = Duration::from_millis(25);
/// `studio.browserAgent.agentGivenBack`: what an action asked for while the
/// person held its tab gets instead of running on the page they left.
pub const GIVEN_BACK: &str = "The person gave the tab back. The page may have changed; take a fresh look before acting.";

struct Client {
    id: String,
    last_asked_at: Option<Instant>,
    screenshot_supported: bool,
}
struct Command {
    id: String,
    workspace_id: String,
    run_id: String,
    request: Value,
    client_id: String,
    created_at: Instant,
    claimed_at: Option<Instant>,
    started: bool,
    /// Asked for while the person held its tab; not offered to the Studio.
    waiting_for_tab: bool,
}
impl Command {
    /// Only looks at the page: still worth its answer after a give-back.
    fn only_reads(&self) -> bool {
        matches!(self.request["action"].as_str(), Some("snapshot" | "screenshot"))
    }
}
struct Waiter {
    client_id: String,
    ticket: u64,
    woken: bool,
}
#[derive(Default)]
struct State {
    clients: BTreeMap<String, Client>,
    /// Insertion order, as Node's `Map`.
    commands: Vec<Command>,
    /// Answers of settled commands, collected by their waiting requester.
    settled: BTreeMap<String, Value>,
    waiters: BTreeMap<String, Waiter>,
    /// The tabs the person took over, per project ("Take over").
    held: BTreeMap<String, BTreeSet<String>>,
    next: u64,
}
impl State {
    fn is_held(&self, workspace_id: &str, request: &Value) -> bool {
        request["tabId"].as_str().is_some_and(|tab| self.held.get(workspace_id).is_some_and(|tabs| tabs.contains(tab)))
    }
}

/// The Studio-facing broker and its run-side queue.
pub struct EmbeddedBrowserBroker {
    state: Mutex<State>,
    changed: Condvar,
    queued: OnceLock<Box<dyn Fn() + Send + Sync>>,
    claim: Duration,
    action: Duration,
}
impl Default for EmbeddedBrowserBroker {
    fn default() -> Self {
        Self::with_bounds(COMMAND_CLAIM, COMMAND_ACTION)
    }
}

fn failure(error: &str) -> Value {
    json!({ "ok": false, "error": error })
}

impl EmbeddedBrowserBroker {
    /// A broker with other claim and action bounds (tests).
    pub fn with_bounds(claim: Duration, action: Duration) -> Self {
        Self { state: Mutex::default(), changed: Condvar::new(), queued: OnceLock::new(), claim, action }
    }
    /// Told each time a command is queued for a Studio, under the queue's lock: it must not call
    /// back into the broker. The first listener stays.
    pub fn on_queued(&self, listener: impl Fn() + Send + Sync + 'static) {
        let _ = self.queued.set(Box::new(listener));
    }
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// `registerCodevalancheEmbeddedBrowser`: a new client replaces the old one.
    pub fn register(&self, workspace_id: &str, client_id: &str, screenshot_supported: bool) {
        let mut state = self.lock();
        let previous = state.clients.get(workspace_id).map(|c| c.id.clone());
        if let Some(previous) = previous.filter(|p| p != client_id) {
            Self::unregister_locked(&mut state, workspace_id, &previous);
        }
        // The Studio says again which tabs are held right after it registers.
        state.held.remove(workspace_id);
        state.clients.insert(
            workspace_id.into(),
            Client { id: client_id.into(), last_asked_at: None, screenshot_supported },
        );
        drop(state);
        self.changed.notify_all();
    }

    /// `unregisterCodevalancheEmbeddedBrowser`: only the current client; its
    /// commands answer `embedded_browser_disconnected` and its held ask ends.
    pub fn unregister(&self, workspace_id: &str, client_id: &str) {
        Self::unregister_locked(&mut self.lock(), workspace_id, client_id);
        self.changed.notify_all();
    }
    fn unregister_locked(state: &mut State, workspace_id: &str, client_id: &str) {
        if state.clients.get(workspace_id).map(|c| c.id.as_str()) != Some(client_id) {
            return;
        }
        state.clients.remove(workspace_id);
        state.held.remove(workspace_id);
        let gone: Vec<String> = state
            .commands
            .iter()
            .filter(|c| c.workspace_id == workspace_id && c.client_id == client_id)
            .map(|c| c.id.clone())
            .collect();
        for id in gone {
            Self::settle(state, &id, failure("embedded_browser_disconnected"));
        }
        Self::wake_waiter(state, workspace_id, client_id);
    }

    /// `takeCodevalancheEmbeddedBrowserCommands`: `None` for a client that is
    /// not this project's; otherwise at most the next command, now claimed.
    fn take(state: &mut State, workspace_id: &str, client_id: &str, cancelled: &AtomicBool) -> Option<Vec<Value>> {
        let client = state.clients.get_mut(workspace_id).filter(|c| c.id == client_id)?;
        if cancelled.load(Ordering::Acquire) {
            return Some(Vec::new());
        }
        let now = Instant::now();
        client.last_asked_at = Some(now);
        let next = state
            .commands
            .iter_mut()
            .find(|c| c.workspace_id == workspace_id && c.client_id == client_id && c.claimed_at.is_none() && !c.waiting_for_tab);
        Some(
            next.map(|command| {
                command.claimed_at = Some(now);
                vec![json!({
                    "id": command.id,
                    "workspaceId": workspace_id,
                    "runId": command.run_id,
                    "request": command.request,
                })]
            })
            .unwrap_or_default(),
        )
    }

    /// "Take over" and "Give back": while the person holds a tab, the commands
    /// on it wait. False for a client that is not this project's.
    pub fn hold(&self, workspace_id: &str, client_id: &str, tab_id: &str, held: bool) -> bool {
        let mut state = self.lock();
        if state.clients.get(workspace_id).map(|c| c.id.as_str()) != Some(client_id) {
            return false;
        }
        let tabs = state.held.entry(workspace_id.into()).or_default();
        if held {
            tabs.insert(tab_id.into());
            for command in state.commands.iter_mut() {
                if command.workspace_id == workspace_id && command.claimed_at.is_none() && command.request["tabId"] == tab_id {
                    command.waiting_for_tab = true;
                }
            }
        } else {
            tabs.remove(tab_id);
        }
        drop(state);
        self.changed.notify_all();
        true
    }

    fn wake_waiter(state: &mut State, workspace_id: &str, client_id: &str) {
        if let Some(waiter) = state.waiters.get_mut(workspace_id).filter(|w| w.client_id == client_id) {
            waiter.woken = true;
        }
    }

    /// `waitForCodevalancheEmbeddedBrowserCommands`: answers at once when a
    /// command is waiting; otherwise holds until one is queued for this
    /// client, the client goes (`None`), `wait_ms` passes, the request is
    /// cancelled or a newer ask for the project takes over (both empty).
    pub fn wait(
        &self,
        workspace_id: &str,
        client_id: &str,
        wait_ms: u64,
        cancelled: &AtomicBool,
    ) -> Option<Vec<Value>> {
        let mut state = self.lock();
        let ready = Self::take(&mut state, workspace_id, client_id, cancelled);
        if !matches!(&ready, Some(commands) if commands.is_empty())
            || wait_ms == 0
            || cancelled.load(Ordering::Acquire)
        {
            return ready;
        }
        state.next += 1;
        let ticket = state.next;
        // A newer ask takes over from an older one, which answers empty.
        state.waiters.insert(workspace_id.into(), Waiter { client_id: client_id.into(), ticket, woken: false });
        self.changed.notify_all();
        let deadline = Instant::now() + Duration::from_millis(wait_ms.min(MAX_WAIT_MS));
        loop {
            let mine = state.waiters.get(workspace_id).is_some_and(|w| w.ticket == ticket);
            if !mine {
                return Some(Vec::new());
            }
            if cancelled.load(Ordering::Acquire) {
                state.waiters.remove(workspace_id);
                return Some(Vec::new());
            }
            let now = Instant::now();
            if now >= deadline {
                state.waiters.remove(workspace_id);
                return Self::take(&mut state, workspace_id, client_id, cancelled);
            }
            if state.waiters.get(workspace_id).is_some_and(|w| w.woken) {
                let taken = Self::take(&mut state, workspace_id, client_id, cancelled);
                // A command queued and cancelled before this ran leaves nothing: keep holding.
                if !matches!(&taken, Some(commands) if commands.is_empty()) {
                    state.waiters.remove(workspace_id);
                    return taken;
                }
                if let Some(waiter) = state.waiters.get_mut(workspace_id) {
                    waiter.woken = false;
                }
            }
            let slice = POLL.min(deadline - now);
            state = self.changed.wait_timeout(state, slice).unwrap_or_else(|p| p.into_inner()).0;
        }
    }

    /// `beginCodevalancheEmbeddedBrowserCommand`: the claimed client starts
    /// a command once, while it is still this project's client.
    pub fn begin(&self, workspace_id: &str, client_id: &str, command_id: &str) -> bool {
        let mut state = self.lock();
        let current = state.clients.get(workspace_id).is_some_and(|c| c.id == client_id);
        let Some(command) = state.commands.iter_mut().find(|c| c.id == command_id) else {
            return false;
        };
        if command.claimed_at.is_none()
            || command.started
            || command.workspace_id != workspace_id
            || command.client_id != client_id
            || !current
        {
            return false;
        }
        command.started = true;
        true
    }

    /// `completeCodevalancheEmbeddedBrowserCommand`.
    pub fn complete(&self, workspace_id: &str, client_id: &str, command_id: &str, response: &Value) -> bool {
        let mut state = self.lock();
        let current = state.clients.get(workspace_id).is_some_and(|c| c.id == client_id);
        let Some(command) = state.commands.iter().find(|c| c.id == command_id) else {
            return false;
        };
        if command.claimed_at.is_none() || command.workspace_id != workspace_id || command.client_id != client_id || !current {
            return false;
        }
        let answer = read_answer(&command.request, response);
        Self::settle(&mut state, command_id, answer);
        drop(state);
        self.changed.notify_all();
        true
    }

    /// `settle`: a command answers once; later answers are ignored.
    fn settle(state: &mut State, id: &str, answer: Value) -> bool {
        let Some(index) = state.commands.iter().position(|c| c.id == id) else {
            return false;
        };
        state.commands.remove(index);
        state.settled.insert(id.into(), answer);
        true
    }

    /// Whether the project's Studio serves the browser, and with pictures:
    /// the run side's `createCodevalancheEmbeddedBrowserHost` precondition.
    pub fn client(&self, workspace_id: &str) -> Option<(String, bool)> {
        self.lock().clients.get(workspace_id).map(|c| (c.id.clone(), c.screenshot_supported))
    }

    /// The run side: queue `request` for the project's current client and
    /// wait for its answer. `cancelled` is the run's Stop: it retires a
    /// command not yet begun; a begun one owns the action until its answer
    /// or the action timeout.
    pub fn request(&self, workspace_id: &str, run_id: &str, request: Value, cancelled: &AtomicBool) -> Value {
        self.request_with(workspace_id, run_id, request, &|| cancelled.load(Ordering::Acquire))
    }

    /// [`Self::request`] with the run's Stop as a predicate (a run's `ToolCall`).
    pub fn request_with(&self, workspace_id: &str, run_id: &str, request: Value, cancelled: &dyn Fn() -> bool) -> Value {
        let mut state = self.lock();
        let Some(client_id) = state.clients.get(workspace_id).map(|c| c.id.clone()) else {
            return failure("embedded_browser_unavailable");
        };
        if cancelled() {
            return failure("embedded_browser_run_cancelled");
        }
        if state.commands.len() >= MAX_COMMANDS {
            return failure("embedded_browser_busy");
        }
        let id = uuid::Uuid::new_v4().to_string();
        let mut created_at = Instant::now();
        let waiting_for_tab = state.is_held(workspace_id, &request);
        state.commands.push(Command {
            id: id.clone(),
            workspace_id: workspace_id.into(),
            run_id: run_id.into(),
            request,
            client_id: client_id.clone(),
            created_at,
            claimed_at: None,
            started: false,
            waiting_for_tab,
        });
        // The Studio's held ask, if it has one open, takes it now.
        Self::wake_waiter(&mut state, workspace_id, &client_id);
        self.changed.notify_all();
        if let Some(queued) = self.queued.get() {
            queued();
        }
        loop {
            if let Some(answer) = state.settled.remove(&id) {
                return answer;
            }
            let now = Instant::now();
            let Some(index) = state.commands.iter().position(|c| c.id == id) else {
                return failure("embedded_browser_unavailable");
            };
            // The person has the tab: wait for it, as for a site's question, without the Studio's bounds.
            if state.commands[index].waiting_for_tab {
                if cancelled() {
                    Self::settle(&mut state, &id, failure("embedded_browser_run_cancelled"));
                    continue;
                }
                if state.is_held(workspace_id, &state.commands[index].request) {
                    state = self.changed.wait_timeout(state, POLL).unwrap_or_else(|p| p.into_inner()).0;
                    continue;
                }
                if !state.commands[index].only_reads() {
                    Self::settle(&mut state, &id, failure(GIVEN_BACK));
                    continue;
                }
                created_at = now;
                state.commands[index].created_at = now;
                state.commands[index].waiting_for_tab = false;
                Self::wake_waiter(&mut state, workspace_id, &client_id);
                self.changed.notify_all();
                if let Some(queued) = self.queued.get() {
                    queued();
                }
            }
            let command = &state.commands[index];
            let expired = match command.claimed_at {
                // Never taken: the Studio is not serving this project now,
                // or it asked meanwhile and was busy with an earlier command.
                None if now.duration_since(command.created_at) >= self.claim => {
                    let asked = state.clients.get(workspace_id).filter(|c| c.id == client_id).and_then(|c| c.last_asked_at);
                    Some(if asked.is_some_and(|at| at >= created_at) { "embedded_browser_busy" } else { "embedded_browser_unavailable" })
                }
                Some(claimed) if now.duration_since(claimed) >= self.action => Some("embedded_browser_action_timeout"),
                _ if cancelled() && !command.started => Some("embedded_browser_run_cancelled"),
                _ => None,
            };
            if let Some(error) = expired {
                Self::settle(&mut state, &id, failure(error));
                continue;
            }
            state = self.changed.wait_timeout(state, POLL).unwrap_or_else(|p| p.into_inner()).0;
        }
    }

    #[cfg(test)]
    pub(crate) fn wait_for_waiter_for_testing(&self, workspace_id: &str, client_id: &str, limit: Duration) -> bool {
        let registered = |state: &State| {
            state.waiters.get(workspace_id).is_some_and(|waiter| waiter.client_id == client_id)
        };
        let (state, _) = self.changed
            .wait_timeout_while(self.lock(), limit, |state| !registered(state))
            .unwrap_or_else(|p| p.into_inner());
        registered(&state)
    }

    #[cfg(test)]
    pub(crate) fn waiters_for_testing(&self) -> Vec<String> {
        self.lock().waiters.iter().map(|(w, waiter)| format!("{w}:{}", waiter.client_id)).collect()
    }
}

/// `isCodevalancheBrowserScreenshotPayload`.
pub fn is_screenshot_payload(value: &Value) -> bool {
    let Some(record) = value.as_object() else { return false };
    if record.len() != 2 || record.get("mimeType") != Some(&json!("image/png")) {
        return false;
    }
    let Some(data) = record.get("dataBase64").and_then(Value::as_str) else { return false };
    let body = data.trim_end_matches('=');
    !data.is_empty()
        && data.encode_utf16().count() <= SCREENSHOT_MAX_BASE64
        && data.len() % 4 == 0
        && data.starts_with("iVBORw0KGgo")
        && data.len() - body.len() <= 2
        && !body.is_empty()
        && body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

/// `readCodevalancheEmbeddedBrowserAnswer`: a picture is kept only on the
/// answer to a `screenshot` command, and only as a bounded PNG.
pub fn read_answer(request: &Value, response: &Value) -> Value {
    let mut rest: Map<String, Value> = response.as_object().cloned().unwrap_or_default();
    let screenshot = rest.remove("screenshot");
    if request["action"] != "screenshot" || response["ok"] != true {
        return if screenshot.is_none() { response.clone() } else { Value::Object(rest) };
    }
    match screenshot.filter(is_screenshot_payload) {
        Some(picture) => {
            rest.insert("screenshot".into(), json!({ "mimeType": "image/png", "dataBase64": picture["dataBase64"] }));
            Value::Object(rest)
        }
        None => failure("embedded_browser_screenshot_invalid"),
    }
}

/// The process's one broker.
pub fn broker() -> Arc<EmbeddedBrowserBroker> {
    static BROKER: OnceLock<Arc<EmbeddedBrowserBroker>> = OnceLock::new();
    BROKER.get_or_init(Arc::default).clone()
}

/// The route owner: the workspace is the manifest's own id, as Node keys the
/// broker by the route's (resolved) workspace id.
pub struct BrokerBrowserOwner {
    pub broker: Arc<EmbeddedBrowserBroker>,
}
fn workspace_id(manifest: &Value) -> ProjectsResult<&str> {
    manifest["id"]
        .as_str()
        .filter(|id| !id.is_empty())
        .ok_or_else(|| ProjectsError::new(500, "browser_workspace_unavailable", "Workspace is unavailable."))
}
impl BrowserOwner for BrokerBrowserOwner {
    fn wait_commands(
        &self,
        _: &ProjectsContext,
        manifest: &Value,
        client: &str,
        wait_ms: u64,
        cancelled: &AtomicBool,
    ) -> ProjectsResult<Option<Vec<Value>>> {
        Ok(self.broker.wait(workspace_id(manifest)?, client, wait_ms, cancelled))
    }
    fn register(&self, _: &ProjectsContext, manifest: &Value, client: &str, screenshots: bool) -> ProjectsResult<()> {
        self.broker.register(workspace_id(manifest)?, client, screenshots);
        Ok(())
    }
    fn unregister(&self, _: &ProjectsContext, manifest: &Value, client: &str) -> ProjectsResult<()> {
        self.broker.unregister(workspace_id(manifest)?, client);
        Ok(())
    }
    fn hold(&self, _: &ProjectsContext, manifest: &Value, client: &str, tab: &str, held: bool) -> ProjectsResult<bool> {
        Ok(self.broker.hold(workspace_id(manifest)?, client, tab, held))
    }
    fn begin(&self, _: &ProjectsContext, manifest: &Value, client: &str, command: &str) -> ProjectsResult<bool> {
        Ok(self.broker.begin(workspace_id(manifest)?, client, command))
    }
    fn complete(&self, _: &ProjectsContext, manifest: &Value, client: &str, command: &str, result: &Value) -> ProjectsResult<bool> {
        Ok(self.broker.complete(workspace_id(manifest)?, client, command, result))
    }
}

/// The `workspace.browser` slot.
pub fn browser_owner() -> Arc<dyn BrowserOwner> {
    Arc::new(BrokerBrowserOwner { broker: broker() })
}

#[cfg(test)]
#[path = "agents_owners_browser_tests.rs"]
mod tests;
