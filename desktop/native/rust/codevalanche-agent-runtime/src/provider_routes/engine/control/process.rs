//! The OS side of the control plane's process: spawning it the way
//! `startCodevalancheManagedRustEngineControl` does (its own process group off
//! Windows, no console window on Windows, stdout drained, the last stderr
//! lines kept), asking whether a pid is alive
//! (`probeCodevalancheManagedLocalEngineLockOwnerLiveness`), and ending the tree
//! (`terminateCodevalancheManagedLocalEngineSidecarTree`, then the direct child).
use crate::provider_routes::engine::Lock;
#[cfg(not(target_os = "linux"))]
use codevalanche_fs_journal::process_start;
use std::{
    collections::{BTreeMap, VecDeque},
    io::{BufRead, BufReader, Read},
    path::Path,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};

/// `CODEVALANCHE_MANAGED_ENGINE_SIDECAR_STDERR_TAIL_LINES`.
pub const STDERR_TAIL_LINES: usize = 6;

/// `recordCodevalancheManagedLocalEngineSidecarStderrTail`: every non-blank
/// trimmed line of a chunk, the oldest dropped past six.
pub fn record_stderr_tail(tail: &mut VecDeque<String>, chunk: &str) {
    for line in chunk.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let trimmed = crate::provider_routes::engine::control::js_trim(line);
        if trimmed.is_empty() {
            continue;
        }
        tail.push_back(trimmed.to_owned());
        if tail.len() > STDERR_TAIL_LINES {
            tail.pop_front();
        }
    }
}

/// The child as the starter sees it.
pub trait ControlChild: Send {
    fn pid(&self) -> u32;
    /// `exitDescription`: `None` while it runs, else Node's wording.
    fn exit_description(&mut self) -> Option<String>;
    /// The kept stderr lines, oldest first.
    fn stderr_tail(&self) -> Vec<String>;
    /// `stopCodevalancheManagedLocalEngineSidecarProcess`: the group first
    /// (off Windows), the direct child when the group could not be reached.
    fn terminate(&mut self);
    /// The last resort after a grace period: SIGKILL to the group and child.
    fn kill(&mut self);
}

/// Starts the control plane. A test supplies its own.
pub trait Spawner: Send + Sync {
    fn spawn(&self, executable: &Path, cwd: &Path, env: &BTreeMap<String, String>) -> std::io::Result<Box<dyn ControlChild>>;
}

/// `spawn(executable, [], { cwd, detached: platform !== "win32", env,
/// windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })`.
pub struct StdSpawner;

impl Spawner for StdSpawner {
    fn spawn(&self, executable: &Path, cwd: &Path, env: &BTreeMap<String, String>) -> std::io::Result<Box<dyn ControlChild>> {
        let mut command = Command::new(executable);
        command.current_dir(cwd).env_clear().envs(env).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = codevalanche_platform::spawn_background(&mut command)?;
        let tail = Arc::new(Mutex::new(VecDeque::new()));
        let drained = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
        if let Some(mut stdout) = child.stdout.take() {
            std::thread::spawn(move || {
                let mut sink = [0u8; 4096];
                while matches!(stdout.read(&mut sink), Ok(n) if n > 0) {}
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let tail = Arc::clone(&tail);
            let drained = Arc::clone(&drained);
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stderr);
                let mut line = Vec::new();
                while matches!(reader.read_until(b'\n', &mut line), Ok(n) if n > 0) {
                    let chunk = String::from_utf8_lossy(&line).into_owned();
                    if let Ok(mut tail) = tail.lock() {
                        record_stderr_tail(&mut tail, &chunk);
                    }
                    line.clear();
                }
                let (done, ended) = &*drained;
                if let Ok(mut done) = done.lock() {
                    *done = true;
                }
                ended.notify_all();
            });
        } else {
            *drained.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = true;
        }
        Ok(Box::new(StdChild { child, tail, drained, exited: None }))
    }
}

struct StdChild {
    child: Child,
    tail: Arc<Mutex<VecDeque<String>>>,
    /// Set when the stderr pipe reached its end.
    drained: Arc<(Mutex<bool>, std::sync::Condvar)>,
    exited: Option<String>,
}

impl ControlChild for StdChild {
    fn pid(&self) -> u32 {
        self.child.id()
    }
    fn exit_description(&mut self) -> Option<String> {
        if self.exited.is_none() {
            if let Ok(Some(status)) = self.child.try_wait() {
                self.exited = Some(describe_exit(status));
            }
        }
        self.exited.clone()
    }
    fn stderr_tail(&self) -> Vec<String> {
        // An exited child's last words may still be in the pipe: give the
        // reader a moment to reach the end (a grandchild holding the pipe open
        // bounds this at one second).
        if self.exited.is_some() {
            let (done, ended) = &*self.drained;
            if let Ok(guard) = done.lock() {
                let _ = ended.wait_timeout_while(guard, Duration::from_secs(1), |done| !*done);
            }
        }
        self.tail.lock().map(|tail| tail.iter().cloned().collect()).unwrap_or_default()
    }
    fn terminate(&mut self) {
        if self.exit_description().is_some() {
            return;
        }
        if !terminate_group(self.child.id(), false) {
            let _ = signal_child(&mut self.child, false);
        }
    }
    fn kill(&mut self) {
        if self.exit_description().is_some() {
            return;
        }
        terminate_group(self.child.id(), true);
        let _ = signal_child(&mut self.child, true);
        let _ = self.child.try_wait();
    }
}

/// Node's `exited with signal SIGTERM` / `exited with code 1`.
fn describe_exit(status: std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return format!("exited with signal {}", signal_name(signal));
        }
    }
    match status.code() {
        Some(code) => format!("exited with code {code}"),
        None => "exited with code null".to_owned(),
    }
}

#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    match signal {
        libc::SIGHUP => "SIGHUP".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGQUIT => "SIGQUIT".into(),
        libc::SIGILL => "SIGILL".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGFPE => "SIGFPE".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGPIPE => "SIGPIPE".into(),
        libc::SIGTERM => "SIGTERM".into(),
        libc::SIGBUS => "SIGBUS".into(),
        other => other.to_string(),
    }
}

#[cfg(unix)]
fn signal_child(child: &mut Child, hard: bool) -> std::io::Result<()> {
    if hard {
        return child.kill();
    }
    let pid = i32::try_from(child.id()).map_err(|_| std::io::Error::other("pid"))?;
    // SAFETY: plain kill(2) on our own direct child, which `Child` keeps unreaped.
    if unsafe { libc::kill(pid, libc::SIGTERM) } == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}
#[cfg(not(unix))]
fn signal_child(child: &mut Child, _hard: bool) -> std::io::Result<()> {
    child.kill()
}

/// `terminateCodevalancheManagedLocalEngineSidecarTree`: off Windows, SIGTERM
/// (or SIGKILL) to the whole group the child leads. A pid that cannot name a
/// group (0, 1, out of range) is refused; ESRCH counts as reached.
#[cfg(unix)]
pub fn terminate_group(pid: u32, hard: bool) -> bool {
    let Ok(pid) = i32::try_from(pid) else { return false };
    if pid <= 1 {
        return false;
    }
    let signal = if hard { libc::SIGKILL } else { libc::SIGTERM };
    // SAFETY: kill(2) with a negative pid signals the group `pid` leads; the
    // guard above keeps it from ever naming this process's own group (0).
    if unsafe { libc::kill(-pid, signal) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}
#[cfg(not(unix))]
pub fn terminate_group(_pid: u32, _hard: bool) -> bool {
    false
}

/// `CodevalancheManagedLocalEngineOwnerLiveness`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Liveness {
    Alive,
    Dead,
    Unknown,
}
impl Liveness {
    pub fn as_str(self) -> &'static str {
        match self {
            Liveness::Alive => "alive",
            Liveness::Dead => "dead",
            Liveness::Unknown => "unknown",
        }
    }
}

/// `probeCodevalancheManagedLocalEngineLockOwnerLiveness`: signal 0. ESRCH is
/// gone, EPERM is alive (someone else's), anything else unknown. This
/// process's own pid is alive; a pid that cannot name a process is unknown.
pub fn liveness(pid: f64) -> Liveness {
    if pid.fract() != 0.0 || !(2.0..=9_007_199_254_740_991.0).contains(&pid) {
        return Liveness::Unknown;
    }
    if pid == f64::from(std::process::id()) {
        return Liveness::Alive;
    }
    os_liveness(pid)
}

/// The liveness of the engine that wrote this lock. After a crash its number may belong to another
/// program, which kept the lock, and the local models with it, for as long as it ran.
pub fn owner_liveness(lock: &Lock) -> Liveness {
    let seen = liveness(lock.pid);
    match u32::try_from(lock.pid as u64) {
        Ok(pid) if seen == Liveness::Alive && is_a_stranger(pid, lock) => Liveness::Dead,
        _ => seen,
    }
}

/// Linux counts a process start from a clock that may be moved while the engine runs, for hours.
/// Which program runs does not change: another executable is not the engine, nor is a program of
/// another user that does not let its executable be read.
#[cfg(target_os = "linux")]
fn is_a_stranger(pid: u32, lock: &Lock) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    // An engine whose file an update replaced still runs, under its name with this mark.
    let name = |executable: &str| executable.trim_end_matches(" (deleted)").to_owned();
    if let Ok(runs) = std::fs::read_link(format!("/proc/{pid}/exe")) {
        return name(&runs.to_string_lossy()) != name(&lock.executable);
    }
    let owner = |path: &str| std::fs::metadata(path).ok().map(|seen| seen.uid());
    let theirs = owner(&format!("/proc/{pid}"));
    theirs.is_some() && theirs != owner("/proc/self")
}

/// Windows keeps the moment itself: one that started after the engine did is not the engine.
#[cfg(not(target_os = "linux"))]
fn is_a_stranger(pid: u32, lock: &Lock) -> bool {
    !process_start::may_have_written(pid, None, lock.process_started_at_ms as i64)
}

#[cfg(unix)]
fn os_liveness(pid: f64) -> Liveness {
    let Ok(pid) = i32::try_from(pid as i64) else { return Liveness::Dead };
    // SAFETY: signal 0 asks the kernel and delivers nothing.
    if unsafe { libc::kill(pid, 0) } == 0 {
        return Liveness::Alive;
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(code) if code == libc::ESRCH => Liveness::Dead,
        Some(code) if code == libc::EPERM => Liveness::Alive,
        _ => Liveness::Unknown,
    }
}

/// libuv's `uv_kill(pid, 0)` on Windows: OpenProcess, then the exit code.
#[cfg(windows)]
fn os_liveness(pid: f64) -> Liveness {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, STILL_ACTIVE},
        System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION},
    };
    let Ok(pid) = u32::try_from(pid as i64) else { return Liveness::Dead };
    // SAFETY: OpenProcess with a query-only right; the handle is closed below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        // SAFETY: reads this thread's last error.
        return match unsafe { GetLastError() } {
            ERROR_INVALID_PARAMETER => Liveness::Dead,
            ERROR_ACCESS_DENIED => Liveness::Alive,
            _ => Liveness::Unknown,
        };
    }
    let mut code = 0u32;
    // SAFETY: `handle` is a live process handle and `code` a writable u32.
    let read = unsafe { GetExitCodeProcess(handle, &mut code) };
    // SAFETY: closes the handle opened above exactly once.
    unsafe { CloseHandle(handle) };
    if read == 0 {
        Liveness::Unknown
    } else if code == STILL_ACTIVE as u32 {
        Liveness::Alive
    } else {
        Liveness::Dead
    }
}

#[cfg(not(any(unix, windows)))]
fn os_liveness(_pid: f64) -> Liveness {
    Liveness::Unknown
}
