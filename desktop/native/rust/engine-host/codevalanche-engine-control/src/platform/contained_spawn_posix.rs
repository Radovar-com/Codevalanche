//! Owned process-group cleanup for the ordinary control-host path. This is
//! neither a security sandbox nor an equivalent of Windows Job resource caps.
use std::fs::File;
use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Default)]
struct State {
    status: Option<ExitStatus>,
    reaped: bool,
    ownership_lost: bool,
    group_signaled: bool,
}
#[derive(Debug)]
struct JobScope { root: libc::pid_t, state: Mutex<State> }

impl JobScope {
    fn observe(&self, state: &mut State) -> io::Result<Option<ExitStatus>> {
        if state.ownership_lost { return Err(io::Error::from_raw_os_error(libc::ECHILD)); }
        if state.reaped { return Ok(state.status); }
        loop {
            let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
            // SAFETY: this is our direct child and a complete writable buffer.
            // WNOWAIT preserves its PID, preventing reuse of the cleanup PGID.
            let result = unsafe { libc::waitid(libc::P_PID, self.root as libc::id_t,
                info.as_mut_ptr(), libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
            if result < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted { continue; }
                if error.raw_os_error() == Some(libc::ECHILD) { state.ownership_lost = true; }
                return Err(error);
            }
            // SAFETY: successful waitid initializes info; its initial si_pid=0
            // also covers systems that leave no-event WNOHANG buffers unchanged.
            let info = unsafe { info.assume_init() };
            if unsafe { info.si_pid() } == self.root {
                let code = unsafe { info.si_status() };
                let raw_status = if info.si_code == libc::CLD_EXITED { code << 8 }
                    else { code | if info.si_code == libc::CLD_DUMPED { 0x80 } else { 0 } };
                state.status = Some(ExitStatus::from_raw(raw_status));
            }
            return Ok(state.status);
        }
    }

    fn kill_root(&self) -> io::Result<()> {
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.observe(&mut state)?;
        if state.reaped { return Err(io::Error::from_raw_os_error(libc::ESRCH)); }
        // SAFETY: observe retained this exact direct child's PID. No caller
        // supplies the numeric identity, and the root has not been reaped.
        if unsafe { libc::kill(self.root, libc::SIGKILL) } < 0 { return Err(io::Error::last_os_error()); }
        Ok(())
    }

    fn signal_group(&self, state: &mut State) -> io::Result<()> {
        self.observe(state)?;
        if state.reaped || state.group_signaled { return Ok(()); }
        // SAFETY: the root is still our unreaped direct child and pins its
        // original PGID. Also kill the root if it deliberately changed groups.
        let group_result = unsafe { libc::kill(-self.root, libc::SIGKILL) };
        let group_error = if group_result < 0 { Some(io::Error::last_os_error()) } else { None };
        let root_result = unsafe { libc::kill(self.root, libc::SIGKILL) };
        let root_error = if root_result < 0 { Some(io::Error::last_os_error()) } else { None };
        if let Some(error) = group_error.filter(|error| error.raw_os_error() != Some(libc::ESRCH))
            .or(root_error.filter(|error| error.raw_os_error() != Some(libc::ESRCH))) { return Err(error); }
        state.group_signaled = true;
        Ok(())
    }

    fn cleanup(&self) {
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = self.signal_group(&mut state);
        let deadline = Instant::now() + Duration::from_millis(250);
        while !state.ownership_lost && !state.reaped {
            let mut raw_status = 0;
            // SAFETY: cleanup signals the owned scope before releasing this
            // direct child's PID. WNOHANG keeps the UI-facing drop bounded.
            let result = unsafe { libc::waitpid(self.root, &mut raw_status, libc::WNOHANG) };
            if result == self.root {
                state.status = Some(ExitStatus::from_raw(raw_status));
                state.reaped = true;
                break;
            }
            if result < 0 {
                let error = io::Error::last_os_error();
                if error.kind() == io::ErrorKind::Interrupted { continue; }
                state.ownership_lost = true;
                break;
            }
            if Instant::now() >= deadline {
                let root = self.root;
                // The worker owns reaping only. Mark numeric signal authority
                // unavailable before another handle can observe this scope.
                state.ownership_lost = true;
                let _ = std::thread::Builder::new().name("engine-process-reaper".into()).spawn(move || {
                    let mut status = 0;
                    while unsafe { libc::waitpid(root, &mut status, 0) } < 0
                        && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {}
                });
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
impl Drop for JobScope { fn drop(&mut self) { self.cleanup(); } }

#[derive(Debug)]
pub struct ContainmentJob { scope: Arc<JobScope> }
// Job closure must end its scope even if the Child handle remains retained.
impl Drop for ContainmentJob { fn drop(&mut self) { self.scope.cleanup(); } }

pub struct Child {
    scope: Arc<JobScope>,
    pub stdout: Option<File>,
    pub stderr: Option<File>,
}
impl Child {
    pub fn id(&self) -> u32 { self.scope.root as u32 }
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        let mut state = self.scope.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        self.scope.observe(&mut state)
    }
    pub fn kill(&mut self) -> io::Result<()> { self.scope.kill_root() }
    pub fn wait(&mut self) -> io::Result<ExitStatus> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Some(status) = self.try_wait()? { return Ok(status); }
            if Instant::now() >= deadline { return Err(io::Error::new(io::ErrorKind::TimedOut, "owned_child_exit_timeout")); }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}
pub type ChildStdout = File;

/// Like the Windows adapter, this private control-host caller intentionally
/// inherits the control environment, then applies exact overrides/removals.
/// Its caller does not use env_clear (which &Command cannot introspect).
pub fn spawn(command: &Command) -> io::Result<(Child, ContainmentJob)> {
    let mut owned_command = Command::new(command.get_program());
    owned_command.args(command.get_args());
    if let Some(cwd) = command.get_current_dir() { owned_command.current_dir(cwd); }
    for (key, value) in command.get_envs() {
        if let Some(value) = value { owned_command.env(key, value); }
        else { owned_command.env_remove(key); }
    }
    let mut process = owned_command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped())
        .process_group(0).spawn()?;
    let scope = Arc::new(JobScope { root: process.id() as libc::pid_t, state: Mutex::new(State::default()) });
    let stdout = process.stdout.take().map(|pipe| File::from(OwnedFd::from(pipe)));
    let stderr = process.stderr.take().map(|pipe| File::from(OwnedFd::from(pipe)));
    // std::Child::drop does not reap. The shared scope retains the PID until
    // job cleanup signals the group, even after try_wait/wait reports exit.
    Ok((Child { scope: scope.clone(), stdout, stderr }, ContainmentJob { scope }))
}
