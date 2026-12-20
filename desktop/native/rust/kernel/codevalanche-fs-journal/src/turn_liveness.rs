//! Conservative owner liveness for interrupted turn recovery.
#[cfg(target_os = "linux")]
use std::path::Path;

#[cfg(target_os = "linux")]
pub(super) fn process_alive(pid: u32) -> bool {
    Path::new("/proc").join(pid.to_string()).exists()
}

#[cfg(windows)]
pub(super) fn process_alive(pid: u32) -> bool {
    // An unreadable owner remains alive. Only the OS can prove an exit.
    codevalanche_process_birth::process_alive(pid) != Some(false)
}

#[cfg(not(any(target_os = "linux", windows)))]
pub(super) fn process_alive(_pid: u32) -> bool { true }

#[cfg(all(test, windows))]
mod tests {
    use super::process_alive;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    #[test]
    fn a_waited_child_is_dead_while_the_current_owner_is_alive() {
        assert!(process_alive(std::process::id()));
        assert!(!process_alive(0));
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .spawn()
            .unwrap();
        let pid = child.id();
        assert!(child.wait().unwrap().success());
        assert!(!process_alive(pid));
    }
}
