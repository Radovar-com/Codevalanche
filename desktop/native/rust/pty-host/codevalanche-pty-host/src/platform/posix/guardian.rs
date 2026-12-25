//! Owns the PTY child independently of the host. The host's stdin pipe is a
//! lease: EOF collects the foreground group and shell group before reaping.

use codevalanche_pty_protocol::{base64, ClientMessage, ErrorCode, HostMessage, MAX_FRAME_BYTES};
use std::fs::File;
use std::io::{self, BufRead, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Shell {
    child: Child,
    pgid: libc::pid_t,
    session: libc::pid_t,
    master: File,
    /// The job the last Ctrl+C went to, while it still holds the terminal and
    /// no line was sent since. The forced stop is for this job and no other.
    interrupted: Option<libc::pid_t>,
}
impl Shell {
    /// Ctrl+C. Only a delivered one names the job a forced stop may follow.
    fn interrupt(&mut self) -> bool {
        let foreground = self.foreground();
        let delivered = self.signal_group(foreground, libc::SIGINT);
        self.interrupted = (delivered && foreground != self.pgid).then_some(foreground);
        delivered
    }
    /// The shell takes the terminal back between two commands, so a job seen
    /// without it has ended, whichever command holds the terminal next.
    fn forget_ended_job(&mut self) {
        if self.interrupted.is_some_and(|job| self.foreground() != job) {
            self.interrupted = None;
        }
    }
    fn foreground(&self) -> libc::pid_t {
        // SAFETY: master is our live PTY master; tcgetpgrp returns a scalar.
        unsafe { libc::tcgetpgrp(self.master.as_raw_fd()) }
    }
    fn collect(&mut self) -> io::Result<()> {
        if self.pgid <= 0 {
            return Ok(());
        }
        let mut failed = false;
        let foreground = self.foreground();
        // Interactive background jobs occupy additional process groups in
        // this terminal session. Collect those before the shell is reaped.
        if let Some(groups) = session_groups(self.session) {
            for group in groups {
                if group != self.pgid && group != foreground {
                    failed |= !self.signal_group(group, libc::SIGKILL);
                }
            }
        } else {
            failed = true;
        }
        // SAFETY: pgid is pinned by our unreaped direct child. The foreground
        // PGID is selected by this terminal's kernel job-control state.
        unsafe {
            if foreground > 0 && foreground != self.pgid {
                failed |= !self.signal_group(foreground, libc::SIGKILL);
            }
            if libc::kill(-self.pgid, libc::SIGKILL) < 0
                && io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
            {
                failed = true;
            }
        }
        if failed {
            Err(io::Error::other("PTY group collection failed"))
        } else {
            Ok(())
        }
    }

    fn finish(&mut self) -> io::Result<ExitStatus> {
        // Even if job enumeration/pinning failed, still kill and reap the
        // directly owned shell. That best effort must not become a success.
        let collected = self.collect();
        let status = self.child.wait()?;
        self.pgid = 0; // No group may be addressed using the reaped child's PID.
        collected?;
        let deadline = Instant::now() + Duration::from_secs(1);
        loop {
            let groups = session_groups(self.session)
                .ok_or_else(|| io::Error::other("PTY cleanup verification failed"))?;
            if groups.is_empty() {
                return Ok(status);
            }
            if Instant::now() >= deadline {
                return Err(io::Error::other("PTY jobs did not finish after collection"));
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn signal_group(&self, group: libc::pid_t, signal: libc::c_int) -> bool {
        if group <= 0 || group == self.session {
            return false;
        }
        if group == self.pgid {
            // The direct, unreaped child already pins this process group.
            return unsafe { libc::kill(-group, signal) } == 0;
        }
        // setpgid in the new child's pre-exec path atomically refuses joining
        // a recycled group from another session. The owned pin keeps the
        // selected group alive until after killpg, even if its old job exits.
        let Some(exe) = std::env::current_exe().ok() else {
            return false;
        };
        let Ok(mut pin) = Command::new(exe)
            .arg("--posix-pty-group-pin")
            .env_clear()
            .process_group(group)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
        else {
            return false;
        };
        let result = unsafe { libc::kill(-group, signal) } == 0;
        let _ = pin.kill();
        let _ = pin.wait();
        result
    }
}

fn session_groups(session: libc::pid_t) -> Option<std::collections::HashSet<libc::pid_t>> {
    let collector = Command::new("/bin/ps")
        .args(["-axo", "pid=,stat="])
        .env_clear()
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let collector_pid = collector.id() as libc::pid_t;
    let output = collector.wait_with_output().ok()?;
    if !output.status.success() {
        return None;
    }
    let mut groups = std::collections::HashSet::new();
    for line in String::from_utf8(output.stdout).ok()?.lines() {
        let mut fields = line.split_whitespace();
        let Some(pid) = fields.next() else { continue };
        let pid = pid.parse::<libc::pid_t>().ok()?;
        // A killed, orphaned job may remain a zombie until its new parent
        // reaps it. It no longer executes and must not block settlement.
        let Some(state) = fields.next() else {
            return None;
        };
        if state.starts_with('Z') {
            continue;
        }
        // Exclude the owner and this exact enumeration child, not their whole
        // process group: a job joining the guardian group must not disappear
        // from cleanup verification or earn a false confirmation.
        if pid <= 0 || pid == session || pid == collector_pid {
            continue;
        }
        // SAFETY: getsid/getpgid accept scalar process IDs. Both are checked
        // against the owned session identity before any group is selected.
        if unsafe { libc::getsid(pid) } == session {
            let group = unsafe { libc::getpgid(pid) };
            if group > 0 {
                groups.insert(group);
            }
        }
    }
    Some(groups)
}
impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.collect();
        let _ = self.child.wait();
    }
}

fn emit(out: &mut impl Write, message: HostMessage) -> io::Result<()> {
    serde_json::to_writer(&mut *out, &message)?;
    writeln!(out)?;
    out.flush()
}

fn frame(input: &mut impl BufRead) -> io::Result<Option<ClientMessage>> {
    let mut bytes = Vec::new();
    let count = input
        .take((MAX_FRAME_BYTES + 1) as u64)
        .read_until(b'\n', &mut bytes)?;
    if count == 0 {
        return Ok(None);
    }
    if count > MAX_FRAME_BYTES || !bytes.ends_with(b"\n") {
        return Err(io::Error::other("invalid guardian frame"));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(io::Error::other)
}

fn spawn(
    command: &str,
    args: &[String],
    cwd: Option<&str>,
    cols: u16,
    rows: u16,
    env: &[(String, String)],
) -> io::Result<Shell> {
    if !super::environment_entries_are_valid(env)
        || !codevalanche_pty_protocol::dimensions_are_valid(cols, rows)
    {
        return Err(io::Error::other("invalid PTY configuration"));
    }
    let mut master = -1;
    let mut slave = -1;
    let mut size = libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: output descriptor slots and winsize are initialized writable
    // records; null name/termios request OS defaults.
    if unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut size,
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: successful openpty returned two new uniquely owned descriptors.
    let master = unsafe { File::from_raw_fd(master) };
    let slave = unsafe { File::from_raw_fd(slave) };
    // The guardian is the session leader, so it can atomically pin any job's
    // group through setpgid in a same-session helper before signalling it.
    // Establish the controlling terminal before shell exec, with no spawn gap.
    let session = unsafe { libc::setsid() };
    if session < 0 || unsafe { libc::ioctl(slave.as_raw_fd(), libc::TIOCSCTTY as _, 0) } < 0 {
        return Err(io::Error::last_os_error());
    }
    unsafe {
        libc::signal(libc::SIGTTOU, libc::SIG_IGN);
        libc::signal(libc::SIGHUP, libc::SIG_IGN);
    }
    // Both must close across exec except the three explicit slave stdio
    // duplicates. In particular no shell can inherit the host lease pipe.
    for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
        if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    let mut target = Command::new(command);
    target
        .args(args)
        .env_clear()
        .envs(env.iter().cloned())
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    if let Some(cwd) = cwd {
        target.current_dir(cwd);
    }
    // SAFETY: the pre-exec closure uses only async-signal-safe OS calls and
    // no allocations/locks. The shell gets its own foreground process group
    // inside the guardian-owned session before any shell code executes.
    unsafe {
        target.pre_exec(|| {
            if libc::setpgid(0, 0) < 0 || libc::tcsetpgrp(0, libc::getpid()) < 0 {
                return Err(io::Error::last_os_error());
            }
            // Ignored and blocked signals survive exec. An app started in the
            // background by a script (`codevalanche &`, nohup) ignores Ctrl+C,
            // and so would every command of its terminals.
            for signal in 1..32 {
                libc::signal(signal, libc::SIG_DFL);
            }
            let mut none = std::mem::zeroed();
            libc::sigemptyset(&mut none);
            libc::sigprocmask(libc::SIG_SETMASK, &none, std::ptr::null_mut());
            Ok(())
        });
    }
    let child = target.spawn()?;
    let pgid = child.id() as libc::pid_t;
    let shell = Shell {
        child,
        pgid,
        session,
        master,
        interrupted: None,
    };
    let fd = shell.master.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(shell)
}

fn control(shell: &mut Shell, message: ClientMessage, out: &mut impl Write) -> io::Result<()> {
    let (id, result) = match message {
        ClientMessage::Write {
            id, data_base64, ..
        } => {
            let result = base64::decode(&data_base64).is_some_and(|bytes| {
                if codevalanche_pty_protocol::sends_a_line(&bytes) {
                    shell.interrupted = None;
                }
                let deadline = Instant::now() + Duration::from_millis(500);
                let mut remaining = bytes.as_slice();
                while !remaining.is_empty() {
                    match shell.master.write(remaining) {
                        Ok(0) => return false,
                        Ok(n) => remaining = &remaining[n..],
                        Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                        Err(e)
                            if e.kind() == io::ErrorKind::WouldBlock
                                && Instant::now() < deadline =>
                        {
                            std::thread::sleep(Duration::from_millis(2))
                        }
                        Err(_) => return false,
                    }
                }
                true
            });
            (id, result)
        }
        ClientMessage::Resize { id, cols, rows, .. } => {
            let size = libc::winsize {
                ws_row: rows,
                ws_col: cols,
                ws_xpixel: 0,
                ws_ypixel: 0,
            };
            (
                id,
                codevalanche_pty_protocol::dimensions_are_valid(cols, rows)
                    && unsafe {
                        libc::ioctl(shell.master.as_raw_fd(), libc::TIOCSWINSZ as _, &size)
                    } == 0,
            )
        }
        ClientMessage::Interrupt { id, .. } => {
            (id, shell.interrupt())
        }
        ClientMessage::Terminate { id, session_id } => {
            let foreground = shell.foreground();
            // Another command than the interrupted one, or none (the shell
            // itself): it gets its own Ctrl+C, and zero says nothing was killed.
            if shell.interrupted != Some(foreground) {
                if !shell.interrupt() {
                    return emit(
                        out,
                        HostMessage::Error {
                            code: ErrorCode::WriteFailed,
                            id: Some(id),
                            session_id: None,
                        },
                    );
                }
                return emit(
                    out,
                    HostMessage::Terminated {
                        id,
                        session_id,
                        terminated: 0,
                    },
                );
            }
            let count = group_members(foreground);
            if foreground > 0
                && count.is_some()
                && shell.foreground() == foreground
                && shell.signal_group(foreground, libc::SIGKILL)
            {
                return emit(
                    out,
                    HostMessage::Terminated {
                        id,
                        session_id,
                        terminated: count.unwrap_or(0),
                    },
                );
            }
            (id, false)
        }
        _ => return Err(io::Error::other("unsupported guardian control")),
    };
    emit(
        out,
        if result {
            HostMessage::Ack { id }
        } else {
            HostMessage::Error {
                code: ErrorCode::WriteFailed,
                id: Some(id),
                session_id: None,
            }
        },
    )
}

fn group_members(group: libc::pid_t) -> Option<u32> {
    if group <= 0 {
        return None;
    }
    let output = Command::new("/bin/ps")
        .args(["-axo", "pgid="])
        .env_clear()
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    u32::try_from(
        String::from_utf8(output.stdout)
            .ok()?
            .lines()
            .filter(|line| line.trim().parse::<libc::pid_t>().ok() == Some(group))
            .count(),
    )
    .ok()
}

pub(super) fn run() -> io::Result<()> {
    let mut input = io::BufReader::new(io::stdin());
    let Some(ClientMessage::Open {
        command,
        args,
        cwd,
        cols,
        rows,
        env,
        ..
    }) = frame(&mut input)?
    else {
        return Err(io::Error::other("open required"));
    };
    let mut shell = spawn(&command, &args, cwd.as_deref(), cols, rows, &env)?;
    let mut out = io::stdout();
    emit(
        &mut out,
        HostMessage::Opened {
            id: 0,
            session_id: String::new(),
            pid: shell.child.id(),
        },
    )?;
    let (sent, received) = mpsc::sync_channel(8);
    std::thread::spawn(move || loop {
        let next = frame(&mut input).ok().flatten();
        let finished = next.is_none();
        if sent.send(next).is_err() || finished {
            break;
        }
    });
    let mut sequence = 0;
    let mut done = false;
    loop {
        shell.forget_ended_job();
        match received.try_recv() {
            Ok(Some(message)) => control(&mut shell, message, &mut out)?,
            Ok(None) | Err(mpsc::TryRecvError::Disconnected) => break,
            Err(mpsc::TryRecvError::Empty) => {}
        }
        let mut bytes = [0; 8192];
        match shell.master.read(&mut bytes) {
            Ok(0) => done = true,
            Ok(n) => {
                emit(
                    &mut out,
                    HostMessage::Output {
                        session_id: String::new(),
                        seq: sequence,
                        data_base64: base64::encode(&bytes[..n]),
                        dropped_before: 0,
                    },
                )?;
                sequence += 1;
            }
            Err(e)
                if e.kind() == io::ErrorKind::WouldBlock
                    || e.kind() == io::ErrorKind::Interrupted => {}
            // Linux reports EIO at PTY slave close; macOS reports EOF.
            Err(e) if e.raw_os_error() == Some(libc::EIO) => done = true,
            Err(e) => return Err(e),
        }
        let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
        // WNOWAIT pins the shell identity until collect has signalled both
        // relevant groups. No stale PID/group is used after reaping.
        if unsafe {
            libc::waitid(
                libc::P_PID,
                shell.pgid as libc::id_t,
                info.as_mut_ptr(),
                libc::WEXITED | libc::WNOHANG | libc::WNOWAIT,
            )
        } < 0
        {
            return Err(io::Error::last_os_error());
        }
        if unsafe { info.assume_init().si_pid() } == shell.pgid {
            let status = shell.finish()?;
            // The final kernel-buffered bytes precede the exit frame.
            loop {
                match shell.master.read(&mut bytes) {
                    Ok(n) if n > 0 => {
                        emit(
                            &mut out,
                            HostMessage::Output {
                                session_id: String::new(),
                                seq: sequence,
                                data_base64: base64::encode(&bytes[..n]),
                                dropped_before: 0,
                            },
                        )?;
                        sequence += 1;
                    }
                    _ => break,
                }
            }
            // Terminal hangup or guardian exit alone does not demonstrate
            // successful collection. Confirm that outcome explicitly.
            emit(
                &mut out,
                HostMessage::Closed {
                    id: 0,
                    session_id: String::new(),
                },
            )?;
            emit(
                &mut out,
                HostMessage::Exited {
                    session_id: String::new(),
                    exit_code: Some(
                        status
                            .code()
                            .unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
                            as u32,
                    ),
                },
            )?;
            return Ok(());
        }
        if done {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    // EOF withdraws the lease. Confirm only after collection, reaping and a
    // successful observation that no job in the owned session still runs.
    shell.finish()?;
    emit(
        &mut out,
        HostMessage::Closed {
            id: 0,
            session_id: String::new(),
        },
    )
}
