//! `lib/desktop/local-models/codexCliLocalEngineHome.ts`: the generated
//! `CODEX_HOME` of a gateway or local-server Codex run. One home per
//! conversation, endpoint and driver, so the vendor's own threads resume; the
//! key's value is never written, only the name of the variable that carries it.
use super::claude_home::HomeError;
use super::env::Env;
use crate::runtime::plan_stores::claude_sessions::write_file_atomic_durable;
use codevalanche_ai_connections::{accounts::codex_home::{validate_run_home, validate_write_home}, trim_ecma};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// The provider id written into the generated config.
pub const MODEL_PROVIDER_ID: &str = "codevalanche_local_engine";
/// The grant's variable for an external local server.
pub const LOCAL_ENGINE_API_KEY_ENV: &str = "CODEVALANCHE_LOCAL_ENGINE_API_KEY";
/// The constant no-auth grant an external local server is handed.
pub const LOCAL_SERVER_TOKEN: &str = "codevalanche-local-no-auth";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WireApi {
    Responses,
    Chat,
}
impl WireApi {
    fn text(self) -> &'static str {
        match self {
            Self::Responses => "responses",
            Self::Chat => "chat",
        }
    }
}

/// `CodevalancheCodexGatewayHomeBinding`.
pub struct GatewayBinding<'a> {
    pub wire_api: WireApi,
    pub provider_label: &'a str,
    pub api_key_env_key: &'a str,
}

pub struct Continuity<'a> {
    pub root_dir: &'a Path,
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub driver_id: Option<&'a str>,
    pub connection_id: Option<&'a str>,
    pub credential_scope: Option<&'a str>,
}

pub struct CodexHome {
    pub home: PathBuf,
    /// The grant under the configured key name.
    pub env: Env,
    /// The digest the home path ends in and the thread store scopes by.
    pub credential_scope: String,
}

fn sha_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}
fn toml_string(value: &str) -> String {
    serde_json::to_string(value).expect("a string serializes")
}

/// `buildCodevalancheCodexLocalEngineBaseUrl`: a gateway's root verbatim, the
/// loopback server's with `/v1` named exactly once.
pub fn base_url(input: &str, verbatim: bool) -> Option<String> {
    let trimmed = trim_ecma(input).trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    Some(if verbatim || trimmed.ends_with("/v1") { trimmed.to_owned() } else { format!("{trimmed}/v1") })
}

/// `resolveCodevalancheCodexLocalAutoCompactTokenLimit`.
pub fn auto_compact_token_limit(window: u64) -> u64 {
    (window / 2).max(window.saturating_sub(8192.max(window / 4)))
}

/// `resolveCodevalancheCodexLocalStreamIdleTimeoutMs`.
pub fn stream_idle_timeout_ms(env: &dyn Fn(&str) -> Option<String>) -> u64 {
    // `Number.parseInt(text.trim(), 10)`: the leading sign and digits.
    let parse = |name: &str| -> Option<i128> {
        let text = env(name).unwrap_or_default();
        let text = trim_ecma(&text);
        let (negative, rest) = match text.strip_prefix('-') {
            Some(rest) => (true, rest),
            None => (false, text.strip_prefix('+').unwrap_or(text)),
        };
        let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
        let value = rest[..end].parse::<i128>().ok()?;
        Some(if negative { -value } else { value })
    };
    if let Some(explicit) = parse("CODEVALANCHE_CODEX_LOCAL_STREAM_IDLE_TIMEOUT_MS").filter(|n| (60_000..=86_400_000).contains(n)) {
        return explicit as u64;
    }
    let beat = parse("CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS").filter(|n| *n > 0 && *n <= (1 << 53) - 1).unwrap_or(15_000) as u64;
    (beat * 4).max(60_000)
}

/// `resolveCodevalancheCodexLocalHomeBinding` (the non-affinity branch: no
/// route here carries a cache authority).
pub fn home_binding(base: &str, continuity: &Continuity<'_>, verbatim: bool) -> Option<(PathBuf, String)> {
    let api_base = self::base_url(base, verbatim)?;
    let root = trim_ecma(&continuity.root_dir.to_string_lossy()).to_owned();
    if !Path::new(&root).is_absolute() || trim_ecma(continuity.workspace_id).is_empty() || trim_ecma(continuity.conversation_id).is_empty() {
        return None;
    }
    let mut key = vec![
        serde_json::json!("codevalanche-codex-local-session/v2"),
        continuity.workspace_id.into(),
        continuity.conversation_id.into(),
        api_base.into(),
    ];
    key.extend(continuity.driver_id.filter(|id| !id.is_empty()).map(Into::into));
    if let Some(connection) = continuity.connection_id.filter(|id| !id.is_empty()) {
        key.push(connection.into());
        key.push(continuity.credential_scope.unwrap_or("").into());
    }
    let scope = sha_hex(&serde_json::to_string(&key).expect("a json value serializes"));
    let root = Path::new(&root);
    let home = root.join("codex-local-homes").join(&scope);
    validate_write_home(root, &home).ok()?;
    Some((home, scope))
}

/// `buildCodevalancheCodexLocalEngineConfigToml` for an unmanaged route: a
/// vendor gateway names its own dialect, label and key variable; a local
/// server keeps the loopback defaults and the heartbeat-derived idle budget.
pub fn config_toml(api_base_url: &str, model_tag: &str, context_window: Option<u64>, gateway: Option<&GatewayBinding<'_>>, idle_timeout_ms: u64) -> String {
    let mut lines = vec![
        "# Generated by Codevalanche for ONE run. Not user configuration.".to_owned(),
        format!("model = {}", toml_string(model_tag)),
        format!("model_provider = {}", toml_string(MODEL_PROVIDER_ID)),
    ];
    if let Some(window) = context_window {
        lines.push(format!("model_context_window = {window}"));
        lines.push(format!("model_auto_compact_token_limit = {}", auto_compact_token_limit(window)));
    }
    lines.push(String::new());
    lines.push(format!("[model_providers.{MODEL_PROVIDER_ID}]"));
    lines.push(format!("name = {}", toml_string(gateway.map_or("Codevalanche Local AI Engine", |g| g.provider_label))));
    lines.push(format!("base_url = {}", toml_string(api_base_url)));
    lines.push(format!("wire_api = {}", toml_string(gateway.map_or("responses", |g| g.wire_api.text()))));
    lines.push(format!("env_key = {}", toml_string(gateway.map_or(LOCAL_ENGINE_API_KEY_ENV, |g| g.api_key_env_key))));
    if gateway.is_none() {
        lines.push(format!("stream_idle_timeout_ms = {idle_timeout_ms}"));
    }
    lines.push(String::new());
    lines.join("\n")
}

fn write_failed(message: impl std::fmt::Display) -> HomeError {
    HomeError {
        code: "write_failed",
        message: format!("Codevalanche could not create the isolated Codex home for this local run: {message}"),
    }
}

/// `createCodevalancheCodexLocalEngineHome` for a gateway or an external local
/// server. The config is rewritten every run (the capacity may have changed).
pub fn create_home(
    base: &str,
    token: &str,
    model_tag: &str,
    context_window: Option<u64>,
    gateway: Option<&GatewayBinding<'_>>,
    continuity: &Continuity<'_>,
    idle_timeout_ms: u64,
) -> Result<CodexHome, HomeError> {
    if context_window == Some(0) {
        return Err(HomeError { code: "invalid_context_window", message: "The loaded model context window must be a positive safe integer.".into() });
    }
    let api_base = self::base_url(base, gateway.is_some()).ok_or_else(|| HomeError {
        code: "invalid_base_url",
        message: match gateway {
            Some(gateway) => format!("The {} OpenAI-compatible base URL is not an absolute http(s) URL.", gateway.provider_label),
            None => "The Codevalanche Local AI Engine base URL is not an absolute http(s) URL.".into(),
        },
    })?;
    let token = trim_ecma(token);
    if token.is_empty() {
        return Err(HomeError { code: "invalid_token", message: "The per-run Codevalanche Local AI Engine grant is missing.".into() });
    }
    let model_tag = trim_ecma(model_tag);
    if model_tag.is_empty() {
        return Err(HomeError { code: "invalid_model_tag", message: "The Codevalanche-served local model tag is missing.".into() });
    }
    let (home, credential_scope) = home_binding(base, continuity, gateway.is_some()).ok_or_else(|| write_failed("codex_local_session_scope_invalid"))?;
    validate_run_home(continuity.root_dir, &home).map_err(write_failed)?;
    write_file_atomic_durable(&home.join("config.toml"), config_toml(&api_base, model_tag, context_window, gateway, idle_timeout_ms).as_bytes())
        .map_err(|error| write_failed(error.code))?;
    let env = [(gateway.map_or(LOCAL_ENGINE_API_KEY_ENV, |g| g.api_key_env_key).to_owned(), token.to_owned())].into_iter().collect();
    Ok(CodexHome { home, env, credential_scope })
}
