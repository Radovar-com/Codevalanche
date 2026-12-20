//! `lib/desktop/local-models/claudeCliLocalEngineHome.ts`: the isolated
//! `CLAUDE_CONFIG_DIR` of a gateway or local-server Claude Code run, kept per
//! conversation so the vendor's own sessions resume, and the continuity
//! fingerprints those routes record their sessions under.
use super::env::Env;
use crate::runtime::plan_stores::claude_sessions::write_file_atomic_durable;
use codevalanche_ai_connections::trim_ecma;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub struct HomeError {
    pub code: &'static str,
    pub message: String,
}

pub struct ClaudeHome {
    pub home: PathBuf,
    /// CLAUDE_CONFIG_DIR, ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN
    /// and [`NONESSENTIAL_TRAFFIC_OFF`].
    pub env: Env,
}

pub struct Continuity<'a> {
    pub workspace_id: &'a str,
    pub conversation_id: &'a str,
    pub model_id: &'a str,
    pub driver_id: Option<&'a str>,
    pub connection_id: Option<&'a str>,
}

/// Claude Code's own switch for everything that is not the model call: its
/// usage statistics, error reports, the bug command and its updater. A local
/// or gateway run in this home talks to a local model or to another vendor,
/// never to Anthropic, so nothing of it should reach Anthropic either (Maintainer,
/// 24 Nov 2026: a local model stays local). The app updates the CLI itself.
/// The direct Anthropic API-key route removes it again: there Anthropic is
/// the provider the person chose, and the CLI runs as Anthropic ships it.
pub const NONESSENTIAL_TRAFFIC_OFF: (&str, &str) = ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1");

fn sha_hex(text: &str) -> String {
    Sha256::digest(text.as_bytes()).iter().map(|byte| format!("{byte:02x}")).collect()
}
fn json_string(value: &serde_json::Value) -> String {
    serde_json::to_string(value).expect("a json value serializes")
}

/// `buildCodevalancheClaudeLocalEngineBaseUrl`: an absolute http(s) origin
/// with trailing slashes removed; a `/v1` suffix is refused, not repaired.
pub fn base_url(input: &str) -> Option<String> {
    let trimmed = trim_ecma(input).trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    if trimmed.ends_with("/v1") {
        return None;
    }
    Some(trimmed.to_owned())
}

/// `buildCodevalancheClaudeLocalEngineConfigJson`: nothing derived from the
/// credential reaches the disk.
pub fn config_json() -> String {
    "{\n  \"hasCompletedOnboarding\": true\n}\n".into()
}

fn write_failed(message: impl std::fmt::Display) -> HomeError {
    HomeError {
        code: "write_failed",
        message: format!("Codevalanche could not create the isolated Claude config directory for this local run: {message}"),
    }
}

/// `createCodevalancheClaudeLocalEngineHome` with a continuity: the home is
/// `<root>/claude-local-sessions/<sha256([workspace, conversation, base URL,
/// driver?, connection?])>`, persistent across runs. Only nonsecret ownership
/// metadata is written; the grant stays in the environment.
pub fn create_home(base: &str, token: &str, root: &Path, continuity: &Continuity<'_>) -> Result<ClaudeHome, HomeError> {
    let api_base = self::base_url(base).ok_or_else(|| HomeError {
        code: "invalid_base_url",
        message: "The Codevalanche Local AI Engine base URL is not an absolute http(s) origin.".into(),
    })?;
    let token = trim_ecma(token);
    if token.is_empty() {
        return Err(HomeError { code: "invalid_token", message: "The per-run Codevalanche Local AI Engine grant is missing.".into() });
    }
    let mut identity = vec![continuity.workspace_id, continuity.conversation_id, continuity.model_id, api_base.as_str()];
    identity.extend(continuity.connection_id);
    if identity.iter().any(|value| trim_ecma(value).is_empty()) {
        return Err(write_failed("Local conversation identity is incomplete."));
    }
    let mut key = vec![continuity.workspace_id, continuity.conversation_id, api_base.as_str()];
    key.extend(continuity.driver_id);
    key.extend(continuity.connection_id);
    let home = root.join("claude-local-sessions").join(sha_hex(&json_string(&serde_json::json!(key))));
    write_file_atomic_durable(
        &home.join("codevalanche-local-session.json"),
        format!("{}\n", json_string(&serde_json::json!({"version": 1, "identity": identity}))).as_bytes(),
    )
    .map_err(|error| write_failed(error.code))?;
    let config = home.join(".claude.json");
    match std::fs::symlink_metadata(&config) {
        Ok(meta) if !meta.is_file() || meta.file_type().is_symlink() => return Err(write_failed("Local Claude config is not a regular file.")),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            write_file_atomic_durable(&config, config_json().as_bytes()).map_err(|error| write_failed(error.code))?
        }
        Err(error) => return Err(write_failed(error)),
    }
    let home_text = home.to_string_lossy().into_owned();
    let env = [
        ("CLAUDE_CONFIG_DIR", home_text),
        ("ANTHROPIC_BASE_URL", api_base),
        ("ANTHROPIC_API_KEY", token.to_owned()),
        ("ANTHROPIC_AUTH_TOKEN", token.to_owned()),
        (NONESSENTIAL_TRAFFIC_OFF.0, NONESSENTIAL_TRAFFIC_OFF.1.to_owned()),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_owned(), value))
    .collect();
    Ok(ClaudeHome { home, env })
}

/// The gateway's session fingerprint (`resolveClaudeCliExecutionCredentialFingerprint`):
/// the vendor, its endpoint and the key's digest, never the key.
pub fn gateway_fingerprint(driver_id: &str, base_url: &str, token: &str) -> String {
    sha_hex(&json_string(&serde_json::json!(["api-key-gateway", driver_id, base_url, sha_hex(token)])))
}

/// The local server's fingerprint: the driver and its normalized endpoint under
/// this profile's continuity root.
pub fn local_server_fingerprint(driver_id: &str, continuity_root: &str, anthropic_base_url: &str) -> String {
    sha_hex(&json_string(&serde_json::json!(["local-server", driver_id, continuity_root, base_url(anthropic_base_url)])))
}

/// The managed engine's fingerprint (`local_engine`): the engine's normalized
/// endpoint under this profile's continuity root; the grant is not part of it.
pub fn local_engine_fingerprint(continuity_root: &str, anthropic_base_url: &str) -> String {
    sha_hex(&json_string(&serde_json::json!(["local-engine", continuity_root, base_url(anthropic_base_url)])))
}

#[cfg(test)]
mod nonessential_traffic_tests {
    use super::*;

    // Maintainer, 24 Nov 2026: a local model stays local. Claude Code driven at a
    // local model (or another vendor's gateway) must not send Anthropic its own
    // statistics and error reports about that run.
    #[test]
    fn a_local_or_gateway_home_turns_claude_codes_own_traffic_off() {
        let dir = tempfile::tempdir().unwrap();
        let home = create_home(
            "http://127.0.0.1:8080",
            "grant-token",
            dir.path(),
            &Continuity { workspace_id: "w", conversation_id: "c", model_id: "local-model", driver_id: Some("lmstudio"), connection_id: None },
        )
        .unwrap();
        assert_eq!(home.env.get("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC").map(String::as_str), Some("1"));
        assert_eq!(home.env.get("ANTHROPIC_BASE_URL").map(String::as_str), Some("http://127.0.0.1:8080"));
    }
}
