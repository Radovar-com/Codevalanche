//! A launch that arrives while Codevalanche is closing opens it again once the
//! close has finished (Maintainer, 1.1.78.1, 4 Dec 2026: two clicks on the icon during
//! a 12 s close did nothing, and the window came back only on a third click).
//!
//! The closing Studio cannot be shown again: its cleanup has already stopped the
//! engine. So the click is remembered, and the process that leaves after a
//! completed close starts a new one. The new one waits for the old one to be gone
//! before it takes the single-instance lock, or it would hand itself back to the
//! instance that is leaving.

use std::sync::atomic::{AtomicBool, Ordering};

/// Names the process the new instance waits for. Read and removed at start-up.
pub const WAIT_FOR_PID_ENV: &str = "CODEVALANCHE_REOPEN_AFTER_PID";
/// How long the new instance waits for the old one to leave.
const WAIT_MS: u32 = 30_000;

static REQUESTED: AtomicBool = AtomicBool::new(false);

/// A launch arrived during the close: open again once it completes.
pub fn request() {
    REQUESTED.store(true, Ordering::SeqCst);
}

/// True once if a launch arrived during the close.
fn take_request() -> bool {
    REQUESTED.swap(false, Ordering::SeqCst)
}

/// Called by the process that leaves after a completed close.
pub fn spawn_if_requested() {
    if !take_request() {
        return;
    }
    let Ok(exe) = std::env::current_exe() else { return };
    let _ = crate::commands::authorities::install_on_quit_liveness::spawn_deferred_launch(&reopen_launch(exe));
}

/// The new instance: the same executable, told which process to wait for. It
/// starts outside this process's Jobs, so it outlives the closing instance.
fn reopen_launch(exe: std::path::PathBuf) -> crate::commands::authorities::install_on_quit_liveness::DeferredLaunch {
    let current_dir = exe.parent().map(std::path::Path::to_path_buf).unwrap_or_else(std::env::temp_dir);
    crate::commands::authorities::install_on_quit_liveness::DeferredLaunch {
        program: exe,
        args: Vec::new(),
        env: vec![(WAIT_FOR_PID_ENV, std::process::id().to_string())],
        current_dir,
    }
}

/// The process this instance waits for, if it was started by `spawn_if_requested`.
fn pid_to_wait_for(value: Option<&str>) -> Option<u32> {
    value?.trim().parse::<u32>().ok().filter(|pid| *pid != 0 && *pid != std::process::id())
}

/// First thing at start-up: an instance opened after a close waits until the
/// closing one has left, at most 30 s.
pub fn wait_for_closing_instance() {
    let value = std::env::var(WAIT_FOR_PID_ENV).ok();
    // Removed before any thread starts, so no child process inherits it.
    std::env::remove_var(WAIT_FOR_PID_ENV);
    let Some(pid) = pid_to_wait_for(value.as_deref()) else { return };
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
        // SAFETY: the handle is checked and closed; a process already gone yields null.
        unsafe {
            let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if !handle.is_null() {
                WaitForSingleObject(handle, WAIT_MS);
                CloseHandle(handle);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = pid;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_launch_during_close_opens_the_app_once_after_the_close() {
        assert!(!take_request(), "nothing asked: the close just leaves");
        request();
        request();
        assert!(take_request(), "a launch during the close is remembered");
        assert!(!take_request(), "and opens one new instance, not one per click");
    }

    #[test]
    fn the_reopened_instance_is_this_executable_told_to_wait_for_this_process() {
        let exe = std::env::current_exe().unwrap();
        let launch = reopen_launch(exe.clone());
        assert_eq!(launch.program, exe);
        assert!(launch.args.is_empty());
        assert_eq!(launch.env, vec![(WAIT_FOR_PID_ENV, std::process::id().to_string())]);
    }

    #[test]
    fn the_new_instance_waits_only_for_a_real_other_process() {
        assert_eq!(pid_to_wait_for(Some("4242")), Some(4242));
        assert_eq!(pid_to_wait_for(Some(" 4242 ")), Some(4242));
        assert_eq!(pid_to_wait_for(None), None);
        assert_eq!(pid_to_wait_for(Some("")), None);
        assert_eq!(pid_to_wait_for(Some("0")), None);
        assert_eq!(pid_to_wait_for(Some("abc")), None);
        assert_eq!(pid_to_wait_for(Some(&std::process::id().to_string())), None, "never waits for itself");
    }
}
