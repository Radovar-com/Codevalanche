use super::{
    codex_home,
    profiles::{plain_path, Provider},
};
use crate::Context;
use codevalanche_cli_discovery::{
    DiscoverySpec, OfficialLocation, QualificationInput, RuntimeAuthority,
};
use std::fs;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::AtomicBool,
    time::Duration,
};
pub struct NativeExecutable {
    pub path: PathBuf,
    program: PathBuf,
    bound: Vec<PathBuf>,
    _leases: Vec<std::fs::File>,
}
impl NativeExecutable {
    /// Bind an already selected native image for the lifetime of the command.
    pub(crate) fn leased(path: PathBuf) -> std::io::Result<Self> {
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
            hash.update(super::claude::fingerprint(&path).unwrap_or_default());
        }
        format!("{:x}", hash.finalize())
    }
}
/// Read lease that keeps a verified CLI image bound to the launch.
///
/// Windows: the engine's share-mode handle, which denies replacement and mutation
/// until the native child owns the image. Elsewhere there is no share-mode
/// equivalent and the engine refuses its Windows-qualified lease outright, which
/// made every native Claude CLI on macOS and Linux (including the official
/// `~/.local/bin/claude` and `/usr/local/bin/claude` locations) report "not
/// installed". There the lease is a plain read handle on the same regular file: it
/// pins the opened inode for the lease lifetime without claiming replacement denial
/// (the original Node launcher spawned the resolved path with no lease at all). The
/// bundled Codex runtime stays win32-x64 only (`resolve_trusted_codex`).
pub(crate) fn executable_lease(path: &Path) -> std::io::Result<fs::File> {
    #[cfg(windows)]
    {
        codevalanche_engine_control::artifact_lease::open_immutable_read(path)
    }
    #[cfg(not(windows))]
    {
        let file = fs::File::open(path)?;
        if !file.metadata()?.is_file() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "native CLI lease requires a regular file",
            ));
        }
        Ok(file)
    }
}
#[cfg(all(test, feature = "usage"))]
std::thread_local! {
    pub(crate) static CODEX_LOOKUPS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
pub fn executable(ctx: &Context, provider: Provider) -> Option<PathBuf> {
    #[cfg(all(test, feature = "usage"))]
    if provider == Provider::Codex {
        CODEX_LOOKUPS.with(|count| count.set(count.get() + 1));
    }
    owned_executable(ctx, provider).map(|owned| owned.path)
}
/// Retains executable identity until the native child has opened its image.
pub fn owned_executable(ctx: &Context, provider: Provider) -> Option<NativeExecutable> {
    if provider == Provider::Codex {
        #[cfg(test)]
        if let Some(path) = ctx.env("FN2_CODEX_EXECUTABLE") {
            let path = PathBuf::from(path);
            return NativeExecutable::leased(path).ok();
        }
        #[cfg(feature = "qualification")]
        {
            return crate::qualification::resolve_trusted_codex(ctx)
                .ok()
                .map(|trusted| NativeExecutable {
                    program: trusted.path.clone(),
                    bound: Vec::new(),
                    path: trusted.path,
                    _leases: trusted.leases,
                });
        }
        #[cfg(not(feature = "qualification"))]
        {
            use sha2::{Digest, Sha256};
            let root = PathBuf::from(ctx.env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")?);
            if !root.is_absolute() {
                return None;
            }
            let path = root.join(codevalanche_engine_control::windows_packs::CODEX_BUNDLED_ENTRY);
            if !plain_path(&path) {
                return None;
            }
            let lease = executable_lease(&path).ok()?;
            let bytes = fs::read(&path).ok()?;
            return (format!("{:x}", Sha256::digest(bytes))
                == codevalanche_engine_control::windows_packs::CODEX_SHA256)
                .then_some(NativeExecutable {
                    program: path.clone(),
                    bound: Vec::new(),
                    path,
                    _leases: vec![lease],
                });
        }
    }
    let configured = ctx
        .env("CODEVALANCHE_CLAUDE_CLI_PATH")
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty());
    if configured.is_some_and(|path| Path::new(path).is_absolute() && !Path::new(path).is_file()) {
        return None;
    }
    let locations = if configured.is_some() {
        Vec::new()
    } else {
        claude_locations(ctx)
    };
    let runtime_path = ctx
        .env("CODEVALANCHE_CLAUDE_CLI_PATH")
        .filter(|s| !crate::trim_ecma(s).is_empty())
        .map(crate::trim_ecma)
        .map(str::to_string)
        .or_else(|| {
            locations
                .iter()
                .find(|p| Path::new(&p.path).is_file())
                .map(|p| p.path.clone())
        })
        .unwrap_or_else(|| "claude".into());
    let result = codevalanche_cli_discovery::qualify(QualificationInput {
        platform: codevalanche_platform::node_platform().into(),
        env: {
            let mut env = ctx.env.clone();
            if let Some(path) = configured {
                env.insert("CODEVALANCHE_CLAUDE_CLI_PATH".into(), path.to_string());
            }
            env
        },
        process_exec_path: String::new(),
        searched_at: super::iso(ctx.now_ms),
        now_ms: ctx.now_ms,
        spec: DiscoverySpec {
            cli_id: "claude-code".into(),
            // This caller consumes only the runtime authority's choice. Do
            // not also search PATH and every official location to build a
            // discarded diagnostic trail. Relative commands still resolve
            // on the current PATH below, including configured commands.
            configured_path_env_vars: Vec::new(),
            path_command: None,
            official_locations: Vec::new(),
            npm_global_bin_name: None,
            bundled_runtime: None,
            login_shell_probe: false,
            runtime_authority: RuntimeAuthority {
                executable_path: Some(runtime_path),
                detail: "native authority".into(),
                resolved_on_disk: None,
                resolve_on_path: true,
            },
            sign_in_command: None,
            version_probe: false,
        },
        codex_vendored_pinned_version: None,
        codex_vendored_binary: false,
    });
    result
        .discovery
        .executable_path
        .map(PathBuf::from)
        .filter(|p| {
            p.is_absolute()
                && p.is_file()
                && plain_path(p)
                && !matches!(
                    p.extension()
                        .and_then(|s| s.to_str())
                        .map(str::to_ascii_lowercase)
                        .as_deref(),
                    Some("bat" | "js" | "ps1")
                )
        })
        .and_then(|path| {
            let lease = executable_lease(&path).ok()?;
            if path
                .extension()
                .is_some_and(|extension| extension.to_string_lossy().eq_ignore_ascii_case("cmd"))
            {
                let launch = super::vendor_launch::resolve(&path)?;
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
        })
}
fn claude_locations(ctx: &Context) -> Vec<OfficialLocation> {
    codevalanche_platform::paths::claude_locations(
        |key| ctx.env(key).map(crate::trim_ecma),
        crate::locale::compare_numeric_base,
    )
        .into_iter()
        .map(|path| OfficialLocation {
            path: path.display().to_string(),
            detail: "Official native Claude installation".into(),
        })
        .collect()
}
const CODEX_HOME_INVALID: &str = "codevalanche_desktop_codex_home_invalid_authority";

fn strictly_below(root: &Path, path: &Path) -> bool {
    path.components().count() > root.components().count()
        && root.components().zip(path.components()).all(|(left, right)| {
            if cfg!(windows) {
                left.as_os_str().to_string_lossy().to_lowercase()
                    == right.as_os_str().to_string_lossy().to_lowercase()
            } else {
                left == right
            }
        })
}

pub(crate) fn historical_codex_subscription_home(ctx: &Context) -> PathBuf {
    codex_home::OWN_HOME_SEGMENTS.iter().fold(ctx.user_data.clone(), |path, segment| path.join(segment))
}

pub(crate) fn codex_subscription_home(ctx: &Context) -> PathBuf {
    super::codex_reconnect::selected(ctx).unwrap_or_else(|| historical_codex_subscription_home(ctx))
}

/// Environment hints can select an app-owned session. An explicitly requested
/// profile is kept so validation can reject it without switching accounts.
pub fn codex_account_home(ctx: &Context, profile: Option<&Path>) -> PathBuf {
    const APP_HOME: &str = "CODEVALANCHE_DESKTOP_CODEX_HOME";
    let explicit = ctx.env(APP_HOME)
        .or_else(|| {
            if cfg!(windows) {
                ctx.env.iter().find_map(|(name, value)| {
                    name.eq_ignore_ascii_case(APP_HOME).then_some(value.as_str())
                })
            } else {
                None
            }
        })
        .map(crate::trim_ecma)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    let root = codex_home::lexical(&ctx.user_data);
    let belongs_to_app = |home: &PathBuf| {
        !codex_home::is_copied_run_home(&root, home)
            && (strictly_below(&root, &codex_home::lexical(home))
                || codex_home::validate_write_home(&root, home).is_ok())
    };
    if let Some(profile) = profile {
        return profile.to_path_buf();
    }
    let historical = historical_codex_subscription_home(ctx);
    let home = explicit.filter(&belongs_to_app)
        .or_else(|| {
            codex_home::env_home(&ctx.env)
                .map(PathBuf::from)
                .filter(belongs_to_app)
        })
        .unwrap_or_else(|| historical.clone());
    if codex_home::comparable_path(&codex_home::lexical(&home)) == codex_home::comparable_path(&historical) {
        return super::codex_reconnect::selected(ctx).unwrap_or(home);
    }
    home
}

pub fn validate_codex_auxiliary_home(root: &Path, home: &Path) -> Result<PathBuf, String> {
    if codex_home::is_copied_run_home(root, home) {
        return Err(CODEX_HOME_INVALID.into());
    }
    codex_home::validate_write_home(root, home).map_err(|_| CODEX_HOME_INVALID)?;
    let home = codex_home::lexical(home);
    if home.to_str().is_none() {
        return Err(CODEX_HOME_INVALID.into());
    }
    #[cfg(windows)]
    if home.components().any(|component| {
        matches!(component, std::path::Component::Normal(name)
            if name.to_string_lossy().ends_with([' ', '.']) || name.to_string_lossy().contains(':'))
    }) {
        return Err(CODEX_HOME_INVALID.into());
    }
    validate_codex_files(&home)?;
    Ok(home)
}

#[cfg(test)]
#[path = "codex_auxiliary_probe.rs"]
pub(crate) mod auxiliary_probe;

fn validate_codex_files(home: &Path) -> Result<(), String> {
    use crate::configured::fsx::lstat;
    use std::io::ErrorKind::NotFound;

    #[cfg(test)]
    let _scan = auxiliary_probe::Scan::start();
    let mut pending = vec![home.to_path_buf()];
    while let Some(directory) = pending.pop() {
        match lstat(&directory) {
            Ok(stat) if stat.dir && !stat.link => {}
            Err(error) if error.kind() == NotFound => continue,
            _ => return Err(CODEX_HOME_INVALID.into()),
        }
        if codex_home::is_codex_alias_scratch(home, &directory) {
            continue;
        }
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == NotFound => continue,
            Err(_) => return Err(CODEX_HOME_INVALID.into()),
        };
        codex_home::check_entries(entries, &mut pending, codex_home::Scan::Auxiliary)
            .map_err(|_| CODEX_HOME_INVALID)?;
    }
    Ok(())
}

pub fn prepare_codex_auxiliary_home(root: &Path, home: &Path) -> Result<PathBuf, String> {
    let home = validate_codex_auxiliary_home(root, home)?;
    if !super::profiles::directory(&home) {
        codex_home::prepare_write_home(root, &home).map_err(|_| CODEX_HOME_INVALID)?;
        validate_codex_files(&home)?;
    }
    Ok(home)
}

fn codex_command_home(command: &Command) -> Result<&Path, String> {
    command
        .get_envs()
        .find_map(|(key, value)| (key == "CODEX_HOME").then_some(value).flatten())
        .map(Path::new)
        .ok_or_else(|| CODEX_HOME_INVALID.into())
}

pub(crate) fn validate_codex_command_home(ctx: &Context, command: &Command) -> Result<(), String> {
    validate_codex_auxiliary_home(&ctx.user_data, codex_command_home(command)?).map(drop)
}

pub fn command(
    ctx: &Context,
    path: &Path,
    provider: Provider,
    home: Option<&Path>,
    args: &[&str],
) -> Command {
    command_in(ctx, path, provider, home, None, args)
}
/// [`command`] run from `cwd` instead of the profile directory.
pub fn command_in(
    ctx: &Context,
    path: &Path,
    provider: Provider,
    home: Option<&Path>,
    cwd: Option<&Path>,
    args: &[&str],
) -> Command {
    let interactive_login =
        provider == Provider::Codex && (args == ["login"] || args == ["login", "--device-auth"]);
    let mut env: BTreeMap<String, String> = if provider == Provider::Claude {
        super::environment::claude_auth_environment(ctx)
    } else if interactive_login {
        super::environment::codex_login_environment(ctx, path)
    } else {
        super::environment::codex_command_environment(ctx, path)
    };
    if let Some(home) = home {
        let selected = match provider {
            Provider::Claude => "CLAUDE_CONFIG_DIR",
            Provider::Codex => "CODEX_HOME",
        };
        env.retain(|key, _| {
            if provider == Provider::Codex && key.eq_ignore_ascii_case("CODEVALANCHE_DESKTOP_CODEX_HOME") {
                return false;
            }
            if cfg!(windows) {
                !key.eq_ignore_ascii_case(selected)
            } else {
                key != selected
            }
        });
        env.insert(
            match provider {
                Provider::Claude => "CLAUDE_CONFIG_DIR",
                Provider::Codex => "CODEX_HOME",
            }
            .into(),
            home.components().collect::<PathBuf>().display().to_string(),
        );
    }
    let mut command = owned_executable(ctx, provider)
        .filter(|owned| owned.path == path)
        .map(|owned| owned.base_command())
        .unwrap_or_else(|| Command::new(path));
    command
        .args(args)
        .env_clear()
        .envs(env)
        .current_dir(cwd.unwrap_or(&ctx.user_data));
    command
}
pub fn run(
    ctx: &Context,
    path: &Path,
    provider: Provider,
    home: Option<&Path>,
    args: &[&str],
    timeout_ms: u64,
) -> Result<(bool, String), String> {
    run_in(ctx, path, provider, home, None, args, timeout_ms)
}
/// [`run`] from `cwd` instead of the profile directory.
pub fn run_in(
    ctx: &Context,
    path: &Path,
    provider: Provider,
    home: Option<&Path>,
    cwd: Option<&Path>,
    args: &[&str],
    timeout_ms: u64,
) -> Result<(bool, String), String> {
    if !ctx.secret_authority_current() {
        return Err("codevalanche_desktop_secret_authority_stale".into());
    }
    let output = exchange_in(ctx, path, provider, home, cwd, args, &[], timeout_ms)?;
    if !ctx.secret_authority_current() {
        return Err("codevalanche_desktop_secret_authority_stale".into());
    }
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    text.push('\n');
    text.push_str(&String::from_utf8_lossy(&output.stderr));
    Ok((output.success, text))
}
pub fn exchange(
    ctx: &Context,
    path: &Path,
    provider: Provider,
    home: Option<&Path>,
    args: &[&str],
    input: &[u8],
    timeout_ms: u64,
) -> Result<codevalanche_platform::bounded_exchange::ExchangeOutput, String> {
    exchange_in(ctx, path, provider, home, None, args, input, timeout_ms)
}
#[allow(clippy::too_many_arguments)]
pub fn exchange_in(
    ctx: &Context,
    path: &Path,
    provider: Provider,
    home: Option<&Path>,
    cwd: Option<&Path>,
    args: &[&str],
    input: &[u8],
    timeout_ms: u64,
) -> Result<codevalanche_platform::bounded_exchange::ExchangeOutput, String> {
    exchange_for_client(ctx, path, provider, home, cwd, args, input, timeout_ms, None)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn exchange_for_client(
    ctx: &Context,
    path: &Path,
    provider: Provider,
    home: Option<&Path>,
    cwd: Option<&Path>,
    args: &[&str],
    input: &[u8],
    timeout_ms: u64,
    client_gone: Option<std::sync::Arc<AtomicBool>>,
) -> Result<codevalanche_platform::bounded_exchange::ExchangeOutput, String> {
    if client_gone.as_ref().is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
        return Err("native_login_cancelled".into());
    }
    if !ctx.secret_authority_current() {
        return Err("codevalanche_desktop_secret_authority_stale".into());
    }
    let _executable = owned_executable(ctx, provider)
        .filter(|owned| owned.path == path)
        .ok_or("native_cli_identity_mismatch")?;
    let mut command = if provider == Provider::Codex {
        let home = codex_account_home(ctx, home);
        if home.to_str().is_none() {
            return Err(CODEX_HOME_INVALID.into());
        }
        let command = command_in(ctx, path, provider, Some(&home), cwd, args);
        prepare_codex_auxiliary_home(&ctx.user_data, codex_command_home(&command)?)?;
        command
    } else {
        command_in(ctx, path, provider, home, cwd, args)
    };
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    let done = std::sync::Arc::new(AtomicBool::new(false));
    let observer_done = done.clone();
    let observer_cancel = cancel.clone();
    let epoch = ctx
        .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH")
        .map(str::to_string);
    let authority = ctx
        .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH")
        .map(PathBuf::from);
    let observer = std::thread::spawn(move || {
        while !observer_done.load(std::sync::atomic::Ordering::Acquire) {
            if client_gone.as_ref().is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire))
                || !authority_current(epoch.as_deref(), authority.as_deref())
            {
                observer_cancel.store(true, std::sync::atomic::Ordering::Release);
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    #[cfg(test)]
    let child_start = {
        if provider == Provider::Codex {
            auxiliary_probe::record_child_start();
        }
        std::time::Instant::now()
    };
    let result = codevalanche_platform::bounded_exchange::run_with_input(
        &mut command,
        input,
        Duration::from_millis(timeout_ms),
        256 * 1024,
        &cancel,
    )
    .map_err(|e| format!("native_auth_{e:?}"));
    #[cfg(test)]
    if provider == Provider::Codex {
        auxiliary_probe::record_child_exchange(child_start.elapsed());
    }
    done.store(true, std::sync::atomic::Ordering::Release);
    let _ = observer.join();
    if !ctx.secret_authority_current() {
        return Err("codevalanche_desktop_secret_authority_stale".into());
    }
    result
}
fn authority_current(epoch: Option<&str>, path: Option<&Path>) -> bool {
    match (epoch, path) {
        (None, None) => true,
        (Some(epoch), Some(path)) => {
            super::profiles::read(path).is_some_and(|v| v["version"] == 1 && v["epoch"] == epoch)
        }
        _ => false,
    }
}

struct LoginFlight {
    cancel: std::sync::Arc<AtomicBool>,
    worker: Option<std::thread::JoinHandle<()>>,
}
impl Drop for LoginFlight {
    fn drop(&mut self) {
        self.cancel
            .store(true, std::sync::atomic::Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
#[derive(Default)]
pub struct LoginManager {
    flights: std::sync::Mutex<BTreeMap<PathBuf, LoginFlight>>,
}
impl LoginManager {
    pub fn terminate(&self, home: &Path) {
        self.flights
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(home);
    }
    pub fn launch(
        &self,
        ctx: &Context,
        path: &Path,
        provider: Provider,
        home: &Path,
        args: &[&str],
    ) -> Result<Option<String>, String> {
        use codevalanche_platform::bounded_exchange::OwnedProcess;
        use std::{
            io::Read,
            sync::{atomic::Ordering, mpsc, Arc},
            time::Instant,
        };
        self.terminate(home);
        if !ctx.secret_authority_current() {
            return Err("codevalanche_desktop_secret_authority_stale".into());
        }
        let executable = owned_executable(ctx, provider)
            .filter(|owned| owned.path == path)
            .ok_or("native_cli_identity_mismatch")?;
        let codex_home = (provider == Provider::Codex)
            .then(|| prepare_codex_auxiliary_home(&ctx.user_data, home))
            .transpose()?;
        let mut command = command(ctx, path, provider, Some(codex_home.as_deref().unwrap_or(home)), args);
        if provider == Provider::Codex {
            validate_codex_command_home(ctx, &command)?;
        }
        let mut process =
            OwnedProcess::spawn(&mut command).map_err(|_| "native_auth_spawn_failed")?;
        drop(process.take_stdin());
        let stdout = process.take_stdout().ok_or("native_auth_pipe_failed")?;
        let stderr = process.take_stderr().ok_or("native_auth_pipe_failed")?;
        let cancel = Arc::new(AtomicBool::new(false));
        let worker_cancel_clone = cancel.clone();
        let (initial_tx, initial_rx) = mpsc::sync_channel(1);
        let epoch = ctx
            .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_EPOCH")
            .map(str::to_string);
        let authority = ctx
            .env("CODEVALANCHE_DESKTOP_SECRET_AUTHORITY_PATH")
            .map(PathBuf::from);
        let worker = std::thread::spawn(move || {
            let _executable = executable;
            let (tx, rx) = mpsc::sync_channel(8);
            fn reader<R: Read + Send + 'static>(
                mut stream: R,
                tx: mpsc::SyncSender<Vec<u8>>,
            ) -> std::thread::JoinHandle<()> {
                std::thread::spawn(move || {
                    let mut buf = [0; 2048];
                    loop {
                        match stream.read(&mut buf) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => {
                                if tx.send(buf[..n].to_vec()).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                })
            }
            let out = reader(stdout, tx.clone());
            let err = reader(stderr, tx);
            let started = Instant::now();
            let mut transcript = String::new();
            let mut initial = Some(initial_tx);
            if provider == Provider::Claude {
                if let Some(sender) = initial.take() {
                    let _ = sender.send(Ok(None));
                }
            }
            loop {
                if worker_cancel_clone.load(Ordering::Acquire)
                    || (provider == Provider::Claude
                        && started.elapsed() > Duration::from_secs(10 * 60))
                    || !authority_current(epoch.as_deref(), authority.as_deref())
                {
                    break;
                }
                if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(10)) {
                    if provider == Provider::Claude {
                        continue;
                    }
                    if transcript.len() + bytes.len() > 64 * 1024 {
                        break;
                    }
                    transcript.push_str(&String::from_utf8_lossy(&bytes));
                    let url = transcript.split_whitespace().find_map(|token| {
                        let token =
                            token.trim_matches(|c: char| matches!(c, '"' | '\'' | '<' | '>' | ')'));
                        let parsed = url::Url::parse(token).ok()?;
                        if parsed.scheme() == "https"
                            && matches!(
                                parsed.host_str(),
                                Some(
                                    "auth.openai.com"
                                        | "chatgpt.com"
                                        | "claude.ai"
                                        | "console.anthropic.com"
                                )
                            )
                        {
                            Some(token.to_string())
                        } else {
                            None
                        }
                    });
                    if let Some(url) = url {
                        if let Some(sender) = initial.take() {
                            let _ = sender.send(Ok(Some(url)));
                        }
                    }
                }
                match process.try_wait() {
                    Ok(Some(status)) => {
                        if let Some(sender) = initial.take() {
                            let _ = sender.send(if status.success() {
                                Ok(None)
                            } else {
                                Err("native_login_failed".into())
                            });
                        }
                        break;
                    }
                    Err(_) => break,
                    _ => {}
                }
                if started.elapsed() > Duration::from_secs(8) {
                    if let Some(sender) = initial.take() {
                        let _ = sender.send(Ok(None));
                    }
                }
            }
            process.terminate();
            drop(rx);
            let _ = out.join();
            let _ = err.join();
            if let Some(sender) = initial {
                let _ = sender.send(Err("native_login_cancelled".into()));
            }
        });
        let result = initial_rx
            .recv_timeout(Duration::from_secs(9))
            .map_err(|_| "native_login_timeout".to_string())
            .and_then(|v| v);
        if result.is_err() || !ctx.secret_authority_current() {
            cancel.store(true, Ordering::Release);
            let _ = worker.join();
            return Err("native_login_failed".into());
        }
        self.flights
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                home.to_path_buf(),
                LoginFlight {
                    cancel,
                    worker: Some(worker),
                },
            );
        result
    }
}
