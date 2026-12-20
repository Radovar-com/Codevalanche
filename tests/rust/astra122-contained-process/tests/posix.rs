#![cfg(unix)]

use astra122_contained_process::{confirm, identity};
use astra122_contained_process::contained_process::{spawn_contained, ContainedChild, ContainmentVerificationError};
use astra122_contained_process::sidecar_supervisor::{SidecarSupervisor, SupervisorPolicy};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
use std::time::{Duration, Instant};

fn spawn(script: &str, cwd: &Path) -> ContainedChild {
    spawn_contained(Path::new("/bin/sh"), &["-c".into(), script.into()], cwd, &BTreeMap::new()).unwrap()
}
fn until(mut ready: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready() {
        assert!(Instant::now() < deadline, "condition was not observed before deadline");
        std::thread::sleep(Duration::from_millis(5));
    }
}
fn exited(child: &ContainedChild) -> u32 {
    let mut code = None;
    until(|| { code = child.exit_code(); code.is_some() });
    code.unwrap()
}
fn assert_reaped(pid: u32) {
    let mut status = 0;
    // SAFETY: waitpid only observes/reaps this fixture's former direct child.
    assert_eq!(unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) }, -1);
    assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ECHILD));
}

// A constant None or an early try_wait/reap breaks exit detection or PID safety.
#[test]
fn observes_zero_nonzero_and_signal_exit_without_releasing_the_pid_anchor() {
    for (script, want) in [("exit 0", 0), ("exit 37", 37), ("kill -TERM $$", 143)] {
        let mut child = spawn(script, Path::new("/"));
        let pid = child.pid;
        assert_eq!(exited(&child), want);
        assert_eq!(child.exit_code(), Some(want));
        let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
        // SAFETY: WNOWAIT retains our child; info is a complete writable buffer.
        assert_eq!(unsafe { libc::waitid(libc::P_PID, pid, info.as_mut_ptr(), libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) }, 0);
        assert_eq!(unsafe { info.assume_init().si_pid() }, pid as libc::pid_t);
        let receipt = confirm(&mut child, Duration::from_secs(1)).unwrap();
        assert_eq!(receipt, (identity(&child), pid));
        assert_reaped(pid);
        // Repeated cleanup must not signal a numeric PID after reaping it.
        child.terminate();
        assert_eq!(confirm(&mut child, Duration::ZERO).unwrap(), receipt);
        assert_eq!(child.exit_code(), Some(want));
    }
}

// Omitting process_group(0) lets the sidecar share its parent's signal scope.
#[test]
fn spawn_assigns_a_private_group_before_target_execution() {
    let mut child = spawn("exec sleep 60", Path::new("/"));
    assert_eq!(unsafe { libc::getpgid(child.pid as libc::pid_t) }, child.pid as libc::pid_t);
    assert_ne!(child.pid as libc::pid_t, unsafe { libc::getpgrp() });
    let pid = child.pid;
    confirm(&mut child, Duration::from_secs(1)).unwrap();
    assert_reaped(pid);
}

// Identity must come from the owned creation, never the public reporting PID.
#[test]
fn cleanup_ignores_a_replaced_reporting_pid_and_preserves_an_unrelated_process() {
    let mut unrelated = std::process::Command::new("/bin/sleep").arg("60").spawn().unwrap();
    let mut child = spawn("exec sleep 60", Path::new("/"));
    let owned_pid = child.pid;
    child.pid = unrelated.id();
    let result = confirm(&mut child, Duration::from_secs(1));
    let unrelated_alive = unrelated.try_wait().unwrap().is_none();
    unrelated.kill().unwrap();
    unrelated.wait().unwrap();
    assert!(unrelated_alive, "cleanup signaled an unrelated reporting PID");
    assert_eq!(result.unwrap().1, owned_pid);
    assert_reaped(owned_pid);
}

// ECHILD means a foreign reaper removed the only PID-reuse anchor.
#[test]
fn lost_wait_ownership_never_produces_a_receipt() {
    let mut child = spawn("exit 0", Path::new("/"));
    let mut status = 0;
    assert_eq!(unsafe { libc::waitpid(child.pid as libc::pid_t, &mut status, 0) }, child.pid as libc::pid_t);
    assert_eq!(confirm(&mut child, Duration::from_secs(1)), Err(ContainmentVerificationError::Unavailable));
    drop(child);
}

// Without a POSIX receipt the real monitor retains the dead owner forever.
#[test]
fn real_supervisor_replaces_a_failed_sidecar_after_owned_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let child = spawn("exit 23", root.path());
    let launches = Arc::new(AtomicUsize::new(0));
    let observed = launches.clone();
    let directory = root.path().to_path_buf();
    let mut supervisor = SidecarSupervisor::adopt_with_policy(Box::new(child), Arc::new(move |_| {
        observed.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(spawn("exec sleep 60", &directory)))
    }), SupervisorPolicy { poll_interval: Duration::from_millis(5), backoff: [Duration::from_millis(5); 3], restart_window: Duration::from_secs(600) });
    until(|| launches.load(Ordering::SeqCst) == 1);
    supervisor.shutdown();
}

#[test]
fn failed_spawn_does_not_execute_any_target_or_inherit_parent_environment() {
    let root = tempfile::tempdir().unwrap();
    let args = ["-c".into(), "touch executed".into()];
    assert!(spawn_contained(Path::new("/missing/astra122-executable"), &args, root.path(), &BTreeMap::new()).is_err());
    assert!(spawn_contained(Path::new("/bin/sh"), &args, &root.path().join("missing"), &BTreeMap::new()).is_err());
    assert!(!root.path().join("executed").exists());
    std::env::set_var("ASTRA122_CONTAINMENT_SECRET", "synthetic-parent-only-canary");
    let mut child = spawn("test -z \"$ASTRA122_CONTAINMENT_SECRET\"", root.path());
    std::env::remove_var("ASTRA122_CONTAINMENT_SECRET");
    assert_eq!(exited(&child), 0);
    confirm(&mut child, Duration::from_secs(1)).unwrap();
}

// Dropping an admitted owner is the supervisor's cancellation path.
#[test]
fn dropping_a_live_owner_terminates_and_reaps_its_root() {
    let child = spawn("exec sleep 60", Path::new("/"));
    let pid = child.pid;
    drop(child);
    assert_reaped(pid);
}

// Sending a signal only to the root leaves a normal in-group child running.
#[test]
fn group_cleanup_and_drop_stop_descendants_after_the_root_has_exited() {
    #[cfg(target_os = "linux")]
    {
        // A minimal container's PID 1 may not reap orphan zombies. This test
        // becomes their actual parent so the group can disappear observably.
        assert_eq!(unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) }, 0);
    }
    for drop_owner in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let mut child = spawn("sleep 60 & printf '%s' \"$!\" > descendant; exit 19", root.path());
        let root_pid = child.pid;
        let marker = root.path().join("descendant");
        let mut descendant = None;
        until(|| {
            descendant = std::fs::read_to_string(&marker).ok().and_then(|value| value.parse::<libc::pid_t>().ok()).filter(|pid| *pid > 0);
            descendant.is_some()
        });
        let descendant = descendant.unwrap();
        until(|| {
            let mut info = std::mem::MaybeUninit::<libc::siginfo_t>::zeroed();
            let outcome = unsafe { libc::waitid(libc::P_PID, root_pid, info.as_mut_ptr(), libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
            outcome == 0 && unsafe { info.assume_init().si_pid() } == root_pid as libc::pid_t
        });
        let observed_exit = child.exit_code();
        let child_was_alive = unsafe { libc::kill(descendant, 0) } == 0;
        #[cfg(target_os = "linux")]
        let reaper = std::thread::spawn(move || {
            let mut status = 0;
            let deadline = Instant::now() + Duration::from_secs(6);
            loop {
                let result = unsafe { libc::waitpid(descendant, &mut status, libc::WNOHANG) };
                if result == descendant { return; }
                assert!(Instant::now() < deadline, "descendant was not reaped");
                std::thread::sleep(Duration::from_millis(5));
            }
        });
        let result = if drop_owner {
            drop(child);
            let deadline = Instant::now() + Duration::from_secs(1);
            while unsafe { libc::kill(descendant, 0) } == 0 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            let gone = unsafe { libc::kill(descendant, 0) } != 0;
            if !gone { unsafe { libc::kill(descendant, libc::SIGKILL); } }
            if gone { Ok(()) } else { Err(ContainmentVerificationError::Unconfirmed) }
        } else {
            let outcome = confirm(&mut child, Duration::from_secs(1)).map(|_| ());
            // A RED implementation may have killed only the root. Clean up
            // that fixture before asserting so failed tests do not leak it.
            if outcome.is_err() { unsafe { libc::kill(descendant, libc::SIGKILL); } }
            outcome
        };
        #[cfg(target_os = "linux")]
        reaper.join().unwrap();
        assert_eq!(observed_exit, Some(19));
        assert!(child_was_alive);
        assert!(result.is_ok(), "owned process group was not confirmed empty: {result:?}");
        assert_reaped(root_pid);
    }
}
