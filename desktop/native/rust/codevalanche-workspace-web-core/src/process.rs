use crate::{ProjectsError, WebResult};
use std::{
    collections::BTreeMap,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
#[derive(Clone)]
pub struct CommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub input: Vec<u8>,
    pub timeout_ms: u64,
    /// `timeout_ms` counts from the last thing the command said, not from its
    /// start: for a transfer that reports its progress.
    pub ends_on_silence: bool,
    pub max_output: usize,
}
impl CommandSpec {
    pub fn new(program: impl Into<PathBuf>, cwd: impl Into<PathBuf>) -> Self {
        Self {
            program: program.into(),
            args: vec![],
            cwd: cwd.into(),
            env: BTreeMap::new(),
            input: vec![],
            timeout_ms: 30_000,
            ends_on_silence: false,
            max_output: 8 * 1024 * 1024,
        }
    }
}
#[derive(Clone, Debug)]
pub struct CommandOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}
/// An OS-backed proof of ownership of the server side of a held TCP stream.
pub struct ConnectedPeerProof(Arc<dyn Fn(&TcpStream) -> bool + Send + Sync>);

impl ConnectedPeerProof {
    pub fn matches(&self, stream: &TcpStream) -> bool {
        (self.0)(stream)
    }
}

/// Static Preview serves inside this process. On Windows verify the connected
/// peer as well as retaining the listener throughout the launch.
#[cfg(windows)]
pub fn in_process_peer_proof() -> ConnectedPeerProof {
    ConnectedPeerProof(Arc::new(|stream| {
        connected_peer_windows::server_pid(stream) == Some(std::process::id())
    }))
}

#[cfg(windows)]
#[path = "process/connected_peer_windows.rs"]
mod connected_peer_windows;

pub trait RunningProcess: Send {
    fn id(&self) -> u32;
    fn try_wait(&mut self) -> WebResult<Option<i32>>;
    fn stop(&mut self) -> WebResult<()>;
    fn connected_peer_proof(&self) -> Option<ConnectedPeerProof> {
        None
    }
}
pub trait ProcessService: Send + Sync {
    fn run(&self, spec: &CommandSpec, cancelled: &AtomicBool) -> WebResult<CommandOutput>;
    fn spawn(&self, spec: &CommandSpec, log_path: &Path) -> WebResult<Box<dyn RunningProcess>>;
}
pub struct NativeProcessService;
fn error(code: &str, message: &str) -> ProjectsError {
    ProjectsError::new(502, code, message)
}
fn command(spec: &CommandSpec) -> WebResult<Command> {
    if !spec.program.is_absolute()
        || !spec.cwd.is_absolute()
        || spec.args.iter().any(|s| s.contains('\0'))
    {
        return Err(error(
            "process_request_invalid",
            "A native command requires absolute executable and working-directory paths.",
        ));
    }
    if !spec.cwd.is_dir() {
        return Err(error(
            "process_cwd_missing",
            "The command working directory is unavailable.",
        ));
    }
    let program = std::fs::canonicalize(&spec.program).map_err(|_| {
        error(
            "process_spawn_failed",
            "The approved executable is unavailable.",
        )
    })?;
    if !program.is_file() {
        return Err(error(
            "process_spawn_failed",
            "The approved executable is not a file.",
        ));
    }
    let mut command = Command::new(program);
    command
        .args(&spec.args)
        .current_dir(&spec.cwd)
        .env_clear()
        .envs(&spec.env);
    Ok(command)
}
struct OwnedProcess {
    child: Child,
    containment: containment::Containment,
    ended: Option<i32>,
    log_readers: Vec<thread::JoinHandle<()>>,
}
impl OwnedProcess {
    fn launch(command: &mut Command) -> WebResult<Self> {
        let (child, containment) = containment::spawn(command)?;
        Ok(Self {
            child,
            containment,
            ended: None,
            log_readers: vec![],
        })
    }
    fn collect_descendants(&self) {
        self.containment.terminate();
    }
    fn terminate(&mut self) {
        self.collect_descendants();
        if self.ended.is_none() {
            let _ = self.child.kill();
            if let Ok(status) = self.child.wait() {
                self.ended = Some(status.code().unwrap_or(-1));
            }
        }
        for reader in self.log_readers.drain(..) {
            let _ = reader.join();
        }
    }
}
impl Drop for OwnedProcess {
    fn drop(&mut self) {
        self.terminate();
    }
}
impl RunningProcess for OwnedProcess {
    fn id(&self) -> u32 {
        self.child.id()
    }
    fn try_wait(&mut self) -> WebResult<Option<i32>> {
        if let Some(code) = self.ended {
            return Ok(Some(code));
        }
        match self.child.try_wait() {
            Ok(Some(status)) => {
                self.collect_descendants();
                let code = status.code().unwrap_or(-1);
                self.ended = Some(code);
                Ok(Some(code))
            }
            Ok(None) => Ok(None),
            Err(_) => Err(error(
                "process_io_failed",
                "The owned process state could not be read.",
            )),
        }
    }
    fn stop(&mut self) -> WebResult<()> {
        self.terminate();
        Ok(())
    }
    #[cfg(windows)]
    fn connected_peer_proof(&self) -> Option<ConnectedPeerProof> {
        Some(self.containment.connected_peer_proof())
    }
}
fn capture(
    mut pipe: impl Read + Send + 'static,
    total: Arc<AtomicUsize>,
    overflow: Arc<AtomicBool>,
    limit: usize,
    heard: Arc<Mutex<Instant>>,
) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut out = Vec::new();
        let mut chunk = [0u8; 8192];
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    *heard.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
                    let prior = total.fetch_add(n, Ordering::AcqRel);
                    let allowed = limit.saturating_sub(prior).min(n);
                    out.extend_from_slice(&chunk[..allowed]);
                    if prior.saturating_add(n) > limit {
                        overflow.store(true, Ordering::Release)
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        out
    })
}
struct LogSink {
    file: File,
    limit: usize,
}
impl LogSink {
    fn append(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        self.file.seek(SeekFrom::End(0))?;
        self.file.write_all(bytes)?;
        let size = self.file.metadata()?.len() as usize;
        if size > self.limit {
            let keep = (self.limit / 8).min(1024 * 1024);
            let start = size.saturating_sub(keep);
            self.file.seek(SeekFrom::Start(start as u64))?;
            let mut tail = Vec::new();
            self.file.read_to_end(&mut tail)?;
            if start > 0 {
                if let Some(end) = tail.iter().position(|b| *b == b'\n') {
                    tail.drain(..=end);
                }
            }
            let prefix = b"[earlier preview output trimmed]\n";
            let max_tail = self.limit.saturating_sub(prefix.len());
            if tail.len() > max_tail {
                tail.drain(..tail.len() - max_tail);
            }
            self.file.set_len(0)?;
            self.file.seek(SeekFrom::Start(0))?;
            self.file
                .write_all(&prefix[..prefix.len().min(self.limit)])?;
            self.file.write_all(&tail)?;
        }
        Ok(())
    }
}
fn log_pipe(
    mut pipe: impl Read + Send + 'static,
    sink: Arc<Mutex<LogSink>>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let mut pending = Vec::new();
        let mut bytes = [0u8; 8192];
        loop {
            let n = match pipe.read(&mut bytes) {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            pending.extend_from_slice(&bytes[..n]);
            let mut text = Vec::new();
            loop {
                match std::str::from_utf8(&pending) {
                    Ok(_) => {
                        text.extend_from_slice(&pending);
                        pending.clear();
                        break;
                    }
                    Err(e) => {
                        let valid = e.valid_up_to();
                        text.extend_from_slice(&pending[..valid]);
                        if let Some(invalid) = e.error_len() {
                            text.extend_from_slice("�".as_bytes());
                            pending.drain(..valid + invalid);
                        } else {
                            pending.drain(..valid);
                            break;
                        }
                    }
                }
            }
            if let Ok(mut log) = sink.lock() {
                let _ = log.append(&text);
            }
        }
        if let Ok(mut log) = sink.lock() {
            if !pending.is_empty() {
                let _ = log.append(String::from_utf8_lossy(&pending).as_bytes());
            }
            let _ = log.append(b"\n");
        }
    })
}
impl ProcessService for NativeProcessService {
    fn run(&self, spec: &CommandSpec, cancelled: &AtomicBool) -> WebResult<CommandOutput> {
        if cancelled.load(Ordering::Acquire) {
            return Err(error(
                "process_cancelled",
                "The native command was cancelled.",
            ));
        }
        let deadline = Instant::now()
            .checked_add(Duration::from_millis(spec.timeout_ms))
            .ok_or_else(|| {
                error(
                    "process_timed_out",
                    "The native command deadline is invalid.",
                )
            })?;
        let mut command = command(spec)?;
        command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .stdin(if spec.input.is_empty() {
                Stdio::null()
            } else {
                Stdio::piped()
            });
        let mut process = OwnedProcess::launch(&mut command)?;
        let heard = Arc::new(Mutex::new(Instant::now()));
        let total = Arc::new(AtomicUsize::new(0));
        let overflow = Arc::new(AtomicBool::new(false));
        let stdout = capture(
            process
                .child
                .stdout
                .take()
                .ok_or_else(|| error("process_io_failed", "Native stdout is unavailable."))?,
            total.clone(),
            overflow.clone(),
            spec.max_output,
            heard.clone(),
        );
        let stderr = capture(
            process
                .child
                .stderr
                .take()
                .ok_or_else(|| error("process_io_failed", "Native stderr is unavailable."))?,
            total,
            overflow.clone(),
            spec.max_output,
            heard.clone(),
        );
        let writer = process.child.stdin.take().map(|mut pipe| {
            let input = spec.input.clone();
            thread::spawn(move || {
                let _ = pipe.write_all(&input);
            })
        });
        let mut failure = None;
        let mut exit_code = None;
        loop {
            if overflow.load(Ordering::Acquire) {
                failure = Some(error(
                    "process_output_limit",
                    "The native command exceeded its output limit.",
                ));
                break;
            }
            if cancelled.load(Ordering::Acquire) {
                failure = Some(error(
                    "process_cancelled",
                    "The native command was cancelled.",
                ));
                break;
            }
            let expired = if spec.ends_on_silence {
                heard.lock().unwrap_or_else(|e| e.into_inner()).elapsed() >= Duration::from_millis(spec.timeout_ms)
            } else {
                Instant::now() >= deadline
            };
            if expired {
                failure = Some(error(
                    "process_timed_out",
                    "The native command did not finish before its deadline.",
                ));
                break;
            }
            match process.child.try_wait() {
                Ok(Some(status)) => {
                    exit_code = status.code();
                    process.ended = Some(status.code().unwrap_or(-1));
                    process.collect_descendants();
                    break;
                }
                Ok(None) => thread::sleep(Duration::from_millis(5)),
                Err(_) => {
                    failure = Some(error(
                        "process_io_failed",
                        "The native command could not be collected.",
                    ));
                    break;
                }
            }
        }
        process.terminate();
        let stdout = stdout.join().unwrap_or_default();
        let stderr = stderr.join().unwrap_or_default();
        if let Some(writer) = writer {
            let _ = writer.join();
        }
        if overflow.load(Ordering::Acquire) {
            return Err(error(
                "process_output_limit",
                "The native command exceeded its output limit.",
            ));
        }
        if let Some(e) = failure {
            return Err(e);
        }
        Ok(CommandOutput {
            exit_code,
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
        })
    }
    fn spawn(&self, spec: &CommandSpec, log_path: &Path) -> WebResult<Box<dyn RunningProcess>> {
        if !log_path.is_absolute() {
            return Err(error(
                "process_log_invalid",
                "The preview log path must be absolute.",
            ));
        }
        let parent = log_path.parent().ok_or_else(|| {
            error(
                "process_log_invalid",
                "The preview log has no parent directory.",
            )
        })?;
        codevalanche_projects::fs::assert_physical_directory(parent)?;
        if let Ok(metadata) = std::fs::symlink_metadata(log_path) {
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                return Err(error(
                    "process_log_invalid",
                    "The preview log must be a plain file.",
                ));
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if metadata.file_attributes() & 0x400 != 0 {
                    return Err(error(
                        "process_log_invalid",
                        "The preview log must not be a reparse point.",
                    ));
                }
            }
        }
        let log = codevalanche_fs_atomic::atomic::open_with_options(log_path, |options| {
            options.create(true).write(true).read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NOFOLLOW).mode(0o600);
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.custom_flags(0x0020_0000);
            }
        })?;
        let sink = Arc::new(Mutex::new(LogSink {
            file: log,
            limit: spec.max_output.max(64),
        }));
        let mut command = command(spec)?;
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut process = OwnedProcess::launch(&mut command)?;
        if let Some(stdout) = process.child.stdout.take() {
            process.log_readers.push(log_pipe(stdout, sink.clone()));
        }
        if let Some(stderr) = process.child.stderr.take() {
            process.log_readers.push(log_pipe(stderr, sink));
        }
        Ok(Box::new(process))
    }
}
#[cfg(unix)]
mod containment {
    use super::*;
    use std::os::unix::process::CommandExt;
    pub(super) struct Containment {
        group: i32,
    }
    pub(super) fn spawn(command: &mut Command) -> WebResult<(Child, Containment)> {
        command.process_group(0);
        let child = command.spawn().map_err(|_| {
            error(
                "process_spawn_failed",
                "The native command could not be started.",
            )
        })?;
        let group = i32::try_from(child.id()).map_err(|_| {
            error(
                "process_containment_failed",
                "The process group could not be established.",
            )
        })?;
        Ok((child, Containment { group }))
    }
    impl Containment {
        pub(super) fn terminate(&self) {
            if self.group > 0 {
                // SAFETY: group is the dedicated process group created for this owned child, never a global name lookup.
                unsafe {
                    libc::kill(-self.group, libc::SIGKILL);
                }
            }
        }
    }
}
#[cfg(windows)]
mod containment {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD,
                THREADENTRY32,
            },
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::{
                GetProcessIdOfThread, OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED,
                THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
            },
        },
    };
    struct Handle(HANDLE);
    impl Drop for Handle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                // SAFETY: this RAII wrapper exclusively owns the validated kernel handle.
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }
    pub(super) struct Containment {
        job: Arc<OwnedHandle>,
    }
    impl Containment {
        pub(super) fn terminate(&self) {
            // SAFETY: the owned job was assigned only this command tree and remains live.
            unsafe {
                TerminateJobObject(self.job.as_raw_handle() as HANDLE, 1);
            }
        }
        pub(super) fn connected_peer_proof(&self) -> ConnectedPeerProof {
            let job = Arc::downgrade(&self.job);
            ConnectedPeerProof(Arc::new(move |stream| {
                job.upgrade().is_some_and(|job| {
                    connected_peer_windows::belongs_to_job(stream, job.as_raw_handle() as HANDLE)
                })
            }))
        }
    }
    fn failed() -> ProjectsError {
        error(
            "process_containment_failed",
            "The native command could not be isolated in its owned job.",
        )
    }
    pub(super) fn spawn(command: &mut Command) -> WebResult<(Child, Containment)> {
        // SAFETY: null name/security pointers request a new private unnamed job.
        let raw_job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if raw_job.is_null() {
            return Err(failed());
        }
        // SAFETY: CreateJobObjectW returned a live, newly owned handle.
        let job = unsafe { OwnedHandle::from_raw_handle(raw_job.cast()) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: initialized limits record, matching class/length, and live owned job handle.
        if unsafe {
            SetInformationJobObject(
                raw_job,
                JobObjectExtendedLimitInformation,
                std::ptr::addr_of!(limits).cast(),
                std::mem::size_of_val(&limits) as u32,
            )
        } == 0
        {
            return Err(failed());
        }
        command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        let mut child = command.spawn().map_err(|_| {
            error(
                "process_spawn_failed",
                "The native command could not be started.",
            )
        })?;
        // SAFETY: child is still suspended; its process handle and this job remain owned/live.
        if unsafe { AssignProcessToJobObject(raw_job, child.as_raw_handle() as HANDLE) } == 0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(failed());
        }
        let result = resume(child.id());
        if result.is_err() {
            unsafe {
                TerminateJobObject(raw_job, 1);
            }
            let _ = child.wait();
            return Err(failed());
        }
        Ok((child, Containment { job: Arc::new(job) }))
    }
    fn resume(pid: u32) -> WebResult<()> {
        // SAFETY: scalar arguments create a snapshot handle owned below.
        let snapshot = Handle(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) });
        if snapshot.0 == INVALID_HANDLE_VALUE {
            return Err(failed());
        }
        let mut entry = THREADENTRY32::default();
        entry.dwSize = std::mem::size_of_val(&entry) as u32;
        // SAFETY: snapshot is live and entry has exact structure size.
        let mut found = unsafe { Thread32First(snapshot.0, &mut entry) } != 0;
        while found {
            if entry.th32OwnerProcessID == pid {
                // SAFETY: rights match the resume/query calls; handle is validated and owned.
                let thread = Handle(unsafe {
                    OpenThread(
                        THREAD_QUERY_LIMITED_INFORMATION | THREAD_SUSPEND_RESUME,
                        0,
                        entry.th32ThreadID,
                    )
                });
                if thread.0.is_null() {
                    return Err(failed());
                }
                // SAFETY: owned thread handle has query rights; ensure no reused unrelated ID is resumed.
                if unsafe { GetProcessIdOfThread(thread.0) } != pid {
                    return Err(failed());
                }
                // SAFETY: the thread belongs to the suspended owned child and has resume rights.
                if unsafe { ResumeThread(thread.0) } == u32::MAX {
                    return Err(failed());
                }
                return Ok(());
            }
            // SAFETY: the same live snapshot and initialized writable entry record.
            found = unsafe { Thread32Next(snapshot.0, &mut entry) } != 0;
        }
        Err(failed())
    }
}
#[cfg(not(any(windows, unix)))]
mod containment {
    use super::*;
    pub(super) struct Containment;
    pub(super) fn spawn(_: &mut Command) -> WebResult<(Child, Containment)> {
        Err(error(
            "process_containment_failed",
            "Native process containment is unsupported on this platform.",
        ))
    }
    impl Containment {
        pub(super) fn terminate(&self) {}
    }
}
