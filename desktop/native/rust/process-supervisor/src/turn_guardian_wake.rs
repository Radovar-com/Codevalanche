//! What a Linux guardian sleeps on while its provider runs: a child's end, the
//! end of the lifetime pipe and the owner's death all arrive as events, so a
//! waiting agent costs nothing and is still stopped at once.

use std::{
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    sync::atomic::{AtomicI32, Ordering},
    time::Duration,
};

/// Written by the SIGCHLD handler, so it is a plain descriptor number. It is
/// opened once and stays open for the life of the process.
static WAKE: AtomicI32 = AtomicI32::new(-1);

/// The owner can be handed over in its record without any event, so the record
/// is read again this often.
const RECHECK: Duration = Duration::from_secs(1);
/// Killed children are listed again this often, until none is left.
const STOPPING: Duration = Duration::from_millis(5);
/// How often a record is read when its owner cannot be watched (Linux < 5.3).
const UNWATCHED: Duration = Duration::from_millis(50);

extern "C" fn child_changed(_signal: libc::c_int) {
    // SAFETY: errno belongs to the interrupted code and is put back.
    unsafe {
        let errno = libc::__errno_location();
        let saved = *errno;
        wake();
        *errno = saved;
    }
}

/// Ends the current wait, or the next one if none is running.
pub(super) fn wake() {
    let fd = WAKE.load(Ordering::SeqCst);
    if fd >= 0 {
        let one = 1u64;
        // SAFETY: write is async-signal-safe and the descriptor never closes.
        // A full counter already means that a wake is waiting.
        unsafe { libc::write(fd, (&raw const one).cast(), size_of::<u64>()) };
    }
}

/// Must run before the lifetime pipe is watched and before any child exists.
pub(super) fn prepare() -> Result<(), String> {
    // SAFETY: a new descriptor; no provider inherits it.
    let fd = unsafe { libc::eventfd(0, libc::EFD_CLOEXEC | libc::EFD_NONBLOCK) };
    if fd < 0 {
        return Err("guardian_wake_unavailable".into());
    }
    WAKE.store(fd, Ordering::SeqCst);
    // SAFETY: the handler only writes to that descriptor. A handler, unlike
    // SIG_IGN, leaves zombie PIDs reserved, and exec gives the provider the
    // default action back. A blocked SIGCHLD would be inherited from whoever
    // started this helper, and by the provider after it.
    let installed = unsafe {
        let mut action: libc::sigaction = std::mem::zeroed();
        action.sa_sigaction = child_changed as extern "C" fn(libc::c_int) as libc::sighandler_t;
        action.sa_flags = libc::SA_RESTART;
        libc::sigemptyset(&mut action.sa_mask);
        let mut child: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut child);
        libc::sigaddset(&mut child, libc::SIGCHLD);
        libc::sigaction(libc::SIGCHLD, &action, std::ptr::null_mut())
            | libc::pthread_sigmask(libc::SIG_UNBLOCK, &child, std::ptr::null_mut())
    };
    if installed != 0 {
        return Err("guardian_wake_unavailable".into());
    }
    Ok(())
}

/// The physical owner whose death ends the turn.
#[derive(Default)]
pub(super) struct OwnerWatch {
    pid: Option<u32>,
    fd: Option<OwnedFd>,
}
impl OwnerWatch {
    /// Follows the owner that the record names now.
    pub(super) fn follow(&mut self, pid: Option<u32>) {
        if self.pid == pid && self.fd.is_some() {
            return;
        }
        self.pid = pid;
        self.fd = pid.and_then(|pid| {
            // SAFETY: pidfd_open only returns a new close-on-exec descriptor.
            let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0) };
            // SAFETY: a non-negative result is a descriptor nobody else owns.
            i32::try_from(fd).ok().filter(|fd| *fd >= 0).map(|fd| unsafe { OwnedFd::from_raw_fd(fd) })
        });
    }

    /// Sleeps until something ended. The caller reads the state again after it.
    pub(super) fn wait(&mut self, stopping: bool) {
        let timeout = if stopping {
            STOPPING
        } else if self.pid.is_some() && self.fd.is_none() {
            UNWATCHED
        } else {
            RECHECK
        };
        let wake = WAKE.load(Ordering::SeqCst);
        // A negative descriptor is skipped by poll. While stopping, the dead
        // owner would answer every time.
        let owner = self.fd.as_ref().filter(|_| !stopping).map_or(-1, AsRawFd::as_raw_fd);
        let mut events = [wake, owner].map(|fd| libc::pollfd { fd, events: libc::POLLIN, revents: 0 });
        // SAFETY: poll writes only to this array; the wake counter is eight bytes.
        unsafe {
            if libc::poll(events.as_mut_ptr(), events.len() as libc::nfds_t, timeout.as_millis() as libc::c_int) > 0 {
                let mut count = 0u64;
                libc::read(wake, (&raw mut count).cast(), size_of::<u64>());
                if events[1].revents != 0 {
                    // One process answers once: if the record still calls the
                    // owner alive, it is followed again from the record.
                    self.fd = None;
                }
            }
        }
    }
}
