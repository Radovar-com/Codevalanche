//! Pre-exec admission gate for native provider launches. All allocation, path
//! encoding and descriptor preparation happens before fork; the child uses
//! only async-signal-safe operations until execve or _exit.
use super::*;
use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixStream;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) struct SuspendedGate { channel: UnixStream, exec_error: File }
impl SuspendedGate {
    pub(super) fn resume(mut self) -> io::Result<()> {
        // UnixStream::write uses MSG_NOSIGNAL, so a dead gated child cannot
        // deliver SIGPIPE to the application. Do not use raw write here.
        self.channel.write_all(&[1])?;
        drop(self.channel);
        exec_ack(&mut self.exec_error)
    }
}

fn read_before(file: &mut File, bytes: &mut [u8], deadline: Instant) -> io::Result<usize> {
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() { return Err(io::Error::from_raw_os_error(libc::ETIMEDOUT)); }
        let mut descriptor = libc::pollfd { fd: file.as_raw_fd(), events: libc::POLLIN, revents: 0 };
        // SAFETY: descriptor is writable; poll only observes this owned file.
        let outcome = unsafe { libc::poll(&mut descriptor, 1, left.as_millis().clamp(1, i32::MAX as u128) as i32) };
        if outcome < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted { continue; }
            return Err(error);
        }
        if outcome == 0 { continue; }
        match file.read(bytes) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            result => return result,
        }
    }
}

fn exec_ack(file: &mut File) -> io::Result<()> {
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let mut bytes = [0u8; std::mem::size_of::<i32>()];
    let mut received = 0;
    loop {
        let count = read_before(file, &mut bytes[received..], deadline)?;
        if count == 0 {
            return if received == 0 { Ok(()) } else { Err(io::Error::from_raw_os_error(libc::EIO)) };
        }
        received += count;
        if received == bytes.len() { return Err(io::Error::from_raw_os_error(i32::from_ne_bytes(bytes))); }
    }
}

// Keep every source outside dup2's fixed destinations 0..=5, even if the
// application initially has closed standard streams.
fn high_descriptor(fd: OwnedFd) -> io::Result<OwnedFd> {
    // SAFETY: fcntl duplicates a borrowed live descriptor and atomically marks
    // the new descriptor CLOEXEC. It does not transfer the original ownership.
    let duplicate = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 6) };
    if duplicate < 0 { return Err(io::Error::last_os_error()); }
    // SAFETY: successful fcntl returned a new, uniquely owned descriptor.
    Ok(unsafe { OwnedFd::from_raw_fd(duplicate) })
}
fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    // std prepares CLOEXEC pipes using the platform's native implementation.
    let (read, write) = std::io::pipe()?;
    Ok((high_descriptor(read.into())?, high_descriptor(write.into())?))
}
fn encoded(bytes: &[u8]) -> io::Result<CString> {
    CString::new(bytes).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))
}

struct Prepared {
    candidates: Vec<CString>,
    _arguments: Vec<CString>,
    argv: Vec<*const libc::c_char>,
    _environment: Vec<CString>,
    envp: Vec<*const libc::c_char>,
    cwd: CString,
    close_bound: RawFd,
    signal_bound: i32,
    default_signal: libc::sigaction,
}
impl Prepared {
    fn new(executable: &Path, args: &[String], cwd: &Path, env: &BTreeMap<String, String>) -> io::Result<Self> {
        let executable_bytes = executable.as_os_str().as_bytes();
        let candidates = if executable_bytes.contains(&b'/') {
            vec![encoded(executable_bytes)?]
        } else {
            env.get("PATH").map(String::as_str).unwrap_or("/usr/bin:/bin").split(':')
                .map(|directory| encoded(Path::new(directory).join(executable).as_os_str().as_bytes()))
                .collect::<io::Result<Vec<_>>>()?
        };
        let arguments = std::iter::once(encoded(executable_bytes)).chain(args.iter().map(|arg| encoded(arg.as_bytes())))
            .collect::<io::Result<Vec<_>>>()?;
        let mut argv = arguments.iter().map(|arg| arg.as_ptr()).collect::<Vec<_>>();
        argv.push(std::ptr::null());
        let environment = env.iter().map(|(key, value)| {
            if key.is_empty() || key.contains('=') { return Err(io::Error::from_raw_os_error(libc::EINVAL)); }
            encoded(format!("{key}={value}").as_bytes())
        }).collect::<io::Result<Vec<_>>>()?;
        let mut envp = environment.iter().map(|entry| entry.as_ptr()).collect::<Vec<_>>();
        envp.push(std::ptr::null());
        // The soft limit alone can be lower than already-open descriptors.
        // Include the highest actual FD before fork; normal concurrent opens
        // remain below the current limit. Linux close_range needs no bound.
        let maximum_fd = std::fs::read_dir("/dev/fd")?.filter_map(Result::ok)
            .filter_map(|entry| entry.file_name().to_str()?.parse::<RawFd>().ok()).max().unwrap_or(5);
        let limit = unsafe { libc::sysconf(libc::_SC_OPEN_MAX) };
        if limit < 0 { return Err(io::Error::last_os_error()); }
        let close_bound = (limit as i64).max(i64::from(maximum_fd) + 1).min(i64::from(i32::MAX)) as RawFd;
        #[cfg(target_os = "linux")]
        let signal_bound = libc::SIGRTMAX();
        #[cfg(not(target_os = "linux"))]
        let signal_bound = 31; // Darwin sys/signal.h: NSIG=32, valid signals 1..31.
        // SAFETY: zero is a valid initial sigaction; sigemptyset initializes
        // its mask before the action is ever passed to the kernel.
        let mut default_signal: libc::sigaction = unsafe { std::mem::zeroed() };
        default_signal.sa_sigaction = libc::SIG_DFL;
        unsafe { libc::sigemptyset(&mut default_signal.sa_mask); }
        Ok(Self { candidates, _arguments: arguments, argv, _environment: environment, envp,
            cwd: encoded(cwd.as_os_str().as_bytes())?, close_bound, signal_bound, default_signal })
    }
}

#[cfg(target_os = "macos")]
unsafe fn child_errno() -> i32 { *libc::__error() }
#[cfg(not(target_os = "macos"))]
unsafe fn child_errno() -> i32 { *libc::__errno_location() }

// No Rust I/O, allocation, destructor, formatting, panic, or lock in this path.
unsafe fn child_fail(error_fd: RawFd, code: i32) -> ! {
    let bytes = code.to_ne_bytes();
    let mut offset = 0;
    while offset < bytes.len() {
        let count = libc::write(error_fd, bytes.as_ptr().add(offset).cast(), bytes.len() - offset);
        if count > 0 { offset += count as usize; }
        else if count < 0 && child_errno() == libc::EINTR { continue; }
        else { break; }
    }
    libc::_exit(127)
}

unsafe fn execute_child(prepared: &Prepared, sources: [RawFd; 6], original_mask: &libc::sigset_t) -> ! {
    let [input, output, error_output, gate, error, ready] = sources;
    if libc::setpgid(0, 0) < 0 || libc::chdir(prepared.cwd.as_ptr()) < 0 { child_fail(error, child_errno()); }
    for (source, target) in [(error, 4), (gate, 3), (ready, 5), (input, 0), (output, 1), (error_output, 2)] {
        if libc::dup2(source, target) < 0 { child_fail(error, child_errno()); }
    }
    // dup2 clears CLOEXEC. FD4's EOF is the parent's successful exec receipt.
    if libc::fcntl(4, libc::F_SETFD, libc::FD_CLOEXEC) < 0 { child_fail(4, child_errno()); }
    #[cfg(target_os = "linux")]
    let closed = libc::syscall(libc::SYS_close_range, 6u32, u32::MAX, 0u32) == 0;
    #[cfg(not(target_os = "linux"))]
    let closed = false;
    if !closed { for fd in 6..prepared.close_bound { libc::close(fd); } }
    let ready_byte = [1u8];
    loop {
        let result = libc::write(5, ready_byte.as_ptr().cast(), 1);
        if result == 1 { break; }
        if result < 0 && child_errno() == libc::EINTR { continue; }
        child_fail(4, child_errno());
    }
    libc::close(5);
    let mut request = [0u8];
    loop {
        let result = libc::read(3, request.as_mut_ptr().cast(), 1);
        if result == 1 && request[0] == 1 { break; }
        if result < 0 && child_errno() == libc::EINTR { continue; }
        libc::_exit(125);
    }
    libc::close(3);
    // Signals were blocked before fork. Reset inherited caught handlers before
    // unblocking: they may otherwise enter Rust locks in the fork child.
    for signal in 1..=prepared.signal_bound {
        let mut action: libc::sigaction = std::mem::zeroed();
        if libc::sigaction(signal, std::ptr::null(), &mut action) == 0
            && (action.sa_sigaction != libc::SIG_IGN || signal == libc::SIGPIPE)
            && libc::sigaction(signal, &prepared.default_signal, std::ptr::null_mut()) < 0
            && signal != libc::SIGKILL && signal != libc::SIGSTOP {
            child_fail(4, child_errno());
        }
    }
    if libc::sigprocmask(libc::SIG_SETMASK, original_mask, std::ptr::null_mut()) < 0 { child_fail(4, child_errno()); }
    let mut denied = false;
    let mut code = libc::ENOENT;
    for candidate in &prepared.candidates {
        libc::execve(candidate.as_ptr(), prepared.argv.as_ptr(), prepared.envp.as_ptr());
        code = child_errno();
        if code == libc::EACCES { denied = true; }
        else if code != libc::ENOENT && code != libc::ENOTDIR { child_fail(4, code); }
    }
    child_fail(4, if denied { libc::EACCES } else { code });
}

pub(super) fn create(executable: &Path, args: &[String], cwd: &Path, env: &BTreeMap<String, String>, piped: bool)
    -> Result<(ContainedChild, Option<[File; 3]>), ContainmentError>
{
    create_inner(executable, args, cwd, env, piped).map_err(|error| ContainmentError::Spawn(error.to_string()))
}

/// `/dev/null` opened write-only for a child's discarded output.
fn write_only_null() -> io::Result<File> {
    codevalanche_fs_journal::atomic::open_with_options(Path::new("/dev/null"), |options| {
        options.write(true);
    })
}

fn create_inner(executable: &Path, args: &[String], cwd: &Path, env: &BTreeMap<String, String>, piped: bool)
    -> io::Result<(ContainedChild, Option<[File; 3]>)>
{
    let (input, output, error_output, parents) = if piped {
        let (input, parent_input) = pipe()?;
        let (parent_output, output) = pipe()?;
        let (parent_error, error) = pipe()?;
        (input, output, error, Some([File::from(parent_input), File::from(parent_output), File::from(parent_error)]))
    } else {
        (high_descriptor(File::open("/dev/null")?.into())?,
         high_descriptor(write_only_null()?.into())?,
         high_descriptor(write_only_null()?.into())?, None)
    };
    let (parent_gate, child_gate) = UnixStream::pair()?;
    let child_gate = high_descriptor(child_gate.into())?;
    let (error_read, error_write) = pipe()?;
    let (ready_read, ready_write) = pipe()?;
    let prepared = Prepared::new(executable, args, cwd, env)?;
    let identity = uuid::Uuid::new_v4();
    let sources = [input.as_raw_fd(), output.as_raw_fd(), error_output.as_raw_fd(), child_gate.as_raw_fd(), error_write.as_raw_fd(), ready_write.as_raw_fd()];
    // SAFETY: both masks are fully initialized before the kernel uses them.
    let mut all_signals: libc::sigset_t = unsafe { std::mem::zeroed() };
    let mut original_mask: libc::sigset_t = unsafe { std::mem::zeroed() };
    unsafe { libc::sigfillset(&mut all_signals); }
    let blocked = unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, &all_signals, &mut original_mask) };
    if blocked != 0 { return Err(io::Error::from_raw_os_error(blocked)); }
    // SAFETY: the child takes only the async-signal-safe path above, without
    // returning into Rust or dropping any inherited owner.
    let root = unsafe { libc::fork() };
    if root == 0 { unsafe { execute_child(&prepared, sources, &original_mask) } }
    let fork_error = if root < 0 { Some(io::Error::last_os_error()) } else { None };
    let restored = unsafe { libc::pthread_sigmask(libc::SIG_SETMASK, &original_mask, std::ptr::null_mut()) };
    if let Some(error) = fork_error { return Err(error); }
    // Adopt immediately: all following failures pass through owned cleanup.
    let mut child = ContainedChild { root, pid: root as u32, state: Mutex::new(RootState::default()), identity,
        gate: Some(SuspendedGate { channel: parent_gate, exec_error: File::from(error_read) }), guardian: None };
    drop((input, output, error_output, child_gate, error_write, ready_write));
    if restored != 0 { return Err(io::Error::from_raw_os_error(restored)); }
    let mut ready = File::from(ready_read);
    let mut byte = [0u8];
    if read_before(&mut ready, &mut byte, Instant::now() + HANDSHAKE_TIMEOUT)? != 1 || byte[0] != 1 {
        let error = exec_ack(&mut child.gate.as_mut().expect("new child owns its gate").exec_error)
            .err().unwrap_or_else(|| io::Error::from_raw_os_error(libc::EIO));
        return Err(error);
    }
    Ok((child, parents))
}
