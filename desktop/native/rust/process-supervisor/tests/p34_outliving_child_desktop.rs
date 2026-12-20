//! Cor-U (execuție 36, the rollback that never ran): a process the app starts
//! to outlive it (the recovery executor, the installer) must not need the
//! app's desktop to stay open after the app exits.
//!
//! The child connects to its parent's desktop by name while it starts
//! (user32). When the app runs on a desktop that is not the interactive
//! Default one, and whoever created that desktop closes it as soon as the app
//! exits (the update probe's launcher does exactly this), the desktop is gone
//! by then and the child dies with STATUS_DLL_INIT_FAILED (0xC0000142) before
//! its first instruction: no trace, no journal line, no rollback.
//!
//! The test reproduces that order deterministically: the owner (this test
//! binary, re-run) starts on a private desktop, starts the child SUSPENDED
//! through `spawn_outside_package` and exits; the test closes the desktop the
//! way the launcher does, and only then lets the child run.
#![cfg(windows)]

use codevalanche_process_supervisor::windows_process::spawn_outside_package;
use std::{
    path::{Path, PathBuf},
    process::Command,
    time::Instant,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0},
    System::{
        Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32},
        Threading::{
            CreateProcessW, GetExitCodeProcess, GetStartupInfoW, OpenProcess, OpenThread, ResumeThread, TerminateProcess,
            WaitForSingleObject, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE, STARTUPINFOW, THREAD_SUSPEND_RESUME,
        },
    },
};

#[link(name = "user32")]
extern "system" {
    fn CreateDesktopW(name: *const u16, device: *const u16, mode: *const u8, flags: u32, access: u32, security: *const u8) -> isize;
    fn CloseDesktop(desktop: isize) -> i32;
}

const ROLE: &str = "CODEVALANCHE_P34_DESKTOP_ROLE";
const OUT: &str = "CODEVALANCHE_P34_DESKTOP_OUT";
const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const CREATE_SUSPENDED: u32 = 0x0000_0004;
const STATUS_DLL_INIT_FAILED: u32 = 0xC000_0142;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("cv-p34-desktop-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("scratch folder");
    dir
}

/// This test binary, re-run as one role: `--exact <name>` runs only that test.
fn this_binary_as(role: &str, out: &Path) -> Command {
    let mut command = Command::new(std::env::current_exe().expect("test binary"));
    command.args(["--exact", role, "--nocapture", "--test-threads=1"]).env(ROLE, role).env(OUT, out);
    command
}

/// The executor must be told which desktop to open, even when its launcher exits.
#[test]
fn p34_desktop_role_child() {
    if std::env::var(ROLE).as_deref() != Ok("p34_desktop_role_child") {
        return;
    }
    let out = PathBuf::from(std::env::var_os(OUT).expect("out"));
    let mut startup = STARTUPINFOW::default();
    // SAFETY: the OS fills this live struct with its borrowed startup data.
    unsafe { GetStartupInfoW(&mut startup) };
    assert!(!startup.lpDesktop.is_null(), "missing explicit desktop at startup");
    let expected = wide(&std::env::var("CODEVALANCHE_P34_EXPECT_DESKTOP").unwrap());
    for (i, unit) in expected.iter().enumerate() {
        // SAFETY: lpDesktop is a borrowed UTF-16 string. Stop at the first
        // mismatch (including an early NUL), never read beyond its terminator.
        assert_eq!(unsafe { *startup.lpDesktop.add(i) }, *unit, "desktop name at {i}");
    }
    std::fs::write(out.join("child-ran"), b"ran").expect("child writes");
}

/// Role: the app. Starts the child suspended, as `spawn_recovery` starts the
/// executor (DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP), writes its pid and exits.
#[test]
fn p34_desktop_role_owner() {
    if std::env::var(ROLE).as_deref() != Ok("p34_desktop_role_owner") {
        return;
    }
    let out = PathBuf::from(std::env::var_os(OUT).expect("out"));
    let mut child = this_binary_as("p34_desktop_role_child", &out);
    child.env("CODEVALANCHE_P34_EXPECT_DESKTOP", std::fs::read_to_string(out.join("expected-name")).unwrap());
    let pid = spawn_outside_package(&child, None, DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED)
        .expect("the child starts");
    std::fs::write(out.join("child-pid"), pid.to_string()).expect("owner writes the pid");
}

fn resume_every_thread(pid: u32) {
    // SAFETY: scalar arguments; the snapshot is closed below.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
    assert_ne!(snapshot, INVALID_HANDLE_VALUE);
    let mut entry = THREADENTRY32 { dwSize: std::mem::size_of::<THREADENTRY32>() as u32, ..Default::default() };
    let mut resumed = 0;
    // SAFETY: live snapshot, correctly sized entry.
    let mut more = unsafe { Thread32First(snapshot, &mut entry) } != 0;
    while more {
        if entry.th32OwnerProcessID == pid {
            // SAFETY: scalar arguments; the handle is closed right after.
            let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
            assert!(!thread.is_null(), "the child's thread opens");
            // SAFETY: a live thread handle of the suspended child.
            unsafe {
                ResumeThread(thread);
                CloseHandle(thread);
            }
            resumed += 1;
        }
        // SAFETY: as above.
        more = unsafe { Thread32Next(snapshot, &mut entry) } != 0;
    }
    // SAFETY: the snapshot is owned here.
    unsafe { CloseHandle(snapshot) };
    assert!(resumed > 0, "the suspended child has a thread");
}

#[test]
fn p34_an_outliving_child_survives_the_owner_desktop_closing_after_the_owner_exits() {
    if std::env::var_os(ROLE).is_some() {
        return;
    }
    let out = scratch("survives");
    let desktop_name = format!("CodevalancheP34Desktop{}", std::process::id());
    std::fs::write(out.join("expected-name"), &desktop_name).unwrap();
    let name = wide(&desktop_name);
    // GENERIC_ALL; the probe's launcher creates its desktop the same way.
    // SAFETY: NUL-terminated name, null device/mode/security.
    let desktop = unsafe { CreateDesktopW(name.as_ptr(), std::ptr::null(), std::ptr::null(), 0, 0x1000_0000, std::ptr::null()) };
    assert_ne!(desktop, 0, "a private desktop is created");

    // The owner runs on that desktop, as the app runs on the launcher's. Its role
    // and folder go in its own environment block (this process's stays as is,
    // so the role tests running beside this one stay no-ops).
    let mut line = wide(&format!(
        "\"{}\" --exact p34_desktop_role_owner --nocapture --test-threads=1",
        std::env::current_exe().expect("test binary").display()
    ));
    let mut environment: Vec<u16> = Vec::new();
    let owner_env = [(ROLE.to_owned(), "p34_desktop_role_owner".to_owned()), (OUT.to_owned(), out.display().to_string())];
    for (key, value) in std::env::vars().filter(|(key, _)| key != ROLE && key != OUT).chain(owner_env) {
        environment.extend(format!("{key}={value}").encode_utf16());
        environment.push(0);
    }
    environment.push(0);
    let mut lp_desktop = wide(&format!(r"WinSta0\{desktop_name}"));
    // SAFETY: a plain C struct for which all-zero is the documented empty value.
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    startup.lpDesktop = lp_desktop.as_mut_ptr();
    // SAFETY: a plain C struct, filled by `CreateProcessW`.
    let mut process: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: every buffer outlives the call.
    let created = unsafe {
        CreateProcessW(
            std::ptr::null(),
            line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            0x0800_0000 | 0x0000_0400, // CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT
            environment.as_ptr().cast(),
            std::ptr::null(),
            &startup,
            &mut process,
        )
    };
    assert_ne!(created, 0, "the owner starts on the private desktop");
    // SAFETY: handles returned to us; waited and closed once.
    unsafe {
        assert_eq!(WaitForSingleObject(process.hProcess, 60_000), WAIT_OBJECT_0, "the owner exits");
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
    }
    // The launcher closes its desktop as soon as the app it waited for exits.
    // SAFETY: the desktop handle created above, closed once.
    assert_ne!(unsafe { CloseDesktop(desktop) }, 0, "the launcher's desktop handle closes");

    let pid: u32 = std::fs::read_to_string(out.join("child-pid")).expect("the owner wrote the child's pid").trim().parse().expect("pid");
    // SAFETY: scalar arguments; closed below.
    let child: HANDLE = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid) };
    assert!(!child.is_null(), "the suspended child {pid} exists");
    resume_every_thread(pid);
    let started = Instant::now();
    // SAFETY: live handle, waited and closed once.
    let waited = unsafe { WaitForSingleObject(child, 60_000) };
    let mut code = 0u32;
    // SAFETY: as above.
    unsafe {
        GetExitCodeProcess(child, &mut code);
        if waited != WAIT_OBJECT_0 {
            TerminateProcess(child, 1);
        }
        CloseHandle(child);
    }
    let ran = out.join("child-ran").is_file();
    let _ = std::fs::remove_dir_all(&out);
    assert_ne!(code, STATUS_DLL_INIT_FAILED, "the child died starting (0xC0000142): the desktop was gone");
    assert!(
        ran && code == 0,
        "the child ran to its end after the owner and its desktop were gone (exit {code:#x}, ran={ran}, {:?})",
        started.elapsed()
    );
}
