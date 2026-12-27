//! P13 (execuție 36, worker E): a process started through the common Windows
//! launcher (`spawn_background` / `windows_process::spawn_hidden`) leaves no
//! descendant behind after Stop, after its owner exits and after its owner
//! crashes. The tests start `cmd`, which starts a long-lived `ping` grandchild,
//! hold a handle to every process of that tree, end it the way the app does,
//! and count the survivors.
#![cfg(windows)]

use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0},
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
        },
        Threading::{
            GetProcessTimes, OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        },
    },
};

const ROLE: &str = "CODEVALANCHE_P13_OWNER_ROLE";

struct Held(HANDLE, u32, String);
impl Drop for Held {
    fn drop(&mut self) {
        // SAFETY: the handle was opened by `hold` and is closed once.
        unsafe { CloseHandle(self.0) };
    }
}

/// (pid, parent pid, executable name) of every process.
fn processes() -> Vec<(u32, u32, String)> {
    let mut out = Vec::new();
    // SAFETY: scalar arguments; the snapshot handle is closed below.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    assert_ne!(snapshot, INVALID_HANDLE_VALUE);
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    // SAFETY: live snapshot and a correctly sized entry.
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
    while more {
        let len = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
        out.push((entry.th32ProcessID, entry.th32ParentProcessID, String::from_utf16_lossy(&entry.szExeFile[..len]).to_lowercase()));
        // SAFETY: as above.
        more = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
    }
    // SAFETY: the snapshot handle is owned here.
    unsafe { CloseHandle(snapshot) };
    out
}

/// When the process started; `None` for one that is gone or may not be asked.
fn born(pid: u32) -> Option<u64> {
    // SAFETY: scalar arguments; a null handle is checked, a live one is closed by `Held`.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let held = Held(handle, pid, String::new());
    let [mut created, mut exited, mut kernel, mut user] = [FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }; 4];
    // SAFETY: a live handle with PROCESS_QUERY_LIMITED_INFORMATION and four local records.
    let read = unsafe { GetProcessTimes(held.0, &mut created, &mut exited, &mut kernel, &mut user) } != 0;
    read.then(|| (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

/// Every process below `root` (not `root` itself) that runs `name`. Windows gives the number of a
/// process that is gone to a new one, and whoever the old one left running still names it as its
/// parent. A run ends what it finds here: only a process known to be younger than its parent counts.
fn descendants_named(root: u32, name: &str) -> Vec<u32> {
    let all = processes();
    let mut tree = vec![root];
    let mut i = 0;
    while i < tree.len() {
        let parent = tree[i];
        let children: Vec<u32> = all.iter().filter(|(pid, ppid, _)| *ppid == parent && *pid != parent && !tree.contains(pid)).map(|(pid, _, _)| *pid)
            .filter(|pid| matches!((born(*pid), born(parent)), (Some(child), Some(parent)) if child >= parent))
            .collect();
        tree.extend(children);
        i += 1;
    }
    all.iter().filter(|(pid, _, exe)| *pid != root && tree.contains(pid) && exe == name).map(|(pid, _, _)| *pid).collect()
}

fn wait_for_descendant(root: u32, name: &str) -> u32 {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(pid) = descendants_named(root, name).first() {
            return *pid;
        }
        assert!(Instant::now() < deadline, "no {name} below {root} within 15 s");
        // A poll with a deadline: the snapshot has no change notification.
        std::thread::park_timeout(Duration::from_millis(50));
    }
}

fn hold(pid: u32, label: &str) -> Held {
    // SAFETY: scalar arguments; a null handle is checked.
    let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid) };
    assert!(!handle.is_null(), "{label} {pid} is already gone");
    Held(handle, pid, label.to_owned())
}

/// The processes still running 10 s after the exit (0 is the goal).
fn survivors(held: &[Held]) -> Vec<String> {
    let deadline = Instant::now() + Duration::from_secs(10);
    held.iter()
        .filter(|h| {
            let left = deadline.saturating_duration_since(Instant::now()).as_millis() as u32;
            // SAFETY: live handle with SYNCHRONIZE.
            (unsafe { WaitForSingleObject(h.0, left) }) != WAIT_OBJECT_0
        })
        .map(|h| {
            // SAFETY: live handle with PROCESS_TERMINATE: a failing run cleans up.
            unsafe { TerminateProcess(h.0, 1) };
            format!("{} {}", h.2, h.1)
        })
        .collect()
}

fn cmd_with_grandchild(script: &str) -> Command {
    let mut command = codevalanche_process_supervisor::windows_process::windows_command_prompt().unwrap();
    command.args(["/d", "/c", script]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    command
}

/// Stop: the launcher's tree stop reaches a grandchild whose parent already
/// left (`start /b` in a script, a shim that exits first). `taskkill /T`
/// follows parent ids and cannot see it.
#[test]
fn p13_stop_ends_a_descendant_whose_parent_already_left() {
    let mut command = cmd_with_grandchild("start /b ping -n 600 127.0.0.1 >nul");
    let mut child = codevalanche_process_supervisor::spawn_background(&mut command).unwrap();
    let ping = hold(wait_for_descendant(child.id(), "ping.exe"), "ping");
    child.wait().unwrap();
    codevalanche_process_supervisor::windows_process::terminate_owned_tree(&mut child);
    assert_eq!(survivors(&[ping]), Vec::<String>::new(), "Stop left a descendant running");
}

/// Stop while the whole tree still runs.
#[test]
fn p13_stop_ends_the_child_and_its_grandchild() {
    let mut command = cmd_with_grandchild("start /b ping -n 600 127.0.0.1 >nul & ping -n 600 127.0.0.1 >nul");
    let mut child = codevalanche_process_supervisor::spawn_background(&mut command).unwrap();
    let cmd = hold(child.id(), "cmd");
    let ping = hold(wait_for_descendant(child.id(), "ping.exe"), "ping");
    codevalanche_process_supervisor::windows_process::terminate_owned_tree(&mut child);
    assert_eq!(survivors(&[cmd, ping]), Vec::<String>::new(), "Stop left a process running");
}

/// The owner role: started by the tests below as a separate process, the way
/// the app (or the engine) owns what it launched.
#[test]
fn p13_owner_role() {
    let Ok(role) = std::env::var(ROLE) else { return };
    let mut command = cmd_with_grandchild("start /b ping -n 600 127.0.0.1 >nul & ping -n 600 127.0.0.1 >nul");
    let child = codevalanche_process_supervisor::spawn_background(&mut command).unwrap();
    wait_for_descendant(child.id(), "ping.exe");
    println!("P13-CHILD {}", child.id());
    std::io::stdout().flush().unwrap();
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    if role == "exit" {
        // App exit: no destructor, no Stop, the process just leaves.
        std::process::exit(0);
    }
    // Crash: blocked until the test kills this process.
    let _ = std::io::stdin().read_line(&mut line);
}

fn owner_then(role: &str) -> Vec<String> {
    let mut owner = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "p13_owner_role", "--nocapture", "--test-threads", "1"])
        .env(ROLE, role)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    // Read on a thread: a process of the tree may hold the owner's stdout open.
    let stdout = owner.stdout.take().unwrap();
    let (send, lines) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + Duration::from_secs(60);
    let child = loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let Ok(line) = lines.recv_timeout(left) else {
            let _ = owner.kill();
            panic!("the owner did not report its child within 60 s");
        };
        // libtest prints "test p13_owner_role ... " on the same line.
        if let Some((_, pid)) = line.split_once("P13-CHILD ") {
            break pid.trim().parse::<u32>().unwrap();
        }
    };
    let mut held = vec![hold(child, "cmd")];
    held.extend(descendants_named(child, "ping.exe").into_iter().map(|pid| hold(pid, "ping")));
    assert_eq!(held.len(), 3, "cmd and its two pings");
    if role == "crash" {
        owner.kill().unwrap();
    } else {
        owner.stdin.take().unwrap().write_all(b"go\n").unwrap();
    }
    owner.wait().unwrap();
    survivors(&held)
}

/// App exit and crash, one after the other: the owners never run side by side.
#[test]
fn p13_owner_exit_and_crash_leave_no_descendant() {
    assert_eq!(owner_then("exit"), Vec::<String>::new(), "processes survived the owner's exit");
    assert_eq!(owner_then("crash"), Vec::<String>::new(), "processes survived the owner's crash");
}
