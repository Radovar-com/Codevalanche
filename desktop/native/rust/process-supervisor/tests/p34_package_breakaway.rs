//! P34 (execuție 36, cerut de D): the installer and the recovery executor are
//! started outside the app's package identity (desktop-app breakaway), so a
//! Codevalanche started from a packaged app (Claude Desktop, MSIX with HKCU
//! write virtualization) still writes the real HKCU. Both launches go through
//! `spawn_outside_package`.
#![cfg(windows)]
use codevalanche_process_supervisor::windows_process::spawn_outside_package;
use std::{path::Path, process::Command};

#[link(name = "kernel32")]
extern "system" {
    fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
    fn TerminateProcess(process: isize, code: u32) -> i32;
    fn CloseHandle(handle: isize) -> i32;
    fn GetPackageFullName(process: isize, length: *mut u32, name: *mut u16) -> u32;
}
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
const PROCESS_TERMINATE: u32 = 0x0001;
const APPMODEL_ERROR_NO_PACKAGE: u32 = 15700;

#[test]
fn p34_a_child_started_outside_the_package_runs_with_no_package_identity() {
    let system = std::env::var_os("SystemRoot").expect("SystemRoot");
    let waitfor = Path::new(&system).join("System32").join("waitfor.exe");
    let mut command = Command::new(&waitfor);
    command.args(["/T", "30", &format!("p34breakaway{}", std::process::id())]);
    let pid = spawn_outside_package(&command, None, 0x0800_0000).expect("the child starts");
    // SAFETY: a handle to the child this test started, closed below.
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid) };
    assert_ne!(process, 0, "the child {pid} is running");
    let mut length = 0u32;
    // SAFETY: a sizing query; nothing is written past `length`.
    let package = unsafe { GetPackageFullName(process, &mut length, std::ptr::null_mut()) };
    // SAFETY: the child is this test's own; it is ended and its handle closed once.
    unsafe {
        TerminateProcess(process, 0);
        CloseHandle(process);
    }
    assert_eq!(package, APPMODEL_ERROR_NO_PACKAGE, "the child has no package identity");
}

#[test]
fn p34_the_installer_and_the_recovery_executor_start_outside_the_package() {
    let authorities = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../src-tauri/src/commands/authorities");
    for (file, function) in [
        ("update_handoff_installer_launch.rs", "fn spawn_installer_process"),
        ("install_rollback_recovery.rs", "pub(crate) fn spawn_recovery"),
    ] {
        let source = std::fs::read_to_string(authorities.join(file)).expect(file);
        let body = source.split(function).nth(1).unwrap_or_else(|| panic!("{file}: {function} not found"));
        let body = body.split("\n}").next().unwrap_or(body);
        let windows = body.split("#[cfg(not(windows))]").next().unwrap_or(body);
        assert!(
            windows.contains("spawn_outside_package(") || windows.contains("spawn_outside_package_held("),
            "{file}: {function} starts outside the package"
        );
        assert!(!windows.contains(".spawn()"), "{file}: {function} has no plain spawn on Windows");
    }
}
