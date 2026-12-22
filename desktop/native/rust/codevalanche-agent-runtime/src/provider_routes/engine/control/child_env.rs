//! The control plane's environment: an allowlist inherited verbatim, the
//! binaries it supervises, the chat-template directory, the llama-server port,
//! the runtime knobs and the facade journal.
use super::{js_trim, Env};
use std::path::{Path, PathBuf};

/// `CODEVALANCHE_MANAGED_ENGINE_SIDECAR_ENV_ALLOWLIST`, in Node's order.
pub const ALLOWLIST: [&str; 25] = [
    "PATH",
    "Path",
    "PATHEXT",
    "SystemRoot",
    "WINDIR",
    "ComSpec",
    "TEMP",
    "TMP",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "NUMBER_OF_PROCESSORS",
    "LANG",
    "LC_ALL",
    "CODEVALANCHE_DESKTOP_USER_DATA_DIR",
    "CODEVALANCHE_MANAGED_ENGINE_PORT",
    "CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE",
    "CODEVALANCHE_AUDIT_LOCAL_CHAIN",
    "CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT",
];

pub const IDLE_TTL_ENV: &str = "CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_SECONDS";
pub const IDLE_TTL_DEFAULT_ENV: &str = "CODEVALANCHE_MANAGED_ENGINE_IDLE_TTL_DEFAULT_SECONDS";
pub const DEFAULT_CONTEXT_TOKENS_ENV: &str = "CODEVALANCHE_MANAGED_ENGINE_DEFAULT_CONTEXT_TOKENS";
/// `CODEVALANCHE_LOCAL_AI_DEFAULT_IDLE_UNLOAD_SECONDS`.
pub const DEFAULT_IDLE_UNLOAD_SECONDS: u64 = 3600;
pub const KILL_SWITCH_PATH_ENV: &str = "CODEVALANCHE_REMOTE_KILL_SWITCH_PATH";
pub const FACADE_LOG_PATH_ENV: &str = "CODEVALANCHE_ENGINE_CONTROL_FACADE_LOG_PATH";
pub const HOST_EXECUTABLE_ENV: &str = "CODEVALANCHE_RUST_ENGINE_HOST_EXECUTABLE";
pub const LLAMA_SERVER_EXECUTABLE_ENV: &str = "CODEVALANCHE_MANAGED_LLAMA_SERVER_EXECUTABLE";
pub const LLAMA_RUNTIME_ACTIVATION_ENV: &str = "CODEVALANCHE_MANAGED_LLAMA_RUNTIME_ACTIVATION_PATH";
pub const LLAMA_SERVER_PORT_ENV: &str = "CODEVALANCHE_MANAGED_LLAMA_SERVER_PORT";
pub const CHAT_TEMPLATE_DIR_ENV: &str = "CODEVALANCHE_LLAMA_CHAT_TEMPLATE_DIR";
pub const LLAMA_SERVER_DEFAULT_PORT: u16 = 11541;

/// `Number(raw)` then `Number.isInteger(n) && n >= 0`, for the spellings
/// `Number` accepts (decimal with exponent, 0x/0o/0b, Infinity excluded).
fn js_number_integer(raw: &str) -> Option<u64> {
    let lower = raw.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if rest.is_empty() {
                return None;
            }
            return u128::from_str_radix(rest, radix).ok().map(|n| n.min(u128::from(u64::MAX)) as u64);
        }
    }
    let ok = raw.bytes().all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b)) && raw.bytes().any(|b| b.is_ascii_digit());
    if !ok {
        return None;
    }
    let value: f64 = raw.parse().ok()?;
    (value.is_finite() && value.fract() == 0.0 && value >= 0.0).then(|| if value > u64::MAX as f64 { u64::MAX } else { value as u64 })
}

/// The child's environment, as far as inheritance goes: the allowlist only.
pub fn sidecar_env(source: &Env) -> Env {
    let mut env = Env::new();
    env.insert("NODE_ENV".into(), source.get("NODE_ENV").cloned().unwrap_or_else(|| "production".into()));
    for key in ALLOWLIST {
        if let Some(value) = source.get(key) {
            env.insert(key.into(), value.clone());
        }
    }
    // A Windows launcher may spell SystemRoot as SYSTEMROOT. A Rust map
    // compares case-sensitively. Without it Winsock fails to bind (10106).
    #[cfg(windows)]
    for key in ["SystemRoot", "ComSpec"] {
        if let Some((_, value)) = source.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)) {
            env.entry(key.to_owned()).or_insert_with(|| value.clone());
        }
    }
    env
}

#[cfg(all(test, windows))]
#[test]
fn keep_windows_system_paths_without_inheriting_other_variables() {
    let source = Env::from([
        ("SYSTEMROOT".into(), r"C:\Windows".into()),
        ("COMSPEC".into(), "cmd.exe".into()),
        ("NOT_ALLOWED".into(), "private".into()),
    ]);
    let env = sidecar_env(&source);
    assert_eq!(env["SystemRoot"], source["SYSTEMROOT"]);
    assert_eq!(env["ComSpec"], source["COMSPEC"]);
    assert!(!env.contains_key("NOT_ALLOWED"));
}

// ---------------------------------------------------------------------------
// Knobs, diagnostics, locations.
// ---------------------------------------------------------------------------

/// `resolveCodevalancheManagedLocalEnginePaths(env).userDataRoot`, for an
/// environment that names it (both spellings, then `%APPDATA%`, `%LOCALAPPDATA%`).
pub fn user_data_root(env: &Env) -> Option<PathBuf> {
    super::super::engine_root(env).and_then(|engine_root| engine_root.parent().map(Path::to_path_buf))
}

/// `applyCodevalancheManagedLocalEngineRuntimeKnobEnv`.
pub fn apply_runtime_knobs(child: &mut Env, source: &Env) {
    for key in [IDLE_TTL_ENV, DEFAULT_CONTEXT_TOKENS_ENV] {
        match source.get(key).map(|v| js_trim(v)).filter(|v| !v.is_empty()) {
            Some(explicit) => {
                child.insert(key.into(), explicit.to_owned());
            }
            None => {
                child.remove(key);
            }
        }
    }
    if let Some(root) = user_data_root(source) {
        child.insert(
            "CODEVALANCHE_MANAGED_ENGINE_RUNTIME_SETTINGS_PATH".into(),
            // `path.join` normalizes.
            normalize(&root.join("codevalanche-local-ai-runtime-settings.json")).to_string_lossy().into_owned(),
        );
    }
    match kill_switch_path(source) {
        Some(path) => {
            child.insert(KILL_SWITCH_PATH_ENV.into(), path.to_string_lossy().into_owned());
        }
        None => {
            child.remove(KILL_SWITCH_PATH_ENV);
        }
    }
    child.insert(IDLE_TTL_DEFAULT_ENV.into(), DEFAULT_IDLE_UNLOAD_SECONDS.to_string());
}

/// `resolveCodevalancheDesktopRemoteKillSwitchPath`: only an absolute,
/// explicitly named user data root.
pub fn kill_switch_path(source: &Env) -> Option<PathBuf> {
    let dir = source.get("CODEVALANCHE_DESKTOP_USER_DATA_DIR").map(|v| js_trim(v)).filter(|v| !v.is_empty())?;
    let dir = Path::new(dir);
    dir.is_absolute().then(|| normalize(dir).join("remote-kill-switch.json"))
}

/// `path.resolve` of an absolute path: `.` and `..` folded, no filesystem read.
pub fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `applyCodevalancheEngineControlDiagnosticsEnv`: an explicit value wins, an
/// explicitly empty one turns the journal off.
pub fn apply_diagnostics(child: &mut Env, source: &Env) {
    if let Some(explicit) = source.get(FACADE_LOG_PATH_ENV) {
        let trimmed = js_trim(explicit);
        if trimmed.is_empty() {
            child.remove(FACADE_LOG_PATH_ENV);
        } else {
            child.insert(FACADE_LOG_PATH_ENV.into(), trimmed.to_owned());
        }
        return;
    }
    if let Some(root) = user_data_root(source) {
        child.insert(
            FACADE_LOG_PATH_ENV.into(),
            root.join("logs").join("engine-control-facade.jsonl").to_string_lossy().into_owned(),
        );
    }
}

/// `resolveCodevalancheManagedLlamaServerPort`.
pub fn llama_server_port(source: &Env) -> u16 {
    let Some(raw) = source.get(LLAMA_SERVER_PORT_ENV).map(|v| js_trim(v)).filter(|v| !v.is_empty()) else {
        return LLAMA_SERVER_DEFAULT_PORT;
    };
    match js_number_integer(raw) {
        Some(port) if (1..=65535).contains(&port) => port as u16,
        _ => LLAMA_SERVER_DEFAULT_PORT,
    }
}

/// `resolveCodevalancheLlamaChatTemplateDirectory({ env, resourcesPath, repositoryRoot: cwd })`.
pub fn chat_template_dir(source: &Env, resources: Option<&Path>, cwd: &Path) -> Option<PathBuf> {
    if let Some(explicit) = source.get(CHAT_TEMPLATE_DIR_ENV).map(|v| js_trim(v)).filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(explicit));
    }
    if let Some(resources) = resources {
        return Some(resources.join("runtime").join("chat-templates"));
    }
    Some(cwd.join("desktop").join("chat-templates"))
}

/// The packaged resources root as the sidecar sees it: Electron's own path is
/// absent there, so it is the projected `CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH`.
pub fn resources_path(source: &Env) -> Option<PathBuf> {
    source
        .get("CODEVALANCHE_DESKTOP_PACKAGED_RESOURCES_PATH")
        .map(|v| js_trim(v))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// `codevalancheDesktopPlatform(platform).executableName(name)`.
pub fn executable_name(name: &str) -> String {
    use codevalanche_platform::PlatformAdapter;
    codevalanche_platform::CURRENT.executable_name(name)
}

/// `resolveCodevalancheEngineControlHostExecutable`: the declared path when it
/// exists, else a checkout build. The packaged candidate reads Electron's
/// `process.resourcesPath`, which the sidecar does not have, so it is not a
/// candidate here either (the shell projects the declared path instead).
pub fn host_executable(source: &Env, cwd: &Path) -> Option<PathBuf> {
    if let Some(explicit) = source.get(HOST_EXECUTABLE_ENV).map(|v| js_trim(v)).filter(|v| !v.is_empty()) {
        if Path::new(explicit).exists() {
            return Some(PathBuf::from(explicit));
        }
    }
    let name = executable_name("codevalanche-engine-host");
    ["release", "debug"]
        .iter()
        .map(|profile| cwd.join("desktop").join("native").join("rust").join("engine-host").join("target").join(profile).join(&name))
        .find(|candidate| candidate.exists())
}

/// `resolveCodevalancheManagedLlamaServerLaunchIdentity`, the arms this port
/// covers: the declared executable (verbatim) and, on win32-x64, the verified
/// active runtime pack. Elsewhere the packaged-closure verifier is not ported,
/// so the variable is omitted, which is what Node's empty `catch` does when
/// its resolver refuses (the control plane then refuses a llama start, typed).
pub fn llama_server_identity(source: &Env, ctx: Option<&codevalanche_ai_connections::Context>) -> Option<(String, Option<String>)> {
    if let Some(declared) = source.get(LLAMA_SERVER_EXECUTABLE_ENV).map(|v| js_trim(v)).filter(|v| !v.is_empty()) {
        return Some((declared.to_owned(), None));
    }
    if !codevalanche_ai_connections::qualification::packs::windows_packs::SUPPORTED {
        return None;
    }
    let ctx = ctx?;
    let pack = codevalanche_ai_connections::qualification::packs::windows_packs::LLAMA;
    let (descriptor, root) = codevalanche_ai_connections::qualification::packs::resolve_active(ctx, pack).ok()?;
    let entrypoint = descriptor["entrypoint"].as_str()?;
    Some((
        root.join(entrypoint).to_string_lossy().into_owned(),
        Some(ctx.user_data.join("runtime-packs").join(format!("active-{pack}.json")).to_string_lossy().into_owned()),
    ))
}
