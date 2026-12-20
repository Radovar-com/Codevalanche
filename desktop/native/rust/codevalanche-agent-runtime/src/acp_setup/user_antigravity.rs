//! Antigravity from the person's own install, found this way: the `agy`
//! Google's installer put on `PATH` (or in its standard `%LOCALAPPDATA%\agy\bin`).
//! Nothing is downloaded then. Like the person's own Claude Code or Codex, it
//! updates itself, so the connection follows that file at whatever version it
//! is, not a hash taken once: the launch checks it is still the same plain file.
//! Without such an install the pinned Google build is downloaded instead.
use crate::acp_connections::tools;
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::Duration,
};

pub const AGENT_ID: &str = "antigravity";
pub const ARGS: [&str; 1] = ["acp"];

pub struct UserAntigravity {
    pub command: PathBuf,
    pub version: String,
}

fn lookup<'a>(env: &'a BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    env.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
}
const PROGRAM: &str = codevalanche_platform::executable!("agy");
fn named_agy(path: &Path) -> bool {
    path.is_absolute() && path.file_name().and_then(|n| n.to_str()).is_some_and(|n| if cfg!(windows) { n.eq_ignore_ascii_case(PROGRAM) } else { n == PROGRAM })
}
/// `agy.exe` (any case), an absolute path to one plain file that is not a link.
pub fn is_agy(path: &Path) -> bool {
    named_agy(path)
        && std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && !m.file_type().is_symlink())
}
/// The person's own `agy`: on `PATH`, else Google's standard per-user folder.
pub fn locate_command(env: &BTreeMap<String, String>) -> Option<PathBuf> {
    tools::on_path(PROGRAM, env)
        .filter(|p| is_agy(p))
        .or_else(|| {
            let standard = Path::new(lookup(env, "LOCALAPPDATA")?).join("agy").join("bin").join(PROGRAM);
            is_agy(&standard).then_some(standard)
        })
}
/// `agy --version` prints `1.5.13`; anything else is not an Antigravity CLI.
pub fn parse_version(output: &str) -> Option<String> {
    let line = output.lines().map(str::trim).find(|l| !l.is_empty())?;
    let parts: Vec<&str> = line.split('.').collect();
    (parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.len() <= 6 && p.bytes().all(|b| b.is_ascii_digit())))
        .then(|| line.to_owned())
}
/// The file's identity: a new `agy` (its own update) is read again, the same one never.
fn stamp(command: &Path) -> Option<(PathBuf, u64, std::time::SystemTime)> {
    let meta = std::fs::metadata(command).ok()?;
    Some((command.to_path_buf(), meta.len(), meta.modified().ok()?))
}
type Stamp = (PathBuf, u64, std::time::SystemTime);
static VERSIONS: std::sync::OnceLock<std::sync::Mutex<Vec<(Stamp, String)>>> = std::sync::OnceLock::new();
fn read_version(command: &Path, env: &BTreeMap<String, String>) -> Option<String> {
    let key = stamp(command)?;
    let cache = VERSIONS.get_or_init(Default::default);
    if let Some((_, version)) = cache.lock().ok()?.iter().find(|(k, _)| *k == key) {
        return Some(version.clone());
    }
    let version = spawn_version(command, env)?;
    let mut cached = cache.lock().ok()?;
    cached.retain(|(k, _)| k.0 != key.0);
    cached.push((key, version.clone()));
    Some(version)
}
fn spawn_version(command: &Path, env: &BTreeMap<String, String>) -> Option<String> {
    let mut spawn = std::process::Command::new(command);
    spawn
        .arg("--version")
        .env_clear()
        .envs(env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null());
    let mut child = codevalanche_platform::spawn_background(&mut spawn).ok()?;
    let mut stdout = child.stdout.take()?;
    let (sender, answer) = std::sync::mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = std::io::Read::read_to_string(&mut std::io::Read::take(&mut stdout, 4096), &mut text);
        let _ = sender.send(text);
    });
    let text = answer.recv_timeout(Duration::from_secs(20));
    let _ = child.kill();
    let _ = child.wait();
    parse_version(&text.ok()?)
}
pub fn locate(env: &BTreeMap<String, String>) -> Option<UserAntigravity> {
    let command = locate_command(env)?;
    let version = read_version(&command, env)?;
    Some(UserAntigravity { command, version })
}
/// The `installation` record of the person's own `agy`.
pub fn installation(found: &UserAntigravity) -> Value {
    json!({
        "schemaVersion": 1, "command": found.command.to_string_lossy(), "args": ARGS, "agentId": AGENT_ID,
        "version": found.version, "distribution": "user", "source": "user", "integrity": "user_install",
    })
}
/// A stored record of the person's own `agy` (`policy::dedicated_artifact_allowed`).
pub fn is_user_installation(installation: &Value) -> bool {
    installation["agentId"] == AGENT_ID
        && installation["distribution"] == "user"
        && installation["integrity"] == "user_install"
        && installation["args"] == json!(ARGS)
        && installation["version"].as_str().is_some_and(|v| parse_version(v).is_some())
        && installation["command"].as_str().is_some_and(|c| named_agy(Path::new(c)))
}
