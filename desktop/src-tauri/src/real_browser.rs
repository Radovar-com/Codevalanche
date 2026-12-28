//! A Studio click authorizes exactly one conversation's next foreground run.
//! Only the native tool dispatcher can issue commands. No HTTP, project settings
//! or renderer method accepts an arbitrary action, process, path or token.
use crate::{commands::ShellState, host_bridge::authorize_studio_caller};
use codevalanche_agent_runtime::AgentContext;
use codevalanche_browser_bridge::{self as transport, ExtensionBroker};
use rand::{rngs::OsRng, Rng};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tauri::{Manager, State, WebviewWindow};

static BRIDGE: Mutex<Option<ExtensionBroker>> = Mutex::new(None);
static ACTIVE: LazyLock<Mutex<HashMap<Scope, Grant>>> = LazyLock::new(Mutex::default);
type Scope = (String, String);
const ARM_TIMEOUT: Duration = Duration::from_secs(300);
const CALL_TIMEOUT: Duration = Duration::from_secs(210);
mod assets;
use assets::EXTENSION;

fn nonce() -> String {
    format!("{:032x}{:032x}", OsRng.gen::<u128>(), OsRng.gen::<u128>())
}

#[derive(Clone)]
struct Target {
    profile: String,
    session: String,
    token: String,
    task: String,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Subject {
    tenant_id: String,
    user_id: String,
}

struct Grant {
    subject: Subject,
    target: Target,
    armed: Instant,
    ready: bool,
    run: Option<String>,
    owner: Option<AgentContext>,
    current: Option<String>,
    pending: bool,
    login: bool,
    steps: VecDeque<(String, &'static str)>,
    image: Option<(String, Arc<Value>)>,
}

impl Grant {
    fn new(subject: Subject, profile: String, task: String) -> Self {
        Self {
            subject,
            target: Target {
                profile,
                task,
                session: nonce(),
                token: nonce(),
            },
            armed: Instant::now(),
            ready: false,
            run: None,
            owner: None,
            current: None,
            pending: false,
            login: false,
            steps: VecDeque::new(),
            image: None,
        }
    }

    fn bind(&mut self, run: &str) -> bool {
        if !self.ready {
            return false;
        }
        if let Some(owner) = &self.run {
            return run.is_empty() || owner == run;
        }
        if self.armed.elapsed() >= ARM_TIMEOUT {
            return false;
        }
        if !run.is_empty() {
            self.run = Some(run.to_owned());
        }
        true
    }

    fn matches_event(&self, profile: &str, data: &Value) -> bool {
        self.target.profile == profile
            && data["session"] == self.target.session
            && data["token"] == self.target.token
    }

    fn status(&self, last_image: Option<&str>) -> Value {
        let image = self
            .image
            .as_ref()
            .and_then(|(id, data)| (Some(id.as_str()) != last_image).then_some(data.as_ref()));
        json!({"profile":self.target.profile,"session":self.target.session,"ready":self.ready,
            "running":self.run.is_some(),"pending":self.pending,"login":self.login,"steps":self.steps,
            "imageId":self.image.as_ref().map(|(id,_)|id),"image":image})
    }
}

fn sessions() -> std::sync::MutexGuard<'static, HashMap<Scope, Grant>> {
    ACTIVE.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn bind_owner(workspace: &str, conversation: &str, run: &str, ctx: &AgentContext) {
    if let Some(g) = sessions()
        .get_mut(&(workspace.into(), conversation.into()))
        .filter(|g| g.run.as_deref() == Some(run))
    {
        g.owner = Some(ctx.clone());
    }
}

// Cancellation may synchronously enter the run grant's Stop hook. Never do
// that on the pipe reader thread or while holding the browser session lock.
fn interrupt(run: Option<String>, owner: Option<AgentContext>) {
    let Some(run) = run else {
        return;
    };
    std::thread::spawn(move || {
        let Some(runtime) = crate::native_composition::agents_tools_approvals::runtime_for(&run)
        else {
            return;
        };
        if !runtime.run_executing(&run) {
            return;
        }
        if let Some(ctx) = owner {
            if runtime.cancel(&ctx, &run, "owner_stop").is_ok() {
                return;
            }
        }
        runtime.abort_active_run(&run);
    });
}

fn event(profile: &str, data: Value) {
    sessions().retain(|_, grant| {
        if data["type"] == "disconnect" && grant.target.profile == profile {
            interrupt(grant.run.take(), grant.owner.take());
            return false;
        }
        if !grant.matches_event(profile, &data) {
            return true;
        }
        if data["type"] == "stop" {
            interrupt(grant.run.take(), grant.owner.take());
            return false;
        }
        if data["type"] == "pending" && grant.current.as_deref().is_some_and(|id| data["id"] == id)
        {
            grant.pending = true;
            grant.login = data["reason"] == "login";
        }
        true
    });
}

fn connected_bridge() -> Option<ExtensionBroker> {
    BRIDGE.lock().ok()?.clone()
}

fn bridge() -> Result<ExtensionBroker, String> {
    let mut slot = BRIDGE.lock().map_err(|_| "broker_unavailable")?;
    if let Some(b) = slot.as_ref() {
        return Ok(b.clone());
    }
    let b = ExtensionBroker::start(event)?;
    *slot = Some(b.clone());
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_secs(5));
        revoke(|g| g.run.is_none() && g.armed.elapsed() >= ARM_TIMEOUT);
    });
    Ok(b)
}

fn revoke(matching: impl Fn(&Grant) -> bool) {
    release(matching, false);
}

fn release(matching: impl Fn(&Grant) -> bool, stop_run: bool) {
    // Drop authority under the lock before touching the pipe. A pending
    // confirmation, a caller queued behind it and a late reply all lose access.
    let mut targets = vec![];
    sessions().retain(|_, g| {
        if !matching(g) {
            return true;
        }
        if stop_run {
            interrupt(g.run.take(), g.owner.take());
        }
        targets.push(g.target.clone());
        false
    });
    if let Some(b) = connected_bridge() {
        for t in targets {
            let _ = b.send(
                &t.profile,
                json!({"v":1,"type":"stop","session":t.session,
                "token":t.token,"id":nonce()}),
            );
        }
    }
}

pub(crate) fn available(scope: &codevalanche_agent_runtime::runtime::RunScope, run: &str) -> bool {
    sessions()
        .get_mut(&(scope.workspace_id.clone(), scope.conversation_id.clone()))
        .is_some_and(|g| {
            g.subject.tenant_id == scope.tenant_id
                && g.subject.user_id == scope.actor_id
                && g.bind(run)
        })
}

pub(crate) fn owns(workspace: &str, conversation: &str, run: &str) -> bool {
    !run.is_empty()
        && sessions()
            .get(&(workspace.into(), conversation.into()))
            .is_some_and(|g| g.ready && g.run.as_deref() == Some(run))
}

pub(crate) fn finish(run: &str) {
    if !run.is_empty() {
        revoke(|g| g.run.as_deref() == Some(run));
    }
}

fn failed(code: &str) -> Value {
    json!({"ok":false,"error":code})
}

fn exchange(
    scope: &Scope,
    target: &Target,
    id: &str,
    action: &str,
    args: Value,
    cancelled: &dyn Fn() -> bool,
) -> Result<Value, String> {
    let stopped = || {
        cancelled()
            || !sessions()
                .get(scope)
                .is_some_and(|g| g.target.session == target.session)
    };
    if stopped() {
        return Err("stopped".into());
    }
    let envelope = json!({"v":1, "type":"command","id":id, "session":target.session,
        "token":target.token, "task":target.task, "action":action, "args":args});
    let timeout = if action == "start" {
        Duration::from_secs(8)
    } else {
        CALL_TIMEOUT
    };
    let reply = bridge()?.request(&target.profile, envelope, timeout, &stopped)?;
    if stopped() {
        return Err("stopped".into());
    }
    if reply["v"] != 1
        || reply["type"] != "result"
        || reply["id"] != id
        || reply["session"] != target.session
        || reply["token"] != target.token
    {
        return Err("protocol_mismatch".into());
    }
    // Never pass the transport envelope or its token on to an agent or the UI.
    if reply["ok"] == true {
        Ok(json!({"ok":true,"result":reply["result"]}))
    } else {
        Ok(failed(reply["error"].as_str().unwrap_or("browser_error")))
    }
}

pub(crate) fn request(
    workspace: &str,
    conversation: &str,
    run: &str,
    action: &str,
    args: Value,
    cancelled: &dyn Fn() -> bool,
) -> Value {
    if run.is_empty() || cancelled() {
        return failed("stopped");
    }
    let scope = (workspace.to_owned(), conversation.to_owned());
    let id = nonce();
    let target = {
        let mut active = sessions();
        let Some(g) = active
            .get_mut(&scope)
            .filter(|g| g.ready && g.run.as_deref() == Some(run))
        else {
            return failed("browser_not_authorized");
        };
        match action {
            "browser_status" => {
                return json!({"ok":true,"result":{"connected":true,"profile":g.target.profile}})
            }
            "browser_list" => {
                return json!({"ok":true,"result":{"profiles":connected_bridge().as_ref().map(ExtensionBroker::profiles)}})
            }
            "tabs_list" | "tab_open" | "tab_close" | "tab_select" | "navigate" | "back"
            | "forward" | "reload" | "read_page" | "get_text" | "find" | "screenshot" | "click"
            | "double_click" | "hover" | "type" | "press_key" | "scroll" | "drag"
            | "select_option" | "fill_form" | "wait_for" | "read_console" | "read_network"
            | "upload_file" | "handle_dialog" => (),
            _ => return failed("browser_unknown_action"),
        }
        if g.current.is_some() {
            return failed("browser_busy");
        }
        g.current = Some(id.clone());
        if g.steps.len() >= 24 {
            g.steps.pop_front();
        }
        g.steps.push_back((action.to_owned(), "working"));
        g.target.clone()
    };
    crate::logging::log(
        crate::logging::Level::Info,
        "browser.action",
        Some(json!({"action":action})),
    );
    let response = match exchange(&scope, &target, &id, action, args, cancelled) {
        Ok(value) => value,
        Err(error) => {
            // The pipe may notify the waiter just before it delivers the
            // external Stop callback. Both paths consume the same grant.
            release(|g| g.target.session == target.session, !cancelled());
            return failed(&error);
        }
    };
    let mut active = sessions();
    let Some(g) = active
        .get_mut(&scope)
        .filter(|g| g.current.as_ref() == Some(&id))
    else {
        return failed("stopped");
    };
    g.current = None;
    g.pending = false;
    g.login = false;
    if let Some(step) = g.steps.back_mut() {
        step.1 = if response["result"]["readAgain"] == true {
            "paused"
        } else if response["ok"] == true {
            "done"
        } else {
            "failed"
        };
    }
    if action == "screenshot" {
        let image = &response["result"]["screenshot"];
        g.image = crate::native_composition::agents_tools::real_browser::valid_image(image)
            .then(|| (id, Arc::new(image.clone())));
    }
    response
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Control {
    Inspect,
    Install {
        browser: String,
    },
    Uninstall {
        browser: String,
    },
    #[serde(rename_all = "camelCase")]
    Status {
        subject: Subject,
        workspace_id: String,
        conversation_id: String,
        image_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Start {
        subject: Subject,
        workspace_id: String,
        conversation_id: String,
        profile: String,
        task: String,
    },
    #[serde(rename_all = "camelCase")]
    Stop {
        subject: Subject,
        workspace_id: String,
        conversation_id: String,
        session: String,
    },
}

fn scope(workspace: String, conversation: String) -> Result<Scope, String> {
    for s in [&workspace, &conversation] {
        if s.trim().is_empty() || s.len() > 512 || s.chars().any(char::is_control) {
            return Err("invalid_scope".into());
        }
    }
    Ok((workspace, conversation))
}

fn unpack(parent: &Path) -> Result<std::path::PathBuf, String> {
    // Never update a live unpacked extension in place. A new build gets its
    // own immutable folder. Repeated setup reuses it only if the bytes match.
    use sha2::{Digest, Sha256};
    let mut files = EXTENSION.to_vec();
    files.sort_unstable_by_key(|(name, _)| *name);
    let mut hash = Sha256::new();
    for (name, data) in &files {
        hash.update(name.as_bytes());
        hash.update(Sha256::digest(data));
    }
    let id = format!("{:x}", hash.finalize());
    let folder = parent.join(format!("browser-extension-{}", &id[..16]));
    std::fs::create_dir_all(parent).map_err(|_| "extension_path")?;
    if folder.try_exists().map_err(|_| "extension_path")? {
        for (name, data) in &files {
            let path = folder.join(name);
            if !std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file())
                || std::fs::read(path).as_deref().ok() != Some(*data)
            {
                return Err("extension_conflict".into());
            }
        }
        return Ok(folder);
    }
    let stage = tempfile::tempdir_in(parent).map_err(|_| "extension_path")?;
    for (name, data) in files {
        let path = stage.path().join(name);
        std::fs::create_dir_all(path.parent().ok_or("extension_path")?)
            .map_err(|_| "extension_path")?;
        codevalanche_fs_journal::atomic::create_new_file(&path, data)
            .map_err(|_| "extension_write")?;
    }
    codevalanche_fs_journal::atomic::move_entry_no_replace(stage.path(), &folder)
        .map_err(|_| "extension_write")?;
    Ok(folder)
}

fn control(input: Control, base: &Path) -> Result<Value, String> {
    match input {
        Control::Status {
            subject,
            workspace_id,
            conversation_id,
            image_id,
        } => {
            let key = scope(workspace_id, conversation_id)?;
            let active = sessions();
            return Ok(
                json!({"ok":true,"active":active.get(&key).filter(|g| g.subject == subject).map(|g| g.status(image_id.as_deref()))}),
            );
        }
        Control::Stop {
            subject,
            workspace_id,
            conversation_id,
            session,
        } => {
            let key = scope(workspace_id, conversation_id)?;
            let owned = sessions()
                .get(&key)
                .is_some_and(|g| g.subject == subject && g.target.session == session);
            if owned {
                release(|g| g.target.session == session, true);
            }
        }
        Control::Inspect => {
            let b = bridge()?;
            return Ok(json!({"ok":true,"browsers":transport::detect(),"profiles":b.profiles()}));
        }
        Control::Install { browser } => {
            if !matches!(browser.as_str(), "chrome" | "brave" | "edge") {
                return Err("unsupported_browser".into());
            }
            bridge()?;
            let path = unpack(base)?;
            transport::install(&browser)?;
            let _ = codevalanche_platform::external::reveal_item(&path);
            transport::open_extensions(
                &browser,
                codevalanche_platform::external::open_browser_extensions,
            )?;
            return Ok(json!({"ok":true,"path":path}));
        }
        Control::Uninstall { browser } => {
            if let Some(b) = connected_bridge() {
                let profiles = b.profiles();
                revoke(|g| {
                    profiles
                        .iter()
                        .any(|p| p["browser"] == browser && p["profile"] == g.target.profile)
                });
            }
            transport::uninstall(&browser)?;
            if let Some(b) = connected_bridge() {
                b.disconnect_browser(&browser);
            }
        }
        Control::Start {
            subject,
            workspace_id,
            conversation_id,
            profile,
            task,
        } => {
            let key = scope(workspace_id, conversation_id)?;
            let b = bridge()?;
            if !b.profiles().iter().any(|p| p["profile"] == profile) {
                return Err("profile_disconnected".into());
            }
            if task.chars().count() > 40 || task.chars().any(char::is_control) {
                return Err("invalid_task".into());
            }
            if subject.user_id.trim().is_empty() || subject.tenant_id.trim().is_empty() {
                return Err("invalid_scope".into());
            }
            let grant = Grant::new(subject, profile, task);
            let target = grant.target.clone();
            {
                use std::collections::hash_map::Entry;
                match sessions().entry(key.clone()) {
                    Entry::Occupied(_) => return Err("already_active".into()),
                    Entry::Vacant(slot) => {
                        slot.insert(grant);
                    }
                }
            }
            match exchange(&key, &target, &nonce(), "start", json!({}), &|| false) {
                Ok(data) if data["result"]["started"] == true => {
                    let mut active = sessions();
                    let grant = active
                        .get_mut(&key)
                        .filter(|g| g.target.session == target.session)
                        .ok_or("stopped")?;
                    grant.ready = true;
                    return Ok(json!({"ok":true,"active":grant.status(None)}));
                }
                result => {
                    revoke(|g| g.target.session == target.session);
                    return Err(result.err().unwrap_or_else(|| "start_failed".into()));
                }
            }
        }
    }
    Ok(json!({"ok":true}))
}

#[tauri::command]
pub(crate) async fn real_browser_control(
    window: WebviewWindow,
    shell: State<'_, ShellState>,
    request: Control,
) -> Result<Value, ()> {
    if authorize_studio_caller(&window, &shell).is_err() {
        return Ok(failed("unauthorized_sender"));
    }
    let base = window.path().app_local_data_dir().map_err(|_| ())?;
    tauri::async_runtime::spawn_blocking(move || {
        control(request, &base).unwrap_or_else(|e| failed(&e))
    })
    .await
    .map_err(|_| ())
}

#[cfg(test)]
pub(crate) mod tests;
