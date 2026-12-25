//! Executable identity and process construction shared by native CLI callers.
//! The caller selects the account environment and holds the lease through launch.
use super::{executable_lease, fingerprint, plain_path, vendor_launch};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Command,
};

pub struct NativeExecutable {
    pub path: PathBuf,
    program: PathBuf,
    bound: Vec<PathBuf>,
    _leases: Vec<std::fs::File>,
}
impl NativeExecutable {
    /// Bind an already selected native image for the lifetime of the command.
    pub fn leased(path: PathBuf) -> std::io::Result<Self> {
        let lease = executable_lease(&path)?;
        Ok(Self {
            program: path.clone(),
            bound: Vec::new(),
            path,
            _leases: vec![lease],
        })
    }

    pub fn base_command(&self) -> Command {
        Command::new(&self.program)
    }
}
impl NativeExecutable {
    pub fn identity(&self) -> String {
        use sha2::{Digest, Sha256};
        let mut paths = vec![self.path.clone(), self.program.clone()];
        paths.extend(self.bound.iter().cloned());
        for script in &self.bound {
            if let Some(parent) = script.parent() {
                paths.push(parent.join("package.json"));
            }
        }
        if let Some(parent) = self.program.parent() {
            paths.push(parent.join("package.json"));
            if parent.file_name().is_some_and(|name| name == "bin") {
                if let Some(package) = parent.parent() {
                    paths.push(package.join("package.json"));
                }
            }
        }
        paths.sort();
        paths.dedup();
        let mut hash = Sha256::new();
        for path in paths {
            hash.update(path.to_string_lossy().as_bytes());
            hash.update(fingerprint(&path).unwrap_or_default());
        }
        format!("{:x}", hash.finalize())
    }
}

impl NativeExecutable {
    /// Keep every lease on the verified payload, including its companion files.
    #[cfg(feature = "qualification")]
    pub fn trusted_codex(ctx: &crate::Context) -> Option<Self> {
        crate::qualification::resolve_trusted_codex(ctx)
            .ok()
            .map(|trusted| NativeExecutable {
                program: trusted.path.clone(),
                bound: Vec::new(),
                path: trusted.path,
                _leases: trusted.leases,
            })
    }

    /// The discovered program may be a vendor shim with additional bound files.
    pub fn from_discovery(path: PathBuf) -> Option<Self> {
        if !path.is_absolute() || !path.is_file() || !plain_path(&path) || matches!(
            path.extension()
                .and_then(|s| s.to_str())
                .map(str::to_ascii_lowercase)
                .as_deref(),
            Some("bat" | "js" | "ps1")
        ) {
            return None;
        }
        let lease = executable_lease(&path).ok()?;
        if path
            .extension()
            .is_some_and(|extension| extension.to_string_lossy().eq_ignore_ascii_case("cmd"))
        {
            let launch = vendor_launch::resolve(&path)?;
            let mut leases = launch.leases;
            leases.push(lease);
            return Some(NativeExecutable {
                path,
                program: launch.program,
                bound: launch.bound,
                _leases: leases,
            });
        }
        Some(NativeExecutable {
            program: path.clone(),
            bound: Vec::new(),
            path,
            _leases: vec![lease],
        })
    }
}

/// Build a command from the matching image or the caller's explicit path.
/// The supplied environment replaces the inherited environment in both cases.
pub fn command_in(
    path: &Path,
    owned: Option<&NativeExecutable>,
    args: &[&str],
    env: BTreeMap<String, String>,
    cwd: &Path,
) -> Command {
    let mut command = owned
        .filter(|owned| owned.path == path)
        .map(|owned| owned.base_command())
        .unwrap_or_else(|| Command::new(path));
    codevalanche_platform::launch::hide_console(&mut command);
    command.args(args).env_clear().envs(env).current_dir(cwd);
    command
}
