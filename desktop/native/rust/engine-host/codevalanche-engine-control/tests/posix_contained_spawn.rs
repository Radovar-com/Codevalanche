#![cfg(unix)]
use codevalanche_engine_control::contained_spawn::spawn;
use std::io::Read;
use std::os::unix::ffi::OsStringExt;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

struct Temp(PathBuf);
impl Temp {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!("astra122-engine-process-{}-{}", std::process::id(), NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn path(&self) -> &Path { &self.0 }
}
impl Drop for Temp { fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); } }
struct Unrelated(std::process::Child);
impl Drop for Unrelated { fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); } }
fn command(script: &str) -> Command { let mut cmd = Command::new("/bin/sh"); cmd.args(["-c", script]); cmd }
fn until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready() { assert!(Instant::now() < deadline, "condition deadline elapsed"); std::thread::sleep(Duration::from_millis(5)); }
}
fn pinned(pid: u32) -> bool {
    let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
    // SAFETY: this test observes its child without consuming the PID anchor.
    unsafe { libc::waitid(libc::P_PID, pid, info.as_mut_ptr(), libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) == 0 && info.assume_init().si_pid() == pid as libc::pid_t }
}
fn assert_reaped(pid: u32) {
    let mut status = 0;
    assert_eq!(unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) }, -1);
    assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ECHILD));
}

// Dropping Command arguments/cwd/env overrides or failing to set PGID breaks
// this actual launch; output expectations are literal fixture values.
#[test]
fn ordinary_unrestricted_spawn_preserves_command_arguments_directory_and_environment() {
    let root = Temp::new();
    std::env::set_var("ASTRA122_ENGINE_INHERITED", "parent-value");
    std::env::set_var("ASTRA122_ENGINE_REMOVED", "must-not-leak");
    let mut cmd = command("printf '%s' \"$1\"; printf '|%s|%s|%s' \"$ASTRA122_ENGINE_INHERITED\" \"$ASTRA122_ENGINE_REMOVED\" \"$ASTRA122_ENGINE_OVERRIDE\"; printf stderr >&2; test -f fixture || exit 38; exit 37");
    let literal = b"literal \" ' $(touch injected) \xff".to_vec();
    cmd.arg("fixture").arg(std::ffi::OsString::from_vec(literal.clone())).current_dir(root.path())
        .env_remove("ASTRA122_ENGINE_REMOVED").env("ASTRA122_ENGINE_OVERRIDE", "override-value");
    std::fs::write(root.path().join("fixture"), b"exists").unwrap();
    let (mut child, job) = spawn(&cmd).unwrap();
    std::env::remove_var("ASTRA122_ENGINE_INHERITED");
    std::env::remove_var("ASTRA122_ENGINE_REMOVED");
    assert_eq!(unsafe { libc::getpgid(child.id() as libc::pid_t) }, child.id() as libc::pid_t);
    assert_ne!(child.id() as libc::pid_t, unsafe { libc::getpgrp() });
    let mut stdout = Vec::new();
    child.stdout.take().unwrap().read_to_end(&mut stdout).unwrap();
    let mut stderr = Vec::new();
    child.stderr.take().unwrap().read_to_end(&mut stderr).unwrap();
    let mut expected = literal;
    expected.extend(b"|parent-value||override-value");
    assert_eq!(stdout, expected);
    assert_eq!(stderr, b"stderr");
    assert!(!root.path().join("injected").exists());
    assert_eq!(child.wait().unwrap().code(), Some(37));
    assert!(pinned(child.id()), "wait must retain the PID until scope cleanup");
    drop(job);
    assert_reaped(child.id());
}

// An early try_wait/wait reap would release a stale group ID for reuse.
#[test]
fn wait_status_retains_the_anchor_and_job_drop_preserves_an_unrelated_child() {
    let mut unrelated = Unrelated(Command::new("/bin/sleep").arg("60").spawn().unwrap());
    let (mut child, job) = spawn(&command("exit 19")).unwrap();
    until(|| child.try_wait().unwrap().is_some());
    assert_eq!(child.try_wait().unwrap().unwrap().code(), Some(19));
    assert_eq!(child.wait().unwrap().code(), Some(19));
    assert!(pinned(child.id()));
    drop(job);
    assert_reaped(child.id());
    assert_eq!(child.try_wait().unwrap().unwrap().code(), Some(19));
    assert_eq!(child.wait().unwrap().code(), Some(19));
    assert!(unrelated.0.try_wait().unwrap().is_none());
    assert!(child.kill().is_err(), "a reaped numeric PID has no kill authority");
    assert!(unrelated.0.try_wait().unwrap().is_none());
}

#[test]
fn child_kill_reports_signal_status_and_retains_anchor_until_job_cleanup() {
    let (mut child, job) = spawn(&command("exec sleep 60")).unwrap();
    assert!(child.try_wait().unwrap().is_none());
    child.kill().unwrap();
    assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
    assert!(pinned(child.id()));
    drop(job);
    assert_reaped(child.id());
}

#[test]
fn job_drop_terminates_a_live_root_even_while_child_handle_remains() {
    let (mut child, job) = spawn(&command("exec sleep 60")).unwrap();
    let pid = child.id();
    drop(job);
    assert_reaped(pid);
    assert_eq!(child.wait().unwrap().signal(), Some(libc::SIGKILL));
}

#[test]
fn child_drop_does_not_end_the_retained_job_early() {
    let (child, job) = spawn(&command("exec sleep 60")).unwrap();
    let pid = child.id();
    drop(child);
    assert_eq!(unsafe { libc::kill(pid as libc::pid_t, 0) }, 0);
    drop(job);
    assert_reaped(pid);
}

// Invalid creation fails before the target has any side effect.
#[test]
fn invalid_creation_fails_before_target_side_effects() {
    let root = Temp::new();
    let mut cmd = command("touch executed");
    cmd.current_dir(root.path());
    assert!(spawn(&Command::new("/missing/astra122-engine")).is_err());
    cmd.current_dir(root.path().join("missing"));
    assert!(spawn(&cmd).is_err());
    assert!(!root.path().join("executed").exists());
}

// A natural root exit is not evidence that a normal descendant has exited.
#[test]
fn root_exit_wait_preserves_descendants_until_job_drop_then_cleans_the_group() {
    #[cfg(target_os = "linux")]
    assert_eq!(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) }, 0);
    let root = Temp::new();
    let mut cmd = command("sleep 60 & printf '%s' \"$!\" > descendant; exit 23");
    cmd.current_dir(root.path());
    let (mut child, job) = spawn(&cmd).unwrap();
    let mut descendant = None;
    until(|| { descendant = std::fs::read_to_string(root.path().join("descendant")).ok().and_then(|text| text.parse::<libc::pid_t>().ok()).filter(|pid| *pid > 0); descendant.is_some() });
    let descendant = descendant.unwrap();
    assert_eq!(child.wait().unwrap().code(), Some(23));
    assert_eq!(unsafe { libc::kill(descendant, 0) }, 0, "wait killed a normal descendant before job cleanup");
    assert!(pinned(child.id()));
    drop(job);
    #[cfg(target_os = "linux")]
    {
        let mut status = 0;
        assert_eq!(unsafe { libc::waitpid(descendant, &mut status, 0) }, descendant);
        assert_eq!(std::process::ExitStatus::from_raw(status).signal(), Some(libc::SIGKILL));
    }
    #[cfg(not(target_os = "linux"))]
    until(|| unsafe { libc::kill(descendant, 0) } < 0);
    assert_reaped(child.id());
}

// A foreign reaper removes authority. Retaining a numeric PGID is insufficient.
#[test]
fn stolen_root_wait_ownership_never_signals_its_former_group() {
    #[cfg(target_os = "linux")]
    assert_eq!(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) }, 0);
    let root = Temp::new();
    let mut cmd = command("sleep 60 & printf '%s' \"$!\" > descendant; exit 0");
    cmd.current_dir(root.path());
    let (mut child, job) = spawn(&cmd).unwrap();
    let mut descendant = None;
    until(|| { descendant = std::fs::read_to_string(root.path().join("descendant")).ok().and_then(|text| text.parse::<libc::pid_t>().ok()).filter(|pid| *pid > 0); descendant.is_some() });
    let descendant = descendant.unwrap();
    assert!(child.wait().unwrap().success());
    let mut status = 0;
    assert_eq!(unsafe { libc::waitpid(child.id() as libc::pid_t, &mut status, 0) }, child.id() as libc::pid_t);
    drop(job);
    let alive = unsafe { libc::kill(descendant, 0) } == 0;
    unsafe { libc::kill(descendant, libc::SIGKILL); }
    #[cfg(target_os = "linux")]
    assert_eq!(unsafe { libc::waitpid(descendant, &mut status, 0) }, descendant);
    assert!(alive, "cleanup signaled a group after losing the PID anchor");
    assert!(child.try_wait().is_err());
}
