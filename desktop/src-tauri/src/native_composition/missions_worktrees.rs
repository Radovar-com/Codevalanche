//! G3b: per-copy preparation on the native run worker, private environment,
//! and an explicit retained-copy inventory. No global admission limit.
use codevalanche_agent_runtime::{
    fn2_adapter::ProjectEnvironment, ports::AcquireModel, AgentContext, AgentError, AgentResult,
};
use codevalanche_fs_journal::atomic::{create_new_handle, move_entry, open_existing_for_write};
// The receipt tests open receipts directly to hold or corrupt them.
#[cfg(test)]
use std::fs::OpenOptions;
use codevalanche_missions::{Ports, Project};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::{atomic::AtomicBool, OnceLock},
    time::{Duration, Instant},
};

fn failure(code: &str, message: String) -> AgentError {
    AgentError::new(409, code, message)
}
fn message(environment: &BTreeMap<String, String>, index: usize) -> String {
    static M: OnceLock<Value> = OnceLock::new();
    let all = M.get_or_init(|| {
        serde_json::from_str(include_str!("missions_worktree_messages.json"))
            .expect("localized copy")
    });
    let locale = environment
        .get("CODEVALANCHE_DESKTOP_LOCALE")
        .map(String::as_str)
        .unwrap_or("en");
    all.get(locale)
        .or_else(|| all.get(locale.split('-').next().unwrap_or("en")))
        .unwrap_or(&all["en"])[index]
        .as_str()
        .unwrap_or("")
        .to_owned()
}
fn receipt_path(path: &Path) -> Option<PathBuf> {
    Some(
        path.parent()?
            .join(format!(".{}.json", path.file_name()?.to_str()?)),
    )
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    version: u8,
    path: PathBuf,
    repository: PathBuf,
    conversation: String,
    created_at_ms: i64,
    phase: String,
    setup_hash: String,
    notices: Vec<String>,
    /// Sol W14 C1: the branch the app saw checked out in the copy it had
    /// just created. Absent in older receipts and for a reused copy: then
    /// removing the copy leaves every branch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    branch: Option<String>,
}
/// A locked receipt. On Linux a program started meanwhile holds a copy of every
/// open file until its `exec`, so closing ours alone can leave the lock held.
struct Locked(File);
impl std::ops::Deref for Locked {
    type Target = File;
    fn deref(&self) -> &File { &self.0 }
}
impl std::ops::DerefMut for Locked {
    fn deref_mut(&mut self) -> &mut File { &mut self.0 }
}
impl Drop for Locked {
    fn drop(&mut self) { let _ = self.0.unlock(); }
}
fn save(file: &mut File, receipt: &Receipt) -> std::io::Result<()> {
    let bytes = serde_json::to_vec(receipt).map_err(std::io::Error::other)?;
    file.seek(SeekFrom::Start(0))?;
    file.write_all(&bytes)?;
    file.set_len(bytes.len() as u64)?;
    file.sync_all()
}
fn retire_receipt(location: &Path, file: &mut File, receipt: &mut Receipt) -> std::io::Result<()> {
    receipt.phase = "removed".into();
    save(file, receipt)?;
    static SERIAL: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let serial = SERIAL.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let name = format!(
        "{}.removed-{}-{}-{}",
        location.file_name().unwrap().to_string_lossy(),
        super::missions::now_ms(),
        std::process::id(),
        serial
    );
    move_entry(location, &location.with_file_name(name))
}
pub(super) fn created(
    path: &Path,
    repository: &Path,
    conversation: &str,
    branch: Option<String>,
) -> std::io::Result<()> {
    let receipt = Receipt {
        version: 1,
        path: path.into(),
        repository: repository.into(),
        conversation: conversation.into(),
        created_at_ms: super::missions::now_ms(),
        phase: "new".into(),
        setup_hash: String::new(),
        notices: vec![],
        branch,
    };
    let location = receipt_path(path).ok_or_else(|| std::io::Error::other("invalid copy path"))?;
    // Recover only the durable tombstone left after a successful Git removal.
    // A failed/active/unknown receipt is never overwritten.
    if location.exists() {
        let prior = open_existing_for_write(&location)?;
        prior.try_lock().map_err(std::io::Error::other)?;
        let mut prior = Locked(prior);
        let mut r: Receipt = serde_json::from_reader(&mut *prior).map_err(std::io::Error::other)?;
        if receipt.branch.is_none() && r.path == path && r.repository == repository
            && r.conversation == conversation && matches!(r.phase.as_str(), "new" | "started" | "awaiting_setup" | "ready" | "failed" | "setup_interrupted") {
            return Ok(());
        }
        if r.path != path || r.phase != "removed" {
            return Err(std::io::Error::other("copy receipt still active"));
        }
        retire_receipt(&location, &mut prior, &mut r)?;
    }
    let file = create_new_handle(&location)?;
    file.lock()?;
    let mut file = Locked(file);
    save(&mut file, &receipt)
}
struct RemovalReceipt {
    file: Locked,
    receipt: Receipt,
    location: PathBuf,
}
fn removal_receipt(path: &Path, only_new: bool) -> std::io::Result<Option<RemovalReceipt>> {
    let location = receipt_path(path).ok_or_else(|| std::io::Error::other("invalid copy path"))?;
    let file = match open_existing_for_write(&location) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound && !only_new => return Ok(None),
        Err(e) => return Err(e),
    };
    file.try_lock().map_err(std::io::Error::other)?;
    let mut file = Locked(file);
    let receipt: Receipt = serde_json::from_reader(&mut *file).map_err(std::io::Error::other)?;
    if receipt.path != path
        || !matches!(
            receipt.phase.as_str(),
            "new" | "ready" | "failed" | "awaiting_setup" | "setup_interrupted"
        )
        || (only_new && receipt.phase != "new")
    {
        return Err(std::io::Error::other(
            "copy preparation is active or uncertain",
        ));
    }
    Ok(Some(RemovalReceipt {
        file,
        receipt,
        location,
    }))
}
/// Inventory hint only; the mutation takes and keeps its own custody below.
pub(super) fn can_compensate_or_remove(path: &Path) -> bool {
    removal_receipt(path, false).is_ok()
}
/// `remove` gets the branch the receipt recorded at creation (C1).
fn remove_copy(path: &Path, only_new: bool, review: Option<(&Project, &Path, &str)>, remove: impl FnOnce(Option<&str>) -> bool) -> bool {
    let Ok(mut custody) = removal_receipt(path, only_new) else {
        return false;
    };
    if let Some((project, repo, id)) = review {
        if !review::matches(project, path, repo, id, custody.as_ref().map(|h| &h.receipt)) {
            return false;
        }
    }
    let recorded = custody
        .as_ref()
        .and_then(|held| held.receipt.branch.clone());
    if !remove(recorded.as_deref()) {
        return false;
    }
    if let Some(ref mut held) = custody {
        // Keep the OS lock through Git removal and receipt retirement.
        if retire_receipt(&held.location, &mut held.file, &mut held.receipt).is_err() {
            return false;
        }
    }
    true
}
pub(super) fn remove_reviewed_copy(
    project: &Project, path: &Path, repo: &Path, id: &str,
    remove: impl FnOnce(Option<&str>) -> bool,
) -> bool {
    remove_copy(path, false, Some((project, repo, id)), remove)
}
pub(super) fn remove_copy_when_idle(
    path: &Path,
    remove: impl FnOnce(Option<&str>) -> bool,
) -> bool {
    remove_copy(path, false, None, remove)
}
pub(super) fn compensate_new_copy(path: &Path, remove: impl FnOnce(Option<&str>) -> bool) -> bool {
    remove_copy(path, true, None, remove)
}

pub(crate) fn environment(
    project: &Project,
    base: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut values = base.clone();
    for (key, value) in &project.settings.agent_env {
        // Sol W14 A4: on Windows `home` is `HOME`; the app's own spelling of
        // the name is kept (the runtime folds any other name the same way).
        let mut name = key.clone();
        values.retain(|k, _| {
            if cfg!(windows) && k.eq_ignore_ascii_case(key) {
                name = k.clone();
                false
            } else {
                k != key
            }
        });
        values.insert(name, value.clone());
    }
    values
}
/// What Git and the setup command get of the app's environment: the person's
/// terminal and the project's own values, never what the app holds for itself.
fn preparation_environment(
    project: &Project,
    env: &BTreeMap<String, String>,
) -> BTreeMap<String, String> {
    let mut given = codevalanche_agent_runtime::provider_routes::env::terminal_child(env, &[]);
    let project_named = |key: &str| {
        project.settings.agent_env.keys().any(|own| own == key || cfg!(windows) && own.eq_ignore_ascii_case(key))
    };
    given.extend(env.iter().filter(|(key, _)| project_named(key)).map(|(k, v)| (k.clone(), v.clone())));
    given
}
fn collect(mut source: impl Read) -> std::io::Result<Vec<u8>> {
    // Drain everything so a verbose setup cannot deadlock; retain bounded output.
    let mut kept = vec![];
    let mut buffer = [0u8; 16384];
    loop {
        let n = source.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        let count = n.min((1024 * 1024usize).saturating_sub(kept.len()));
        kept.extend_from_slice(&buffer[..count]);
    }
    Ok(kept)
}
/// How one owned preparation process ended (plan fundație B2, 3 Dec 2026).
#[derive(Debug)]
enum Ran {
    Exited(bool, String),
    NotStarted,
    /// The run's Stop: the process and its children were ended.
    Stopped,
    /// Its time limit passed: the process and its children were ended.
    TimedOut,
}
/// `git submodule` and `git lfs`: the merge's own policy for a Git step.
const GIT_STEP_LIMIT: Duration = codevalanche_missions::merge::HOOK_TIMEOUT;
/// The project's setup command: the local host's setup policy.
const SETUP_COMMAND_LIMIT: Duration = Duration::from_secs(900);
/// Waiting for another preparation of the same copy: its two steps at most.
const RECEIPT_LOCK_LIMIT: Duration = Duration::from_secs(GIT_STEP_LIMIT.as_secs() + SETUP_COMMAND_LIMIT.as_secs() + 60);
fn limit(real: Duration) -> Duration {
    #[cfg(test)]
    if let Some(ms) = STEP_LIMIT_MS.with(|v| v.get()) {
        return Duration::from_millis(ms);
    }
    real
}
fn stopped(stop: Option<&AtomicBool>) -> bool {
    stop.is_some_and(|s| s.load(std::sync::atomic::Ordering::Acquire))
}
fn run(
    mut command: Command,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    stop: Option<&AtomicBool>,
    within: Duration,
) -> std::io::Result<Ran> {
    if stopped(stop) {
        return Ok(Ran::NotStarted);
    }
    command.current_dir(cwd).env_clear().envs(env);
    // Astra's review (3 Dec 2026): the step runs in its own job (process group
    // off Windows), so a descendant that inherited stdout or stderr and outlives
    // the shell is still the step's, and Stop or the limit end it too.
    let mut child = codevalanche_platform::ProcessTree::spawn(&mut command)
        .map_err(|error| std::io::Error::other(format!("setup start: {error:?}")))?;
    drop(child.take_stdin());
    let out = child.take_stdout().ok_or_else(|| std::io::Error::other("setup stdout"))?;
    let err = child.take_stderr().ok_or_else(|| std::io::Error::other("setup stderr"))?;
    // Drained on their own threads so a verbose setup cannot deadlock.
    let out = std::thread::spawn(move || collect(out));
    let err = std::thread::spawn(move || collect(err));
    let started = Instant::now();
    let mut status = None;
    // Until the step exited AND both streams closed: a descendant holding them
    // keeps the step running, under the same Stop and limit.
    loop {
        if status.is_none() {
            status = child.try_wait()?;
        }
        if status.is_some() && out.is_finished() && err.is_finished() {
            break;
        }
        let ended = if stopped(stop) {
            Some(Ran::Stopped)
        } else if started.elapsed() >= within {
            Some(Ran::TimedOut)
        } else {
            None
        };
        if let Some(ended) = ended {
            // The owned tree: the setup's own children end with it, and the
            // streams they held close, so no reader is left behind.
            child.terminate();
            return Ok(ended);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let out = out.join().map_err(|_| std::io::Error::other("setup stdout"))??;
    let err = err.join().map_err(|_| std::io::Error::other("setup stderr"))??;
    Ok(Ran::Exited(
        status.is_some_and(|s| s.success()),
        format!("{}{}", String::from_utf8_lossy(&out), String::from_utf8_lossy(&err)),
    ))
}
/// The copy's receipt lock, waited for with the run's Stop and a finite limit.
fn lock_receipt(file: &File, stop: &AtomicBool) -> Result<(), bool> {
    let started = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(()),
            Err(std::fs::TryLockError::WouldBlock) => {}
            Err(std::fs::TryLockError::Error(_)) => return Err(false),
        }
        if stopped(Some(stop)) {
            return Err(true);
        }
        if started.elapsed() >= limit(RECEIPT_LOCK_LIMIT) {
            return Err(false);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}
fn git(args: &[&str]) -> Command {
    let mut c = Command::new("git");
    c.args(args);
    c
}
fn shell(text: &str) -> std::io::Result<Command> {
    #[cfg(windows)]
    {
        let mut c = codevalanche_process_supervisor::windows_process::windows_command_prompt()?;
        use std::os::windows::process::CommandExt;
        c.args(["/D", "/S", "/C"]).raw_arg(format!("\"{text}\""));
        Ok(c)
    }
    #[cfg(not(windows))]
    {
        let mut c = Command::new("/bin/sh");
        c.args(["-c", text]);
        Ok(c)
    }
}
fn free_bytes(path: &Path) -> Option<u64> {
    // Tests set the drive's free space themselves, so the copies drive of
    // the machine running them (low or not) never changes what they see.
    #[cfg(test)]
    if let Some(free) = FREE_BYTES.with(|v| v.get()) {
        return Some(free);
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let mut nearest = path;
        while !nearest.exists() {
            nearest = nearest.parent()?
        }
        let wide: Vec<u16> = nearest.as_os_str().encode_wide().chain(Some(0)).collect();
        let mut available = 0;
        let ok = unsafe {
            windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
                wide.as_ptr(),
                &mut available,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        };
        (ok != 0).then_some(available)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        None
    }
}
/// G3b-F1: the setup command runs when the agent works on full (as before),
/// or when the owner approved this exact command on D1's check card.
fn setup_approved(project: &Project, command: &str) -> bool {
    super::missions::effective_agent_autonomy(project) == "autonomous"
        || codevalanche_missions::verify::coordinator_full(project)
        || super::missions::engine().is_some_and(|e| {
            e.setup_command_approved(&project.workspace_id, command)
                .unwrap_or(false)
        })
}
/// G3b.8: whether `git lfs` runs here. Tests stand in for a computer
/// without Git LFS (the mandate's fake port) through `NO_GIT_LFS`.
fn probe_git_lfs(path: &Path, env: &BTreeMap<String, String>, stop: &AtomicBool) -> std::io::Result<Ran> {
    #[cfg(test)]
    if NO_GIT_LFS.with(|v| v.get()) {
        return Ok(Ran::Exited(false, String::new()));
    }
    run(git(&["lfs", "version"]), path, env, Some(stop), limit(GIT_STEP_LIMIT))
}

/// Git preparation can be repeated. The owner-supplied setup has not run yet.
fn stop_before_setup(file: &mut File, receipt: &mut Receipt, env: &BTreeMap<String, String>) -> AgentError {
    receipt.phase = "new".into();
    match save(file, receipt) {
        Ok(()) => failure("missions_setup_stopped", message(env, 4)),
        Err(_) => failure("missions_setup_unknown", message(env, 4)),
    }
}
#[cfg(test)]
thread_local! {
    pub(super) static NO_GIT_LFS: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The free space a test's copies drive reports (the fake port for the
    /// disk; `None` reads the real drive).
    pub(super) static FREE_BYTES: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    /// B2: every preparation limit, shortened for a test.
    pub(super) static STEP_LIMIT_MS: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}
fn prepare(
    path: &Path,
    project: &Project,
    request: &AcquireModel,
    env: &BTreeMap<String, String>,
) -> AgentResult<Vec<String>> {
    let notice = |index| {
        if let Some(tell) = &request.notice {
            tell(&message(env, index));
        }
    };
    // Informational only: never a low-disk gate or automatic cleanup.
    if free_bytes(path).is_some_and(|v| {
        v < project
            .settings
            .min_free_gb
            .saturating_mul(1024 * 1024 * 1024)
    }) {
        notice(8)
    }
    let Some(location) = receipt_path(path) else {
        return Ok(vec![]);
    };
    let file = match open_existing_for_write(&location) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err(failure("missions_setup_failed", message(env, 9))),
    };
    // B2: another preparation of this copy holds it; Stop and a finite wait apply.
    lock_receipt(&file, &request.stop).map_err(|was_stopped| {
        if was_stopped {
            failure("missions_setup_stopped", message(env, 4))
        } else {
            failure("missions_setup_failed", message(env, 9))
        }
    })?;
    let mut file = Locked(file);
    let mut r: Receipt = serde_json::from_reader(&mut *file)
        .map_err(|_| failure("missions_setup_unknown", message(env, 4)))?;
    if r.version != 1
        || r.path != path
        || !codevalanche_projects::git::registered_worktree(&r.repository, path)
    {
        return Err(failure("missions_setup_unknown", message(env, 4)));
    }
    match r.phase.as_str() {
        "ready" => return Ok(r.notices),
        // B2: a setup command a Stop cut short may already have changed the
        // copy. It is never run again by itself; the agent starts and is told.
        "setup_interrupted" => {
            notice(4);
            return Ok(r.notices);
        }
        // G3b-F1: started once without its setup (waiting for the owner's yes
        // on "ask"); each later start looks again.
        "new" | "awaiting_setup" => {}
        "failed" => return Err(failure("missions_setup_failed", message(env, 3))),
        _ => return Err(failure("missions_setup_unknown", message(env, 4))),
    }
    if request.stop.load(std::sync::atomic::Ordering::Acquire) {
        return Err(failure("missions_setup_stopped", message(env, 4)));
    }
    // G3b-F1 (RV4; Maintainer A1): on "ask" the setup command runs only after the
    // owner's yes on D1's card (one card per command). Until then the agent
    // starts anyway, without it, and is told so; nothing is refused.
    let setup = match &project.settings.setup_command {
        Some(command) if setup_approved(project, command) => Some(command.clone()),
        Some(_) => {
            notice(5);
            None
        }
        None => None,
    };
    let waiting = project.settings.setup_command.is_some() && setup.is_none();
    r.phase = "started".into();
    save(&mut file, &r).map_err(|_| failure("missions_setup_unknown", message(env, 4)))?;
    let given = preparation_environment(project, env);
    let mut noninteractive = given.clone();
    noninteractive.insert("GIT_TERMINAL_PROMPT".into(), "0".into());
    noninteractive.insert("GCM_INTERACTIVE".into(), "Never".into());
    let stop = Some(&*request.stop);
    if path.join(".gitmodules").is_file() {
        let submodules = run(
            git(&["submodule", "update", "--init", "--recursive"]),
            path,
            &noninteractive,
            stop,
            limit(GIT_STEP_LIMIT),
        );
        if matches!(submodules, Ok(Ran::Stopped | Ran::NotStarted)) {
            return Err(stop_before_setup(&mut file, &mut r, env));
        }
        if !matches!(submodules, Ok(Ran::Exited(true, _))) {
            if !r.notices.iter().any(|n| n == "submodules_missing") {
                r.notices.push("submodules_missing".into());
            }
            notice(6);
        }
    }
    if fs::read_to_string(path.join(".gitattributes")).is_ok_and(|s| s.contains("filter=lfs")) {
        match probe_git_lfs(path, &noninteractive, &request.stop) {
            Ok(Ran::Exited(true, _)) => {}
            Ok(Ran::Stopped | Ran::NotStarted) => return Err(stop_before_setup(&mut file, &mut r, env)),
            _ => {
                if !r.notices.iter().any(|n| n == "lfs_missing") {
                    r.notices.push("lfs_missing".into());
                }
                notice(7);
            }
        }
    }
    if stopped(stop) {
        return Err(stop_before_setup(&mut file, &mut r, env));
    }
    if let Some(setup) = &setup {
        use sha2::{Digest, Sha256};
        r.setup_hash = format!("{:x}", Sha256::digest(setup.as_bytes()));
        // The command's own effects are evidence: recorded before it starts.
        save(&mut file, &r).map_err(|_| failure("missions_setup_unknown", message(env, 4)))?;
        match shell(setup).and_then(|command| run(command, path, &given, stop, limit(SETUP_COMMAND_LIMIT))) {
            Ok(Ran::Exited(true, _)) => {}
            Ok(Ran::NotStarted) => return Err(stop_before_setup(&mut file, &mut r, env)),
            Ok(Ran::Stopped) => {
                r.phase = "setup_interrupted".into();
                if !r.notices.iter().any(|n| n == "setup_interrupted") {
                    r.notices.push("setup_interrupted".into());
                }
                save(&mut file, &r).map_err(|_| failure("missions_setup_unknown", message(env, 4)))?;
                return Err(failure("missions_setup_stopped", message(env, 4)));
            }
            outcome => {
                r.phase = "failed".into();
                let _ = save(&mut file, &r);
                let output = match outcome {
                    Ok(Ran::Exited(_, output)) => output,
                    _ => String::new(),
                };
                let private = project
                    .settings
                    .agent_env
                    .values()
                    .cloned()
                    .collect::<Vec<_>>();
                let output = codevalanche_agent_process::redaction::owner(&output, &private);
                return Err(failure(
                    "missions_setup_failed",
                    format!("{}\n{}", message(env, 3), output),
                ));
            }
        }
    }
    r.phase = if waiting { "awaiting_setup" } else { "ready" }.into();
    save(&mut file, &r).map_err(|_| failure("missions_setup_unknown", message(env, 4)))?;
    Ok(r.notices)
}
/// Called before FN2 admission, on the native run worker. Environment never
/// enters the canonical request, prompt, metadata feed or shared process env.
pub(crate) fn for_run(
    ctx: &AgentContext,
    request: &AcquireModel,
    base: &BTreeMap<String, String>,
) -> AgentResult<Option<ProjectEnvironment>> {
    let Some(engine) = super::missions::engine() else {
        return Ok(None);
    };
    let Some(project) = engine
        .store
        .project(&request.workspace_id)
        .map_err(|_| failure("missions_setup_failed", message(base, 9)))?
    else {
        return Ok(None);
    };
    if project.tenant_id != ctx.projects.tenant_id || project.owner_id != ctx.projects.owner_id {
        return Ok(None);
    }
    let Some(agent) = engine
        .store
        .agent_by_conversation(&request.workspace_id, &request.conversation_id)
        .map_err(|_| failure("missions_setup_failed", message(base, 9)))?
    else {
        return Ok(None);
    };
    let mut env = environment(&project, base);
    if !project.settings.heavy_commands.is_empty() {
        let messages = codevalanche_agent_process::heavy_commands::Messages {
            waiting_message: message(&env, 0),
            timeout_message: message(&env, 1),
            failed_message: message(&env, 2),
        };
        if codevalanche_agent_process::heavy_commands::install(
            &super::agents_owners_plans::helper_path(),
            &ctx.projects.profile_dir.join("heavy-command-shims"),
            &ctx.projects.profile_dir.join("heavy-commands.lock"),
            &project.settings.heavy_commands,
            &mut env,
            messages,
        )
        .is_err()
        {
            if let Some(tell) = &request.notice {
                tell(&message(&env, 2));
            }
        }
    }
    if let Some(path) = agent.worktree_path.as_deref() {
        let notices = prepare(Path::new(path), &project, request, &env)?;
        if project
            .settings
            .agent_environment_notices
            .get(&agent.agent_id)
            != Some(&notices)
        {
            let agent_id = agent.agent_id.clone();
            if let Ok(updated) = engine
                .store
                .update_project(&project.workspace_id, move |p| {
                    p.settings
                        .agent_environment_notices
                        .insert(agent_id, notices);
                    Ok(())
                })
            {
                if let Some(ports) = super::missions::ports() {
                    ports.changed(&updated);
                }
            }
        }
    }
    Ok(Some(ProjectEnvironment {
        environment: env,
        private_values: project.settings.agent_env.values().cloned().collect(),
        own: project.settings.agent_env.iter().map(|(name, value)| (name.clone(), value.clone())).collect(),
    }))
}

#[path = "missions_copy_review.rs"]
pub(crate) mod review;

#[path = "missions_copy_inventory.rs"]
mod copy_inventory;
use copy_inventory::{directory_size, inventory, row_id};

struct CopyRow {
    path: PathBuf,
    conversation: Option<String>,
    agent: Option<String>,
    agent_revision: Option<u64>,
    value: Value,
}
// A single snapshot for repository selection and display. Never authorizes removal.
fn read_copy_receipt(path: &Path) -> Option<Receipt> {
    let file = File::open(receipt_path(path)?).ok()?;
    serde_json::from_reader::<_, Receipt>(file).ok().filter(|r| r.path == path)
}

/// G3b.6 (X7): one row of the project's copies. A copy no agent holds is
/// listed (with its size) only once it is 7 days old; listing never touches
/// it, and only a clean, delivered, idle copy with proof is removable.
fn copy_row(
    path: &Path,
    agent: Option<&codevalanche_missions::Agent>,
    idle: bool,
    repo: &Path,
    now: i64,
    receipt: Option<Receipt>,
) -> Option<CopyRow> {
    let created = receipt
        .as_ref()
        .map(|r| r.created_at_ms)
        .or_else(|| {
            fs::metadata(path)
                .ok()?
                .created()
                .ok()?
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|d| d.as_millis() as i64)
        })
        .unwrap_or(now);
    if agent.is_none() && now.saturating_sub(created) < 7 * 24 * 3600 * 1000 {
        return None;
    }
    let review = if !idle { Err("busy") }
        else if !can_compensate_or_remove(path) { Err("unconfirmed") }
        else { review::identity(path, repo, agent, receipt.as_ref()) };
    let kept = review.as_ref().err().copied();
    let removable = review.is_ok();
    let id = review.unwrap_or_else(|_| row_id(path));
    let (bytes, partial) = directory_size(path);
    let conversation = agent
        .map(|a| a.conversation_id.clone())
        .or_else(|| receipt.as_ref().map(|r| r.conversation.clone()));
    Some(CopyRow {
        path: path.to_path_buf(),
        conversation,
        agent: agent.map(|a| a.agent_id.clone()),
        agent_revision: agent.map(|a| a.revision),
        value: json!({"id":id,"title":agent.map(|a|a.title.clone()),"path":path,"createdAtMs":created,"bytes":bytes,"partial":partial,"orphan":agent.is_none(),"removable":removable,"kept":kept,"notices":receipt.map(|r|r.notices).unwrap_or_default()}),
    })
}
// Include ignored .env and ignored folders even with status.showUntrackedFiles=no.
fn copy_has_no_local_files(path: &Path) -> bool {
    codevalanche_projects::git::run(path, &["status", "--porcelain", "--ignored=matching", "--untracked-files=normal", "--ignore-submodules=none"])
        .is_ok_and(|s| s.trim().is_empty())
}

#[cfg(test)]
#[test]
fn retained_copy_protects_ignored_files_and_untracked_files() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    codevalanche_projects::git::run(path, &["init", "--quiet"]).unwrap();
    assert!(copy_has_no_local_files(path));
    fs::create_dir_all(path.join(".git/info")).unwrap();
    fs::write(path.join(".git/info/exclude"), ".env").unwrap();
    fs::write(path.join(".env"), "example").unwrap();
    assert!(!copy_has_no_local_files(path));
    fs::write(path.join(".git/info/exclude"), "").unwrap();
    codevalanche_projects::git::run(path, &["config", "status.showUntrackedFiles", "no"]).unwrap();
    assert!(!copy_has_no_local_files(path));
}

use codevalanche_missions::repo_roots::RepoChoice;

/// R4 (RV2b N1): the repository a copy belongs to: its agent's own (a
/// repo-b nested in a project folder that is not one), else the one its
/// receipt names, else the project folder's choice.
fn copy_repository(
    engine: &codevalanche_missions::Missions,
    ports: &super::missions::ShellPorts,
    project: &Project,
    agent: Option<&codevalanche_missions::Agent>,
    receipt: Option<&Receipt>,
) -> Option<PathBuf> {
    let repo_of = |choice: RepoChoice| match choice {
        RepoChoice::Repo { root, .. } => Some(root),
        _ => None,
    };
    pick_repository(
        agent.and_then(|a| repo_of(ports.repo_choice(&engine.agent_project(project, &a.agent_id)))),
        receipt.map(|r| r.repository.as_path()),
        || repo_of(ports.repo_choice(project)),
    )
}

// Resolving the project may scan nested repositories. Only do it as a last resort.
fn pick_repository(
    agent: Option<PathBuf>,
    receipt: Option<&Path>,
    project: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    agent.or_else(|| receipt.map(Path::to_owned)).or_else(project)
}

pub(crate) fn retained(project: &Project) -> AgentResult<Value> {
    Ok(json!({"copies":inventory(project)?.into_iter().map(|r|r.value).collect::<Vec<_>>()}))
}
pub(crate) fn remove_retained(project: &Project, id: &str) -> AgentResult<Value> {
    let Some(row) = inventory(project)?
        .into_iter()
        .find(|r| r.value["id"] == id && r.value["removable"] == true)
    else {
        return Err(failure("missions_copy_kept", String::new()));
    };
    remove_retained_row(project, row, false)?;
    retained(project)
}

// A team checkout has no individual agent. Only a just-delivered copy with
// a matching managed path and original creation receipt can be retired here.
// The seven-day inventory rule for unknown orphans remains unchanged.
pub(super) fn remove_delivered_team_copy(project: &Project, path: &str) -> bool {
    let Some(key) = codevalanche_missions::merge::applied_team_checkout(project, path) else {
        return false;
    };
    let Some(ports) = super::missions::ports() else { return false };
    let ctx = ports.context(project, "req_missions_worktree_remove");
    let Ok(manifest) = codevalanche_projects::registry::read_manifest(&ctx.projects, &project.workspace_id) else {
        return false;
    };
    let owned = codevalanche_projects::git::owned_worktree_path(&ctx.projects, &manifest, key);
    if owned != Path::new(path) { return false; }
    let Some(receipt) = receipt_path(&owned)
        .and_then(|p| File::open(p).ok())
        .and_then(|f| serde_json::from_reader::<_, Receipt>(f).ok())
        .filter(|r| r.path == owned && r.conversation == key && r.branch.is_some())
    else { return false };
    let Ok(head) = codevalanche_projects::git::run(&owned, &["symbolic-ref", "--quiet", "--short", "HEAD"]) else {
        return false;
    };
    if receipt.branch.as_deref() != Some(head.trim())
        || !codevalanche_projects::git::registered_worktree(&receipt.repository, &owned) {
        return false;
    }
    let row = CopyRow { path: owned, conversation: Some(key.to_owned()), agent: None, agent_revision: None, value: Value::Null };
    remove_retained_row(project, row, true).is_ok()
}

fn remove_retained_row(project: &Project, row: CopyRow, delivered_team: bool) -> AgentResult<()> {
    let Some(ports) = super::missions::ports() else {
        return Err(failure("missions_copy_kept", String::new()));
    };
    if row.agent.is_some() {
        let id = row.value["id"].as_str().ok_or_else(|| failure("missions_copy_kept", String::new()))?;
        if !ports.remove_reviewed_checkout(project, &row.path.to_string_lossy(), id) {
            return Err(failure("missions_copy_kept", String::new()));
        }
        if let (Some(engine), Some(agent)) = (super::missions::engine(), row.agent) {
            engine.store.update_agent(&agent, row.agent_revision, |a| {
                a.worktree_path = None;
                Ok(())
            }).map_err(|_| failure("missions_copy_kept", String::new()))?;
        }
    } else {
        let ctx = ports.context(project, "req_g3b_remove");
        let manifest =
            codevalanche_projects::registry::read_manifest(&ctx.projects, &project.workspace_id)
                .map_err(|_| failure("missions_copy_kept", String::new()))?;
        // No native conversation identity means no proof that admission is idle.
        // Such a legacy orphan is listed but retained for manual Git review.
        let conversation = row
            .conversation
            .as_ref()
            .ok_or_else(|| failure("missions_copy_kept", String::new()))?;
        let scope = codevalanche_agent_runtime::runtime::RunScope {
            tenant_id: project.tenant_id.clone(),
            actor_id: project.owner_id.clone(),
            workspace_id: project.workspace_id.clone(),
            workspace_root: ctx
                .projects
                .root(&manifest)
                .map_err(|_| failure("missions_copy_kept", String::new()))?,
            conversation_id: conversation.clone(),
        };
        let _admission = ports.runtime.services.host.lock_admission(&ctx, &scope)?;
        if ports.conversation_admitted(project, conversation) != Some(false) {
            return Err(failure("missions_copy_kept", String::new()));
        }
        let Some(engine) = super::missions::engine() else {
            return Err(failure("missions_copy_kept", String::new()));
        };
        // Re-read ownership under admission custody, after the inventory hint.
        if engine
            .store
            .agents(&project.workspace_id)
            .map_err(|_| failure("missions_copy_kept", String::new()))?
            .iter()
            .any(|a| a.worktree_path.as_deref().map(Path::new) == Some(row.path.as_path()))
        {
            return Err(failure("missions_copy_kept", String::new()));
        }
        // R4 (RV2b N1): through the repository the copy was made from.
        let receipt = read_copy_receipt(&row.path);
        let Some(repo) = copy_repository(&engine, &ports, project, None, receipt.as_ref()) else {
            return Err(failure("missions_copy_kept", String::new()));
        };
        let review = if delivered_team { None } else {
            let id = row.value["id"].as_str().ok_or_else(|| failure("missions_copy_kept", String::new()))?;
            Some((project, repo.as_path(), id))
        };
        let removed = remove_copy(&row.path, false, review, |recorded| {
            let Ok(branch) = codevalanche_projects::git::run(
                &repo,
                &["symbolic-ref", "--quiet", "--short", "HEAD"],
            ) else {
                return false;
            };
            let own = codevalanche_projects::git::run(
                &row.path,
                &["symbolic-ref", "--quiet", "--short", "HEAD"],
            )
            .ok();
            if delivered_team {
                let Some(path) = row.path.to_str() else { return false };
                if codevalanche_missions::merge::applied_team_checkout(project, path) != Some(conversation.as_str())
                    || codevalanche_projects::git::branch_created_with_copy(recorded, own.as_deref()).is_none()
                {
                    return false;
                }
            }
            let body = json!({"action":"worktree-remove","worktreePath":row.path,"originalBranch":branch.trim()});
            let owned = codevalanche_projects::git::owned_worktree_path(
                &ctx.projects,
                &manifest,
                conversation,
            );
            let answer = if owned == row.path {
                codevalanche_projects::git::handle_owned_worktree_in(
                    &ctx.projects,
                    &manifest,
                    &repo,
                    conversation,
                    &body,
                )
            } else {
                codevalanche_projects::git::handle_worktree_in(
                    &ctx.projects,
                    &manifest,
                    &repo,
                    &body,
                )
            };
            if !answer.is_ok_and(|a| a["ok"] == true || a["result"]["ok"] == true) {
                return false;
            }
            // C1: only the branch this copy was created with, never by name pattern.
            if let Some(own) =
                codevalanche_projects::git::branch_created_with_copy(recorded, own.as_deref())
            {
                let _ = codevalanche_projects::git::run(
                    &repo,
                    &["branch", "-d", "--end-of-options", own],
                );
            }
            true
        });
        if !removed {
            return Err(failure("missions_copy_kept", String::new()));
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "missions_worktrees_tests.rs"]
mod tests;
