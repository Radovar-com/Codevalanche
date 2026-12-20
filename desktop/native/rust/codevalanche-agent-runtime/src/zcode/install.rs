//! `inspectCodevalancheZCodeSubscriptionInstallationWithVersion`: the launch
//! path's look at the person's own ZCode (bundle, provider config, the CLI's
//! built-in catalogue, the installed version). What runs the bundle is ZCode's
//! own Electron beside its resources (`ELECTRON_RUN_AS_NODE=1`), else the
//! person's own `node`; the desktop never ships or downloads one.
use super::contract;
use crate::provider_routes::env::{final_environment, Env};
use codevalanche_ai_connections::{self as fn2, models::zcode::Runtime};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::AtomicBool,
    time::Duration,
};

/// Node's `ZCodeSubscriptionInstallation` (the fields the run reads).
#[derive(Clone, Debug)]
pub struct Installation {
    pub ready: bool,
    pub bundle_path: PathBuf,
    pub provider_config_path: PathBuf,
    pub builtin_provider_config_path: PathBuf,
    pub version: String,
    /// `versionSource === "bundle"`: the version was read from the bundle.
    pub from_bundle: bool,
    /// What ran `zcode.cjs version`: the runtime a run starts the app-server on.
    pub runtime: Option<Runtime>,
    pub reason: Option<String>,
}

const VERSION_PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// The narrow environment ZCode children get (`buildCodevalancheZCodeSubscriptionSafeEnv`).
pub fn safe_environment(source: &Env) -> Env {
    let mut env = final_environment(false, source, &[]);
    env.insert("ELECTRON_RUN_AS_NODE".into(), "1".into());
    env.insert("NO_COLOR".into(), "1".into());
    env
}

/// Beside the bundle, not inside it: `resources/config/provider/zcode-builtin.json`.
fn builtin_provider_config_path(ctx: &fn2::Context, bundle: &Path) -> PathBuf {
    if let Some(configured) = ctx.env("CODEVALANCHE_ZCODE_BUILTIN_PROVIDER_CONFIG_PATH").map(|v| fn2::trim_ecma(v).to_owned()).filter(|v| !v.is_empty()) {
        return PathBuf::from(configured);
    }
    bundle
        .parent()
        .and_then(Path::parent)
        .unwrap_or(Path::new(""))
        .join("config")
        .join("provider")
        .join("zcode-builtin.json")
}

/// `zcode.cjs version` on one runtime: the first line, when it exits 0 and reads like a version.
fn read_version(runtime: &Runtime, bundle: &Path, env: &Env) -> Option<String> {
    let mut command = Command::new(&runtime.executable);
    command.arg(bundle).arg("version").env_clear().envs(env);
    let cancel = AtomicBool::new(false);
    let output = codevalanche_process_supervisor::bounded_exchange::run_with_input(&mut command, b"", VERSION_PROBE_TIMEOUT, 1 << 20, &cancel).ok()?;
    if !output.success {
        return None;
    }
    let text: String = String::from_utf8_lossy(&output.stdout).chars().take(256).collect();
    let line = text.trim().lines().next()?.trim().to_owned();
    let mut chars = line.chars().peekable();
    let digits = |chars: &mut std::iter::Peekable<std::str::Chars>| {
        let mut n = 0;
        while chars.peek().is_some_and(char::is_ascii_digit) {
            chars.next();
            n += 1;
        }
        n
    };
    let shaped = digits(&mut chars) > 0 && chars.next() == Some('.') && digits(&mut chars) > 0 && chars.next() == Some('.') && digits(&mut chars) > 0;
    shaped.then_some(line)
}

/// Cheap checks first (two file reads, as Node), then the built-in catalogue
/// and the version, which only a run about to start needs.
pub fn inspect(ctx: &fn2::Context, env: &Env) -> Installation {
    let base = fn2::accounts::zcode::installation(ctx);
    let path = |key: &str| base[key].as_str().map(PathBuf::from).unwrap_or_default();
    let bundle = path("bundlePath");
    let builtin = builtin_provider_config_path(ctx, &bundle);
    let mut installation = Installation {
        ready: base["ready"] == true,
        bundle_path: bundle.clone(),
        provider_config_path: path("providerConfigPath"),
        builtin_provider_config_path: builtin.clone(),
        version: contract::ASSUMED_VERSION.into(),
        from_bundle: false,
        runtime: None,
        reason: base["reason"].as_str().map(str::to_owned),
    };
    if !installation.ready {
        return installation;
    }
    if !builtin.is_file() {
        installation.ready = false;
        installation.reason = Some("builtin_provider_config_missing".into());
        return installation;
    }
    let child_env = safe_environment(env);
    for runtime in fn2::models::zcode::runtimes(ctx, &bundle) {
        if let Some(version) = read_version(&runtime, &bundle, &child_env) {
            installation.version = version;
            installation.from_bundle = true;
            installation.runtime = Some(runtime);
            break;
        }
    }
    installation
}

/// `loadZCodeCodingPlanApiKey`: `Err` is Node's message.
pub fn load_api_key(provider_config_path: &Path) -> Result<String, &'static str> {
    let text = std::fs::read_to_string(provider_config_path).map_err(|_| "zcode_subscription_provider_config_unreadable")?;
    let parsed: Value = serde_json::from_str(&text).map_err(|_| "zcode_subscription_provider_config_unreadable")?;
    let provider = &parsed["provider"][contract::CODING_PLAN_PROVIDER_ID];
    if provider["enabled"] != true
        || provider["kind"] != "anthropic"
        || provider["source"] != "custom"
        || provider["options"]["baseURL"] != "https://api.z.ai/api/anthropic"
        || provider["options"]["apiKeyRequired"] != true
    {
        return Err("zcode_subscription_provider_config_invalid");
    }
    provider["options"]["apiKey"]
        .as_str()
        .map(fn2::trim_ecma)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
        .ok_or("zcode_subscription_provider_config_invalid")
}
