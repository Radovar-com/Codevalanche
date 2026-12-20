//! G3b.9: an explicitly selected program, serialized across app projects.
//! No agent admission limit, permission change, or active-command deadline.
//! The existing helper is hard-linked under selected names; its normal relay
//! entry remains unchanged. File locks are OS-owned and never PID leases.
use codevalanche_fs_journal::atomic;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::{self, File, TryLockError},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const MANIFEST: &str = "codevalanche-heavy.json";
const MAX_WAIT: Duration = Duration::from_secs(30 * 60);
const NOTICE_INTERVAL: Duration = Duration::from_secs(30);

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Messages {
    pub waiting_message: String,
    pub timeout_message: String,
    pub failed_message: String,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    version: u32,
    lock_file: PathBuf,
    commands: BTreeMap<String, PathBuf>,
    #[serde(flatten)]
    messages: Messages,
    /// Lab tests only shorten it; the app never writes it (30 minutes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    max_wait_sec: Option<u64>,
}
impl Manifest {
    fn max_wait(&self) -> Duration {
        self.max_wait_sec.map(Duration::from_secs).unwrap_or(MAX_WAIT)
    }
}

/// Program names, never paths or a command line. No fixed list of tools.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name.trim() == name
        && ![".", ".."].contains(&name)
        && !name.ends_with('.')
        && !name
            .chars()
            .any(|c| c.is_control() || "/\\:<>|?*\"%&^!".contains(c))
}

fn key(name: &str) -> String {
    if cfg!(windows) {
        let lower = name.to_ascii_lowercase();
        lower
            .strip_suffix(".exe")
            .or_else(|| lower.strip_suffix(".cmd"))
            .or_else(|| lower.strip_suffix(".bat"))
            .unwrap_or(&lower)
            .to_owned()
    } else {
        name.to_owned()
    }
}
fn env_value<'a>(env: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    env.iter()
        .find(|(k, _)| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case(name)
            } else {
                k.as_str() == name
            }
        })
        .map(|(_, v)| v.as_str())
}
fn path_without(path: &str, directory: &Path) -> io::Result<OsString> {
    let same = |p: &Path| {
        fs::canonicalize(p)
            .ok()
            .zip(fs::canonicalize(directory).ok())
            .is_some_and(|(a, b)| a == b)
    };
    std::env::join_paths(std::env::split_paths(path).filter(|p| !same(p))).map_err(io::Error::other)
}
fn resolve(name: &str, environment: &BTreeMap<String, String>) -> Option<PathBuf> {
    resolve_in(name, environment, cfg!(windows))
}
/// Sol W14 F-HEAVY-01: the program the platform itself would start. On
/// Windows a plain name is found only with an executable extension
/// (PATHEXT order), folder by folder: an extensionless script, which Windows
/// cannot start, never wins. A name that already has such an extension is
/// looked up as given. Elsewhere the extensionless program is the program.
fn resolve_in(name: &str, environment: &BTreeMap<String, String>, windows: bool) -> Option<PathBuf> {
    let paths = env_value(environment, "PATH")?;
    let extensions: Vec<String> = if windows {
        env_value(environment, "PATHEXT")
            .unwrap_or(".COM;.EXE;.BAT;.CMD")
            .split(';')
            .filter(|v| !v.is_empty())
            .map(str::to_owned)
            .collect()
    } else {
        vec![]
    };
    let explicit = !windows || extensions.iter().any(|e| name.len() > e.len() && name[name.len() - e.len()..].eq_ignore_ascii_case(e));
    for dir in std::env::split_paths(paths) {
        if explicit {
            let direct = dir.join(name);
            if direct.is_file() {
                return fs::canonicalize(direct).ok();
            }
            continue;
        }
        for extension in &extensions {
            let candidate = dir.join(format!("{name}{extension}"));
            if candidate.is_file() {
                return fs::canonicalize(candidate).ok();
            }
        }
    }
    None
}
fn create_immutable(path: &Path, bytes: &[u8]) -> io::Result<()> {
    match atomic::create_new_file(path, bytes) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && fs::read(path)? == bytes => Ok(()),
        Err(e) => Err(e),
    }
}

/// No settings: no filesystem writes and the original PATH is untouched.
/// The caller supplies localized messages and the shared app-data lock path.
/// An unresolved selected program is an ordinary configuration error; callers
/// report it and keep native launching available (never a new agent gate).
pub fn install(
    helper: &Path,
    root: &Path,
    lock_file: &Path,
    names: &[String],
    environment: &mut BTreeMap<String, String>,
    messages: Messages,
) -> io::Result<Option<PathBuf>> {
    if names.is_empty() {
        return Ok(None);
    }
    if names.iter().any(|n| !valid_name(n)) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "invalid program name",
        ));
    }
    let mut commands = BTreeMap::new();
    for name in names {
        let real = resolve(name, environment).ok_or_else(|| {
            io::Error::new(io::ErrorKind::NotFound, "selected program unavailable")
        })?;
        if commands.insert(key(name), real).is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "duplicate selected program",
            ));
        }
    }
    let manifest = Manifest {
        version: 1,
        lock_file: lock_file.to_path_buf(),
        commands,
        messages,
        max_wait_sec: None,
    };
    let bytes = serde_json::to_vec(&manifest).map_err(io::Error::other)?;
    let helper_bytes = fs::read(helper)?;
    let mut hash = Sha256::new();
    hash.update(&bytes);
    hash.update(&helper_bytes);
    let digest = format!("{:x}", hash.finalize());
    let dir = root.join(&digest[..24]);
    fs::create_dir_all(root)?;
    let publication = atomic::open_lock_file(&root.join("installation.lock"))?;
    publication.lock()?;
    fs::create_dir_all(&dir)?;
    // A different command/helper version gets a different immutable folder.
    for name in manifest.commands.keys() {
        let filename = if cfg!(windows) {
            format!("{name}.exe")
        } else {
            name.clone()
        };
        let exe = dir.join(&filename);
        if !exe.exists() {
            match atomic::link_new(helper, &exe) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
                Err(_) => create_immutable(&exe, &helper_bytes)?,
            }
        }
        if fs::read(&exe)? != helper_bytes {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "shim image differs",
            ));
        }
        #[cfg(windows)]
        {
            // Explicit .cmd/.bat invocations use the same native helper too.
            let script=format!("@echo off\r\nsetlocal DisableDelayedExpansion\r\n\"%~dp0{filename}\" %*\r\nexit /b %errorlevel%\r\n");
            for extension in ["cmd", "bat"] {
                create_immutable(&dir.join(format!("{name}.{extension}")), script.as_bytes())?;
            }
        }
    }
    create_immutable(&dir.join(MANIFEST), &bytes)?;
    let old = env_value(environment, "PATH").unwrap_or("");
    let mut paths = vec![dir.clone()];
    paths.extend(std::env::split_paths(old));
    let joined = std::env::join_paths(paths)
        .map_err(io::Error::other)?
        .into_string()
        .map_err(|_| io::Error::other("PATH cannot be represented"))?;
    environment.retain(|k, _| {
        if cfg!(windows) {
            !k.eq_ignore_ascii_case("PATH")
        } else {
            k != "PATH"
        }
    });
    environment.insert("PATH".into(), joined);
    Ok(Some(dir))
}

#[derive(Debug, PartialEq, Eq)]
enum Wait {
    Continue,
    Notice,
    RunWithoutLock,
}
struct Budget {
    next_notice: Duration,
    max_wait: Duration,
}
impl Budget {
    fn next(&mut self, elapsed: Duration) -> Wait {
        if elapsed >= self.max_wait {
            return Wait::RunWithoutLock;
        }
        if elapsed >= self.next_notice {
            self.next_notice = elapsed + NOTICE_INTERVAL;
            Wait::Notice
        } else {
            Wait::Continue
        }
    }
}
fn relay(mut source: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut bytes = [0u8; 16 * 1024];
    loop {
        let n = source.read(&mut bytes)?;
        if n == 0 {
            return output.flush();
        }
        output.write_all(&bytes[..n])?;
        output.flush()?;
    }
}

/// `None` is the usual process-helper relay. A shim retains the file lock
/// through child exit AND EOF on both pipes; it never stops descendants.
pub fn run_if_shim() -> io::Result<Option<i32>> {
    let own = std::env::current_exe()?;
    let Some(parent) = own.parent() else {
        return Ok(None);
    };
    let path = parent.join(MANIFEST);
    let file = match File::open(&path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    if file.metadata()?.len() > 1024 * 1024 {
        return Err(io::Error::other("invalid shim manifest size"));
    }
    let config: Manifest = serde_json::from_reader(file).map_err(io::Error::other)?;
    let name = own
        .file_stem()
        .and_then(|n| n.to_str())
        .map(key)
        .unwrap_or_default();
    let Some(real) = config.commands.get(&name) else {
        return Ok(None);
    };
    if config.version != 1 || !config.lock_file.is_absolute() || !real.is_absolute() {
        return Err(io::Error::other("invalid shim manifest"));
    }
    if let Some(dir) = config.lock_file.parent() {
        fs::create_dir_all(dir)?;
    }
    let lock = atomic::open_lock_file(&config.lock_file)?;
    let began = Instant::now();
    let mut budget = Budget {
        next_notice: NOTICE_INTERVAL,
        max_wait: config.max_wait(),
    };
    // RV4 G3b-F2: waiting never fails the agent's command. After the
    // budget it says so once and runs the program without the lock.
    loop {
        match budget.next(began.elapsed()) {
            Wait::RunWithoutLock => {
                eprintln!("{}", config.messages.timeout_message);
                break;
            }
            Wait::Notice => eprintln!("{}", config.messages.waiting_message),
            Wait::Continue => {}
        }
        match lock.try_lock() {
            Ok(()) => break,
            Err(TryLockError::WouldBlock) => thread::sleep(Duration::from_millis(50)),
            Err(TryLockError::Error(e)) => return Err(e),
        }
    }
    let mut command = Command::new(real);
    command
        .args(std::env::args_os().skip(1))
        .stdin(Stdio::inherit())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // The outer selected command owns this build job. Its own tools run
    // natively under that lock, avoiding nested npm->cargo self-deadlocks.
    if let Some((path_name, path_value)) = std::env::vars_os().find(|(k, _)| {
        k.to_str().is_some_and(|k| {
            if cfg!(windows) {
                k.eq_ignore_ascii_case("PATH")
            } else {
                k == "PATH"
            }
        })
    }) {
        command.env(
            path_name,
            path_without(&path_value.to_string_lossy(), parent)?,
        );
    }
    let mut child = match codevalanche_platform::spawn_background(&mut command) {
        Ok(c) => c,
        Err(_) => {
            eprintln!("{}", config.messages.failed_message);
            return Ok(Some(1));
        }
    };
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| io::Error::other("missing stdout"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| io::Error::other("missing stderr"))?;
    let output = thread::spawn(move || relay(stdout, io::stdout().lock()));
    let errors = thread::spawn(move || relay(stderr, io::stderr().lock()));
    let result = child.wait()?;
    output
        .join()
        .map_err(|_| io::Error::other("stdout relay failed"))??;
    errors
        .join()
        .map_err(|_| io::Error::other("stderr relay failed"))??;
    drop(lock); // close/unlock only after the native foreground work drained
    Ok(Some(result.code().unwrap_or(1)))
}

#[cfg(test)]
mod tests {
    use super::*;
    /// RV4 G3b-F2: after 30 minutes the shim never fails the agent's
    /// command. It says so once and runs the real program without the lock,
    /// returning that program's own code (see the Windows lab test).
    #[test]
    fn n10_g3b_17_shim_runs_without_the_lock_after_30_minutes() {
        let mut b = Budget {
            next_notice: Duration::from_secs(30),
            max_wait: MAX_WAIT,
        };
        assert_eq!(b.next(Duration::from_millis(29_999)), Wait::Continue);
        assert_eq!(b.next(Duration::from_secs(30)), Wait::Notice);
        assert_eq!(b.next(Duration::from_secs(31)), Wait::Continue);
        assert_eq!(b.next(Duration::from_secs(60)), Wait::Notice);
        assert_eq!(b.next(Duration::from_millis(1_799_999)), Wait::Notice);
        assert_eq!(b.next(Duration::from_secs(1800)), Wait::RunWithoutLock);
        let old: Manifest = serde_json::from_value(serde_json::json!({
            "version": 1, "lockFile": "/l", "commands": {},
            "waitingMessage": "", "timeoutMessage": "", "failedMessage": ""
        }))
        .unwrap();
        assert_eq!(old.max_wait(), MAX_WAIT, "an older manifest keeps 30 minutes");
    }
    /// Sol W14 follow-up F-HEAVY-01: on Windows a plain name (`tool`) is the
    /// program Windows would start: `tool.cmd` (PATHEXT order), never the
    /// extensionless script beside it or in an earlier folder. An explicit
    /// `tool.cmd` stays itself; elsewhere the extensionless program is it.
    #[test]
    fn n10_g3b_f_heavy_01_windows_prefers_a_runnable_program_over_a_bare_script() {
        let dir = tempfile::tempdir().unwrap();
        let (first, second) = (dir.path().join("first"), dir.path().join("second"));
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        std::fs::write(first.join("tool"), "#!/bin/sh\n").unwrap();
        std::fs::write(second.join("tool"), "#!/bin/sh\n").unwrap();
        std::fs::write(second.join("tool.cmd"), "@echo off\r\n").unwrap();
        let path = std::env::join_paths([&first, &second]).unwrap().into_string().unwrap();
        let env: BTreeMap<String, String> = [("PATH".to_owned(), path), ("PATHEXT".to_owned(), ".com;.exe;.bat;.cmd".to_owned())].into();
        let found = |name: &str, windows: bool| resolve_in(name, &env, windows).map(|p| p.file_name().unwrap().to_string_lossy().into_owned());
        let parent = |name: &str, windows: bool| resolve_in(name, &env, windows).and_then(|p| p.parent().map(|d| d.to_path_buf()));
        assert_eq!(found("tool", true).as_deref(), Some("tool.cmd"));
        assert_eq!(parent("tool", true), std::fs::canonicalize(&second).ok(), "the earlier bare script does not hide it");
        assert_eq!(found("tool.cmd", true).as_deref(), Some("tool.cmd"), "an explicit name stays itself");
        assert_eq!(parent("tool", false), std::fs::canonicalize(&first).ok(), "elsewhere the first program on PATH");
        assert_eq!(found("tool", false).as_deref(), Some("tool"));
    }
    #[test]
    fn n10_g3b_15_no_setting_no_shim() {
        let root = tempfile::tempdir().unwrap().keep().join("not created");
        let mut env = BTreeMap::from([("Path".into(), "native path".into())]);
        let before = env.clone();
        let result = install(
            Path::new("missing helper"),
            &root,
            &root.join("lock"),
            &[],
            &mut env,
            Messages {
                waiting_message: String::new(),
                timeout_message: String::new(),
                failed_message: String::new(),
            },
        )
        .unwrap();
        assert!(result.is_none());
        assert_eq!(env, before);
        assert!(!root.exists());
    }
}
