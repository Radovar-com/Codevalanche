//! `installCodevalancheAcpPackage`: an npx or uvx registry package is
//! installed once into a managed folder; runs execute the managed entry point.
//! The installer is the person's own `npm` (on their `node`) or `uv`.
use super::{archive_path, distribution::Distribution};
use crate::acp_connections::{environment::acp_environment, tools};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub type Env = BTreeMap<String, String>;
pub struct InstallCommand {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Env,
}
/// Runs a package-manager command; the exit code, or an error code.
pub trait InstallRunner {
    fn run(&self, command: &InstallCommand) -> Result<i32, String>;
}
/// Package-manager output is drained privately: no vendor diagnostics or
/// credentials are returned (`runCodevalancheAcpInstallCommand`).
pub struct ProcessRunner;
impl InstallRunner for ProcessRunner {
    fn run(&self, command: &InstallCommand) -> Result<i32, String> {
        use std::io::Read;
        if !crate::acp_connections::node_is_absolute(&command.command.to_string_lossy())
            || !command.cwd.is_absolute()
        {
            return Err("acp_package_manager_missing".into());
        }
        let mut process = std::process::Command::new(&command.command);
        process
            .args(&command.args)
            .current_dir(&command.cwd)
            .env_clear()
            .envs(&command.env);
        let mut child =
            codevalanche_process_supervisor::bounded_exchange::OwnedProcess::spawn(&mut process)
                .map_err(|_| "acp_package_manager_missing".to_owned())?;
        let drains: Vec<_> = [
            child
                .take_stdout()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
            child
                .take_stderr()
                .map(|p| Box::new(p) as Box<dyn Read + Send>),
        ]
        .into_iter()
        .flatten()
        .map(|mut pipe| {
            std::thread::spawn(move || {
                let mut sink = [0u8; 8192];
                while matches!(pipe.read(&mut sink), Ok(n) if n > 0) {}
            })
        })
        .collect();
        let deadline = Instant::now() + Duration::from_secs(180);
        let exit = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.code().unwrap_or(-1),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20))
                }
                _ => break -1,
            }
        };
        child.terminate();
        for drain in drains {
            let _ = drain.join();
        }
        Ok(exit)
    }
}

pub struct Installed {
    pub root: PathBuf,
    pub command: PathBuf,
    pub args: Vec<String>,
    /// The `installation` record kept on the connection.
    pub installation: Value,
}

fn fail(code: &str) -> String {
    code.to_owned()
}
fn mkdir(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
            .map_err(|_| fail("acp_package_install_failed"))
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path).map_err(|_| fail("acp_package_install_failed"))
    }
}
fn write_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    codevalanche_fs_journal::atomic::create_new_private_handle(path)
        .and_then(|mut f| f.write_all(bytes))
        .map_err(|_| fail("acp_package_install_failed"))
}
/// `mkdtemp`: a fresh folder `<prefix><random>` under `parent`.
fn mkdtemp(parent: &Path, prefix: &str) -> Result<PathBuf, String> {
    for _ in 0..16 {
        let suffix: String = (0..6)
            .map(|_| (b'a' + rand::random::<u8>() % 26) as char)
            .collect();
        let path = parent.join(format!("{prefix}{suffix}"));
        #[cfg(unix)]
        let created = {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new().mode(0o700).create(&path)
        };
        #[cfg(not(unix))]
        let created = std::fs::create_dir(&path);
        if created.is_ok() {
            return Ok(path);
        }
    }
    Err(fail("acp_package_install_failed"))
}

pub struct Package<'a> {
    pub id: &'a str,
    pub version: &'a str,
    pub distribution: &'a Distribution,
}

/// `root` is `<userData>/acp-installs`; `source` the person's environment.
pub fn install(
    root: &Path,
    package: &Package,
    source: &Env,
    runner: &dyn InstallRunner,
) -> Result<Installed, String> {
    if !crate::acp_connections::node_is_absolute(&root.to_string_lossy()) {
        return Err(fail("acp_managed_root_required"));
    }
    let (kind, name, args) = match package.distribution {
        Distribution::Npx { package, args, .. } => ("npx", package.as_str(), args),
        Distribution::Uvx { package, args, .. } => ("uvx", package.as_str(), args),
        _ => return Err(fail("acp_package_distribution_required")),
    };
    let tools = tools::package_tools(source);
    // `uv` needs no node; an npm package runs (and installs) on the person's node.
    let node = tools.node.clone().filter(|_| kind == "npx");
    let manager = if kind == "npx" {
        tools.npm_cli.clone()
    } else {
        tools.uv.clone()
    };
    let manager = manager
        .filter(|m| m.is_absolute())
        .ok_or_else(|| fail("acp_package_manager_missing"))?;
    if kind == "npx" && node.is_none() {
        return Err(fail("acp_package_manager_missing"));
    }
    mkdir(root)?;
    if std::fs::symlink_metadata(root)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(true)
    {
        return Err(fail("acp_managed_root_required"));
    }
    let real = std::fs::canonicalize(root).map_err(|_| fail("acp_managed_root_required"))?;
    let install_root = mkdtemp(&real, &format!("{}-{}-", package.id, package.version))?;
    let home = install_root.join("home");
    for folder in [home.clone(), home.join("tmp"), codevalanche_platform::paths::cache(&install_root)] {
        mkdir(&folder)?;
    }
    let filtered: Env = source
        .iter()
        .filter(|(name, _)| {
            matches!(
                name.to_ascii_lowercase().as_str(),
                "systemroot"
                    | "windir"
                    | "path"
                    | "pathext"
                    | "lang"
                    | "lc_all"
                    | "term"
                    | "colorterm"
            )
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let mut env = acp_environment(&filtered, &home, &Env::new(), false).map_err(fail)?;
    let text = |p: &Path| p.to_string_lossy().into_owned();
    let (command, command_args, executable): (PathBuf, Vec<String>, PathBuf);
    if kind == "npx" {
        let node = node.unwrap_or_default();
        let (config, global) = (
            install_root.join("npmrc"),
            install_root.join("npm-globalrc"),
        );
        write_new(&config, b"registry=https://registry.npmjs.org/\n")?;
        write_new(&global, b"")?;
        env.insert("npm_config_userconfig".into(), text(&config));
        env.insert("npm_config_globalconfig".into(), text(&global));
        env.insert("npm_config_cache".into(), text(&codevalanche_platform::paths::cache(&install_root)));
        let run = InstallCommand {
            command: node.clone(),
            args: vec![
                text(&manager),
                "install".into(),
                "--prefix".into(),
                text(&install_root),
                "--ignore-scripts".into(),
                "--no-audit".into(),
                "--no-fund".into(),
                "--package-lock=true".into(),
                "--".into(),
                name.to_owned(),
            ],
            cwd: install_root.clone(),
            env: env.clone(),
        };
        let cache = crate::acp_connections::disk_cache::npm::InstallCache::claim(root, &install_root);
        let outcome = runner.run(&run);
        if let Some(cache) = cache {
            cache.retire();
        }
        if outcome? != 0 {
            return Err(fail("acp_package_install_failed"));
        }
        let package_name = name.rfind('@').map_or(name, |at| &name[..at]);
        let pkg =
            archive_path(&install_root, &format!("node_modules/{package_name}")).map_err(fail)?;
        let metadata: Value = std::fs::read_to_string(pkg.join("package.json"))
            .ok()
            .and_then(|text| serde_json::from_str(text.trim_start_matches('\u{feff}')).ok())
            .ok_or_else(|| fail("acp_package_install_failed"))?;
        if metadata["name"] != package_name || metadata["version"] != package.version {
            return Err(fail("acp_package_version_mismatch"));
        }
        let bins: Vec<String> = match &metadata["bin"] {
            Value::String(bin) => vec![bin.clone()],
            Value::Object(map) => map
                .values()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect(),
            _ => vec![],
        };
        let unique: std::collections::BTreeSet<&String> = bins.iter().collect();
        if unique.len() != 1 {
            return Err(fail("acp_package_entry_ambiguous"));
        }
        executable = archive_path(&pkg, &bins[0]).map_err(fail)?;
        let script = executable
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| matches!(e.to_ascii_lowercase().as_str(), "js" | "cjs" | "mjs"));
        command = if script { node } else { executable.clone() };
        command_args = if script {
            std::iter::once(text(&executable))
                .chain(args.iter().cloned())
                .collect()
        } else {
            args.clone()
        };
    } else {
        let bin_dir = install_root.join("bin");
        let config = install_root.join("uv.toml");
        for (key, path) in [
            ("UV_TOOL_DIR", install_root.join("tools")),
            ("UV_TOOL_BIN_DIR", bin_dir.clone()),
            ("UV_CACHE_DIR", codevalanche_platform::paths::cache(&install_root)),
            ("UV_PYTHON_INSTALL_DIR", install_root.join("python")),
            ("UV_CONFIG_FILE", config.clone()),
        ] {
            env.insert(key.into(), text(&path));
        }
        write_new(&config, b"")?;
        // `name==version` pin: the registry's `@version` becomes `==`.
        let pin = match name.rfind('@') {
            Some(at) if !name[at + 1..].contains('@') => {
                format!("{}=={}", &name[..at], &name[at + 1..])
            }
            _ => name.to_owned(),
        };
        let run = InstallCommand {
            command: manager.clone(),
            args: vec![
                "tool".into(),
                "install".into(),
                "--no-config".into(),
                "--no-build".into(),
                "--".into(),
                pin,
            ],
            cwd: install_root.clone(),
            env: env.clone(),
        };
        if runner.run(&run)? != 0 {
            return Err(fail("acp_package_install_failed"));
        }
        let mut bins: Vec<String> = std::fs::read_dir(&bin_dir)
            .map_err(|_| fail("acp_package_entry_ambiguous"))?
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| {
                !n.starts_with('.')
                    && !matches!(
                        n.rsplit('.').next().map(str::to_ascii_lowercase).as_deref(),
                        Some("cmd" | "bat" | "ps1")
                    )
            })
            .collect();
        if bins.len() != 1 {
            return Err(fail("acp_package_entry_ambiguous"));
        }
        executable = bin_dir.join(bins.remove(0));
        command = executable.clone();
        command_args = args.clone();
    }
    let resolved =
        std::fs::canonicalize(&executable).map_err(|_| fail("acp_package_entry_invalid"))?;
    let inside = resolved.strip_prefix(&install_root).is_ok();
    if !inside
        || !std::fs::symlink_metadata(&resolved)
            .map(|m| m.is_file())
            .unwrap_or(false)
    {
        return Err(fail("acp_package_entry_invalid"));
    }
    let sha =
        Sha256::digest(std::fs::read(&resolved).map_err(|_| fail("acp_package_entry_invalid"))?)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
    let scripts = if kind == "npx" {
        "disabled"
    } else {
        "package_manager"
    };
    let record = json!({"schemaVersion":1,"agentId":package.id,"version":package.version,"distribution":kind,"source":name,
        "command":text(&command),"args":command_args,"executableSha256":sha,"integrity":"package_manager_source","installScripts":scripts});
    write_new(
        &install_root.join("installation.json"),
        format!("{}\n", record).as_bytes(),
    )?;
    let installation = json!({"root":text(&install_root),"command":text(&command),"args":command_args,"agentId":package.id,"version":package.version,
        "executableSha256":sha,"distribution":kind,"source":name,"integrity":"package_manager_source","installScripts":scripts});
    Ok(Installed {
        root: install_root,
        command,
        args: command_args,
        installation,
    })
}
