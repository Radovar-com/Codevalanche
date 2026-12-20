//! The official CLIs' interactive sign-in, launched as the app has always launched
//! them and handed back as an owned child: Codex (`codex login`, with the sign-in
//! URL read from its output), Claude (`claude auth login`, kept alive and held per
//! profile) and the user's own Kimi CLI (its sign-in in a terminal of its own).
//!
//! Every launch registers its child with the per-home writer registry, with the
//! child's final environment, so that a later setup can certify that no earlier
//! writer of the same home is still alive. No credential is read or kept here; the
//! output of a CLI is scanned for the one sign-in URL and dropped.
use super::{
    environment,
    owned_login::{self, OwnedLoginControl, Source},
    process,
    profiles::Provider,
};
use crate::Context;
use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

/// The publisher's hook: it receives the child's control before the launch is reported, and may refuse it.
pub type Hook<'a> = &'a mut dyn FnMut(&OwnedLoginControl) -> Result<(), ()>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
fn child_env(command: &Command) -> BTreeMap<String, String> {
    command
        .get_envs()
        .filter_map(|(k, v)| Some((k.to_string_lossy().into_owned(), v?.to_string_lossy().into_owned())))
        .collect()
}
/// Reads a pipe to its end into `sink`, keeping at most `cap` bytes.
fn drain<R: Read + Send + 'static>(mut pipe: R, sink: Option<Arc<Mutex<Vec<u8>>>>, cap: usize) -> std::thread::JoinHandle<()> {
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        loop {
            match pipe.read(&mut buffer) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if let Some(sink) = &sink {
                        let mut kept = lock(sink);
                        let room = cap.saturating_sub(kept.len());
                        kept.extend_from_slice(&buffer[..n.min(room)]);
                    }
                }
            }
        }
    })
}

// ------------------------------------------------------------------ Codex

#[derive(Debug, PartialEq, Eq)]
pub struct CodexLaunch {
    pub ok: bool,
    pub launched: bool,
    pub auth_url: Option<String>,
    pub error: Option<&'static str>,
}
impl CodexLaunch {
    fn failed(error: &'static str) -> Self {
        Self { ok: false, launched: false, auth_url: None, error: Some(error) }
    }
}
const CODEX_OPEN_WINDOW: Duration = Duration::from_millis(8_000);

/// `extractCodevalancheDesktopCodexAuthUrl`.
fn auth_url(output: &str) -> Option<String> {
    let start = output.find("https://auth.openai.com/oauth/authorize?")?;
    let rest = &output[start..];
    let end = rest.find(|c: char| c.is_whitespace() || c == '\u{feff}' || c == '\u{a0}').unwrap_or(rest.len());
    let url = &rest[..end];
    // `[^\s]+` needs at least one character after the question mark.
    (url.len() > "https://auth.openai.com/oauth/authorize?".len()).then(|| url.to_owned())
}

/// `executeCodevalancheDesktopCodexLoginLaunch` for the app's own Codex runtime: `codex login`, run from `cwd`.
/// It reports as soon as the sign-in URL is seen, after eight seconds, or when the CLI exits.
pub fn codex(ctx: &Context, cwd: &Path, hook: Hook<'_>) -> CodexLaunch {
    let Some(owned) = process::owned_executable(ctx, Provider::Codex) else { return CodexLaunch::failed("codex_bundled_runtime_unavailable") };
    let home = process::codex_account_home(ctx, None);
    let Ok(home) = process::prepare_codex_auxiliary_home(&ctx.user_data, &home) else {
        return CodexLaunch::failed("native_login_environment_invalid");
    };
    let mut command = process::command_in(ctx, &owned.path, Provider::Codex, Some(&home), Some(cwd), &["login"]);
    if process::validate_codex_command_home(ctx, &command).is_err() {
        return CodexLaunch::failed("native_login_environment_invalid");
    }
    let env = child_env(&command);
    let Ok((control, streams)) = OwnedLoginControl::spawn(&mut command) else { return CodexLaunch::failed("native_auth_spawn_failed") };
    drop(owned);
    owned_login::retain(Source::Codex, &env, &control);
    let output = Arc::new(Mutex::new(Vec::new()));
    let readers: Vec<_> = [streams.stdout.map(|p| drain(p, Some(output.clone()), 64 * 1024)), streams.stderr.map(|p| drain(p, Some(output.clone()), 64 * 1024))]
        .into_iter()
        .flatten()
        .collect();
    let text = |output: &Arc<Mutex<Vec<u8>>>| String::from_utf8_lossy(&lock(output)).into_owned();
    if hook(&control).is_err() {
        // Do not release a failed publisher's launch while its child can still write auth.
        if !control.stop_owned(owned_login::CLOSE_TIMEOUT) {
            while !control.wait_owned_closed(Duration::from_millis(250)) {}
        }
        return CodexLaunch::failed("owned_login_control_callback_failed");
    }
    let started = Instant::now();
    loop {
        if let Some(url) = auth_url(&text(&output)) {
            return CodexLaunch { ok: true, launched: true, auth_url: Some(url), error: None };
        }
        if let Some(code) = control.closed() {
            for reader in readers {
                let _ = reader.join();
            }
            let url = auth_url(&text(&output));
            let good = url.is_some() || code == Some(0);
            return CodexLaunch { ok: good, launched: good, auth_url: url, error: (!good).then_some("native_login_failed") };
        }
        if started.elapsed() >= CODEX_OPEN_WINDOW {
            return CodexLaunch { ok: true, launched: true, auth_url: auth_url(&text(&output)), error: None };
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

// ------------------------------------------------------------------ Claude

const CLAUDE_START_TIMEOUT: Duration = Duration::from_millis(10_000);
const CLAUDE_MAX_LIFETIME: Duration = Duration::from_millis(10 * 60 * 1000);

struct Held {
    control: OwnedLoginControl,
    generation: u64,
}
fn held() -> &'static Mutex<HashMap<String, Held>> {
    static HELD: OnceLock<Mutex<HashMap<String, Held>>> = OnceLock::new();
    HELD.get_or_init(Default::default)
}
/// `claudeLoginProfileKey`: the config directory without trailing separators, lower-cased; "default" when unset.
fn claude_profile_key(env: &BTreeMap<String, String>) -> String {
    match env.get("CLAUDE_CONFIG_DIR").map(|v| crate::trim_ecma(v)).filter(|v| !v.is_empty()) {
        Some(dir) => dir.trim_end_matches(['/', '\\']).to_lowercase(),
        None => "default".into(),
    }
}

/// `launchCodevalancheDesktopClaudeCliLogin`: `claude auth login`, kept alive for the browser flow and held per profile.
/// A new login for a profile ends the one it replaces, and a login still running after ten minutes is ended.
pub fn claude(ctx: &Context, command: &Path, authority_required: bool, hook: Hook<'_>) -> Result<OwnedLoginControl, String> {
    claude_with(ctx, command, authority_required, CLAUDE_START_TIMEOUT, Duration::from_millis(100), hook)
}
/// [`claude`] started from `cwd` (the server's own working directory, for native setup) instead of the profile directory.
pub fn claude_from(ctx: &Context, command: &Path, authority_required: bool, cwd: &Path, hook: Hook<'_>) -> Result<OwnedLoginControl, String> {
    claude_launch(ctx, command, authority_required, Some(cwd), Duration::from_millis(100), hook)
}
pub fn claude_with(
    ctx: &Context,
    command: &Path,
    authority_required: bool,
    _startup: Duration,
    poll: Duration,
    hook: Hook<'_>,
) -> Result<OwnedLoginControl, String> {
    claude_launch(ctx, command, authority_required, None, poll, hook)
}
fn claude_launch(ctx: &Context, command: &Path, authority_required: bool, cwd: Option<&Path>, poll: Duration, hook: Hook<'_>) -> Result<OwnedLoginControl, String> {
    if authority_required && !ctx.secret_authority_current() {
        return Err("codevalanche_desktop_secret_authority_stale".into());
    }
    let mut spawned = process::command_in(ctx, command, Provider::Claude, None, cwd, &["auth", "login"]);
    let env = child_env(&spawned);
    let (control, streams) = OwnedLoginControl::spawn(&mut spawned)?;
    owned_login::retain(Source::Claude, &env, &control);
    // Drain rather than keep: the CLI may print a one-time OAuth URL, which is never retained or forwarded.
    for pipe in [streams.stdout.map(|p| drain(p, None, 0)), streams.stderr.map(|p| drain(p, None, 0))].into_iter().flatten() {
        drop(pipe);
    }
    if hook(&control).is_err() {
        control.request_stop();
        if !control.wait_owned_closed(owned_login::CLOSE_TIMEOUT) {
            while !control.wait_owned_closed(Duration::from_millis(250)) {}
        }
        return Err("owned_login_control_callback_failed".into());
    }
    if authority_required && !ctx.secret_authority_current() {
        control.request_stop();
        return Err("codevalanche_desktop_secret_authority_stale".into());
    }
    // The monitor: a login whose authority is replaced is ended.
    if authority_required {
        let (watched, current) = (control.clone(), ctx.clone());
        std::thread::spawn(move || {
            while watched.closed().is_none() {
                if !current.secret_authority_current() {
                    watched.request_stop();
                    return;
                }
                std::thread::sleep(poll.clamp(Duration::from_millis(5), Duration::from_millis(1_000)));
            }
        });
    }
    hold_claude(&env, &control);
    Ok(control)
}
fn hold_claude(env: &BTreeMap<String, String>, control: &OwnedLoginControl) {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let key = claude_profile_key(env);
    let generation = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let replaced = lock(held()).insert(key.clone(), Held { control: control.clone(), generation });
    if let Some(old) = replaced {
        old.control.request_stop();
    }
    let (forget, expiring) = (key, control.clone());
    control.on_close({
        let forget = forget.clone();
        move |_| {
            let mut all = lock(held());
            if all.get(&forget).is_some_and(|h| h.generation == generation) {
                all.remove(&forget);
            }
        }
    });
    std::thread::spawn(move || {
        let deadline = Instant::now() + CLAUDE_MAX_LIFETIME;
        while expiring.closed().is_none() {
            if Instant::now() >= deadline {
                expiring.request_stop();
                return;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    });
}
/// `terminateCodevalancheDesktopClaudeCliLogin`: ends the login held for a profile.
pub fn terminate_claude(env: &BTreeMap<String, String>) {
    if let Some(held) = lock(held()).get(&claude_profile_key(env)) {
        held.control.request_stop();
    }
}

// ------------------------------------------------------------------ the user's own CLI

/// `launchCodevalancheDesktopOfficialCliSignIn` for Kimi: the user's own launcher with the plan's fixed arguments,
/// in the final harness environment (no API key), detached, with the terminal inherited.
pub fn kimi(ctx: &Context, program: &Path, prefix_args: &[String], args: &[String], hook: Hook<'_>) -> Result<OwnedLoginControl, String> {
    kimi_from(ctx, program, prefix_args, args, &ctx.user_data, hook)
}
/// [`kimi`] started from `cwd` (the server's own working directory, for native setup).
#[cfg(unix)]
pub fn kimi_from(ctx: &Context, program: &Path, prefix_args: &[String], args: &[String], cwd: &Path, hook: Hook<'_>) -> Result<OwnedLoginControl, String> {
    let mut command = Command::new(program);
    command.args(prefix_args).args(args).env_clear().envs(environment::harness_environment(ctx)).current_dir(cwd);
    let env = child_env(&command);
    let control = OwnedLoginControl::spawn_inheriting(&mut command)?;
    owned_login::retain(Source::Kimi, &env, &control);
    if hook(&control).is_err() {
        if !control.stop_owned(owned_login::CLOSE_TIMEOUT) {
            while !control.wait_owned_closed(Duration::from_millis(250)) {}
        }
        return Err("owned_login_control_callback_failed".into());
    }
    Ok(control)
}

/// Windows runs the user's own CLI in a console of its own; that launch is not written yet.
#[cfg(not(unix))]
pub fn kimi_from(_: &Context, _: &Path, _: &[String], _: &[String], _: &Path, _: Hook<'_>) -> Result<OwnedLoginControl, String> {
    Err("native_login_unsupported_platform".into())
}

#[cfg(all(test, unix))]
mod replay {
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/adapters/l7c-login-launchers.rs"));
}
