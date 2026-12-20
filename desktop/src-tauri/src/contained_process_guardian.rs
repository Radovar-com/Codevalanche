//! Piped native ownership backed by the shipped Unix guardian. The provider's
//! stdout is data; only the separate inherited capability channel can attest
//! target identity or complete descendant containment.
use super::{ContainmentError, ContainmentVerificationError};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs::File,
    io::{BufRead, BufReader, Write},
    net::Shutdown,
    os::fd::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd},
    os::unix::{net::UnixStream, process::CommandExt},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

#[derive(Default)]
struct LiveState {
    target_pid: Option<u32>,
    exit_code: Option<u32>,
    contained: bool,
    failed: bool,
    launch_failed: bool,
}
struct Shared {
    state: Mutex<LiveState>,
    changed: Condvar,
}
/// Live guardians by process identity, so a read-only closure query that only
/// carries the identity (as the Windows named Job does) reaches the exact
/// guardian this owner launched. Weak: the registry never extends a lifetime.
static LIVE_GUARDIANS: std::sync::OnceLock<Mutex<BTreeMap<uuid::Uuid, (std::sync::Weak<Shared>, u32)>>> =
    std::sync::OnceLock::new();
fn live_guardians() -> std::sync::MutexGuard<'static, BTreeMap<uuid::Uuid, (std::sync::Weak<Shared>, u32)>> {
    LIVE_GUARDIANS
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Read-only emptiness proof for a live guardian-owned turn. The guardian is
/// a child subreaper and session leader: every descendant of the CLI, also one
/// that double-forks or leaves the process group, is re-parented to it, and it
/// reports `contained` only after waitpid(-1) returns ECHILD. This never
/// signals anything; a live member stays `Unconfirmed`.
pub(super) fn verify_empty(
    identity: uuid::Uuid,
    root_pid: u32,
    timeout: Duration,
) -> Result<super::ContainmentReceipt, ContainmentVerificationError> {
    let (shared, guardian_pid) = {
        let registry = live_guardians();
        let (weak, guardian_pid) = registry
            .get(&identity)
            .ok_or(ContainmentVerificationError::Unsupported)?;
        (
            weak.upgrade().ok_or(ContainmentVerificationError::Unavailable)?,
            *guardian_pid,
        )
    };
    let deadline = Instant::now() + timeout.min(Duration::from_secs(5));
    let mut state = shared
        .state
        .lock()
        .map_err(|_| ContainmentVerificationError::Unavailable)?;
    // The caller names the CLI it resumed (or the guardian before resume);
    // any other PID is not this containment.
    if root_pid != guardian_pid && state.target_pid != Some(root_pid) {
        return Err(ContainmentVerificationError::Unavailable);
    }
    loop {
        if state.contained {
            return Ok(super::ContainmentReceipt { identity, root_pid });
        }
        if state.failed {
            // The guardian's capability channel broke before it attested an
            // empty tree: nothing can confirm the descendants are gone.
            return Err(ContainmentVerificationError::Unavailable);
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(ContainmentVerificationError::Unconfirmed);
        }
        state = shared
            .changed
            .wait_timeout(state, left)
            .map_err(|_| ContainmentVerificationError::Unavailable)?
            .0;
    }
}

pub(super) struct GuardianChild {
    process: Option<Child>,
    owner: Option<UnixStream>,
    resume: Option<UnixStream>,
    shared: Arc<Shared>,
    pub(super) identity: uuid::Uuid,
}
pub(super) struct GuardianPipes {
    pub child: GuardianChild,
    pub stdin: File,
    pub stdout: File,
    pub stderr: File,
}

fn spawn_error(error: impl std::fmt::Display) -> ContainmentError {
    ContainmentError::Spawn(error.to_string())
}
fn high_descriptor(stream: &UnixStream) -> Result<OwnedFd, ContainmentError> {
    // SAFETY: fcntl duplicates an owned live descriptor; a successful new fd is
    // uniquely transferred into OwnedFd and never exposed to provider code.
    let fd = unsafe { libc::fcntl(stream.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 7) };
    if fd < 0 {
        return Err(spawn_error(std::io::Error::last_os_error()));
    }
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}
fn read_frames(stream: UnixStream, shared: Arc<Shared>, attempt: String, identity: String) {
    let reader = BufReader::new(stream);
    for line in reader.lines() {
        let Ok(line) = line else { break };
        if line.len() > 64 * 1024 {
            break;
        }
        let Ok(frame) = serde_json::from_str::<Value>(&line) else {
            break;
        };
        if frame["format"] != "codevalanche.agent-turn-guardian-live/v1"
            || frame["attemptId"] != attempt
            || frame["processIdentity"] != identity
        {
            break;
        }
        let Ok(mut state) = shared.state.lock() else {
            return;
        };
        match frame["event"].as_str() {
            Some("targetStarted") => {
                if let Some(pid) = frame["pid"]
                    .as_u64()
                    .and_then(|pid| u32::try_from(pid).ok())
                    .filter(|pid| *pid > 0)
                {
                    state.target_pid = Some(pid);
                } else {
                    state.failed = true;
                }
            }
            Some("targetExited") => {
                if let Some(code) = frame["exitCode"]
                    .as_u64()
                    .and_then(|code| u32::try_from(code).ok())
                {
                    state.exit_code = Some(code);
                } else {
                    state.failed = true;
                }
            }
            Some("contained") => state.contained = true,
            Some("targetLaunchFailed")
                if frame["noTargetStarted"] == true && state.target_pid.is_none() =>
            {
                state.launch_failed = true
            }
            _ => {
                state.failed = true;
            }
        }
        shared.changed.notify_all();
        if state.failed {
            return;
        }
    }
    if let Ok(mut state) = shared.state.lock() {
        if !state.contained {
            state.failed = true;
        }
        shared.changed.notify_all();
    }
}

pub(super) fn create(
    helper: &Path,
    launch: &Value,
    env: &BTreeMap<String, String>,
) -> Result<GuardianPipes, ContainmentError> {
    let identity = launch["processIdentity"]
        .as_str()
        .and_then(|v| uuid::Uuid::parse_str(v).ok())
        .ok_or_else(|| spawn_error("guardian_identity_invalid"))?;
    let attempt = launch["attemptId"]
        .as_str()
        .and_then(|v| uuid::Uuid::parse_str(v).ok())
        .ok_or_else(|| spawn_error("guardian_attempt_invalid"))?;
    if launch["format"] != "codevalanche.agent-turn-guardian-launch/v1" {
        return Err(spawn_error("guardian_launch_format_invalid"));
    }
    let mut body = launch.clone();
    body["resumeRequired"] = Value::Bool(true);
    let bytes = serde_json::to_vec(&body).map_err(spawn_error)?;
    let (owner, child_owner) = UnixStream::pair().map_err(spawn_error)?;
    let (resume, child_resume) = UnixStream::pair().map_err(spawn_error)?;
    let (events, child_events) = UnixStream::pair().map_err(spawn_error)?;
    let (mut launch_writer, child_launch) = UnixStream::pair().map_err(spawn_error)?;
    let inherited = [
        high_descriptor(&child_owner)?,
        high_descriptor(&child_resume)?,
        high_descriptor(&child_events)?,
        high_descriptor(&child_launch)?,
    ];
    let descriptors = inherited.each_ref().map(AsRawFd::as_raw_fd);
    let mut command = Command::new(helper);
    command
        .arg("--agent-turn-guardian")
        .arg("@6")
        .env_clear()
        .envs(env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(cwd) = launch["cwd"].as_str() {
        command.current_dir(cwd);
    }
    // SAFETY: the child closure only performs async-signal-safe descriptor
    // duplication/session creation, using parent-owned fds held until spawn.
    unsafe {
        command.pre_exec(move || {
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            for (source, target) in descriptors.into_iter().zip([3, 4, 5, 6]) {
                if libc::dup2(source, target) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
            }
            Ok(())
        });
    }
    let result = command.spawn();
    drop(command);
    drop(inherited);
    drop(child_owner);
    drop(child_resume);
    drop(child_events);
    drop(child_launch);
    let mut process = match result {
        Ok(child) => child,
        Err(error) => return Err(spawn_error(error)),
    };
    if let Err(error) = launch_writer.write_all(&bytes) {
        drop(owner);
        drop(resume);
        let _ = process.wait();
        return Err(spawn_error(error));
    }
    drop(launch_writer);
    let stdin = process
        .stdin
        .take()
        .ok_or_else(|| spawn_error("guardian_stdin_missing"))?;
    let stdout = process
        .stdout
        .take()
        .ok_or_else(|| spawn_error("guardian_stdout_missing"))?;
    let stderr = process
        .stderr
        .take()
        .ok_or_else(|| spawn_error("guardian_stderr_missing"))?;
    let shared = Arc::new(Shared {
        state: Mutex::new(LiveState::default()),
        changed: Condvar::new(),
    });
    let reader_state = shared.clone();
    let expected_identity = identity.to_string();
    let expected_attempt = attempt.to_string();
    std::thread::spawn(move || {
        read_frames(events, reader_state, expected_attempt, expected_identity)
    });
    live_guardians().insert(identity, (Arc::downgrade(&shared), process.id()));
    // SAFETY: each std Child pipe is consumed, transferring its unique fd once.
    let (stdin, stdout, stderr) = unsafe {
        (
            File::from_raw_fd(stdin.into_raw_fd()),
            File::from_raw_fd(stdout.into_raw_fd()),
            File::from_raw_fd(stderr.into_raw_fd()),
        )
    };
    Ok(GuardianPipes {
        child: GuardianChild {
            process: Some(process),
            owner: Some(owner),
            resume: Some(resume),
            shared,
            identity,
        },
        stdin,
        stdout,
        stderr,
    })
}
impl GuardianChild {
    pub(super) fn initial_pid(&self) -> u32 {
        self.process.as_ref().map_or(0, Child::id)
    }
    pub(super) fn resume(&mut self) -> Result<u32, ContainmentError> {
        if let Some(mut resume) = self.resume.take() {
            resume.write_all(&[1]).map_err(spawn_error)?;
        }
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut state = self
            .shared
            .state
            .lock()
            .map_err(|_| spawn_error("guardian_state_unavailable"))?;
        loop {
            if let Some(pid) = state.target_pid {
                return Ok(pid);
            }
            if state.launch_failed {
                return Err(spawn_error("guardian_target_launch_failed"));
            }
            if state.failed || state.contained {
                return Err(spawn_error("guardian_target_start_unconfirmed"));
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(spawn_error("guardian_target_start_timeout"));
            }
            state = self
                .shared
                .changed
                .wait_timeout(state, left)
                .map_err(|_| spawn_error("guardian_state_unavailable"))?
                .0;
        }
    }
    pub(super) fn never_started_confirmed(&self) -> bool {
        self.shared.state.lock().is_ok_and(|state| {
            state.launch_failed && state.contained && state.target_pid.is_none() && !state.failed
        })
    }
    pub(super) fn exit_code(&self) -> Option<u32> {
        self.shared
            .state
            .lock()
            .ok()
            .and_then(|state| state.exit_code)
    }
    pub(super) fn terminate(&mut self) {
        if let Some(owner) = self.owner.take() {
            let _ = owner.shutdown(Shutdown::Both);
        }
        self.resume.take();
    }
    pub(super) fn stop(&mut self, timeout: Duration) -> Result<(), ContainmentVerificationError> {
        self.terminate();
        let deadline = Instant::now() + timeout;
        let mut state = self
            .shared
            .state
            .lock()
            .map_err(|_| ContainmentVerificationError::Unavailable)?;
        loop {
            if state.contained {
                return Ok(());
            }
            if state.failed {
                return Err(ContainmentVerificationError::Unconfirmed);
            }
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(ContainmentVerificationError::Unconfirmed);
            }
            state = self
                .shared
                .changed
                .wait_timeout(state, left)
                .map_err(|_| ContainmentVerificationError::Unavailable)?
                .0;
        }
    }
}
impl Drop for GuardianChild {
    fn drop(&mut self) {
        {
            let mut registry = live_guardians();
            if registry
                .get(&self.identity)
                .is_some_and(|(weak, _)| std::ptr::eq(weak.as_ptr(), Arc::as_ptr(&self.shared)))
            {
                registry.remove(&self.identity);
            }
        }
        self.terminate();
        if let Some(mut child) = self.process.take() {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
        }
    }
}
