use super::*;
mod proposal;
use chrono::{DateTime, Utc};
use codevalanche_github::watch::{
    self, TickToken, WatchClock, WatchError, WatchRegistry, WatchSaveOutcome, WatchStore,
};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, Sender},
        Arc,
    },
    thread,
    time::Duration,
};
struct Clock(Arc<dyn codevalanche_workspace_web_core::Clock>);
impl WatchClock for Clock {
    fn now(&self) -> DateTime<Utc> {
        DateTime::parse_from_rfc3339(&self.0.now())
            .expect("native host clock is RFC3339")
            .with_timezone(&Utc)
    }
}
struct Store {
    path: PathBuf,
    clock: Arc<dyn codevalanche_workspace_web_core::Clock>,
    /// The file was not read whole: kept aside once before the first save (FINAL-8b).
    aside_pending: bool,
}
impl WatchStore for Store {
    fn save(&mut self, entries: &[Value]) -> WatchSaveOutcome {
        let (path, clock) = (self.path.clone(), self.clock.clone());
        let saved = watch::save_kept(&path, &mut self.aside_pending, || (|| {
            let parent = path.parent().unwrap();
            codevalanche_projects::fs::assert_physical_directory(parent)?;
            let file =
                codevalanche_projects::fs::checked_path(parent, "pull-request-watches.json", true)?;
            codevalanche_projects::fs::write_atomic(
                &file,
                watch::serialize(entries, &clock.now()).as_bytes(),
            )
        })()
        .is_ok());
        WatchSaveOutcome::Complete(saved)
    }
}
enum Message {
    Refresh(Context),
    Request {
        ctx: Context,
        target: Value,
        action: String,
        body: Value,
        reply: Sender<(Value, bool)>,
    },
    Complete {
        epoch: u64,
        token: TickToken,
        read: Result<(Value, Value), WatchError>,
        reply: Option<Sender<(Value, bool)>>,
    },
    Merge {
        token: TickToken,
        result: Result<(), WatchError>,
        reply: Option<Sender<(Value, bool)>>,
    },
    Shutdown,
}
pub(crate) struct WatchOwner {
    profile_scope: String,
    sender: Sender<Message>,
    cancel: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
}
impl Drop for WatchOwner {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::SeqCst);
        let _ = self.sender.send(Message::Shutdown);
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}
impl WatchOwner {
    fn new(ctx: &Context) -> Result<Self, GithubError> {
        let profile_scope = profile_scope(&ctx.projects.profile_dir)?;
        let (sender, receiver) = mpsc::channel();
        let tx = sender.clone();
        let ctx = ctx.clone();
        let cancel = Arc::new(AtomicBool::new(false));
        let token = cancel.clone();
        let join = thread::Builder::new()
            .name("github-pr-watches".into())
            .spawn(move || owner(ctx, receiver, tx, token))
            .map_err(|_| {
                GithubError::new(
                    "provider_unavailable",
                    "Pull request watch owner could not be started.",
                )
            })?;
        Ok(Self {
            profile_scope,
            sender,
            cancel,
            join: Some(join),
        })
    }
}
/// Lexical identity is retained alongside the canonical map key so teardown
/// does not need filesystem access after the host revokes/removes a profile.
fn profile_scope(path: &std::path::Path) -> Result<String, GithubError> {
    use std::path::Component;
    if !path.is_absolute() {
        return Err(GithubError::new(
            "provider_unavailable",
            "The watch profile scope must be absolute.",
        ));
    }
    let mut normalized = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => (),
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(GithubError::new(
                        "provider_unavailable",
                        "The watch profile scope is invalid.",
                    ));
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    let text = normalized.to_string_lossy().replace('\\', "/");
    let text = if let Some(rest) = text.strip_prefix("//?/UNC/") {
        format!("//{rest}")
    } else {
        text.strip_prefix("//?/").unwrap_or(&text).to_owned()
    };
    let text = text.trim_end_matches('/').to_owned();
    Ok(if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    })
}
fn profile_key(ctx: &Context) -> Result<String, GithubError> {
    Ok(ctx
        .projects
        .profile_dir
        .canonicalize()
        .map_err(|e| GithubError::new("pull_request_unavailable", e.to_string()))?
        .to_string_lossy()
        .into_owned())
}
fn sender(
    service: &GithubService,
    ctx: &Context,
    resume: bool,
) -> Result<Sender<Message>, GithubError> {
    let scope = profile_scope(&ctx.projects.profile_dir)?;
    let key = profile_key(ctx)?;
    let lifecycle = service.mutation_lock(format!("watch-lifecycle:{scope}"))?;
    let _lifecycle = lifecycle.lock().map_err(|_| {
        GithubError::new(
            "provider_unavailable",
            "Pull request watch lifecycle is unavailable.",
        )
    })?;
    let mut owners = service.watches.lock().map_err(|_| {
        GithubError::new(
            "pull_request_unavailable",
            "Pull request watch owner is unavailable.",
        )
    })?;
    let mut suspended = service.watch_suspensions.lock().map_err(|_| {
        GithubError::new(
            "provider_unavailable",
            "Pull request watch lifecycle is unavailable.",
        )
    })?;
    if resume {
        suspended.remove(&key);
        suspended.remove(&format!("scope:{scope}"));
    } else if suspended.contains(&key) || suspended.contains(&format!("scope:{scope}")) {
        return Err(GithubError::new(
            "provider_unavailable",
            "Native pull request watches are suspended.",
        ));
    }
    if !owners.contains_key(&key) {
        owners.insert(key.clone(), WatchOwner::new(ctx)?);
    }
    Ok(owners[&key].sender.clone())
}
pub(crate) fn resume(service: &GithubService, ctx: &Context) -> Result<(), GithubError> {
    sender(service, ctx, true)?
        .send(Message::Refresh(ctx.clone()))
        .map_err(|_| {
            GithubError::new(
                "provider_unavailable",
                "Pull request watch owner is unavailable.",
            )
        })
}
pub(crate) fn suspend(service: &GithubService, ctx: &Context) -> Result<(), GithubError> {
    let scope = profile_scope(&ctx.projects.profile_dir)?;
    let lifecycle = service.mutation_lock(format!("watch-lifecycle:{scope}"))?;
    let _lifecycle = lifecycle.lock().map_err(|_| {
        GithubError::new(
            "provider_unavailable",
            "Pull request watch lifecycle is unavailable.",
        )
    })?;
    let owners = {
        let mut owners = service.watches.lock().map_err(|_| {
            GithubError::new(
                "provider_unavailable",
                "Pull request watch owner is unavailable.",
            )
        })?;
        let keys = owners
            .iter()
            .filter(|(key, owner)| {
                owner.profile_scope == scope
                    || profile_scope(std::path::Path::new(key)).is_ok_and(|key| key == scope)
            })
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        let mut suspended = service.watch_suspensions.lock().map_err(|_| {
            GithubError::new(
                "provider_unavailable",
                "Pull request watch lifecycle is unavailable.",
            )
        })?;
        suspended.insert(format!("scope:{scope}"));
        for key in &keys {
            suspended.insert(key.clone());
        }
        keys.into_iter()
            .filter_map(|key| owners.remove(&key))
            .collect::<Vec<_>>()
    };
    // Dropping joins the actor and its workers. Callbacks may acquire the map.
    drop(owners);
    Ok(())
}
struct WorkerTask {
    cancel: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<()>>,
}
#[derive(Default)]
struct WorkerTasks(Vec<WorkerTask>);
impl WorkerTasks {
    fn push(&mut self, cancel: &Arc<AtomicBool>, join: thread::JoinHandle<()>) {
        self.0.push(WorkerTask {
            cancel: cancel.clone(),
            join: Some(join),
        })
    }
    fn reap(&mut self) {
        for task in &mut self.0 {
            if task
                .join
                .as_ref()
                .is_some_and(thread::JoinHandle::is_finished)
            {
                let _ = task.join.take().unwrap().join();
            }
        }
        self.0.retain(|task| task.join.is_some());
    }
}
impl Drop for WorkerTasks {
    fn drop(&mut self) {
        for task in &self.0 {
            task.cancel.store(true, Ordering::SeqCst);
        }
        for task in &mut self.0 {
            if let Some(join) = task.join.take() {
                let _ = join.join();
            }
        }
    }
}
fn refresh(ctx: &mut Context, new_ctx: Context, epoch: &mut u64, workers: &mut Arc<AtomicBool>) {
    let changed = ctx.projects.tenant_id != new_ctx.projects.tenant_id
        || ctx.projects.owner_id != new_ctx.projects.owner_id
        || ctx.projects.storage_root != new_ctx.projects.storage_root
        || match (&ctx.github, &new_ctx.github) {
            (None, None) => false,
            (Some(a), Some(b)) => a.executable != b.executable || a.token != b.token,
            _ => true,
        };
    if changed {
        workers.store(true, Ordering::SeqCst);
        *workers = Arc::new(AtomicBool::new(false));
        *epoch += 1;
    }
    *ctx = new_ctx;
}
fn restore(registry: &mut WatchRegistry, ctx: &Context, entries: &[Value]) {
    let mut session = registry.begin_restore(entries);
    while let Some(token) = registry.next_restore(&mut session) {
        let e = &token.entry;
        let resolution = if e["tenantId"] != ctx.projects.tenant_id {
            json!({"kind":"unknown"})
        } else {
            match ctx.workspace(e["workspaceId"].as_str().unwrap_or(""), "workspace.read") {
                Ok(m) => json!({"kind":"found","repositoryPath":m["rootDir"]}),
                Err(e) if e.status == 404 => json!({"kind":"gone"}),
                Err(_) => json!({"kind":"unknown"}),
            }
        };
        registry.complete_restore(&mut session, token, resolution);
    }
    registry.finish_restore(session);
}
fn owner(mut ctx: Context, rx: Receiver<Message>, tx: Sender<Message>, cancel: Arc<AtomicBool>) {
    let path = ctx.projects.profile_dir.join("pull-request-watches.json");
    let (entries, aside_pending) = codevalanche_projects::fs::checked_path(
        &ctx.projects.profile_dir,
        "pull-request-watches.json",
        false,
    )
    .map(|p| watch::load_document(&p))
    .unwrap_or_default();
    let mut registry = WatchRegistry::new(
        Box::new(Clock(ctx.clock.clone())),
        Some(Box::new(Store {
            path,
            clock: ctx.clock.clone(),
            aside_pending,
        })),
        watch::WATCH_INTERVAL_MS,
        watch::RESTORE_STAGGER_MS,
    );
    restore(&mut registry, &ctx, &entries);
    let mut epoch = 0;
    let mut workers = Arc::new(AtomicBool::new(false));
    let mut tasks = WorkerTasks::default();
    loop {
        tasks.reap();
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        let message = rx.recv_timeout(Duration::from_millis(100));
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        match message {
            Ok(Message::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Ok(Message::Refresh(new_ctx)) => {
                refresh(&mut ctx, new_ctx, &mut epoch, &mut workers);
                let dormant = registry.dormant().as_array().cloned().unwrap_or_default();
                if !dormant.is_empty() {
                    restore(&mut registry, &ctx, &dormant)
                }
            }
            Ok(Message::Request {
                ctx: new_ctx,
                target,
                action,
                body,
                reply,
            }) => {
                refresh(&mut ctx, new_ctx, &mut epoch, &mut workers);
                let dormant = registry.dormant().as_array().cloned().unwrap_or_default();
                if !dormant.is_empty() {
                    restore(&mut registry, &ctx, &dormant)
                }
                let value = match action.as_str() {
                    "status" => registry.status(&target),
                    "start" => registry.start(&target),
                    "stop" => registry.stop(&target),
                    "review_fix" | "acknowledge_fix"
                        if !proposal::matches(&registry.status(&target), &target, &body) => json!(false),
                    "review_fix" => registry.bind_proposal(&target, &body["fresh"]),
                    "set_conversation" => {
                        registry.set_conversation(&target, body["conversationId"].as_str().unwrap())
                    }
                    "acknowledge_fix" => registry.acknowledge_fix(
                        &target,
                        body["fixKey"].as_str().unwrap(),
                        body["runId"].clone(),
                    ),
                    "tick" => {
                        if let Some(token) = registry.begin_tick(&target) {
                            tasks.push(
                                &workers,
                                spawn_read(&ctx, &tx, &workers, epoch, token, Some(reply)),
                            );
                            continue;
                        } else {
                            registry.status(&target)
                        }
                    }
                    _ => Value::Null,
                };
                let _ = reply.send((value, registry.when_persisted() == Some(true)));
            }
            Ok(Message::Complete {
                epoch: read_epoch,
                token,
                read,
                reply,
            }) => {
                let read = if read_epoch != epoch {
                    Err(WatchError::new(
                        "provider_unauthenticated",
                        "GitHub authority changed while the pull request was being read.",
                    ))
                } else {
                    read
                };
                let complete = registry.complete_read(&token, read);
                if let Some(request) = complete.merge_request {
                    tasks.push(
                        &workers,
                        spawn_merge(&ctx, &tx, &workers, token, request, reply),
                    )
                } else if let Some(reply) = reply {
                    let _ = reply.send((complete.status, registry.when_persisted() == Some(true)));
                }
            }
            Ok(Message::Merge {
                token,
                result,
                reply,
            }) => {
                let value = registry.complete_merge(&token, result);
                if let Some(reply) = reply {
                    let _ = reply.send((value, registry.when_persisted() == Some(true)));
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => (),
        }
        if cancel.load(Ordering::SeqCst) {
            break;
        }
        let now = ctx.now();
        let mut due = vec![];
        for e in registry.snapshot() {
            if e["tenantId"] != ctx.projects.tenant_id {
                continue;
            }
            let status = registry.status(&e);
            if status["active"] == true
                && status["nextTickAt"]
                    .as_str()
                    .is_some_and(|t| t <= now.as_str())
            {
                due.push(e)
            }
        }
        for target in due {
            if let Some(token) = registry.begin_tick(&target) {
                tasks.push(
                    &workers,
                    spawn_read(&ctx, &tx, &workers, epoch, token, None),
                )
            }
        }
    }
    workers.store(true, Ordering::SeqCst);
    registry.dispose();
    drop(rx);
    drop(tasks);
}
fn watch_error(e: GithubError) -> WatchError {
    WatchError::new(e.code.clone(), e.to_string())
}
fn target_workspace(ctx: &Context, target: &Value) -> Result<Value, WatchError> {
    if target["tenantId"] != ctx.projects.tenant_id {
        return Err(WatchError::new(
            "workspace_unavailable",
            "The watch belongs to another profile.",
        ));
    }
    let m = ctx.workspace(
        target["workspaceId"].as_str().unwrap_or(""),
        "workspace.edit",
    )
    .map_err(|e| WatchError::new(e.code, e.message))?;
    let Some(id) = target["conversationId"].as_str() else { return Ok(m) };
    let m = codevalanche_projects::git::scope_to_agent_copy(&ctx.projects, m, Some(id));
    if target["scopeHash"] != proposal::scope(&m, id) {
        return Err(WatchError::new("workspace_unavailable", "watch_checkout_changed"));
    }
    Ok(m)
}
fn spawn_read(
    ctx: &Context,
    tx: &Sender<Message>,
    cancel: &Arc<AtomicBool>,
    epoch: u64,
    token: TickToken,
    reply: Option<Sender<(Value, bool)>>,
) -> thread::JoinHandle<()> {
    let ctx = ctx.clone();
    let tx = tx.clone();
    let cancel = cancel.clone();
    thread::spawn(move || {
        let result = (|| {
            let m = target_workspace(&ctx, &token.target)?;
            let root = workspace_root(&m).map_err(|e| WatchError::new(e.code, e.message))?;
            let mut req = Request::json_request("GET", "/native-pr-watch", &Value::Null)
                .map_err(|e| WatchError::new(e.code, e.message))?;
            req.cancelled = cancel;
            let detail = transport::get(
                &ctx,
                &req,
                &root,
                token.target["number"].as_f64().unwrap() as u64,
            )
            .map_err(watch_error)?;
            let settings = git_settings(&ctx, &m).map_err(|e| WatchError::new(e.code, e.message))?;
            Ok((detail, settings["effective"].clone()))
        })();
        let _ = tx.send(Message::Complete {
            epoch,
            token,
            read: result,
            reply,
        });
    })
}
fn spawn_merge(
    ctx: &Context,
    tx: &Sender<Message>,
    cancel: &Arc<AtomicBool>,
    token: TickToken,
    input: Value,
    reply: Option<Sender<(Value, bool)>>,
) -> thread::JoinHandle<()> {
    let ctx = ctx.clone();
    let tx = tx.clone();
    let cancel = cancel.clone();
    thread::spawn(move || {
        let result = (|| {
            let m = target_workspace(&ctx, &input)?;
            let root = workspace_root(&m).map_err(|e| WatchError::new(e.code, e.message))?;
            let mut req = Request::json_request("POST", "/native-pr-watch", &Value::Null)
                .map_err(|e| WatchError::new(e.code, e.message))?;
            req.cancelled = cancel;
            transport::merge(
                &ctx,
                &req,
                &root,
                input["number"].as_f64().unwrap() as u64,
                (input["method"].as_str().unwrap(), input["headSha"].as_str().unwrap_or("")),
            )
            .map_err(watch_error)
        })();
        let _ = tx.send(Message::Merge {
            token,
            result,
            reply,
        });
    })
}
pub(crate) fn handle(
    service: &GithubService,
    ctx: &Context,
    req: &Request,
    m: &Value,
    number: u64,
    body: &Value,
) -> Result<Response, GithubError> {
    let sender = sender(service, ctx, false)?;
    sender.send(Message::Refresh(ctx.clone())).map_err(|_| {
        GithubError::new(
            "provider_unavailable",
            "Pull request watch owner is unavailable.",
        )
    })?;
    let settings = if req.method == "GET" || req.method == "HEAD" || body["action"] == "start" {
        git_settings(ctx, m).map_err(boundary::unknown)?
    } else {
        Value::Null
    };
    if req.method == "POST"
        && body["action"] == "start"
        && settings["effective"]["watchAndFixPullRequests"] != true
    {
        return Ok(Response::json(
            409,
            json!({"ok":false,"code":"watch_disabled","error":"Turn on \"Watch and fix pull requests\" in Settings (Source Control) before watching a pull request."}),
        ));
    }
    let mut target = json!({"workspaceId":m["id"],"repositoryPath":m["rootDir"],"number":number,"tenantId":m["tenantId"]});
    // The registry itself is created on its owner thread because FN6a deliberately
    // exposes non-Send synchronous clock/store ports. HTTP requests use channels.
    let action = if req.method == "GET" || req.method == "HEAD" {
        "status"
    } else {
        body["action"].as_str().unwrap()
    };
    if let Some(id) = req.query(codevalanche_projects::git::AGENT_COPY_QUERY) {
        if id.is_empty() || id.trim() != id || id.encode_utf16().count() > 96 || id.chars().any(char::is_control) {
            return Ok(proposal::stale());
        }
        target["conversationId"] = json!(id);
        target["scopeHash"] = json!(proposal::scope(m, id));
    }
    let request = |action: &str, body: Value| {
        let (tx, rx) = mpsc::channel();
        let unavailable = || GithubError::new("pull_request_unavailable", "Pull request watch owner is unavailable.");
        sender.send(Message::Request {
            ctx: ctx.clone(), target: target.clone(), action: action.into(), body, reply: tx,
        }).map_err(|_| unavailable())?;
        rx.recv().map_err(|_| unavailable())
    };
    let mut body = body.clone();
    if action == "review_fix" || (action == "acknowledge_fix" && target["scopeHash"].is_string()) {
        let (current, _) = request("status", Value::Null)?;
        if !proposal::pending(&current, &target, &body)
            || !proposal::validate(ctx, req, m, &target, &mut body)?
        {
            return Ok(proposal::stale());
        }
    }
    let (watch, persisted) = request(action, body)?;
    if watch == false {
        return Ok(proposal::stale());
    }
    if action == "acknowledge_fix" && !persisted {
        return Ok(Response::json(500, json!({"ok":false,"code":"watch_not_saved"})));
    }
    if action == "status" {
        return Ok(Response::json(
            200,
            json!({"ok":true,"watch":watch,"settings":{"watchAndFixPullRequests":settings["effective"]["watchAndFixPullRequests"],"autoMergeWhenReady":settings["effective"]["autoMergeWhenReady"],"pullRequestMergeMethod":settings["effective"]["pullRequestMergeMethod"]}}),
        ));
    }
    if action == "stop" && !persisted {
        return Ok(Response::json(
            500,
            json!({"ok":false,"code":"watch_stop_not_saved","error":"Watching stopped for now, but the stop could not be saved, so it may resume after a restart. Try Stop again.","watch":watch}),
        ));
    }
    if !["start", "stop"].contains(&action) && watch.is_null() {
        return Ok(Response::json(
            404,
            json!({"ok":false,"code":"watch_not_found","error":"Nothing is watching that pull request."}),
        ));
    }
    Ok(Response::json(200, json!({"ok":true,"watch":watch})))
}
