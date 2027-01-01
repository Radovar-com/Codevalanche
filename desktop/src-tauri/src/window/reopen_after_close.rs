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

/// The single-instance callback can arrive just after the closing thread
/// checks for another launch. Whichever signal arrives last starts the
/// waiting process. A simultaneous click and close must do so only once.
struct Relaunch {
    requested: AtomicBool,
    finishing: AtomicBool,
    started: std::sync::Once,
}

impl Relaunch {
    const fn new() -> Self {
        Self {
            requested: AtomicBool::new(false),
            finishing: AtomicBool::new(false),
            started: std::sync::Once::new(),
        }
    }

    fn request(&self, launch: impl FnOnce()) {
        self.requested.store(true, Ordering::SeqCst);
        if self.finishing.load(Ordering::SeqCst) {
            self.started.call_once(launch);
        }
    }

    fn finish(&self, launch: impl FnOnce()) {
        self.finishing.store(true, Ordering::SeqCst);
        if self.requested.load(Ordering::SeqCst) {
            self.started.call_once(launch);
        }
    }
}

static RELAUNCH: Relaunch = Relaunch::new();
/// This start has failed and the process is on its way out.
static START_FAILED: AtomicBool = AtomicBool::new(false);

/// The start failed: the person is told to open the app again, and may do so while this
/// process still says it or stops what it began.
pub fn start_failed() {
    START_FAILED.store(true, Ordering::SeqCst);
}

/// Whether a launch now would be handed to a process whose start has failed.
pub fn is_start_failed() -> bool {
    START_FAILED.load(Ordering::SeqCst)
}

/// Whether a launch waits for this process to leave.
pub fn is_requested() -> bool {
    RELAUNCH.requested.load(Ordering::SeqCst)
}

/// A launch arrived during the close: open again once it completes.
pub fn request() {
    RELAUNCH.request(launch);
}

/// Called by the process that leaves after a completed close or a failed start.
pub fn spawn_if_requested() {
    RELAUNCH.finish(launch);
}

fn launch() {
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
        let launches = std::cell::Cell::new(0);
        let spawn = || launches.set(launches.get() + 1);
        let clicks = Relaunch::new();
        clicks.request(spawn);
        clicks.request(spawn);
        assert_eq!(launches.get(), 0, "the current instance is still closing");
        clicks.finish(spawn);
        clicks.finish(spawn);
        assert_eq!(launches.get(), 1, "one new instance, not one per click");
    }

    #[test]
    fn a_click_as_the_error_message_closes_still_launches_exactly_once() {
        let launches = std::cell::Cell::new(0);
        let spawn = || launches.set(launches.get() + 1);
        let clicks = Relaunch::new();
        clicks.finish(spawn);
        assert_eq!(launches.get(), 0, "no click yet");
        clicks.request(spawn);
        clicks.request(spawn);
        assert_eq!(launches.get(), 1, "the final check has already run");
    }

    #[test]
    fn a_racing_click_and_close_launch_only_one_waiter() {
        let launches = std::sync::atomic::AtomicUsize::new(0);
        let spawn = || { launches.fetch_add(1, Ordering::SeqCst); };
        let clicks = Relaunch::new();
        let both = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| { both.wait(); clicks.request(spawn); });
            both.wait();
            clicks.finish(spawn);
        });
        assert_eq!(launches.load(Ordering::SeqCst), 1);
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
