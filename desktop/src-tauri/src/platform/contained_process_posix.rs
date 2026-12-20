//! Owned POSIX process-group cleanup. Deliberate group/session escape is not
//! prevented; this is not the Windows Job kill-on-close security contract.
use super::*;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
#[path = "contained_process_gate.rs"]
mod gate;

#[derive(Default)]
struct RootState {
    exit_code: Option<u32>,
    reaped: bool,
    ownership_lost: bool,
    signaled: bool,
    empty: bool,
}

pub struct ContainedChild {
    // This private creation identity never comes from the public reporting PID.
    root: libc::pid_t,
    state: Mutex<RootState>,
    pub pid: u32,
    identity: uuid::Uuid,
    gate: Option<gate::SuspendedGate>,
    // Agent-turn launches are owned by the separate guardian process; every
    // operation then delegates to it and this owner never signals numerically.
    guardian: Option<crate::contained_process::guardian::GuardianChild>,
}

fn error_number() -> u32 {
    std::io::Error::last_os_error().raw_os_error().unwrap_or(libc::EIO) as u32
}

fn status_code(status: std::process::ExitStatus) -> u32 {
    status.code().map(|code| code as u32)
        .unwrap_or_else(|| 128 + status.signal().unwrap_or(0) as u32)
}

impl ContainedChild {
    pub(crate) fn identity(&self) -> uuid::Uuid { self.identity }
    pub(crate) fn never_started_confirmed(&self) -> bool {
        self.guardian.as_ref().is_some_and(|guardian| guardian.never_started_confirmed())
    }

    // Always check kernel parentage, even if an earlier poll cached the exit.
    // WNOWAIT keeps the root PID reserved until all numeric signaling is over.
    fn observe(&self, state: &mut RootState) -> Result<(), ContainmentVerificationError> {
        if state.ownership_lost { return Err(ContainmentVerificationError::Unavailable); }
        if state.reaped { return Ok(()); }
        loop {
            let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
            // SAFETY: P_PID addresses our unreaped direct child; info is a full
            // writable siginfo_t and WNOWAIT does not release the PID anchor.
            let result = unsafe { libc::waitid(libc::P_PID, self.root as libc::id_t,
                info.as_mut_ptr(), libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
            if result < 0 {
                let code = error_number();
                if code == libc::EINTR as u32 { continue; }
                if code == libc::ECHILD as u32 {
                    state.ownership_lost = true;
                    return Err(ContainmentVerificationError::Unavailable);
                }
                return Err(ContainmentVerificationError::Query(code));
            }
            // SAFETY: waitid succeeded; zero initialization supplies si_pid=0
            // on systems that leave the buffer unchanged when WNOHANG finds none.
            let info = unsafe { info.assume_init() };
            if unsafe { info.si_pid() } == self.root {
                let status = unsafe { info.si_status() } as u32;
                state.exit_code = Some(if info.si_code == libc::CLD_EXITED { status } else { 128 + status });
            }
            return Ok(());
        }
    }

    fn signal_owned(&self, state: &mut RootState) -> Result<(), ContainmentVerificationError> {
        self.observe(state)?;
        if state.reaped || state.signaled { return Ok(()); }
        // SAFETY: the unreaped direct child pins this positive creation PGID.
        // The root may have moved groups, so signal its pinned PID as well.
        let group_result = unsafe { libc::kill(-self.root, libc::SIGKILL) };
        let group_error = if group_result < 0 { Some(error_number()) } else { None };
        let root_result = unsafe { libc::kill(self.root, libc::SIGKILL) };
        let root_error = if root_result < 0 { Some(error_number()) } else { None };
        if let Some(code) = group_error.filter(|code| *code != libc::ESRCH as u32)
            .or(root_error.filter(|code| *code != libc::ESRCH as u32)) {
            return Err(ContainmentVerificationError::Termination(code));
        }
        state.signaled = true;
        Ok(())
    }

    fn reap(&self, state: &mut RootState) -> Result<bool, ContainmentVerificationError> {
        if state.ownership_lost { return Err(ContainmentVerificationError::Unavailable); }
        if state.reaped { return Ok(true); }
        let mut status = 0;
        // SAFETY: waitpid addresses only the direct child whose ownership was
        // checked before signaling. WNOHANG bounds this call.
        let result = unsafe { libc::waitpid(self.root, &mut status, libc::WNOHANG) };
        if result == self.root {
            state.exit_code = Some(status_code(std::process::ExitStatus::from_raw(status)));
            // No PID or PGID signal is permitted after this transition.
            state.reaped = true;
            return Ok(true);
        }
        if result < 0 {
            let code = error_number();
            if code == libc::EINTR as u32 { return Ok(false); }
            if code == libc::ECHILD as u32 {
                state.ownership_lost = true;
                return Err(ContainmentVerificationError::Unavailable);
            }
            return Err(ContainmentVerificationError::Query(code));
        }
        Ok(false)
    }

    pub fn exit_code(&self) -> Option<u32> {
        if let Some(guardian) = self.guardian.as_ref() { return guardian.exit_code(); }
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = self.observe(&mut state);
        state.exit_code
    }

    pub fn terminate(&mut self) {
        if let Some(guardian) = self.guardian.as_mut() { guardian.terminate(); return; }
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = self.signal_owned(&mut state);
    }

    pub(crate) fn terminate_and_confirm_empty(&mut self, timeout: Duration)
        -> Result<ContainmentReceipt, ContainmentVerificationError>
    {
        if let Some(guardian) = self.guardian.as_mut() {
            guardian.stop(timeout)?;
            // The guardian reports the CLI it resumed, not its own launcher PID.
            return Ok(ContainmentReceipt { identity: self.identity, root_pid: self.pid });
        }
        let deadline = Instant::now() + timeout.min(Duration::from_secs(5));
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if state.empty { return Ok(self.receipt()); }
        self.signal_owned(&mut state)?;
        loop {
            if self.reap(&mut state)? {
                // Query only: the root is reaped, so the PGID could now be reused.
                // EPERM and surviving zombies are not proof of an empty group.
                if unsafe { libc::kill(-self.root, 0) } < 0 {
                    let code = error_number();
                    if code != libc::ESRCH as u32 { return Err(ContainmentVerificationError::Query(code)); }
                    state.empty = true;
                    return Ok(self.receipt());
                }
            }
            if Instant::now() >= deadline { return Err(ContainmentVerificationError::Unconfirmed); }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn receipt(&self) -> ContainmentReceipt {
        ContainmentReceipt { identity: self.identity, root_pid: self.root as u32 }
    }

    pub(crate) fn resume(&mut self) -> Result<(), ContainmentError> {
        if let Some(guardian) = self.guardian.as_mut() {
            self.pid = guardian.resume()?;
            return Ok(());
        }
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.observe(&mut state).is_err() || state.reaped || state.signaled {
            return Err(ContainmentError::Resume(libc::ESRCH as u32));
        }
        drop(state);
        let gate = self.gate.take().ok_or(ContainmentError::Resume(libc::EINVAL as u32))?;
        if let Err(error) = gate.resume() {
            self.terminate();
            return Err(ContainmentError::Resume(error.raw_os_error().unwrap_or(libc::EIO) as u32));
        }
        Ok(())
    }
}

impl Drop for ContainedChild {
    fn drop(&mut self) {
        if let Some(guardian) = self.guardian.as_mut() { guardian.terminate(); return; }
        let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let _ = self.signal_owned(&mut state);
        let deadline = Instant::now() + Duration::from_millis(250);
        while !state.ownership_lost && !state.reaped {
            match self.reap(&mut state) { Ok(true) | Err(_) => break, Ok(false) => {} }
            if Instant::now() >= deadline {
                // A SIGKILLed process may be stuck in an uninterruptible kernel
                // wait. Transfer only reaping to a worker; never signal it again.
                let root = self.root;
                let _ = std::thread::Builder::new().name("contained-process-reaper".into()).spawn(move || {
                    let mut status = 0;
                    while unsafe { libc::waitpid(root, &mut status, 0) } < 0
                        && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {}
                });
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

pub fn spawn_contained(executable: &Path, args: &[String], cwd: &Path, env: &BTreeMap<String, String>)
    -> Result<ContainedChild, ContainmentError>
{
    let child = Command::new(executable).args(args).current_dir(cwd).env_clear().envs(env)
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .process_group(0).spawn().map_err(|error| ContainmentError::Spawn(error.to_string()))?;
    // Child::drop does not reap; this owner exclusively manages waitid/waitpid.
    let root = child.id() as libc::pid_t;
    Ok(ContainedChild { root, pid: child.id(), state: Mutex::new(RootState::default()), identity: uuid::Uuid::new_v4(), gate: None, guardian: None })
}

pub fn create_contained_suspended(executable: &Path, args: &[String], cwd: &Path, env: &BTreeMap<String, String>) -> Result<ContainedChild, ContainmentError> {
    gate::create(executable, args, cwd, env, false).map(|(child, _)| child)
}
pub fn create_contained_suspended_piped(executable: &Path, args: &[String], cwd: &Path, env: &BTreeMap<String, String>) -> Result<ContainedPipedChild, ContainmentError> {
    let (child, pipes) = gate::create(executable, args, cwd, env, true)?;
    let [stdin, stdout, stderr] = pipes.expect("piped creation returns its three parent endpoints");
    Ok(ContainedPipedChild { child, stdin, stdout, stderr })
}
pub fn create_contained_suspended_piped_with_identity(_executable: &Path, _args: &[String], _cwd: &Path, _env: &BTreeMap<String, String>, _identity: uuid::Uuid) -> Result<ContainedPipedChild, ContainmentError> {
    Err(ContainmentError::Unsupported)
}
pub fn recover_named_containment(_identity: uuid::Uuid, _root_pid: u32, _timeout: Duration) -> Result<ContainmentReceipt, ContainmentVerificationError> {
    Err(ContainmentVerificationError::Unsupported)
}
/// Read-only: only a guardian-owned turn (every POSIX agent-turn launch) can
/// attest that its whole descendant tree is gone. It never signals; a live
/// member stays `Unconfirmed`, and an identity this owner did not launch
/// through a guardian stays `Unsupported`.
pub fn verify_named_containment_empty(identity: uuid::Uuid, root_pid: u32, timeout: Duration) -> Result<ContainmentReceipt, ContainmentVerificationError> {
    crate::contained_process::guardian::verify_empty(identity, root_pid, timeout)
}
pub(crate) fn from_guardian(child: crate::contained_process::guardian::GuardianChild) -> ContainedChild {
    let pid = child.initial_pid();
    ContainedChild {
        root: pid as libc::pid_t,
        state: Mutex::new(RootState::default()),
        pid,
        identity: child.identity,
        gate: None,
        guardian: Some(child),
    }
}
