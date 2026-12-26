//! P13 (execuție 36, worker E): an agent CLI started through `AgentProcess`
//! starts a long-lived grandchild (a `ping` behind `start /b`, the way a tool
//! call leaves a server running). After each of the four exits (Stop, tab
//! close, app exit, app crash) no process of that tree is left. Each exit runs
//! in its own owner process, the way the app owns its agents.
#![cfg(windows)]

use codevalanche_agent_process::{AgentProcess, Launch};
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::mpsc,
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

const ROLE: &str = "CODEVALANCHE_P13_AGENT_OWNER_ROLE";

struct Held(HANDLE, u32, String);
impl Drop for Held {
    fn drop(&mut self) {
        // SAFETY: opened by `hold`, closed once.
        unsafe { CloseHandle(self.0) };
    }
}

fn processes() -> Vec<(u32, u32, String)> {
    let mut out = Vec::new();
    // SAFETY: scalar arguments; closed below.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    assert_ne!(snapshot, INVALID_HANDLE_VALUE);
    // SAFETY: plain data record.
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    // SAFETY: live snapshot, sized entry.
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
    while more {
        let len = entry.szExeFile.iter().position(|c| *c == 0).unwrap_or(entry.szExeFile.len());
        out.push((entry.th32ProcessID, entry.th32ParentProcessID, String::from_utf16_lossy(&entry.szExeFile[..len]).to_lowercase()));
        // SAFETY: as above.
        more = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
    }
    // SAFETY: owned snapshot.
    unsafe { CloseHandle(snapshot) };
    out
}

/// When the process started; `None` for one that is gone or may not be asked.
fn born(pid: u32) -> Option<u64> {
    let held = hold(pid, "")?;
    let [mut created, mut exited, mut kernel, mut user] = [FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }; 4];
    // SAFETY: a live handle with PROCESS_QUERY_LIMITED_INFORMATION and four local records.
    let read = unsafe { GetProcessTimes(held.0, &mut created, &mut exited, &mut kernel, &mut user) } != 0;
    read.then(|| (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
}

/// Every process below `root`, with its executable name. Windows gives the number of a process that
/// is gone to a new one, and whoever the old one left running still names it as its parent. Windows'
/// own first processes are among those, and a failing run ends what it finds here: only a process
/// known to be younger than its parent counts as its child.
fn descendants(root: u32) -> Vec<(u32, String)> {
    let all = processes();
    let mut tree = vec![root];
    let mut i = 0;
    while i < tree.len() {
        let parent = tree[i];
        let children: Vec<u32> = all
            .iter()
            .filter(|(pid, ppid, _)| *ppid == parent && *pid != parent && !tree.contains(pid))
            .map(|(pid, _, _)| *pid)
            .filter(|pid| matches!((born(*pid), born(parent)), (Some(child), Some(parent)) if child >= parent))
            .collect();
        tree.extend(children);
        i += 1;
    }
    all.into_iter().filter(|(pid, _, _)| *pid != root && tree.contains(pid)).map(|(pid, _, exe)| (pid, exe)).collect()
}

fn hold(pid: u32, label: &str) -> Option<Held> {
    // SAFETY: scalar arguments; a null handle is checked.
    let handle = unsafe {
        OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE, 0, pid)
    };
    (!handle.is_null()).then(|| Held(handle, pid, label.to_owned()))
}

/// The processes still running 10 s after the exit; a failing run ends them.
fn survivors(held: &[Held]) -> Vec<String> {
    let deadline = Instant::now() + Duration::from_secs(10);
    held.iter()
        .filter(|h| {
            let left = deadline.saturating_duration_since(Instant::now()).as_millis() as u32;
            // SAFETY: live handle with SYNCHRONIZE.
            (unsafe { WaitForSingleObject(h.0, left) }) != WAIT_OBJECT_0
        })
        .map(|h| {
            // SAFETY: live handle with PROCESS_TERMINATE.
            unsafe { TerminateProcess(h.0, 1) };
            format!("{} {}", h.2, h.1)
        })
        .collect()
}

fn launch(cwd: &std::path::Path) -> Launch {
    let mut env = BTreeMap::new();
    for name in ["PATH", "SystemRoot", "ComSpec", "PATHEXT"] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.to_owned(), value);
        }
    }
    let comspec = std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".into());
    Launch {
        helper: PathBuf::from(env!("CARGO_BIN_EXE_codevalanche-agent-process-host")),
        executable: PathBuf::from(comspec),
        args: ["/d", "/c", "start /b ping -n 600 127.0.0.1 >nul & ping -n 600 127.0.0.1 >nul"]
            .iter()
            .map(|a| (*a).to_owned())
            .collect(),
        cwd: cwd.to_path_buf(),
        env,
    }
}

/// The owner role: the app (or the engine) holding one running agent.
#[test]
fn p13_agent_owner_role() {
    let Ok(role) = std::env::var(ROLE) else { return };
    let cwd = tempfile::tempdir().unwrap();
    let mut process = AgentProcess::spawn(launch(cwd.path())).unwrap();
    let me = std::process::id();
    let deadline = Instant::now() + Duration::from_secs(30);
    while descendants(me).iter().filter(|(_, exe)| exe == "ping.exe").count() < 2 {
        assert!(Instant::now() < deadline, "the agent's two pings did not start");
        // A poll with a deadline: the snapshot has no change notification.
        std::thread::park_timeout(Duration::from_millis(50));
    }
    println!("P13-READY");
    std::io::stdout().flush().unwrap();
    let mut line = String::new();
    std::io::stdin().read_line(&mut line).unwrap();
    match role.as_str() {
        "stop" => {
            let _ = process.stop_and_drain();
        }
        "close" => drop(process),
        // App exit: no Stop, no destructor; the process just leaves.
        "exit" => std::process::exit(0),
        _ => {}
    }
    println!("P13-DONE");
    std::io::stdout().flush().unwrap();
    // Stays alive (Stop, tab close) or is killed here (crash).
    let _ = std::io::stdin().read_line(&mut line);
}

fn agent_exit(role: &str) -> Vec<String> {
    let mut owner = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "p13_agent_owner_role", "--nocapture", "--test-threads", "1"])
        .env(ROLE, role)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let stdout = owner.stdout.take().unwrap();
    let (send, lines) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    let wait_for = |marker: &str, owner: &mut std::process::Child| {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            match lines.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(line) if line.contains(marker) => return,
                Ok(_) => {}
                Err(_) => {
                    let _ = owner.kill();
                    panic!("the owner did not say {marker} within 60 s");
                }
            }
        }
    };
    wait_for("P13-READY", &mut owner);
    let tree = descendants(owner.id());
    let held: Vec<Held> = tree.iter().filter_map(|(pid, exe)| hold(*pid, exe)).collect();
    assert!(tree.iter().filter(|(_, exe)| exe == "ping.exe").count() >= 2, "the agent tree: {tree:?}");
    let mut stdin = owner.stdin.take().unwrap();
    match role {
        "crash" => owner.kill().unwrap(),
        _ => stdin.write_all(b"go\n").unwrap(),
    }
    if role == "stop" || role == "close" {
        wait_for("P13-DONE", &mut owner);
    }
    let left = survivors(&held);
    let _ = owner.kill();
    let _ = owner.wait();
    left
}

/// The four exits one after the other: the owners never run side by side.
#[test]
fn p13_no_agent_descendant_survives_stop_tab_close_app_exit_or_crash() {
    for role in ["stop", "close", "exit", "crash"] {
        assert_eq!(agent_exit(role), Vec::<String>::new(), "processes survived the {role} exit");
    }
}
