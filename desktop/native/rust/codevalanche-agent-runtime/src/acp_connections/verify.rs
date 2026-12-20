//! `assertCodevalancheDedicatedAgentExecutable`: a saved descriptor does not
//! attest today's bytes, so the executable is re-hashed immediately before each
//! launch. Any failure is `acp_installation_changed`.
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Component, Path, PathBuf};

fn hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
/// The executable file whose hash the installation pins: the script for an
/// `npx` package or the person's own install (`user`), the command otherwise.
pub fn pinned_executable<'a>(
    command: &'a str,
    args: &'a [String],
    installation: &'a Value,
) -> Option<&'a str> {
    if matches!(installation["distribution"].as_str(), Some("npx" | "user")) {
        let first = args.first()?;
        let stored = installation["args"].as_array()?;
        (stored.first().and_then(Value::as_str) == Some(first.as_str())).then_some(first.as_str())
    } else {
        Some(command)
    }
}
/// `command` and `args` are the stored launch; the process that runs a script
/// is the person's own `node`, resolved separately.
pub fn assert_executable(
    profile_root: &Path,
    command: &str,
    args: &[String],
    installation: Option<&Value>,
) -> Result<(), &'static str> {
    let changed = "acp_installation_changed";
    let installation = installation.filter(|v| v.is_object()).ok_or(changed)?;
    if installation["command"] != command {
        return Err(changed);
    }
    // The person's own `agy` updates itself, like their Claude Code or Codex:
    // the launch follows that one plain file, not a hash taken once.
    if crate::acp_setup::user_antigravity::is_user_installation(installation) {
        let stored: Vec<&str> = installation["args"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
        return (args.iter().map(String::as_str).eq(stored) && crate::acp_setup::user_antigravity::is_agy(Path::new(command)))
            .then_some(())
            .ok_or(changed);
    }
    let expected = installation["executableSha256"]
        .as_str()
        .filter(|h| h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .ok_or(changed)?;
    let executable = pinned_executable(command, args, installation).ok_or(changed)?;
    let root: PathBuf = profile_root.join("acp-installs");
    let executable = Path::new(executable);
    if installation["distribution"] == "user" {
        return assert_user_executable(executable, expected);
    }
    let real_root = std::fs::canonicalize(&root).map_err(|_| changed)?;
    // The installer stores the canonical spelling (including Windows' verbatim prefix).
    let relative = executable
        .strip_prefix(&root)
        .or_else(|_| executable.strip_prefix(&real_root))
        .map_err(|_| changed)?;
    if relative.as_os_str().is_empty()
        || !relative.components().all(|component| matches!(component, Component::Normal(_)))
    {
        return Err(changed);
    }
    let meta = std::fs::symlink_metadata(executable).map_err(|_| changed)?;
    if !meta.is_file() || meta.file_type().is_symlink() || link_count(&meta) != 1 {
        return Err(changed);
    }
    let real = std::fs::canonicalize(executable).map_err(|_| changed)?;
    // `path.relative(root, realpath(executable)) !== relative`: the physical file
    // sits at the same place below the (possibly itself linked) managed root.
    if real.strip_prefix(&real_root).ok() != Some(relative) {
        return Err(changed);
    }
    let bytes = std::fs::read(executable).map_err(|_| changed)?;
    if hex(&bytes) != expected {
        return Err(changed);
    }
    Ok(())
}
/// The person's own install is not inside the managed folder: its script is the
/// file recorded at setup (a real path, one plain file) with the bytes recorded then.
fn assert_user_executable(executable: &Path, expected: &str) -> Result<(), &'static str> {
    let changed = "acp_installation_changed";
    if !executable.is_absolute() {
        return Err(changed);
    }
    let meta = std::fs::symlink_metadata(executable).map_err(|_| changed)?;
    if !meta.is_file() || meta.file_type().is_symlink() {
        return Err(changed);
    }
    if std::fs::canonicalize(executable).map_err(|_| changed)? != executable {
        return Err(changed);
    }
    let bytes = std::fs::read(executable).map_err(|_| changed)?;
    if hex(&bytes) != expected {
        return Err(changed);
    }
    Ok(())
}
#[cfg(unix)]
fn link_count(meta: &std::fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    meta.nlink()
}
#[cfg(not(unix))]
fn link_count(_: &std::fs::Metadata) -> u64 {
    1
}
