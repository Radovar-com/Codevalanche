use super::{codex_home, profiles::Provider};
use crate::Context;
use codevalanche_cli_discovery::{DiscoverySpec, QualificationInput, RuntimeAuthority};
use std::fs;
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::AtomicBool,
    time::Duration,
};
pub use codevalanche_local_ai::executable::NativeExecutable;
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
            return NativeExecutable::trusted_codex(ctx);
        }
        #[cfg(not(feature = "qualification"))]
        {
            use sha2::{Digest, Sha256};
            let root = PathBuf::from(ctx.env("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")?);
            if !root.is_absolute() {
                return None;
            }
            let path = root.join(codevalanche_engine_control::windows_packs::CODEX_BUNDLED_ENTRY);
            if !super::profiles::plain_path(&path) {
                return None;
            }
            let executable = NativeExecutable::leased(path.clone()).ok()?;
            let bytes = fs::read(&path).ok()?;
            return (format!("{:x}", Sha256::digest(bytes))
                == codevalanche_engine_control::windows_packs::CODEX_SHA256)
                .then_some(executable);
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
    let automatic = locations.into_iter().find(|p| Path::new(p).is_file());
    let runtime_path = configured
        .or(automatic.as_deref())
        .unwrap_or("claude")
        .to_owned();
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
    let path = PathBuf::from(result.discovery.executable_path?);
    #[cfg(target_os = "linux")]
    let path = if path.is_symlink() {
        // Only a selected platform default can be a launcher. An explicit
        // override or a PATH lookup must still name a regular file.
        if path.as_os_str() != std::ffi::OsStr::new(automatic.as_deref()?) {
            return None;
        }
        linux_claude_image(ctx, &path)?
    } else {
        path
    };
    NativeExecutable::from_discovery(path)
}

#[cfg(target_os = "linux")]
fn linux_claude_image(ctx: &Context, launcher: &Path) -> Option<PathBuf> {
    let bin = launcher.parent()?;
    let prefix = bin.parent()?;
    if !super::profiles::plain_path(bin)
        || prefix.components().any(|c| c == std::path::Component::ParentDir)
    {
        return None;
    }
    let link = fs::read_link(launcher).ok()?;
    let package = Path::new("lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe");
    let image = if link.as_os_str() == Path::new("..").join(package).as_os_str() {
        prefix.join(package)
    } else {
        let home = ctx.env("HOME").or_else(|| ctx.env("USERPROFILE"))?;
        let native = codevalanche_platform::paths::claude_native(Path::new(crate::trim_ecma(home)));
        let version = link.file_name()?.to_str()?;
        let expected = prefix.join("share/claude/versions").join(version);
        if launcher != native
            || link.as_os_str() != expected.as_os_str()
            || codevalanche_cli_discovery::parse_cli_version("claude-code", version).as_deref()
                != Some(version)
        {
            return None;
        }
        expected
    };
    if !super::profiles::plain_path(&image) {
        return None;
    }
    codevalanche_platform::launch::executable_file(&image).then_some(image)
}

fn claude_locations(ctx: &Context) -> Vec<String> {
    codevalanche_platform::paths::claude_locations(
        |key| ctx.env(key).map(crate::trim_ecma),
        crate::locale::compare_numeric_base,
    )
    .into_iter()
    .map(|path| path.display().to_string())
    .collect()
}
const CODEX_HOME_INVALID: &str = "codevalanche_desktop_codex_home_invalid_authority";

fn strictly_below(root: &Path, path: &Path) -> bool {
    path.components().count() > root.components().count()
        && root.components().zip(path.components()).all(|(left, right)| {
            if codevalanche_platform::WINDOWS {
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
            if codevalanche_platform::WINDOWS {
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

/// A Codex home of the app, by its path alone. No process may start in it from
/// this answer: a start checks every file ([`prepare_codex_auxiliary_home`]).
pub fn codex_auxiliary_home_path(root: &Path, home: &Path) -> Result<PathBuf, String> {
    if codex_home::is_copied_run_home(root, home) {
        return Err(CODEX_HOME_INVALID.into());
    }
    codex_home::validate_write_home(root, home).map_err(|_| CODEX_HOME_INVALID)?;
    let home = codex_home::lexical(home);
    if home.to_str().is_none() {
        return Err(CODEX_HOME_INVALID.into());
    }
    if codevalanche_platform::WINDOWS && home.components().any(|component| {
        matches!(component, std::path::Component::Normal(name)
            if name.to_string_lossy().ends_with([' ', '.']) || name.to_string_lossy().contains(':'))
    }) {
        return Err(CODEX_HOME_INVALID.into());
    }
    Ok(home)
}

pub fn validate_codex_auxiliary_home(root: &Path, home: &Path) -> Result<PathBuf, String> {
    let home = codex_auxiliary_home_path(root, home)?;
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
            if codevalanche_platform::WINDOWS {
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
    let owned = owned_executable(ctx, provider);
    codevalanche_local_ai::executable::command_in(
        path,
        owned.as_ref(),
        args,
        env,
        cwd.unwrap_or(&ctx.user_data),
    )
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
/// Accept only complete output lines from the bundled device workflow.
/// Strip SGR colors, never interpret terminal commands or forward the text.
fn device_challenge(output: &str) -> Option<(String, String)> {
    const URL: &str = "https://auth.openai.com/codex/device";
    let (complete, _) = output.rsplit_once('\n')?;
    let mut parts = complete.split("\x1b[");
    let mut clean = parts.next()?.to_owned();
    for part in parts {
        let (style, rest) = part.split_once('m')?;
        if !style.bytes().all(|b| b.is_ascii_digit() || b == b';') {
            return None;
        }
        clean.push_str(rest);
    }
    let mut words = clean.split_whitespace();
    words.find(|word| *word == URL)?;
    let code = words.find(|word| {
        let Some((left, right)) = word.split_once('-') else { return false };
        left.len() == 4 && matches!(right.len(), 4 | 5)
            && left.bytes().chain(right.bytes()).all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    })?;
    Some((URL.to_owned(), code.to_owned()))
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
        self.launch_details(ctx, path, provider, home, args).map(|(url, _)| url)
    }

    pub(super) fn launch_details(
        &self,
        ctx: &Context,
        path: &Path,
        provider: Provider,
        home: &Path,
        args: &[&str],
    ) -> Result<(Option<String>, Option<String>), String> {
        use codevalanche_platform::bounded_exchange::OwnedProcess;
        use std::{
            io::Read,
            sync::{atomic::Ordering, mpsc, Arc},
            time::Instant,
        };
        let device = provider == Provider::Codex && args.contains(&"--device-auth");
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
            // Codex names its link within this time. Claude opens the browser itself, so it
            // only has to still be running: one that ended with an error opened nothing.
            let open_window = Duration::from_secs(if provider == Provider::Claude { 2 } else { 8 });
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
                    if initial.is_none() {
                        continue;
                    }
                    transcript.push_str(&String::from_utf8_lossy(&bytes));
                    let challenge = if device {
                        device_challenge(&transcript).map(|(url, code)| (Some(url), Some(code)))
                    } else {
                        transcript.split_whitespace().find_map(|token| {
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
                        }).map(|url| (Some(url), None))
                    };
                    if let Some(challenge) = challenge {
                        transcript.clear();
                        if let Some(sender) = initial.take() {
                            let _ = sender.send(Ok(challenge));
                        }
                    }
                }
                match process.try_wait() {
                    Ok(Some(status)) => {
                        if let Some(sender) = initial.take() {
                            let _ = sender.send(if status.success() && !device {
                                Ok((None, None))
                            } else {
                                Err("native_login_failed".into())
                            });
                        }
                        break;
                    }
                    Err(_) => break,
                    _ => {}
                }
                if started.elapsed() > open_window {
                    if let Some(sender) = initial.take() {
                        if device {
                            let _ = sender.send(Err("native_login_incomplete".into()));
                            break;
                        }
                        let _ = sender.send(Ok((None, None)));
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
