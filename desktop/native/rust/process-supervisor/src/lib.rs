//! Small process-lifetime primitives owned by the existing containment authority.
//! Callers retain their own admission, authentication, version and timeout policy.

pub mod bounded_probe;
pub mod bounded_exchange;
#[cfg(windows)]
mod windows_child_thread;
#[cfg(windows)]
pub mod windows_process;
#[cfg(not(windows))]
mod windows_process;
pub use windows_process::SystemTool;
mod platform;

/// Name used by Windows shell discovery, including synthetic environments.
pub const WINDOWS_COMMAND_PROMPT_FILE_NAME: &str = "cmd.exe";

/// Start a background child with its caller's streams and environment.
/// Windows console programs must use the same no-window flag.
pub fn spawn_background(command: &mut std::process::Command) -> std::io::Result<std::process::Child> {
    #[cfg(windows)]
    let child = windows_process::spawn_hidden(command);
    #[cfg(not(windows))]
    let child = command.spawn();
    child
}

#[cfg(all(test, windows))]
mod lookup_tests {
    use std::{cell::Cell, process::{Command, Stdio}, sync::atomic::AtomicBool, time::Duration};

    thread_local! {
        pub(super) static SCANS: Cell<usize> = const { Cell::new(0) };
        pub(super) static FALLBACK: Cell<bool> = const { Cell::new(false) };
    }

    fn own_test_program() -> Command {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", "no_matching_unit_test"]).stdout(Stdio::null());
        cmd
    }

    fn run_children() -> usize {
        SCANS.with(|n| n.set(0));
        let mut child = crate::spawn_background(&mut own_test_program()).unwrap();
        assert!(child.wait().unwrap().success());
        let probe = crate::bounded_probe::run(
            &mut own_test_program(), Duration::from_secs(10), 4096, &AtomicBool::new(false),
        ).unwrap();
        assert!(probe.success);
        SCANS.with(|n| n.replace(0))
    }

    #[test]
    fn suspended_children_do_not_scan_every_thread_on_the_machine() {
        let scans = run_children();
        assert_eq!(scans, 0, "system thread walks for two owned children");
        FALLBACK.with(|f| f.set(true));
        let scans = run_children();
        FALLBACK.with(|f| f.set(false));
        assert_eq!(scans, 2, "both fallbacks still resume the correct child");
    }
}
