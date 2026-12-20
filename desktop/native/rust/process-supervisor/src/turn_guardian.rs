//! Ownership for an unmodified Unix provider. Linux uses a kernel subreaper;
//! neither a PID lookup nor an empty process group can certify its descendants.

use codevalanche_fs_journal::{
    atomic::{write_atomic, AtomicWriteOptions},
    lock, FsLimits,
};
use serde::Deserialize;
use serde_json::{json, Value};
#[cfg(any(target_os = "macos", test))]
#[path = "turn_guardian_macos.rs"]
mod macos;
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CustodyRef {
    turn_id: String,
    binding: Value,
    ticket: String,
    kind: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LaunchInput {
    format: String,
    workspace_root: PathBuf,
    #[serde(default)]
    state_base: Option<PathBuf>,
    custody: Option<CustodyRef>,
    owner_pid: u32,
    #[serde(default)]
    controller_pid: Option<u32>,
    #[serde(default)]
    resume_required: bool,
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    attempt_id: String,
    process_identity: String,
}
struct Launch {
    durable: bool,
    controller_pid: u32,
    resume_required: bool,
    workspace_root: PathBuf,
    turn_id: String,
    binding: Value,
    ticket: String,
    owner_pid: u32,
    executable: PathBuf,
    args: Vec<String>,
    cwd: PathBuf,
    record_path: PathBuf,
    proof_path: PathBuf,
    attempt_id: String,
    process_identity: String,
}
fn clock() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|n| n.as_millis() as i64)
        .unwrap_or(0)
}
fn limits() -> FsLimits {
    FsLimits {
        max_file_bytes: 1024 * 1024,
        lock_stale_ms: 0,
        ..FsLimits::DEFAULT
    }
}
fn uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
fn load_launch(path: &Path) -> Result<Launch, String> {
    const MAX_LAUNCH: usize = 16 * 1024 * 1024;
    let bytes = if path == Path::new("@6") {
        use std::os::fd::FromRawFd;
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(6, &mut stat) } != 0
            || ![libc::S_IFIFO, libc::S_IFSOCK].contains(&(stat.st_mode & libc::S_IFMT))
        {
            return Err("guardian_launch_pipe_required".into());
        }
        let flags = unsafe { libc::fcntl(6, libc::F_GETFD) };
        if flags < 0 || unsafe { libc::fcntl(6, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
            return Err("guardian_launch_pipe_required".into());
        }
        // The native controller supplies configuration in memory; no provider
        // arguments or environment need an ephemeral on-disk launch record.
        let file = unsafe { File::from_raw_fd(6) };
        let mut bytes = Vec::new();
        file.take((MAX_LAUNCH + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| "guardian_launch_unavailable")?;
        bytes
    } else {
        let meta = fs::symlink_metadata(path).map_err(|_| "guardian_launch_unavailable")?;
        if !path.is_absolute()
            || !meta.is_file()
            || meta.file_type().is_symlink()
            || meta.len() > MAX_LAUNCH as u64
        {
            return Err("guardian_launch_invalid".into());
        }
        fs::read(path).map_err(|_| "guardian_launch_unavailable")?
    };
    if bytes.len() > MAX_LAUNCH {
        return Err("guardian_launch_invalid".into());
    }
    let input: LaunchInput =
        serde_json::from_slice(&bytes).map_err(|_| "guardian_launch_invalid")?;
    if input.format != "codevalanche.agent-turn-guardian-launch/v1"
        || !input.workspace_root.is_absolute()
        || !input.cwd.is_absolute()
        || !input.executable.is_absolute()
        || input.owner_pid == 0
        || input.controller_pid == Some(0)
        || !uuid(&input.attempt_id)
        || !uuid(&input.process_identity)
    {
        return Err("guardian_launch_invalid".into());
    }
    let root =
        fs::canonicalize(&input.workspace_root).map_err(|_| "guardian_workspace_unavailable")?;
    let cwd = fs::canonicalize(&input.cwd).map_err(|_| "guardian_workspace_unavailable")?;
    if !working_folder(&root, &cwd) || path.starts_with(&root) {
        return Err("guardian_workspace_mismatch".into());
    }
    let durable = input.custody.is_some();
    let (turn_id, binding, ticket, record_path, proof_path) = if let Some(custody) = input.custody {
        if custody.kind != "guardian"
            || !uuid(&custody.ticket)
            || custody.turn_id.is_empty()
            || custody.turn_id.len() > 64
            || custody.turn_id.starts_with('.')
            || !custody
                .turn_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err("guardian_launch_invalid".into());
        }
        let profile = fs::canonicalize(
            input
                .state_base
                .filter(|p| p.is_absolute())
                .ok_or("guardian_profile_unavailable")?,
        )
        .map_err(|_| "guardian_profile_unavailable")?;
        if profile.starts_with(&root) {
            return Err("guardian_record_scope_invalid".into());
        }
        if ["generation", "operationId", "runId", "requestSha256"]
            .iter()
            .any(|k| {
                custody
                    .binding
                    .get(k)
                    .and_then(Value::as_str)
                    .is_none_or(str::is_empty)
            })
        {
            return Err("guardian_binding_invalid".into());
        }
        use sha2::{Digest, Sha256};
        let key = format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()));
        let directory = profile.join("agent-turns").join(key).join("custody");
        let record = directory.join(format!("{}.json", custody.turn_id));
        let proof = directory.join(format!("{}.closed.json", custody.turn_id));
        if path == record || path == proof {
            return Err("guardian_record_scope_invalid".into());
        }
        (
            custody.turn_id,
            custody.binding,
            custody.ticket,
            record,
            proof,
        )
    } else {
        let directory =
            std::env::temp_dir().join(format!("codevalanche-guardian-{}", input.process_identity));
        (
            String::new(),
            Value::Null,
            String::new(),
            directory.join("transient.json"),
            directory.join("transient.closed.json"),
        )
    };
    let launch = Launch {
        durable,
        controller_pid: input.controller_pid.unwrap_or(input.owner_pid),
        resume_required: input.resume_required,
        workspace_root: root,
        turn_id,
        binding,
        ticket,
        owner_pid: input.owner_pid,
        executable: input.executable,
        args: input.args,
        cwd: input.cwd,
        record_path,
        proof_path,
        attempt_id: input.attempt_id,
        process_identity: input.process_identity,
    };
    Ok(launch)
}
fn guard(launch: &Launch) -> Result<lock::LockGuard, String> {
    lock::acquire(
        &launch
            .record_path
            .parent()
            .ok_or("guardian_record_scope_invalid")?
            .join("custody.lock"),
        "agent-turn custody",
        clock(),
        &limits(),
    )
    .map_err(|_| "guardian_record_lock_unavailable".into())
}
fn load_record(launch: &Launch) -> Result<Value, String> {
    let meta =
        fs::symlink_metadata(&launch.record_path).map_err(|_| "guardian_record_unavailable")?;
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 1024 * 1024 {
        return Err("guardian_record_invalid".into());
    }
    let value: Value = serde_json::from_slice(
        &fs::read(&launch.record_path).map_err(|_| "guardian_record_unavailable")?,
    )
    .map_err(|_| "guardian_record_invalid")?;
    if value["format"] != "codevalanche.agent-turn-custody/v1"
        || value["workspaceRoot"] != launch.workspace_root.to_string_lossy().as_ref()
        || value["turnId"] != launch.turn_id
        || value["binding"] != launch.binding
        || value["ticket"] != launch.ticket
        || value["kind"] != "guardian"
    {
        return Err("guardian_record_scope_mismatch".into());
    }
    Ok(value)
}
fn save(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|_| "guardian_record_invalid")?;
    let previous = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => meta.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        _ => return Err("guardian_record_invalid".into()),
    };
    let growth = (bytes.len() as u64).saturating_sub(previous);
    if growth > 0 {
        // Every caller owns the existing custody.lock. Count all records,
        // proofs and nested writer leases under that same durable budget.
        let parent = path.parent().ok_or("guardian_record_scope_invalid")?;
        let directory = if parent.file_name().is_some_and(|name| name == "jobs") {
            parent.parent().ok_or("guardian_record_scope_invalid")?
        } else {
            parent
        };
        let mut pending = vec![directory.to_path_buf()];
        let mut total = growth;
        while let Some(directory) = pending.pop() {
            let meta = fs::symlink_metadata(&directory)
                .map_err(|_| "guardian_record_budget_unavailable")?;
            if !meta.is_dir() || meta.file_type().is_symlink() {
                return Err("guardian_record_scope_invalid".into());
            }
            for entry in
                fs::read_dir(directory).map_err(|_| "guardian_record_budget_unavailable")?
            {
                let entry = entry.map_err(|_| "guardian_record_budget_unavailable")?;
                let meta = fs::symlink_metadata(entry.path())
                    .map_err(|_| "guardian_record_budget_unavailable")?;
                if meta.file_type().is_symlink() {
                    return Err("guardian_record_scope_invalid".into());
                }
                if meta.is_dir() {
                    pending.push(entry.path());
                } else if meta.is_file() {
                    total = total
                        .checked_add(meta.len())
                        .ok_or("guardian_record_budget_exhausted")?;
                } else {
                    return Err("guardian_record_scope_invalid".into());
                }
                if total > 128 * 1024 * 1024 {
                    return Err("guardian_record_budget_exhausted".into());
                }
            }
        }
    }
    write_atomic(path, &bytes, &AtomicWriteOptions::durable(), &limits())
        .map_err(|_| "guardian_record_write_failed")?;
    Ok(())
}
fn arm(launch: &Launch, birth: &str) -> Result<(), String> {
    arm_with_metadata(launch, birth, json!({}))
}
fn arm_with_metadata(launch: &Launch, birth: &str, extra: Value) -> Result<(), String> {
    if !launch.durable {
        return Ok(());
    }
    let _guard = guard(launch)?;
    let mut record = load_record(launch)?;
    if !["prepared", "armed"].iter().any(|p| record["phase"] == *p) {
        return Err("guardian_attempt_already_claimed".into());
    }
    let attempts = record["attempts"]
        .as_array()
        .ok_or("guardian_record_invalid")?;
    if attempts.len() >= 1024
        || attempts.iter().any(|a| {
            a["attemptId"] == launch.attempt_id || a["processIdentity"] == launch.process_identity
        })
    {
        return Err("guardian_attempt_already_claimed".into());
    }
    if record["owner"]["pid"].as_u64() != Some(u64::from(launch.owner_pid)) {
        return Err("guardian_owner_scope_mismatch".into());
    }
    if let Some(stored) = record["owner"]["birth"].as_str() {
        if (stored.starts_with("linux:") || stored.starts_with("darwin:")) && stored != birth {
            return Err("guardian_owner_birth_mismatch".into());
        }
    }
    record["owner"]["birth"] = json!(birth);
    record["phase"] = json!("armed");
    let mut attempt = extra;
    let object = attempt
        .as_object_mut()
        .ok_or("guardian_attempt_metadata_invalid")?;
    object.extend(json!({"attemptId":launch.attempt_id,"processIdentity":launch.process_identity,"pid":std::process::id(),"phase":"armed"}).as_object().ok_or("guardian_attempt_metadata_invalid")?.clone());
    record["attempts"]
        .as_array_mut()
        .ok_or("guardian_record_invalid")?
        .push(attempt);
    save(&launch.record_path, &record)
}
fn close_attempt(launch: &Launch) -> Result<(), String> {
    if !launch.durable {
        return Ok(());
    }
    let _guard = guard(launch)?;
    let mut record = load_record(launch)?;
    let attempts = record["attempts"]
        .as_array_mut()
        .ok_or("guardian_attempt_missing")?;
    let attempt = attempts
        .iter_mut()
        .find(|a| {
            a["attemptId"] == launch.attempt_id && a["processIdentity"] == launch.process_identity
        })
        .ok_or("guardian_attempt_missing")?;
    if attempt["phase"] != "armed" || attempt["pid"].as_u64() != Some(u64::from(std::process::id()))
    {
        return Err("guardian_attempt_scope_mismatch".into());
    }
    attempt["phase"] = json!("closed");
    save(&launch.record_path, &record)?;
    if owner_dead(&record)? {
        seal(launch, &mut record)?;
    }
    Ok(())
}
fn seal(launch: &Launch, record: &mut Value) -> Result<(), String> {
    let attempts = record["attempts"]
        .as_array()
        .ok_or("guardian_record_invalid")?;
    if attempts
        .iter()
        .any(|a| a["phase"] != "closed" || a["pid"].as_u64().is_none_or(|n| n == 0))
    {
        return Err("guardian_attempt_still_live".into());
    }
    let attempts = attempts
        .iter()
        .map(|a| json!({"attemptId":a["attemptId"],"processIdentity":a["processIdentity"]}))
        .collect::<Vec<_>>();
    record["phase"] = json!("closed");
    save(&launch.record_path, record)?;
    save(
        &launch.proof_path,
        &json!({"format":"codevalanche.agent-turn-closure/v1","workspaceRoot":launch.workspace_root,"turnId":launch.turn_id,"binding":launch.binding,"ticket":launch.ticket,"proofToken":launch.ticket,"kind":"guardian","attempts":attempts}),
    )
}

fn owner_pipe() -> Result<Arc<AtomicBool>, String> {
    use std::os::fd::FromRawFd;
    // SAFETY: fstat only inspects the inherited FD. A file is not a lifetime
    // capability, so only an actual pipe/socket is accepted.
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(3, &mut stat) } != 0
        || ![libc::S_IFIFO, libc::S_IFSOCK].contains(&(stat.st_mode & libc::S_IFMT))
    {
        return Err("guardian_owner_pipe_required".into());
    }
    // SAFETY: the helper owns FD3. CLOEXEC is set before any provider spawn;
    // descendants can never keep their owner's capability alive.
    let flags = unsafe { libc::fcntl(3, libc::F_GETFD) };
    if flags < 0 || unsafe { libc::fcntl(3, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err("guardian_owner_pipe_required".into());
    }
    // SAFETY: valid inherited FD3 is adopted by exactly one File owner.
    let mut file = unsafe { File::from_raw_fd(3) };
    let ended = Arc::new(AtomicBool::new(false));
    let observer = ended.clone();
    std::thread::spawn(move || {
        let mut bytes = [0u8; 32];
        loop {
            match file.read(&mut bytes) {
                Ok(0) => break,
                Ok(_) => {}
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        observer.store(true, Ordering::Release);
    });
    Ok(ended)
}
static LIVE: std::sync::OnceLock<std::sync::Mutex<Option<File>>> = std::sync::OnceLock::new();
static TARGET_MAY_START: AtomicBool = AtomicBool::new(false);
fn target_may_start() {
    TARGET_MAY_START.store(true, Ordering::Release);
}
fn target_never_started(launch: &Launch) {
    live(
        launch,
        "targetLaunchFailed",
        json!({"noTargetStarted":true}),
    );
}
fn setup_live() -> Result<(), String> {
    use std::os::fd::FromRawFd;
    // SAFETY: FD5 is optional; only an inherited pipe/socket is adopted.
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    let file = if unsafe { libc::fstat(5, &mut stat) } == 0
        && [libc::S_IFIFO, libc::S_IFSOCK].contains(&(stat.st_mode & libc::S_IFMT))
    {
        let flags = unsafe { libc::fcntl(5, libc::F_GETFD) };
        if flags < 0 || unsafe { libc::fcntl(5, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
            return Err("guardian_control_pipe_invalid".into());
        }
        Some(unsafe { File::from_raw_fd(5) })
    } else {
        None
    };
    let _ = LIVE.set(std::sync::Mutex::new(file));
    Ok(())
}
fn live(launch: &Launch, event: &str, details: Value) {
    use std::io::Write;
    let Some(cell) = LIVE.get() else { return };
    let Ok(mut channel) = cell.lock() else { return };
    let Some(file) = channel.as_mut() else { return };
    let mut frame = json!({"format":"codevalanche.agent-turn-guardian-live/v1","event":event,"attemptId":launch.attempt_id,"processIdentity":launch.process_identity});
    if let (Some(target), Some(extra)) = (frame.as_object_mut(), details.as_object()) {
        target.extend(extra.clone());
    }
    if let Ok(mut bytes) = serde_json::to_vec(&frame) {
        bytes.push(b'\n');
        let _ = file.write_all(&bytes);
        let _ = file.flush();
    }
}
fn annotate_attempt(launch: &Launch, fields: Value) {
    if !launch.durable {
        return;
    }
    let result = (|| {
        let _guard = guard(launch)?;
        let mut record = load_record(launch)?;
        let attempt = record["attempts"]
            .as_array_mut()
            .and_then(|items| {
                items.iter_mut().find(|a| {
                    a["attemptId"] == launch.attempt_id
                        && a["processIdentity"] == launch.process_identity
                })
            })
            .ok_or("guardian_attempt_missing")?;
        if let (Some(target), Some(extra)) = (attempt.as_object_mut(), fields.as_object()) {
            target.extend(extra.clone());
        }
        save(&launch.record_path, &record)
    })();
    let _: Result<(), String> = result;
}
fn target_started(launch: &Launch, pid: u32, birth: Option<String>) {
    annotate_attempt(
        launch,
        json!({"targetPid":pid,"targetBirth":birth,"targetReady":true}),
    );
    live(launch, "targetStarted", json!({"pid":pid,"birth":birth}));
}
fn target_exited(launch: &Launch, code: i32) {
    annotate_attempt(launch, json!({"targetExitCode":code}));
    live(launch, "targetExited", json!({"exitCode":code}));
}
fn contained(launch: &Launch) {
    live(launch, "contained", json!({}));
}
#[cfg(target_os = "linux")]
fn prepare_kernel_ownership() -> Result<(), String> {
    // SAFETY: process-local settings precede every child creation. SIGCHLD
    // must leave zombie PIDs reserved until this guardian alone reaps them.
    if unsafe { libc::signal(libc::SIGCHLD, libc::SIG_DFL) } == libc::SIG_ERR
        || unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0
    {
        return Err("guardian_subreaper_unavailable".into());
    }
    // SAFETY: setsid only detaches this helper; a caller may have done so.
    if unsafe { libc::getsid(0) } != unsafe { libc::getpid() } && unsafe { libc::setsid() } < 0 {
        return Err("guardian_session_unavailable".into());
    }
    Ok(())
}
#[cfg(target_os = "linux")]
fn owner_state(pid: u32) -> Result<Option<(String, bool)>, String> {
    let text = match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("guardian_owner_identity_unavailable".into()),
    };
    let end = text
        .rfind(')')
        .ok_or("guardian_owner_identity_unavailable")?;
    let tail = text[end + 1..].split_whitespace().collect::<Vec<_>>();
    let ticks = tail
        .get(19)
        .filter(|s| s.bytes().all(|b| b.is_ascii_digit()))
        .ok_or("guardian_owner_identity_unavailable")?;
    let boot = fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .map_err(|_| "guardian_owner_identity_unavailable")?;
    Ok(Some((
        format!("linux:{}:{ticks}", boot.trim()),
        tail.first().is_some_and(|s| ["Z", "X", "x"].contains(s)),
    )))
}
#[cfg(target_os = "macos")]
fn owner_state(pid: u32) -> Result<Option<(String, bool)>, String> {
    Ok(macos::owner_birth(pid)?.map(|birth| (birth, false)))
}
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn owner_state(_pid: u32) -> Result<Option<(String, bool)>, String> {
    Err("guardian_owner_identity_unsupported".into())
}
fn owner_birth(pid: u32) -> Result<Option<String>, String> {
    Ok(owner_state(pid)?.map(|v| v.0))
}
fn owner_dead(record: &Value) -> Result<bool, String> {
    let pid = record["owner"]["pid"]
        .as_u64()
        .and_then(|p| u32::try_from(p).ok())
        .filter(|p| *p > 0)
        .ok_or("guardian_owner_identity_unavailable")?;
    let stored = record["owner"]["birth"]
        .as_str()
        .ok_or("guardian_owner_identity_unavailable")?;
    if !stored.starts_with("linux:") && !stored.starts_with("darwin:") {
        return Err("guardian_owner_identity_unavailable".into());
    }
    Ok(owner_state(pid)?.is_none_or(|(birth, dead)| birth != stored || dead))
}
fn writer_owner_dead(launch: &Launch, record: &Value, identity: &str) -> Result<bool, String> {
    if !uuid(identity) {
        return Err("guardian_process_identity_invalid".into());
    }
    let lease = launch
        .record_path
        .parent()
        .ok_or("guardian_record_scope_invalid")?
        .join("jobs")
        .join(format!("{identity}.json"));
    let meta = match fs::symlink_metadata(&lease) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return owner_dead(record),
        Err(_) => return Err("guardian_job_owner_unavailable".into()),
        Ok(meta) => meta,
    };
    if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 262_144 {
        return Err("guardian_job_owner_invalid".into());
    }
    let lease: Value =
        serde_json::from_slice(&fs::read(lease).map_err(|_| "guardian_job_owner_unavailable")?)
            .map_err(|_| "guardian_job_owner_invalid")?;
    if lease["format"] != "codevalanche.agent-turn-job-owner/v1"
        || lease["workspaceRoot"] != record["workspaceRoot"]
        || lease["processIdentity"] != identity
        || lease["turnId"].as_str().is_none_or(str::is_empty)
        || ["generation", "operationId", "runId", "requestSha256"]
            .iter()
            .any(|key| lease["binding"][key].as_str().is_none_or(str::is_empty))
    {
        return Err("guardian_job_owner_scope_mismatch".into());
    }
    owner_dead(&lease)
}
fn live_owner_dead(launch: &Launch) -> Result<bool, String> {
    if !launch.durable {
        return Ok(false);
    }
    writer_owner_dead(launch, &load_record(launch)?, &launch.process_identity)
}
fn initial_owner_birth(launch: &Launch) -> Result<String, String> {
    if launch.durable {
        let record = load_record(launch)?;
        if let Some(stored) = record["owner"]["birth"]
            .as_str()
            .filter(|birth| birth.starts_with("linux:") || birth.starts_with("darwin:"))
        {
            return Ok(stored.to_owned());
        }
    }
    if !launch.durable {
        return Ok(String::new());
    }
    owner_birth(launch.owner_pid)?.ok_or("guardian_owner_identity_unavailable".into())
}
fn recorded_controller(record: &Value) -> Result<Option<(u32, &str)>, String> {
    if record["controllerPid"].is_null() && record["controllerBirth"].is_null() {
        return Ok(None);
    }
    let pid = record["controllerPid"]
        .as_u64()
        .and_then(|pid| u32::try_from(pid).ok())
        .filter(|pid| *pid > 0)
        .ok_or("guardian_controller_identity_invalid")?;
    let birth = record["controllerBirth"]
        .as_str()
        .filter(|birth| birth.starts_with("linux:") || birth.starts_with("darwin:"))
        .ok_or("guardian_controller_identity_invalid")?;
    Ok(Some((pid, birth)))
}
fn controller_dead(record: &Value) -> Result<bool, String> {
    let Some((pid, stored)) = recorded_controller(record)? else {
        return Ok(false);
    };
    Ok(owner_state(pid)?.is_none_or(|(birth, dead)| dead || birth != stored))
}
fn controller_allowed(launch: &Launch, ended: &AtomicBool) -> Result<bool, String> {
    // The inherited lifetime pipe, not this PID, proves controller loss. The
    // parent check prevents another process from borrowing an unstarted ticket.
    if unsafe { libc::getppid() } as u32 == launch.controller_pid {
        if launch.durable {
            let record = load_record(launch)?;
            if let Some((pid, stored)) = recorded_controller(&record)? {
                let current = owner_state(pid)?
                    .filter(|(_, dead)| !*dead)
                    .ok_or("guardian_controller_unavailable")?
                    .0;
                if launch.controller_pid != pid || current != stored {
                    return Err("guardian_controller_birth_mismatch".into());
                }
            } else if launch.controller_pid != launch.owner_pid {
                return Err("guardian_controller_identity_missing".into());
            }
        }
        return Ok(true);
    }
    for _ in 0..20 {
        if ended.load(Ordering::Acquire) {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    Err("guardian_controller_parent_mismatch".into())
}
fn wait_for_resume(launch: &Launch, ended: &AtomicBool) -> Result<bool, String> {
    if !launch.resume_required {
        return Ok(!ended.load(Ordering::Acquire) && !live_owner_dead(launch)?);
    }
    use std::os::fd::FromRawFd;
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(4, &mut stat) } != 0
        || ![libc::S_IFIFO, libc::S_IFSOCK].contains(&(stat.st_mode & libc::S_IFMT))
    {
        return Err("guardian_resume_pipe_required".into());
    }
    let flags = unsafe { libc::fcntl(4, libc::F_GETFD) };
    if flags < 0 || unsafe { libc::fcntl(4, libc::F_SETFD, flags | libc::FD_CLOEXEC) } < 0 {
        return Err("guardian_resume_pipe_required".into());
    }
    let mut resume = unsafe { File::from_raw_fd(4) };
    loop {
        if ended.load(Ordering::Acquire) || live_owner_dead(launch)? {
            return Ok(false);
        }
        let mut poll = libc::pollfd {
            fd: 4,
            events: libc::POLLIN,
            revents: 0,
        };
        let ready = unsafe { libc::poll(&mut poll, 1, 20) };
        if ready < 0 {
            if std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err("guardian_resume_pipe_failed".into());
        }
        if ready > 0 {
            let mut byte = [0u8];
            match resume.read(&mut byte) {
                Ok(0) => return Ok(false),
                Ok(1) if byte[0] == 1 => return Ok(true),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                _ => return Err("guardian_resume_invalid".into()),
            }
        }
    }
}
#[cfg(target_os = "linux")]
fn children() -> Result<Vec<libc::pid_t>, String> {
    let own = std::process::id();
    let mut children = Vec::new();
    for entry in fs::read_dir("/proc").map_err(|_| "guardian_child_census_failed")? {
        let entry = entry.map_err(|_| "guardian_child_census_failed")?;
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<libc::pid_t>().ok())
        else {
            continue;
        };
        let text = match fs::read_to_string(entry.path().join("stat")) {
            Ok(text) => text,
            Err(e)
                if [
                    std::io::ErrorKind::NotFound,
                    std::io::ErrorKind::PermissionDenied,
                ]
                .contains(&e.kind()) =>
            {
                continue
            }
            Err(_) => return Err("guardian_child_census_failed".into()),
        };
        let Some(end) = text.rfind(')') else { continue };
        if text[end + 1..]
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse::<u32>().ok())
            == Some(own)
        {
            children.push(pid);
        }
    }
    Ok(children)
}
#[cfg(target_os = "linux")]
fn owned(launch: &Launch, ended: &AtomicBool) -> Result<i32, String> {
    use std::os::unix::process::CommandExt;
    prepare_kernel_ownership()?;
    if !controller_allowed(launch, ended)? {
        arm(launch, &initial_owner_birth(launch)?)?;
        let _ = close_attempt(launch);
        contained(launch);
        return Ok(137);
    }
    let birth = owner_birth(launch.owner_pid)?.ok_or("guardian_owner_unavailable")?;
    arm(launch, &birth)?;
    if !wait_for_resume(launch, ended)? {
        let _ = close_attempt(launch);
        contained(launch);
        return Ok(137);
    }
    target_may_start();
    let child = std::process::Command::new(&launch.executable)
        .args(&launch.args)
        .current_dir(&launch.cwd)
        .process_group(0)
        .stdin(std::process::Stdio::inherit())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit())
        .spawn();
    let child = match child {
        Ok(child) => child,
        Err(_) => {
            annotate_attempt(launch, json!({"targetLaunchFailed":true}));
            let _ = close_attempt(launch);
            // Command::spawn returns an error only after the exec-error child
            // has been reaped. No official target began executing.
            target_never_started(launch);
            contained(launch);
            return Err("guardian_target_spawn_failed".into());
        }
    };
    let root = child.id() as libc::pid_t;
    target_started(launch, child.id(), owner_birth(child.id()).ok().flatten());
    let _child = child;
    // SAFETY: only this helper's copies close. The CLI already inherited its
    // descriptors; retaining FD0 would conceal the real target's stdin EOF.
    unsafe {
        libc::close(0);
    }
    let mut root_exit = None;
    loop {
        let stopping = ended.load(Ordering::Acquire) || live_owner_dead(launch).unwrap_or(false);
        if stopping {
            for pid in children()? {
                // SAFETY: no other thread reaps children. These PIDs stay reserved
                // even if a listed process exits before it receives the signal.
                if unsafe { libc::kill(pid, libc::SIGKILL) } != 0
                    && std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
                {
                    return Err("guardian_child_stop_failed".into());
                }
            }
        }
        let mut status = 0;
        // SAFETY: waitpid writes this valid status and reaps only children,
        // including descendants adopted through PR_SET_CHILD_SUBREAPER.
        let pid = unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) };
        if pid > 0 {
            if pid == root {
                root_exit = Some(if libc::WIFEXITED(status) {
                    libc::WEXITSTATUS(status)
                } else {
                    128 + libc::WTERMSIG(status)
                });
                target_exited(launch, root_exit.unwrap_or(0));
            }
            continue;
        }
        if pid < 0 {
            match std::io::Error::last_os_error().raw_os_error() {
                Some(libc::EINTR) => continue,
                Some(libc::ECHILD) => {
                    let _ = close_attempt(launch);
                    contained(launch);
                    return Ok(if stopping {
                        137
                    } else {
                        root_exit.unwrap_or(0)
                    });
                }
                _ => return Err("guardian_child_wait_failed".into()),
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}
#[cfg(target_os = "macos")]
fn owned(launch: &Launch, ended: &AtomicBool) -> Result<i32, String> {
    macos::run_owned(launch, ended)
}
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn owned(_launch: &Launch, _ended: &AtomicBool) -> Result<i32, String> {
    Err("guardian_platform_unsupported".into())
}

pub(crate) fn run(path: &Path) -> Result<i32, String> {
    let launch = load_launch(path)?;
    setup_live()?;
    let result = (|| {
        let ended = owner_pipe()?;
        if launch.durable {
            let _guard = guard(&launch)?;
            load_record(&launch)?;
        }
        if path != Path::new("@6") {
            fs::remove_file(path).map_err(|_| "guardian_launch_unlink_failed")?;
            if let Some(parent) = path.parent() {
                File::open(parent)
                    .and_then(|f| f.sync_all())
                    .map_err(|_| "guardian_launch_unlink_failed")?;
            }
        }
        owned(&launch, &ended)
    })();
    if result.is_err() && !TARGET_MAY_START.load(Ordering::Acquire) {
        let _ = close_attempt(&launch);
        target_never_started(&launch);
        contained(&launch);
    }
    result
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Observe {
    format: String,
    workspace_root: PathBuf,
    state_base: PathBuf,
    custody: CustodyRef,
    #[serde(default)]
    seal_current: bool,
    #[serde(default)]
    attempt_id: Option<String>,
    #[serde(default)]
    process_identity: Option<String>,
}
pub(crate) fn observe(path: &Path) -> Result<Value, String> {
    let bytes = fs::read(path).map_err(|_| "guardian_observation_unavailable")?;
    if bytes.len() > 262_144 {
        return Err("guardian_observation_invalid".into());
    }
    let q: Observe = serde_json::from_slice(&bytes).map_err(|_| "guardian_observation_invalid")?;
    if q.format != "codevalanche.agent-turn-guardian-observe/v1"
        || q.custody.kind != "guardian"
        || !uuid(&q.custody.ticket)
        || q.custody.turn_id.is_empty()
        || q.custody.turn_id.len() > 64
        || q.custody.turn_id.starts_with('.')
        || !q
            .custody
            .turn_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        || !q.workspace_root.is_absolute()
        || !q.state_base.is_absolute()
    {
        return Err("guardian_observation_invalid".into());
    }
    let root = fs::canonicalize(&q.workspace_root).map_err(|_| "guardian_workspace_unavailable")?;
    let profile = fs::canonicalize(&q.state_base).map_err(|_| "guardian_profile_unavailable")?;
    if profile.starts_with(&root) {
        return Err("guardian_record_scope_invalid".into());
    }
    use sha2::{Digest, Sha256};
    let key = format!("{:x}", Sha256::digest(root.to_string_lossy().as_bytes()));
    let dir = profile.join("agent-turns").join(key).join("custody");
    let launch = Launch {
        durable: true,
        controller_pid: 0,
        resume_required: false,
        workspace_root: root.clone(),
        turn_id: q.custody.turn_id.clone(),
        binding: q.custody.binding,
        ticket: q.custody.ticket,
        owner_pid: 0,
        executable: PathBuf::new(),
        args: Vec::new(),
        cwd: root,
        record_path: dir.join(format!("{}.json", q.custody.turn_id)),
        proof_path: dir.join(format!("{}.closed.json", q.custody.turn_id)),
        attempt_id: String::new(),
        process_identity: String::new(),
    };
    let _guard = guard(&launch)?;
    let mut record = load_record(&launch)?;
    if !["prepared", "armed", "closed"]
        .iter()
        .any(|phase| record["phase"] == *phase)
    {
        return Err("guardian_record_state_uncontrolled".into());
    }
    let dead = owner_dead(&record)?;
    #[cfg(target_os = "macos")]
    macos::reconcile(&launch, &mut record, dead)?;
    let parent = unsafe { libc::getppid() } as u32;
    let own_parent = !dead && record["owner"]["pid"].as_u64() == Some(u64::from(parent));
    let native_controller = record["controllerPid"].as_u64() == Some(u64::from(parent))
        && record["controllerBirth"].as_str().is_some_and(|stored| {
            owner_state(parent)
                .ok()
                .flatten()
                .is_some_and(|(birth, dead)| !dead && birth == stored)
        });
    let attempts = record["attempts"]
        .as_array()
        .ok_or("guardian_record_invalid")?;
    let closed = attempts
        .iter()
        .all(|a| a["phase"] == "closed" && a["pid"].as_u64().is_some_and(|n| n > 0));
    let mut result = json!({"ok":true,"ownerDead":dead,"ownerPid":record["owner"]["pid"]});
    if q.attempt_id.is_some() != q.process_identity.is_some() {
        return Err("guardian_observation_invalid".into());
    }
    if let (Some(attempt), Some(identity)) = (q.attempt_id, q.process_identity) {
        if !uuid(&attempt) || !uuid(&identity) {
            return Err("guardian_observation_invalid".into());
        }
        result["attemptClosed"] = json!(attempts.iter().any(|a| a["attemptId"] == attempt
            && a["processIdentity"] == identity
            && a["phase"] == "closed"
            && a["pid"].as_u64().is_some_and(|n| n > 0)));
    }
    let retired_controller = controller_dead(&record)?;
    if record["phase"] != "closed"
        && closed
        && (dead || (q.seal_current && (own_parent || native_controller || retired_controller)))
    {
        seal(&launch, &mut record)?;
    }
    if record["phase"] == "closed" {
        // The durable sealed record already forbids future launches. A kill
        // between its publication and the certificate is safe to replay.
        match fs::symlink_metadata(&launch.proof_path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && closed => {
                seal(&launch, &mut record)?
            }
            Err(_) => return Err("guardian_closure_proof_unavailable".into()),
            Ok(meta)
                if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 1024 * 1024 =>
            {
                return Err("guardian_closure_proof_invalid".into())
            }
            Ok(_) => {}
        }
        let proof: Value = serde_json::from_slice(
            &fs::read(&launch.proof_path).map_err(|_| "guardian_closure_proof_unavailable")?,
        )
        .map_err(|_| "guardian_closure_proof_invalid")?;
        let expected = record["attempts"]
            .as_array()
            .ok_or("guardian_record_invalid")?
            .iter()
            .map(|a| json!({"attemptId":a["attemptId"],"processIdentity":a["processIdentity"]}))
            .collect::<Vec<_>>();
        if proof["format"] != "codevalanche.agent-turn-closure/v1"
            || proof["workspaceRoot"] != record["workspaceRoot"]
            || proof["turnId"] != record["turnId"]
            || proof["binding"] != record["binding"]
            || proof["ticket"] != record["ticket"]
            || proof["proofToken"] != record["ticket"]
            || proof["kind"] != "guardian"
            || proof["attempts"] != json!(expected)
            || !closed
        {
            return Err("guardian_closure_proof_invalid".into());
        }
        result["proofToken"] = record["ticket"].clone();
    }
    Ok(result)
}
pub(crate) fn owner_identity() -> Result<Value, String> {
    let pid = unsafe { libc::getppid() } as u32;
    let birth = owner_birth(pid)?.ok_or("guardian_owner_unavailable")?;
    Ok(json!({"pid":pid,"birth":birth}))
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_entry(args: &[std::ffi::OsString]) -> Option<Result<i32, String>> {
    macos::entry(args)
}

/// The CLI's working folder: the turn's root, or an agent checkout directly
/// under the root's `.creator-worktrees` (the app's Missions allow-list).
fn working_folder(root: &Path, cwd: &Path) -> bool {
    cwd == root || cwd.parent() == Some(root.join(".creator-worktrees").as_path())
}

#[cfg(test)]
mod working_folder_tests {
    use super::working_folder;
    use std::path::Path;

    #[test]
    fn the_cli_works_in_the_root_or_one_checkout_under_its_worktree_folder() {
        let root = Path::new("/w/project");
        assert!(working_folder(root, root));
        assert!(working_folder(root, Path::new("/w/project/.creator-worktrees/agent-1")));
        assert!(!working_folder(root, Path::new("/w/project/src")));
        assert!(!working_folder(root, Path::new("/w/project/.creator-worktrees")));
        assert!(!working_folder(root, Path::new("/w/project/.creator-worktrees/a/b")));
        assert!(!working_folder(root, Path::new("/w/other")));
    }
}
