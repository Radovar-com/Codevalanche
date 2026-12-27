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

    /// The command of an agent run. Behind npm's `.cmd` over a package script it starts what
    /// that shim starts, the person's own Node (beside the shim, then on the run's PATH) with
    /// the held script: Windows refuses a line break in an argument of a batch file, and
    /// cmd.exe cuts a long one, so instructions of several lines never reached Claude.
    /// Without a Node to name, the shim runs as itself.
    pub fn run_command(&self, env: &BTreeMap<String, String>) -> Command {
        let node = codevalanche_platform::executable!("node");
        let found = self.bound.first().and_then(|script| {
            let beside = self.program.parent().map(|folder| folder.join(node));
            beside
                .filter(|path| codevalanche_platform::launch::usable(path))
                .or_else(|| {
                    codevalanche_platform::launch::on_path(|key| env.get(key).map(String::as_str), node)
                })
                .map(|node| (node, script))
        });
        let Some((node, script)) = found else { return self.base_command() };
        let node = Self { path: node.clone(), program: node, bound: Vec::new(), _leases: Vec::new() };
        let mut command = node.base_command();
        command.arg(script);
        command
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn a_run_behind_the_npm_shim_starts_the_persons_node_with_the_held_script() {
        let dir = tempfile::tempdir().unwrap();
        let (npm, other) = (dir.path().join("npm"), dir.path().join("nodejs"));
        let script = npm.join("node_modules/@anthropic-ai/claude-code/cli.js");
        fs::create_dir_all(script.parent().unwrap()).unwrap();
        fs::create_dir(&other).unwrap();
        let (shim, node) = (npm.join("claude.cmd"), codevalanche_platform::executable!("node"));
        for file in [&shim, &script, &other.join(node)] {
            fs::write(file, b"fixture").unwrap();
        }
        let held = |bound: &[&PathBuf]| NativeExecutable {
            path: shim.clone(),
            program: shim.clone(),
            bound: bound.iter().map(|path| path.to_path_buf()).collect(),
            _leases: Vec::new(),
        };
        let env = BTreeMap::from([("PATH".to_owned(), other.display().to_string())]);
        let starts = |command: Command| {
            let args = command.get_args().map(PathBuf::from).collect::<Vec<_>>();
            (PathBuf::from(command.get_program()), args)
        };
        let run = held(&[&script]);
        assert_eq!(starts(run.run_command(&env)), (other.join(node), vec![script.clone()]));
        // The shim prefers the Node beside it, and so does the run.
        fs::write(npm.join(node), b"fixture").unwrap();
        assert_eq!(starts(run.run_command(&env)), (npm.join(node), vec![script.clone()]));
        // A native program, and a shim whose Node cannot be named, start as before.
        assert_eq!(starts(held(&[]).run_command(&env)), (shim.clone(), vec![]));
        fs::remove_file(npm.join(node)).unwrap();
        assert_eq!(starts(run.run_command(&BTreeMap::new())), (shim.clone(), vec![]));
    }
}
