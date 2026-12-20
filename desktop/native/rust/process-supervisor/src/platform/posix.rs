//! Bounded POSIX probes with pre-exec process-group assignment and nonblocking
//! output. A process group is a cleanup scope, not a security sandbox or the
//! Windows supervisor's kill-on-close containment contract.

use crate::bounded_probe::{ProbeError, ProbeOutput};
use std::io::{ErrorKind, Read};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

struct OwnedGroup {
    child: Child,
    group: libc::pid_t,
}

impl Drop for OwnedGroup {
    fn drop(&mut self) {
        // SAFETY: group is the positive PID of our unreaped direct child,
        // assigned as its PGID before exec. It cannot be recycled while owned.
        if self.group > 0 {
            unsafe { libc::kill(-self.group, libc::SIGKILL) };
        }
        let _ = self.child.wait();
    }
}

pub(crate) fn run(
    command: &mut Command,
    timeout: Duration,
    max_output: usize,
    cancel: &AtomicBool,
) -> Result<ProbeOutput, ProbeError> {
    let deadline = Instant::now().checked_add(timeout).ok_or(ProbeError::TimedOut)?;
    if cancel.load(Ordering::Acquire) {
        return Err(ProbeError::Cancelled);
    }
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    // std installs setpgid(0, 0) in the child's pre-exec path; no child code
    // executes outside this dedicated group and a failure refuses the spawn.
    command.process_group(0);
    let child = command.spawn().map_err(|_| ProbeError::Spawn)?;
    let group = libc::pid_t::try_from(child.id()).map_err(|_| ProbeError::Containment)?;
    let mut owned = OwnedGroup { child, group };
    let mut stdout = owned.child.stdout.take().ok_or(ProbeError::Io)?;
    let fd = stdout.as_raw_fd();
    // SAFETY: stdout owns fd throughout both fcntl calls. F_GETFL has no third
    // argument; F_SETFL preserves existing flags and adds only O_NONBLOCK.
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(ProbeError::Io);
    }
    let mut bytes = Vec::new();
    let mut pipe_closed = false;
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(ProbeError::Cancelled);
        }
        if Instant::now() >= deadline {
            return Err(ProbeError::TimedOut);
        }
        if !pipe_closed {
            let mut buffer = [0u8; 4096];
            match stdout.read(&mut buffer) {
                Ok(0) => pipe_closed = true,
                Ok(count) => {
                    if count > max_output.saturating_sub(bytes.len()) {
                        return Err(ProbeError::OutputLimit);
                    }
                    bytes.extend_from_slice(buffer.get(..count).ok_or(ProbeError::Io)?);
                }
                Err(error) if error.kind() == ErrorKind::WouldBlock => {}
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(_) => return Err(ProbeError::Io),
            }
        }
        // Do not reap while descendants can still hold stdout: the unreaped
        // child pins the PGID against reuse until cleanup signals the group.
        if pipe_closed {
            // waitid(WNOWAIT) observes termination without releasing the PID.
            let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
            // SAFETY: info is a writable full-size siginfo_t; P_PID selects
            // our owned direct child and WNOWAIT retains its identity.
            let result = unsafe {
                libc::waitid(libc::P_PID, group as libc::id_t, info.as_mut_ptr(), libc::WEXITED | libc::WNOHANG | libc::WNOWAIT)
            };
            if result < 0 {
                return Err(ProbeError::Io);
            }
            // SAFETY: successful waitid initializes info; zero si_pid means
            // WNOHANG found no state change.
            let info = unsafe { info.assume_init() };
            if unsafe { info.si_pid() } == group {
                // Clean descendants while PID still pins the group, then reap.
                unsafe { libc::kill(-group, libc::SIGKILL) };
                let status = owned.child.wait().map_err(|_| ProbeError::Io)?;
                // The group was already collected. Suppress a second signal
                // after wait has released the child's PID for reuse.
                owned.group = 0;
                return Ok(ProbeOutput { success: status.success(), stdout: bytes });
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}
