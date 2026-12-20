//! A fresh helper owns each backing group outside the ancestor control group.
//! Only the host writes its CLOEXEC lifetime pipe; ancestor termination closes
//! that pipe and requests the same cleanup as an explicit per-slot stop.
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, ChildStderr, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::time::{Duration, Instant};

const MODE: &str = "--codevalanche-backing-guardian-v1";
const MAX_CONFIG: usize = 1024 * 1024;
const MAX_STATUS: usize = 1024;
const START_TIMEOUT: Duration = Duration::from_secs(5);
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

enum Event {
    Ready(u32),
    Exit(i32),
    Closed(i32),
    Failed,
}

pub(crate) struct BackingChild {
    guardian: Option<Child>,
    control: Option<ChildStdin>,
    events: Receiver<Event>,
    root: u32,
    status: Option<ExitStatus>,
    closed: bool,
    failed: bool,
    pub(crate) stderr: Option<ChildStderr>,
}

fn unavailable() -> io::Error {
    io::Error::other("backing_cleanup_unconfirmed")
}

fn frame(reader: &mut impl BufRead, maximum: usize) -> io::Result<Option<Value>> {
    let mut bytes = Vec::new();
    let count = reader
        .take((maximum + 1) as u64)
        .read_until(b'\n', &mut bytes)?;
    if count == 0 {
        return Ok(None);
    }
    if count > maximum || !bytes.ends_with(b"\n") {
        return Err(io::Error::other("backing_protocol_invalid"));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| io::Error::other("backing_protocol_invalid"))
}

fn event(value: Value) -> Event {
    match value["kind"].as_str() {
        Some("ready") => value["pid"]
            .as_u64()
            .and_then(|pid| u32::try_from(pid).ok())
            .filter(|pid| *pid > 1)
            .map(Event::Ready)
            .unwrap_or(Event::Failed),
        Some("exit") => value["status"]
            .as_i64()
            .and_then(|status| i32::try_from(status).ok())
            .map(Event::Exit)
            .unwrap_or(Event::Failed),
        Some("closed") => value["status"]
            .as_i64()
            .and_then(|status| i32::try_from(status).ok())
            .map(Event::Closed)
            .unwrap_or(Event::Failed),
        _ => Event::Failed,
    }
}

fn write_bounded(writer: &mut ChildStdin, bytes: &[u8], timeout: Duration) -> io::Result<()> {
    let deadline = Instant::now() + timeout;
    let mut remaining = bytes;
    while !remaining.is_empty() {
        match writer.write(remaining) {
            Ok(0) => return Err(io::Error::from(io::ErrorKind::WriteZero)),
            Ok(count) => remaining = &remaining[count..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "backing_control_timeout",
                    ));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

impl BackingChild {
    pub(crate) fn id(&self) -> u32 {
        self.root
    }
    fn accept(&mut self, value: Event) {
        match value {
            Event::Exit(status) => self.status = Some(ExitStatus::from_raw(status)),
            Event::Closed(status) => {
                self.status = Some(ExitStatus::from_raw(status));
                self.closed = true;
            }
            _ => self.failed = true,
        }
    }
    fn drain(&mut self) {
        loop {
            match self.events.try_recv() {
                Ok(value) => self.accept(value),
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    if !self.closed {
                        self.failed = true;
                    }
                    break;
                }
            }
        }
    }
    pub(crate) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.drain();
        // A pipe-reader thread can observe EOF after this poll. Check the
        // owned helper handle too, so a dead owner cannot admit a ready engine.
        if !self.closed {
            if let Some(guardian) = self.guardian.as_mut() {
                if guardian.try_wait()?.is_some() {
                    self.failed = true;
                }
            }
        }
        if self.failed {
            return Err(unavailable());
        }
        Ok(self.status)
    }
    fn stop(&mut self) -> io::Result<()> {
        self.drain();
        if self.closed {
            return Ok(());
        }
        if self.failed {
            return Err(unavailable());
        }
        let deadline = Instant::now() + STOP_TIMEOUT;
        write_bounded(
            self.control.as_mut().ok_or_else(unavailable)?,
            b"{\"stop\":true}\n",
            STOP_TIMEOUT,
        )?;
        loop {
            let wait = deadline.saturating_duration_since(Instant::now());
            if wait.is_zero() {
                return Err(unavailable());
            }
            match self.events.recv_timeout(wait) {
                Ok(value) => self.accept(value),
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => {
                    return Err(unavailable())
                }
            }
            if self.closed {
                return Ok(());
            }
            if self.failed {
                return Err(unavailable());
            }
        }
    }
}

impl Drop for BackingChild {
    fn drop(&mut self) {
        let _ = self.stop();
        self.control.take(); // EOF continues cleanup even when the bounded acknowledgement failed.
        if let Some(mut guardian) = self.guardian.take() {
            if !matches!(guardian.try_wait(), Ok(Some(_))) {
                // Reaping is the only transferred authority; never signal an
                // unconfirmed/reaped backing PID from the host process.
                let _ = std::thread::Builder::new()
                    .name("backing-guardian-reaper".into())
                    .spawn(move || {
                        let _ = guardian.wait();
                    });
            }
        }
    }
}

pub(crate) fn cleanup(child: &mut BackingChild) -> io::Result<()> {
    child.stop()
}
pub(crate) fn try_wait(child: &mut BackingChild) -> io::Result<Option<ExitStatus>> {
    child.try_wait()
}
pub(crate) fn confirm_ready(child: &mut BackingChild) -> io::Result<()> {
    match child.try_wait()? {
        None => Ok(()),
        Some(_) => Err(unavailable()),
    }
}
pub(crate) fn cleanup_on_drop(child: &mut BackingChild) {
    let _ = child.stop();
}

pub(crate) fn spawn(
    exe: &str,
    args: &[String],
    env: &[(String, String)],
) -> io::Result<BackingChild> {
    let mut configuration = serde_json::to_vec(&json!({"exe":exe,"args":args,"env":env}))?;
    configuration.push(b'\n');
    if configuration.len() > MAX_CONFIG {
        return Err(io::Error::other("backing_configuration_too_large"));
    }
    let mut guardian = Command::new(std::env::current_exe()?)
        .arg(MODE)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let control = guardian.stdin.take().ok_or_else(unavailable)?;
    let fd = control.as_raw_fd();
    // SAFETY: this writer is uniquely owned and live throughout both calls.
    // It must not leak into another backing/guardian or block a caller forever.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0
        || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0
        || unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0
    {
        let _ = guardian.kill();
        let _ = guardian.wait();
        return Err(io::Error::last_os_error());
    }
    let stdout = guardian.stdout.take().ok_or_else(unavailable)?;
    let (sent, events) = mpsc::channel();
    std::thread::spawn(move || {
        let mut input = BufReader::new(stdout);
        loop {
            match frame(&mut input, MAX_STATUS) {
                Ok(Some(value)) => {
                    if sent.send(event(value)).is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => {
                    let _ = sent.send(Event::Failed);
                    break;
                }
            }
        }
    });
    let mut child = BackingChild {
        stderr: guardian.stderr.take(),
        guardian: Some(guardian),
        control: Some(control),
        events,
        root: 0,
        status: None,
        closed: false,
        failed: false,
    };
    write_bounded(
        child.control.as_mut().unwrap(),
        &configuration,
        START_TIMEOUT,
    )?;
    match child.events.recv_timeout(START_TIMEOUT) {
        Ok(Event::Ready(pid)) => {
            child.root = pid;
            Ok(child)
        }
        _ => Err(io::Error::other("backing_guardian_start_failed")),
    }
}

struct OwnedRoot {
    child: Child,
    root: libc::pid_t,
    status: Option<i32>,
    reaped: bool,
}
impl OwnedRoot {
    fn observe(&mut self) -> io::Result<Option<i32>> {
        if self.reaped {
            return Ok(self.status);
        }
        loop {
            let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
            // SAFETY: this direct child remains unreaped. WNOWAIT keeps the
            // original PID/PGID reserved through every cleanup signal/query.
            let result = unsafe {
                libc::waitid(
                    libc::P_PID,
                    self.root as libc::id_t,
                    info.as_mut_ptr(),
                    libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
                )
            };
            if result < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return Err(error);
            }
            let info = unsafe { info.assume_init() };
            if unsafe { info.si_pid() } == self.root {
                let status = unsafe { info.si_status() };
                self.status = Some(if info.si_code == libc::CLD_EXITED {
                    status << 8
                } else {
                    status
                        | if info.si_code == libc::CLD_DUMPED {
                            0x80
                        } else {
                            0
                        }
                });
            }
            return Ok(self.status);
        }
    }
    fn finish(&mut self) -> io::Result<i32> {
        if self.reaped {
            return self.status.ok_or_else(unavailable);
        }
        self.observe()?; // Establish ownership before any numeric signal.
        for target in [-self.root, self.root] {
            if unsafe { libc::kill(target, libc::SIGKILL) } < 0
                && io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
            {
                return Err(unavailable());
            }
        }
        let deadline = Instant::now() + Duration::from_millis(1500);
        loop {
            if self.observe()?.is_some() && !live_group(self.root)? {
                let status = self.child.wait()?;
                self.reaped = true;
                self.status = Some(status.into_raw());
                return self.status.ok_or_else(unavailable);
            }
            if Instant::now() >= deadline {
                return Err(unavailable());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
impl Drop for OwnedRoot {
    fn drop(&mut self) {
        let _ = self.finish();
    }
}

#[cfg(target_os = "linux")]
fn live_group(group: libc::pid_t) -> io::Result<bool> {
    for entry in std::fs::read_dir("/proc")? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().parse::<u32>().is_err() {
            continue;
        }
        let stat = match std::fs::read_to_string(entry.path().join("stat")) {
            Ok(stat) => stat,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        let (_, fields) = stat.rsplit_once(')').ok_or_else(unavailable)?;
        let mut fields = fields.split_whitespace();
        let state = fields.next().ok_or_else(unavailable)?;
        let _parent = fields.next().ok_or_else(unavailable)?;
        let pgrp = fields
            .next()
            .and_then(|value| value.parse::<libc::pid_t>().ok())
            .ok_or_else(unavailable)?;
        if pgrp == group && state != "Z" && state != "X" {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(target_os = "macos")]
fn live_group(group: libc::pid_t) -> io::Result<bool> {
    let mut pids = vec![0 as libc::pid_t; 65536];
    let bytes = std::mem::size_of_val(pids.as_slice());
    // SAFETY: a live root anchors this group; pids is a writable PID buffer.
    let (count, errno) = macos_query(|| unsafe {
        libc::proc_listpgrppids(group, pids.as_mut_ptr().cast(), bytes as i32)
    });
    for pid in reported_pids(&pids, count, errno)?.iter().copied() {
        let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
        let size = std::mem::size_of::<libc::proc_bsdinfo>();
        // SAFETY: proc_pidinfo receives a complete writable native record.
        let (read, errno) = macos_query(|| unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                size as i32,
            )
        });
        if read == 0 && errno == libc::ESRCH {
            continue;
        }
        if read as usize != size {
            return Err(unavailable());
        }
        let info = unsafe { info.assume_init() };
        if info.pbi_pgid == group as u32 && info.pbi_status != libc::SZOMB {
            return Ok(true);
        }
    }
    Ok(false)
}

#[cfg(any(test, target_os = "macos"))]
fn macos_query(query: impl FnOnce() -> i32) -> (i32, i32) {
    // libproc maps syscall failures to zero. A successful call need not clear
    // errno, so neither a stale error nor a fresh one may be lost here.
    #[cfg(target_os = "macos")]
    unsafe {
        *libc::__error() = 0;
    }
    #[cfg(all(test, target_os = "linux"))]
    unsafe {
        *libc::__errno_location() = 0;
    }
    let result = query();
    let errno = io::Error::last_os_error().raw_os_error().unwrap_or(0);
    (result, errno)
}

#[cfg(any(test, target_os = "macos"))]
fn reported_pids(pids: &[libc::pid_t], count: i32, errno: i32) -> io::Result<&[libc::pid_t]> {
    // libproc's proc_listpgrppids wrapper divides proc_listpids' byte result
    // by sizeof(int). Its result is already a PID count, including 0..3.
    // proc_listpids also maps every native error to zero, including EPERM and
    // ENOMEM. Only zero without a fresh error can represent an empty list.
    if count < 0 || count as usize >= pids.len() || (count == 0 && errno != 0) {
        return Err(unavailable());
    }
    let reported = &pids[..count as usize];
    if reported.iter().any(|pid| *pid <= 0) {
        return Err(unavailable());
    }
    Ok(reported)
}

#[cfg(test)]
mod count_tests {
    fn set_errno(value: i32) {
        #[cfg(target_os = "linux")]
        unsafe {
            *libc::__errno_location() = value;
        }
        #[cfg(target_os = "macos")]
        unsafe {
            *libc::__error() = value;
        }
    }

    #[test]
    fn macos_failed_group_enumeration_cannot_confirm_an_empty_group() {
        // Apple's proc_listpids maps a failed syscall to zero while leaving
        // errno intact; proc_listpgrppids divides that zero into a PID count.
        for code in [libc::EPERM, libc::EACCES, libc::ENOMEM, libc::ESRCH] {
            assert!(
                super::reported_pids(&[0; 4], 0, code).is_err(),
                "zero plus errno {code} is not an empty group"
            );
        }
    }

    #[test]
    fn macos_group_enumeration_cannot_discard_invalid_reported_pids() {
        for pid in [0, -1] {
            assert!(
                super::reported_pids(&[pid, 0], 1, 0).is_err(),
                "invalid PID {pid} is not evidence of absence"
            );
        }
    }

    #[test]
    fn macos_query_cannot_inherit_an_unrelated_errno() {
        set_errno(libc::ESRCH);
        assert_eq!(super::macos_query(|| 0), (0, 0));
        assert_eq!(
            super::macos_query(|| {
                set_errno(libc::EPERM);
                0
            }),
            (0, libc::EPERM)
        );
    }

    #[test]
    fn macos_group_observation_consumes_a_pid_count_including_short_lists() {
        assert_eq!(
            super::reported_pids(&[11, 22, 33, 0], 3, 0).unwrap(),
            &[11, 22, 33]
        );
        assert!(
            super::reported_pids(&[11, 22], 2, 0).is_err(),
            "a full buffer may be truncated"
        );
        assert!(super::reported_pids(&[0, 0], 0, 0).unwrap().is_empty());
        assert!(super::reported_pids(&[0, 0], -1, 0).is_err());
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn live_group(_group: libc::pid_t) -> io::Result<bool> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}

fn emit(value: Value) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    serde_json::to_writer(&mut stdout, &value)?;
    stdout.write_all(b"\n")?;
    stdout.flush()
}

fn run_guardian() -> io::Result<()> {
    // This is a fresh exec, before any backing exists or host thread starts.
    // The guardian must survive the ancestor control PGID's termination.
    if unsafe { libc::setsid() } < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut input = BufReader::new(io::stdin());
    let configuration = frame(&mut input, MAX_CONFIG)?.ok_or_else(unavailable)?;
    let object = configuration.as_object().ok_or_else(unavailable)?;
    if object.len() != 3 {
        return Err(unavailable());
    }
    let exe = configuration["exe"].as_str().ok_or_else(unavailable)?;
    let args: Vec<String> = serde_json::from_value(configuration["args"].clone())?;
    let env: Vec<(String, String)> = serde_json::from_value(configuration["env"].clone())?;
    // Do not pass this lease to the backing exec; only the parent owns its writer.
    if unsafe { libc::fcntl(0, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
        return Err(io::Error::last_os_error());
    }
    use std::os::fd::AsFd;
    let diagnostics = io::stderr().as_fd().try_clone_to_owned()?;
    let child = Command::new(exe)
        .args(args)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::from(diagnostics))
        .stderr(Stdio::inherit())
        .process_group(0)
        .spawn()?;
    let mut owned = OwnedRoot {
        root: child.id() as libc::pid_t,
        child,
        status: None,
        reaped: false,
    };
    emit(json!({"kind":"ready","pid":owned.root}))?;
    let (sent, received) = mpsc::sync_channel(8);
    std::thread::spawn(move || {
        let request = frame(&mut input, MAX_STATUS);
        let _ = sent.send(request.is_ok()); // EOF and any malformed message both withdraw the lease.
    });
    let mut published_exit = false;
    loop {
        match received.recv_timeout(Duration::from_millis(5)) {
            Ok(_) | Err(RecvTimeoutError::Disconnected) => {
                let status = owned.finish()?;
                let _ = emit(json!({"kind":"closed","status":status}));
                return Ok(());
            }
            Err(RecvTimeoutError::Timeout) => {}
        }
        if !published_exit {
            if let Some(status) = owned.observe()? {
                emit(json!({"kind":"exit","status":status}))?;
                published_exit = true;
            }
        }
    }
}

pub(crate) fn dispatch(args: &[String]) -> Option<i32> {
    if args.len() != 2 || args[1] != MODE {
        return None;
    }
    Some(match run_guardian() {
        Ok(()) => 0,
        Err(_) => {
            let _ = emit(json!({"kind":"error"}));
            2
        }
    })
}
