//! The machine side of the Android pane (`codevalancheAndroidProcesses.ts`,
//! `...ApkSnapshot.ts`, the real half of `defaults` in `...Runtime.ts`): child
//! processes in their own group, the process table, port allocation,
//! discovery records, listener checks and the private copy of an APK.
//!
//! The Linux and macOS arms are the ones this lot ran; the Windows arms carry
//! Node's PowerShell scripts word for word and have not been run on Windows.
use super::{
    contracts::{Failure, Result},
    deps::{Cancel, Deps, Discovery, Env, Grpc, Java, Ports, Process, Snapshot},
    java, sdk,
};
use crate::js;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

const MAX_APK: u64 = 2 * 1024 * 1024 * 1024;
const POWERSHELL: &str = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

/// `androidChildEnvironment`: only what an SDK tool needs from the caller's environment.
pub fn child_environment(source: &HashMap<String, String>) -> Env {
    let mut env = Env::new();
    for name in [
        "NODE_ENV", "PATH", "SystemRoot", "SYSTEMROOT", "SystemDrive", "windir", "PATHEXT", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "APPDATA",
        "TEMP", "TMP", "JAVA_HOME", "LANG", "LC_ALL",
    ] {
        if let Some(value) = source.get(name) {
            env.insert(name.to_owned(), value.clone());
        }
    }
    env
}

fn unavailable() -> Failure {
    Failure::new("unavailable")
}

/// Sleeps in slices so an abort is seen within a few milliseconds. False when aborted.
fn nap(duration: Duration, cancel: Option<&Cancel>) -> bool {
    let end = Instant::now() + duration;
    loop {
        if cancel.is_some_and(Cancel::is_set) {
            return false;
        }
        let left = end.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return true;
        }
        std::thread::sleep(left.min(Duration::from_millis(10)));
    }
}

/// `runAndroidCommand`: output of stdout and stderr together, trimmed; any failure is `unavailable`.
pub fn run_command(executable: &str, args: &[String], env: &Env, cancel: Option<&Cancel>, stdin: &str, timeout: Duration) -> Result<String> {
    run_configured_command(Command::new(executable), args, env, cancel, stdin, timeout)
}

fn run_configured_command(mut command: Command, args: &[String], env: &Env, cancel: Option<&Cancel>, stdin: &str, timeout: Duration) -> Result<String> {
    cancel.map_or(Ok(()), Cancel::check)?;
    command.args(args).env_clear().envs(env).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = codevalanche_platform::spawn_background(&mut command)
        .map_err(|_| unavailable())?;
    if let Some(mut input) = child.stdin.take() {
        let text = stdin.as_bytes().to_vec();
        std::thread::spawn(move || {
            let _ = input.write_all(&text);
        });
    }
    let output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let overflow = Arc::new(AtomicBool::new(false));
    let mut readers = Vec::new();
    for stream in [child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>)].into_iter().flatten() {
        let (output, overflow) = (output.clone(), overflow.clone());
        readers.push(std::thread::spawn(move || {
            let mut stream = stream;
            let mut buffer = [0u8; 8192];
            while let Ok(read) = stream.read(&mut buffer) {
                if read == 0 {
                    break;
                }
                let mut all = output.lock().unwrap();
                all.extend_from_slice(&buffer[..read]);
                if all.len() > 128 * 1024 {
                    overflow.store(true, Ordering::SeqCst);
                    break;
                }
            }
        }));
    }
    let end = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(_) => break None,
        }
        if overflow.load(Ordering::SeqCst) || Instant::now() >= end || cancel.is_some_and(Cancel::is_set) {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(5));
    };
    for reader in readers {
        let _ = reader.join();
    }
    match status {
        Some(status) if status.success() && !overflow.load(Ordering::SeqCst) => {
            let bytes = output.lock().unwrap().clone();
            Ok(js::trim(&String::from_utf8_lossy(&bytes)).to_owned())
        }
        _ => Err(unavailable()),
    }
}

// --- the process table -----------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Row {
    pub pid: u32,
    pub parent: u32,
    /// Start time in milliseconds; `None` is Node's `NaN`, which orders against nothing.
    pub started: Option<i64>,
}

/// `collectAndroidOwnedProcesses`: the roots still present with the start time they were bound to,
/// and what they started afterwards, ten generations deep.
pub fn collect_owned(rows: &[Row], roots: &[(u32, i64)]) -> Vec<u32> {
    let mut found: Vec<(u32, i64)> = Vec::new();
    let put = |found: &mut Vec<(u32, i64)>, pid: u32, started: i64| {
        match found.iter_mut().find(|(known, _)| *known == pid) {
            Some(entry) => entry.1 = started,
            None => found.push((pid, started)),
        }
    };
    for (pid, started) in roots {
        if rows.iter().any(|row| row.pid == *pid && row.started == Some(*started)) {
            put(&mut found, *pid, *started);
        }
    }
    for _ in 0..10 {
        let before = found.len();
        for row in rows {
            let Some(parent) = found.iter().find(|(pid, _)| *pid == row.parent).map(|(_, started)| *started) else { continue };
            if let Some(started) = row.started.filter(|started| *started >= parent) {
                put(&mut found, row.pid, started);
            }
        }
        if before == found.len() {
            break;
        }
    }
    found.into_iter().map(|(pid, _)| pid).collect()
}

struct Owned {
    /// Wall-clock lower bound for the start time; Linux compares identities only.
    earliest: Option<i64>,
    identity: Option<i64>,
    live: Arc<dyn Fn() -> bool + Send + Sync>,
    descendants: HashMap<u32, i64>,
}

fn owned_processes() -> &'static Mutex<HashMap<u32, Owned>> {
    static OWNED: OnceLock<Mutex<HashMap<u32, Owned>>> = OnceLock::new();
    OWNED.get_or_init(Default::default)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

#[cfg(unix)]
fn parse_lstart(text: &str) -> Option<i64> {
    // `Mon Nov  3 13:26:01 2026`, local time, as `Date.parse` reads it.
    let c = std::ffi::CString::new(text.trim()).ok()?;
    let format = std::ffi::CString::new("%a %b %e %H:%M:%S %Y").ok()?;
    let mut parts: libc::tm = unsafe { std::mem::zeroed() };
    let end = unsafe { libc::strptime(c.as_ptr(), format.as_ptr(), &mut parts) };
    if end.is_null() {
        return None;
    }
    parts.tm_isdst = -1;
    let seconds = unsafe { libc::mktime(&mut parts) };
    (seconds != -1).then_some(seconds as i64 * 1000)
}
#[cfg(not(unix))]
fn parse_lstart(_: &str) -> Option<i64> {
    None
}

/// Linux: the kernel's own table. A start time is jiffies since boot, so no wall-clock drift can make a
/// process we started look older than ourselves; identities only ever compare with each other.
#[cfg(target_os = "linux")]
fn proc_rows() -> Vec<Row> {
    let Ok(entries) = std::fs::read_dir("/proc") else { return Vec::new() };
    entries
        .filter_map(|entry| {
            let pid: u32 = entry.ok()?.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let rest = &stat[stat.rfind(')')? + 2..];
            let mut fields = rest.split(' ');
            let parent: u32 = fields.nth(1)?.parse().ok()?;
            let started: i64 = fields.nth(17)?.parse().ok()?;
            Some(Row { pid, parent, started: Some(started) })
        })
        .collect()
}

fn process_rows(#[allow(unused_variables)] env: &Env) -> Result<Vec<Row>> {
    #[cfg(target_os = "linux")]
    {
        return Ok(proc_rows());
    }
    #[allow(unreachable_code)]
    if cfg!(windows) {
        let script = "\n$ProgressPreference = 'SilentlyContinue'\nGet-CimInstance Win32_Process |\n    Where-Object { $_.CreationDate } |\n    ForEach-Object {\n        [pscustomobject]@{\n            pid = $_.ProcessId\n            parent = $_.ParentProcessId\n            started = ([DateTimeOffset]$_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()\n        }\n    } | ConvertTo-Json -Compress";
        let output = run_command(POWERSHELL, &["-NoLogo".into(), "-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), script.into()], env, None, "", Duration::from_secs(30))?;
        let parsed: Value = serde_json::from_str(&output).map_err(|_| Failure::Other)?;
        let list = match parsed {
            Value::Array(list) => list,
            other => vec![other],
        };
        return Ok(list
            .iter()
            .filter_map(|row| Some(Row { pid: row["pid"].as_u64()? as u32, parent: row["parent"].as_u64()? as u32, started: row["started"].as_i64() }))
            .collect());
    }
    let mut ps_env = env.clone();
    ps_env.insert("LC_ALL".into(), "C".into());
    let output = run_command("/bin/ps", &["-axo".into(), "pid=,ppid=,lstart=".into()], &ps_env, None, "", Duration::from_secs(30))?;
    let line = regex::Regex::new(r"^(\d+)\s+(\d+)\s+(.+)$").unwrap();
    Ok(output
        .lines()
        .filter_map(|text| {
            let found = line.captures(js::trim(text))?;
            Some(Row { pid: found[1].parse().ok()?, parent: found[2].parse().ok()?, started: parse_lstart(&found[3]) })
        })
        .collect())
}

/// `descendants`: the processes this pane started (bound by start time) and what they started.
fn descendants(roots: &[u32], env: &Env) -> Result<Vec<u32>> {
    let rows = process_rows(env)?;
    let mut bound: Vec<(u32, i64)> = Vec::new();
    let mut table = owned_processes().lock().unwrap();
    for pid in roots {
        let Some(record) = table.get_mut(pid) else { continue };
        let Some(row) = rows.iter().find(|row| row.pid == *pid) else { continue };
        let slack = if cfg!(windows) { 0 } else { 1000 };
        let Some(started) = row.started else { continue };
        if !(record.live)() || record.earliest.is_some_and(|earliest| started < earliest - slack) {
            continue;
        }
        let identity = *record.identity.get_or_insert(started);
        if identity != started {
            continue;
        }
        bound.push((*pid, started));
        for owned in collect_owned(&rows, &[(*pid, started)]) {
            if owned != *pid {
                if let Some(started) = rows.iter().find(|row| row.pid == owned).and_then(|row| row.started) {
                    record.descendants.insert(owned, started);
                }
            }
        }
    }
    drop(table);
    Ok(collect_owned(&rows, &bound))
}

// --- a child the pane owns ---------------------------------------------------

struct Native {
    pid: u32,
    child: Arc<Mutex<Child>>,
    env: Env,
}

impl Native {
    fn exited(&self) -> bool {
        !matches!(self.child.lock().unwrap().try_wait(), Ok(None))
    }
}

impl Process for Native {
    fn pid(&self) -> u32 {
        self.pid
    }
    fn wait_exit(&self, limit: Option<Duration>) -> bool {
        let end = limit.map(|limit| Instant::now() + limit);
        loop {
            if self.exited() {
                return true;
            }
            if end.is_some_and(|end| Instant::now() >= end) {
                return false;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    fn kill(&self) {
        let record = owned_processes().lock().unwrap().get(&self.pid).map(|record| record.descendants.clone());
        if cfg!(windows) {
            if let Some(known) = record.filter(|known| !known.is_empty()) {
                let identities = known.iter().map(|(pid, started)| format!("@({pid},{started})")).collect::<Vec<_>>().join(",");
                let script = format!(
                    "\n$ErrorActionPreference = 'SilentlyContinue'\nforeach ($row in @({identities})) {{\n    $p = [Diagnostics.Process]::GetProcessById([int]$row[0])\n    if ($p) {{\n        try {{\n            [void]$p.Handle\n            $born = ([DateTimeOffset]$p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()\n            if ($born -eq [long]$row[1]) {{\n                $p.Kill()\n                [void]$p.WaitForExit(2000)\n            }}\n        }} finally {{\n            $p.Dispose()\n        }}\n    }}\n}}"
                );
                let _ = run_command(POWERSHELL, &["-NoLogo".into(), "-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), script], &self.env, None, "", Duration::from_secs(30));
            }
            if self.pid != 0 && !self.exited() {
                #[cfg(windows)]
                if let Ok(command) = codevalanche_process_supervisor::windows_process::SystemTool::ProcessTreeTerminator.command() {
                    let _ = run_configured_command(
                        command,
                        &["/PID".into(), self.pid.to_string(), "/T".into(), "/F".into()],
                        &Env::new(),
                        None,
                        "",
                        Duration::from_secs(10),
                    );
                }
                let _ = self.child.lock().unwrap().kill();
            }
        } else if self.pid != 0 && !self.exited() {
            terminate_group(self.pid, &self.child);
        }
        if self.pid != 0 {
            owned_processes().lock().unwrap().remove(&self.pid);
        }
    }
}

#[cfg(unix)]
fn terminate_group(pid: u32, child: &Arc<Mutex<Child>>) {
    // The child leads its own group; SIGKILL the group and wait for it to be gone.
    if unsafe { libc::kill(-(pid as i32), libc::SIGKILL) } != 0 {
        return;
    }
    let end = Instant::now() + Duration::from_secs(2);
    loop {
        let _ = child.lock().unwrap().try_wait();
        if unsafe { libc::kill(-(pid as i32), 0) } != 0 || Instant::now() >= end {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}
#[cfg(not(unix))]
fn terminate_group(_: u32, child: &Arc<Mutex<Child>>) {
    let _ = child.lock().unwrap().kill();
}

// --- the dependencies --------------------------------------------------------

/// What the shell supplies: the owner-only directory (its ACL work lives there)
/// and the gRPC transport.
pub struct Hooks {
    pub private_directory: Box<dyn Fn(&Path) -> std::io::Result<()> + Send + Sync>,
    pub connect: Box<dyn Fn(u32, &str, &Path) -> Result<Arc<dyn Grpc>> + Send + Sync>,
}

pub struct RealDeps {
    /// `process.env` as the pane saw it at start.
    pub env: HashMap<String, String>,
    pub home: PathBuf,
    pub hooks: Hooks,
}

/// Where the emulator writes `pid_<pid>_info.ini`. On Windows that is its temporary folder
/// (`GetTempPath`, normally `%LOCALAPPDATA%\Temp`), so both are looked at.
fn discovery_directories(env: &HashMap<String, String>, home: &Path) -> Vec<PathBuf> {
    let running = |base: PathBuf| base.join("avd").join("running");
    if cfg!(windows) {
        let mut found = vec![running(env.get("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir).join("Temp"))];
        for key in ["TEMP", "TMP"] {
            if let Some(base) = env.get(key).filter(|value| !value.is_empty()).map(PathBuf::from) {
                let candidate = running(base);
                if !found.iter().any(|known| known.to_string_lossy().eq_ignore_ascii_case(&candidate.to_string_lossy())) {
                    found.push(candidate);
                }
            }
        }
        found
    } else if cfg!(target_os = "macos") {
        vec![running(home.join("Library").join("Caches").join("TemporaryItems"))]
    } else {
        vec![running(std::env::temp_dir())]
    }
}

impl RealDeps {
    fn child_env(&self) -> Env {
        child_environment(&self.env)
    }
}

impl Deps for RealDeps {
    fn run(&self, executable: &str, args: &[String], env: &Env, cancel: Option<&Cancel>, stdin: &str) -> Result<String> {
        run_command(executable, args, env, cancel, stdin, Duration::from_secs(30))
    }

    fn spawn(&self, executable: &str, args: &[String], env: &Env) -> Arc<dyn Process> {
        let earliest = now_ms();
        let mut command = Command::new(executable);
        command.args(args).env_clear().envs(env).stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
        // The emulator's own words go to its private home, the one place to read why it did not boot.
        if Path::new(executable).file_stem().is_some_and(|stem| stem == "emulator") {
            if let Some(log) = env.get("ANDROID_EMULATOR_HOME").map(|home| Path::new(home).join("emulator-output.log")) {
                if let (Ok(out), Ok(err)) = (codevalanche_fs_journal::atomic::open_scratch_file(&log), codevalanche_fs_journal::atomic::open_scratch_file(&log.with_extension("err.log"))) {
                    command.stdout(out).stderr(err);
                }
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        let mut child = match codevalanche_platform::spawn_background(&mut command) {
            Ok(child) => child,
            // Node reports a spawn error as an exit of -1 with pid 0.
            Err(_) => return Arc::new(Gone),
        };
        drop(child.stdin.take());
        let pid = child.id();
        let child = Arc::new(Mutex::new(child));
        let watcher = child.clone();
        owned_processes().lock().unwrap().insert(
            pid,
            Owned { earliest: if cfg!(target_os = "linux") { None } else { Some(earliest) }, identity: None, live: Arc::new(move || matches!(watcher.lock().unwrap().try_wait(), Ok(None))), descendants: HashMap::new() },
        );
        Arc::new(Native { pid, child, env: env.clone() })
    }

    fn allocate(&self) -> Result<Ports> {
        let mut held: Vec<std::net::TcpListener> = Vec::new();
        let take = |held: &mut Vec<std::net::TcpListener>, port: u16| -> Result<u32> {
            let listener = std::net::TcpListener::bind(("127.0.0.1", port)).map_err(|_| Failure::Other)?;
            let bound = listener.local_addr().map_err(|_| Failure::new("ports"))?.port();
            held.push(listener);
            Ok(u32::from(bound))
        };
        let mut console = 0u32;
        for port in (5554..=5682).step_by(2) {
            if take(&mut held, port).is_ok() && take(&mut held, port + 1).is_ok() {
                console = u32::from(port);
                break;
            }
        }
        if console == 0 {
            return Err(Failure::new("ports"));
        }
        let grpc = take(&mut held, 0)?;
        let adb = take(&mut held, 0)?;
        Ok(Ports { console, grpc, adb })
    }

    fn discovery(&self, pid: u32, grpc_port: u32, avd: &str, cancel: &Cancel) -> Result<Discovery> {
        let directories = discovery_directories(&self.env, &self.home);
        let env = self.child_env();
        for _ in 0..120 {
            cancel.check()?;
            let children = descendants(&[pid], &env)?;
            for (child, directory) in children.iter().flat_map(|child| directories.iter().map(move |directory| (*child, directory))) {
                // Only discovery records of the process tree this pane started.
                let file = directory.join(format!("pid_{child}_info.ini"));
                let Ok(meta) = std::fs::metadata(&file) else { continue };
                if meta.len() > 16_384 {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&file) else { continue };
                let content = String::from_utf8_lossy(&bytes);
                let mut fields: HashMap<String, String> = HashMap::new();
                for line in content.split(['\n']).map(|l| l.strip_suffix('\r').unwrap_or(l)).filter(|l| l.contains('=')) {
                    let index = line.find('=').unwrap();
                    fields.insert(js::trim(&line[..index]).to_owned(), js::trim(&line[index + 1..]).to_owned());
                }
                let port_matches = fields.get("grpc.port").and_then(|p| p.parse::<f64>().ok()) == Some(f64::from(grpc_port));
                let named = fields.get("avd.name").is_some_and(|n| n == avd) || fields.get("avd.id").is_some_and(|n| n == avd);
                if let Some(token) = fields.get("grpc.token").filter(|t| !t.is_empty()) {
                    if port_matches && named {
                        return Ok(Discovery { pid: child, token: token.clone() });
                    }
                }
            }
            if !nap(Duration::from_millis(500), Some(cancel)) {
                return Err(Failure::Other);
            }
        }
        Err(Failure::new("token"))
    }

    fn verify(&self, pids: &[u32], ports: &Ports) -> Result<bool> {
        let env = self.child_env();
        let owned = descendants(pids, &env)?;
        let wanted = [ports.console, ports.console + 1, ports.grpc, ports.adb];
        if cfg!(windows) {
            let list = owned.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
            let script = format!(
                "\n$ProgressPreference = 'SilentlyContinue'\nGet-NetTCPConnection -State Listen |\n    Where-Object {{\n        $_.OwningProcess -in @({list}) -or\n        $_.LocalPort -in @({},{},{},{})\n    }} |\n    Select-Object LocalAddress,LocalPort,OwningProcess |\n    ConvertTo-Json -Compress",
                ports.console,
                ports.console + 1,
                ports.grpc,
                ports.adb
            );
            let output = run_command(POWERSHELL, &["-NoLogo".into(), "-NoProfile".into(), "-NonInteractive".into(), "-Command".into(), script], &env, None, "", Duration::from_secs(30))?;
            let parsed: Value = serde_json::from_str(if output.is_empty() { "[]" } else { &output }).map_err(|_| Failure::Other)?;
            let rows = match parsed {
                Value::Array(rows) => rows,
                other => vec![other],
            };
            let owned: HashSet<u64> = owned.iter().map(|p| u64::from(*p)).collect();
            // Loopback only: the emulator's console also listens on IPv6's `::1`.
            let every = rows.iter().all(|row| (row["LocalAddress"] == "127.0.0.1" || row["LocalAddress"] == "::1") && row["OwningProcess"].as_u64().is_some_and(|p| owned.contains(&p)));
            return Ok(every && wanted.iter().all(|port| rows.iter().any(|row| row["LocalPort"].as_u64() == Some(u64::from(*port)))));
        }
        let list = owned.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
        let output = run_command("/usr/sbin/lsof", &["-nP".into(), "-a".into(), "-p".into(), list, "-iTCP".into(), "-sTCP:LISTEN".into(), "-Fn".into()], &env, None, "", Duration::from_secs(30))?;
        let sockets: Vec<&str> = output.split('\n').filter(|line| line.starts_with('n')).map(|line| &line[1..]).collect();
        Ok(sockets.iter().all(|socket| socket.starts_with("127.0.0.1:") || socket.starts_with("[::1]:")) && wanted.iter().all(|port| sockets.contains(&format!("127.0.0.1:{port}").as_str())))
    }

    fn connect(&self, port: u32, token: &str, proto_path: &Path) -> Result<Arc<dyn Grpc>> {
        (self.hooks.connect)(port, token, proto_path)
    }

    fn free_bytes(&self, directory: &Path) -> Result<u64> {
        sdk::free_bytes(directory)
    }

    fn java(&self, cancel: &Cancel) -> Result<Option<Java>> {
        let options = java::Options { env: &self.env, home: &self.home, platform: codevalanche_platform::node_platform() };
        let child_env = self.child_env();
        let found = java::detect(&options, cancel, &child_env, &|exe, args, env, cancel, stdin, limit| {
            run_command(exe, args, env, Some(cancel), stdin, Duration::from_millis(limit)).map_err(|_| ())
        })?;
        Ok(found.map(|found| Java { executable: found.executable, version: found.version, source: found.source }))
    }

    fn private_directory(&self, directory: &Path) -> Result<()> {
        (self.hooks.private_directory)(directory).map_err(|_| Failure::Other)
    }

    fn sleep(&self, ms: f64, cancel: Option<&Cancel>) -> Result<()> {
        if nap(Duration::from_secs_f64(ms.max(0.0) / 1000.0), cancel) { Ok(()) } else { Err(Failure::Other) }
    }

    fn snapshot_apk(&self, root: &Path, expected_root: &Path, apk: &str, directory: &Path, cancel: &Cancel) -> Result<Snapshot> {
        let file = directory.join(format!("{}.apk", uuid_text()));
        let dispose_file = file.clone();
        let dispose = move || {
            let _ = std::fs::remove_file(&dispose_file);
        };
        let attempt = (|| -> Result<()> {
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(directory).map_err(|_| Failure::new("apk"))?;
            let source = std::path::absolute(expected_root.join(apk)).map_err(|_| Failure::new("apk"))?;
            cancel.check()?;
            copy_apk(root, expected_root, &source, &file, cancel, &self.child_env())
        })();
        match attempt.and_then(|()| cancel.check()) {
            Ok(()) => Ok(Snapshot { file, dispose: Box::new(dispose) }),
            Err(_) => {
                dispose();
                Err(Failure::new("apk"))
            }
        }
    }
}

/// A child that never started: pid 0, already gone.
struct Gone;
impl Process for Gone {
    fn pid(&self) -> u32 {
        0
    }
    fn wait_exit(&self, _: Option<Duration>) -> bool {
        true
    }
    fn kill(&self) {}
}

pub fn uuid_text() -> String {
    let mut bytes = [0u8; 16];
    #[cfg(unix)]
    {
        if let Ok(mut random) = std::fs::File::open("/dev/urandom") {
            let _ = random.read_exact(&mut bytes);
        }
    }
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    for (index, byte) in nanos.to_le_bytes().iter().enumerate() {
        bytes[index] ^= byte;
    }
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..])
}

#[cfg(unix)]
fn copy_apk(root: &Path, expected_root: &Path, source: &Path, target: &Path, cancel: &Cancel, env: &Env) -> Result<()> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let bad = || Failure::new("apk");
    let mut input = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(source).map_err(|_| bad())?;
    let before = input.metadata().map_err(|_| bad())?;
    if !before.is_file() || before.nlink() != 1 || before.len() < 1 || before.len() > MAX_APK || std::fs::canonicalize(root).map_err(|_| bad())? != expected_root {
        return Err(bad());
    }
    let actual: String = if cfg!(target_os = "macos") {
        use std::os::fd::AsRawFd;
        let output = run_command(
            "/usr/sbin/lsof",
            &["-a".into(), "-p".into(), std::process::id().to_string(), "-d".into(), input.as_raw_fd().to_string(), "-F0pnf".into()],
            &Env::from([("PATH".to_owned(), "/usr/bin:/bin:/usr/sbin".to_owned()), ("LC_ALL".to_owned(), "C".to_owned())]),
            Some(cancel),
            "",
            Duration::from_secs(30),
        )?;
        let _ = env;
        let names: Vec<&str> = output.split('\0').filter(|field| field.starts_with('n')).collect();
        if names.len() != 1 {
            return Err(bad());
        }
        names[0][1..].to_owned()
    } else {
        use std::os::fd::AsRawFd;
        std::fs::read_link(format!("/proc/self/fd/{}", input.as_raw_fd())).map_err(|_| bad())?.to_string_lossy().into_owned()
    };
    let prefix = format!("{}{}", expected_root.to_string_lossy(), std::path::MAIN_SEPARATOR);
    if !actual.starts_with(&prefix) || actual.ends_with(" (deleted)") {
        return Err(bad());
    }
    let mut output = codevalanche_fs_journal::atomic::create_new_private_handle(target).map_err(|_| bad())?;
    let mut buffer = vec![0u8; 65536];
    let mut position = 0u64;
    while position < before.len() {
        cancel.check()?;
        let want = buffer.len().min((before.len() - position) as usize);
        let read = std::os::unix::fs::FileExt::read_at(&input, &mut buffer[..want], position).map_err(|_| bad())?;
        if read == 0 {
            return Err(bad());
        }
        output.write_all(&buffer[..read]).map_err(|_| bad())?;
        position += read as u64;
    }
    output.sync_all().map_err(|_| bad())?;
    drop(output);
    let _ = &mut input;
    let after = input.metadata().map_err(|_| bad())?;
    if before.dev() != after.dev() || before.ino() != after.ino() || before.size() != after.size() || (before.mtime(), before.mtime_nsec()) != (after.mtime(), after.mtime_nsec()) || (before.ctime(), before.ctime_nsec()) != (after.ctime(), after.ctime_nsec()) {
        return Err(bad());
    }
    Ok(())
}

#[cfg(not(unix))]
fn copy_apk(root: &Path, expected_root: &Path, source: &Path, target: &Path, cancel: &Cancel, _: &Env) -> Result<()> {
    // Node's PowerShell snapshot: root and source handles stay open (no write/delete sharing) while the copy runs.
    const SCRIPT: &str = include_str!("apk_snapshot.ps1");
    let encoded: Vec<u8> = SCRIPT.encode_utf16().flat_map(|unit| unit.to_le_bytes()).collect();
    use base64::Engine as _;
    // `Add-Type` compiles in the temporary folder, so PowerShell needs the user's folders too.
    let mut env = Env::from([
        ("SystemRoot".to_owned(), std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into())),
        ("ANDROID_APK_EXPECTED".to_owned(), expected_root.to_string_lossy().into_owned()),
        ("ANDROID_APK_ROOT".to_owned(), root.to_string_lossy().into_owned()),
        ("ANDROID_APK_SOURCE".to_owned(), source.to_string_lossy().into_owned()),
        ("ANDROID_APK_TARGET".to_owned(), target.to_string_lossy().into_owned()),
    ]);
    for name in ["windir", "SystemDrive", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "PSModulePath"] {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.to_owned(), value);
        }
    }
    let args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand"].map(String::from).into_iter().chain([base64::engine::general_purpose::STANDARD.encode(encoded)]).collect::<Vec<_>>();
    let output = run_command(POWERSHELL, &args, &env, Some(cancel), "", Duration::from_secs(30))?;
    if output == "ok" { Ok(()) } else { Err(Failure::new("apk")) }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(pid: u32, parent: u32, started: i64) -> Row {
        Row { pid, parent, started: Some(started) }
    }

    #[test]
    fn a_root_keeps_only_what_started_after_it_and_a_reused_pid_is_not_a_root() {
        let rows = [row(1, 0, 100), row(2, 1, 150), row(3, 2, 150), row(4, 1, 50), row(5, 9, 200)];
        let mut found = collect_owned(&rows, &[(1, 100)]);
        found.sort();
        assert_eq!(found, vec![1, 2, 3]);
        assert!(collect_owned(&rows, &[(1, 99)]).is_empty());
    }

    #[test]
    fn the_child_environment_carries_only_the_names_a_tool_needs() {
        let source: HashMap<String, String> = [("PATH", "/bin"), ("SECRET_TOKEN", "x"), ("HOME", "/h"), ("NODE_ENV", "production")].iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        let env = child_environment(&source);
        assert_eq!(env.keys().cloned().collect::<Vec<_>>(), vec!["HOME", "NODE_ENV", "PATH"]);
    }

    #[cfg(windows)]
    fn windows_deps() -> RealDeps {
        RealDeps {
            env: std::env::vars().collect(),
            home: PathBuf::from(std::env::var("USERPROFILE").unwrap()),
            hooks: Hooks { private_directory: Box::new(|_| Ok(())), connect: Box::new(|_, _, _| Err(Failure::Other)) },
        }
    }

    /// The Windows arm, run on Windows: a project APK is copied through the PowerShell snapshot
    /// (Add-Type needs the user's temporary folder), one outside the project is refused.
    #[cfg(windows)]
    #[test]
    fn windows_an_apk_inside_the_project_is_snapshotted_and_one_outside_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("project");
        std::fs::create_dir_all(project.join("app").join("build")).unwrap();
        std::fs::write(project.join("app").join("build").join("app-debug.apk"), b"PK\x03\x04 fake").unwrap();
        std::fs::write(dir.path().join("outside.apk"), b"PK outside").unwrap();
        let canonical = sdk::realpath(&project).unwrap();
        assert!(!canonical.to_string_lossy().starts_with(r"\\?\"), "the snapshot compares a path without the verbatim prefix");
        let deps = windows_deps();
        let staging = dir.path().join("staging");
        let snapshot = deps.snapshot_apk(&project, &canonical, "app/build/app-debug.apk", &staging, &Cancel::new()).expect("snapshot");
        assert_eq!(std::fs::read(&snapshot.file).unwrap(), b"PK\x03\x04 fake");
        let file = snapshot.file.clone();
        (snapshot.dispose)();
        assert!(!file.exists());
        assert!(deps.snapshot_apk(&project, &canonical, "../outside.apk", &staging, &Cancel::new()).is_err());
        assert!(deps.snapshot_apk(&project, &canonical, "missing.apk", &staging, &Cancel::new()).is_err());
    }

    /// Port allocation and the process table, read on Windows as the pane reads them.
    #[cfg(windows)]
    #[test]
    fn windows_ports_are_allocated_and_the_process_table_sees_a_child_it_started() {
        let deps = windows_deps();
        let ports = deps.allocate().expect("ports");
        assert!(ports.console % 2 == 0 && (5554..=5682).contains(&ports.console));
        // A child that listens on the console port on loopback only, as the emulator does.
        let script = format!("$l=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,{});$l.Start();Start-Sleep 20", ports.console);
        let child = deps.spawn(POWERSHELL, &["-NoLogo".into(), "-NoProfile".into(), "-Command".into(), script], &deps.child_env());
        assert!(child.pid() > 0);
        let env = deps.child_env();
        let mut seen = false;
        for _ in 0..50 {
            if descendants(&[child.pid()], &env).unwrap().contains(&child.pid()) {
                seen = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(seen, "the child is found in the Windows process table");
        child.kill();
        assert!(child.wait_exit(Some(Duration::from_secs(5))));
    }

    #[cfg(unix)]
    #[test]
    fn a_command_is_run_trimmed_failed_and_cancelled_as_node_does() {
        let env = child_environment(&std::env::vars().collect());
        let sh = |script: &str| run_command("/bin/sh", &["-c".into(), script.into()], &env, None, "", Duration::from_secs(5));
        assert_eq!(sh("echo ' hi '; sleep 0.3; echo err >&2").unwrap(), "hi \nerr");
        assert_eq!(sh("exit 3"), Err(Failure::new("unavailable")));
        let cancel = Cancel::new();
        let flag = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            flag.abort();
        });
        let started = Instant::now();
        assert!(run_command("/bin/sleep", &["5".into()], &env, Some(&cancel), "", Duration::from_secs(30)).is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(run_command("/bin/sleep", &["5".into()], &env, None, "", Duration::from_millis(100)), Err(Failure::new("unavailable")));
        assert_eq!(run_command("/bin/cat", &[], &env, None, "from stdin", Duration::from_secs(5)).unwrap(), "from stdin");
    }

    #[cfg(unix)]
    #[test]
    fn killing_a_child_ends_the_group_it_led() {
        let hooks = Hooks { private_directory: Box::new(|_| Ok(())), connect: Box::new(|_, _, _| Err(Failure::Other)) };
        let deps = RealDeps { env: std::env::vars().collect(), home: PathBuf::from("/"), hooks };
        let env = child_environment(&deps.env);
        let child = deps.spawn("/bin/sh", &["-c".into(), "sleep 30 & sleep 30 & wait".into()], &env);
        assert!(child.pid() > 0);
        std::thread::sleep(Duration::from_millis(200));
        let owned = descendants(&[child.pid()], &env).unwrap();
        assert!(owned.len() >= 3, "{owned:?}");
        assert!(!child.wait_exit(Some(Duration::from_millis(50))));
        child.kill();
        assert!(child.wait_exit(Some(Duration::from_secs(2))));
        assert!(owned.iter().all(|pid| unsafe { libc::kill(*pid as i32, 0) } != 0 || !Path::new(&format!("/proc/{pid}/cmdline")).exists() || std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|s| s.contains(") Z "))));
    }

    #[cfg(unix)]
    #[test]
    fn ports_are_a_free_even_pair_plus_two_more() {
        let hooks = Hooks { private_directory: Box::new(|_| Ok(())), connect: Box::new(|_, _, _| Err(Failure::Other)) };
        let deps = RealDeps { env: HashMap::new(), home: PathBuf::from("/"), hooks };
        let ports = deps.allocate().unwrap();
        assert!(ports.console % 2 == 0 && (5554..=5682).contains(&ports.console));
        assert!(ports.grpc >= 1024 && ports.adb >= 1024 && ports.grpc != ports.adb);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn an_apk_is_copied_privately_and_a_link_or_a_second_name_is_refused() {
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap().join("ws");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("app.apk"), b"apk-bytes").unwrap();
        std::os::unix::fs::symlink(root.join("app.apk"), root.join("link.apk")).unwrap();
        std::fs::hard_link(root.join("app.apk"), root.join("twin.apk")).unwrap();
        std::fs::write(root.join("empty.apk"), b"").unwrap();
        let hooks = Hooks { private_directory: Box::new(|_| Ok(())), connect: Box::new(|_, _, _| Err(Failure::Other)) };
        let deps = RealDeps { env: HashMap::new(), home: PathBuf::from("/"), hooks };
        let staging = root.parent().unwrap().join("stage");
        let cancel = Cancel::new();
        let snapshot = deps.snapshot_apk(&root, &root, "empty.apk", &staging, &cancel);
        assert_eq!(snapshot.err(), Some(Failure::new("apk")));
        for refused in ["link.apk", "twin.apk", "../outside.apk", "missing.apk"] {
            assert_eq!(deps.snapshot_apk(&root, &root, refused, &staging, &cancel).err(), Some(Failure::new("apk")), "{refused}");
        }
        std::fs::remove_file(root.join("twin.apk")).unwrap();
        let snapshot = deps.snapshot_apk(&root, &root, "app.apk", &staging, &cancel).unwrap();
        assert_eq!(std::fs::read(&snapshot.file).unwrap(), b"apk-bytes");
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&snapshot.file).unwrap().permissions().mode() & 0o777, 0o600);
        let file = snapshot.file.clone();
        (snapshot.dispose)();
        assert!(!file.exists());
        assert_eq!(std::fs::read_dir(&staging).unwrap().count(), 0);
    }
}
