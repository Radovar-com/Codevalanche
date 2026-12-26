//! L5f: the generated `CODEX_HOME` of a Codex run over Codevalanche's managed
//! engine (`creator-local`), ported from `codexCliLocalEngineHome.ts`,
//! `codexCliManagedLocalConfig.ts`, `codexCliLocalAgentPolicy.ts`,
//! `managedLocalRoundCodexConfig.ts` and `codexCliLocalTerminalContract.ts`.
//!
//! The home names one model provider (the engine's OpenAI `/v1/responses`
//! facade), points at an immutable model catalog (the pinned native catalog
//! plus the fallback model, renamed to the served tag), and carries the static
//! private headers the facade reads (instance binding, run id, cache affinity,
//! the Round contract sentinel, the terminal contract). The engine token is
//! only ever named (`env_key`); the round's acquisition id and lease token
//! never touch the disk: they travel per operation as native thread config.
use super::claude_home::HomeError;
use super::codex_home::{self, Continuity, LOCAL_ENGINE_API_KEY_ENV, MODEL_PROVIDER_ID};
use super::engine::Binding;
use super::env::Env;
use crate::runtime::plan_stores::claude_sessions::write_file_atomic_durable;
use codevalanche_ai_connections::{
    accounts::codex_home::{prepare_write_home, validate_run_home},
    configured::fsx,
    trim_ecma,
};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

pub const INSTANCE_HEADER: &str = "X-Codevalanche-Instance-Binding";
pub const INSTANCE_ENV: &str = "CODEVALANCHE_LOCAL_INSTANCE_BINDING";
pub const RUN_HEADER: &str = "X-Codevalanche-Run-Id";
pub const RUN_ENV: &str = "CODEVALANCHE_LOCAL_RUN_ID";
pub const CACHE_AFFINITY_ENV: &str = "CODEVALANCHE_LOCAL_ENGINE_CACHE_AFFINITY";
pub const CACHE_AFFINITY_HEADER: &str = "X-Codevalanche-Cache-Affinity";
pub const ROUND_CONTRACT_HEADER: &str = "X-Codevalanche-Round-Contract";
pub const ROUND_ACQUISITION_HEADER: &str = "X-Codevalanche-Round-Acquisition-Id";
pub const ROUND_TOKEN_HEADER: &str = "X-Codevalanche-Round-Lease-Token";
pub const TERMINAL_CONTRACT_HEADER: &str = "X-Codevalanche-Terminal-Contract";
pub const TERMINAL_CODEX_VERSION_HEADER: &str = "X-Codevalanche-Codex-Version";
pub const TERMINAL_CODEX_SHA256_HEADER: &str = "X-Codevalanche-Codex-Sha256";
pub const TERMINAL_CONTRACT_VERSION: &str = "v1";
/// `REPLAYED_CODEX_BINARIES`: consumer wire compatibility only.
pub const REPLAYED_CODEX_BINARIES: [(&str, &str); 2] = [
    (codevalanche_ai_connections::qualification::packs::windows_packs::CODEX_VERSION, codevalanche_ai_connections::qualification::packs::windows_packs::CODEX_SHA256),
    ("0.162.1", "dd13bdb162a184fa04039488b234a8258ef9b76f84e926c505d5742b19249a6a"),
];

/// `CODEVALANCHE_CODEX_LOCAL_AGENT_INSTRUCTIONS`.
pub const LOCAL_AGENT_INSTRUCTIONS: &str = "You are a coding agent running in the Codex CLI against a local model.\n\n\
Complete the user's authorized task using the available tools. For work that requires tools, take the next concrete tool action and continue until the task is finished or a real blocker requires the user's input. Do not end a turn merely by announcing the next action.\n\n\
Answer a simple question directly; do not force tools or create work the user did not request. Omit preambles and routine progress announcements. Give a concise final answer with the result and any remaining limits.\n\n\
Follow system, developer and user instructions and all applicable AGENTS.md files. More specific AGENTS.md instructions apply within their directory. Respect the native sandbox and permission decisions. A user Stop, refusal, pending permission, missing context or required clarification is a stopping boundary; never bypass it or replay an uncertain effect.\n\n\
Inspect relevant files before changing them. Preserve the user's edits, unrelated work, history and attachments. Use apply_patch for file edits when available. Prefer rg for text and file searches. Keep changes focused and compatible with the existing project.\n\n\
Verify changed behaviour with appropriate checks. Report a test as passing only after observing the actual command, its exit status and current output. Distinguish tests that failed, were not run, or used a synthetic fixture from real application qualification. Do not invent measurements, tool results or model capabilities.\n\n\
Clean up only temporary fixture files you created and own. Preserve legitimate user files. Report any cleanup refusal or remaining artifact. In the final answer, explain what changed, what was verified and what remains incomplete.\n";

/// The pinned native Codex catalog and its fallback model (Node's generated file, read as is).
const FALLBACK_METADATA: &str = include_str!("../../../../../../lib/desktop/codexCliLocalEngineFallbackMetadata.generated.json");
fn fallback_metadata() -> &'static Value {
    static DATA: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    DATA.get_or_init(|| serde_json::from_str(FALLBACK_METADATA).expect("the pinned Codex fallback metadata parses"))
}

fn sha_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}
fn toml_string(value: &str) -> String {
    serde_json::to_string(value).expect("a string serializes")
}

// ---------------------------------------------------------------------------
// Terminal contract.
// ---------------------------------------------------------------------------

/// The trusted Codex binary a run launches (`admission.trustedRuntime`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrustedRuntime {
    pub version: String,
    pub sha256: String,
}
/// `managedTerminalContract`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalContract {
    pub codex_version: String,
    pub codex_sha256: String,
}

/// `qualifyCodexLocalTerminalRuntime`: only a replayed binary, by version AND digest.
pub fn qualify_terminal(runtime: Option<&TrustedRuntime>) -> Option<TerminalContract> {
    let runtime = runtime?;
    REPLAYED_CODEX_BINARIES
        .iter()
        .any(|(version, sha)| *version == runtime.version && *sha == runtime.sha256)
        .then(|| TerminalContract { codex_version: runtime.version.clone(), codex_sha256: runtime.sha256.clone() })
}

/// `describeCodexLocalTerminalContract`: what the run trace records at spawn.
pub fn describe_terminal(runtime: Option<&TrustedRuntime>, instance_bound: bool) -> Value {
    let version = runtime
        .map(|r| r.version.as_str())
        .filter(|v| (1..=40).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_alphanumeric() || b"+.-".contains(&b)));
    let unqualified = |reason: &str| json!({"terminalContract": "unqualified", "reason": reason, "codexVersion": version});
    let Some(runtime) = runtime else { return unqualified("runtime_unverified") };
    if !REPLAYED_CODEX_BINARIES.iter().any(|(v, _)| *v == runtime.version) {
        return unqualified("codex_version_not_replayed");
    }
    if qualify_terminal(Some(runtime)).is_none() {
        return unqualified("codex_binary_not_replayed");
    }
    if !instance_bound {
        return unqualified("instance_binding_missing");
    }
    json!({"terminalContract": "qualified", "codexVersion": runtime.version})
}

// ---------------------------------------------------------------------------
// The Round's request authority and its per-operation thread config.
// ---------------------------------------------------------------------------

/// `ManagedLocalRoundRequestAuthority` (`contract` is always `"v1"`).
#[derive(Clone, PartialEq, Eq)]
pub struct RoundAuthority {
    pub acquisition_id: String,
    pub lease_token: String,
    pub round_id: String,
    pub model_tag: String,
    pub binding: Binding,
}
/// Never prints the lease token.
impl std::fmt::Debug for RoundAuthority {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RoundAuthority").field("acquisition_id", &self.acquisition_id).field("round_id", &self.round_id).finish_non_exhaustive()
    }
}

/// `captureManagedRoundRequestAuthority`: the authority must name THIS
/// operation's round, tag and binding, or it is refused.
pub fn capture_round(authority: &RoundAuthority, binding: Option<&Binding>, round_id: Option<&str>, model_tag: &str) -> Result<RoundAuthority, &'static str> {
    let acquisition_ok = authority.acquisition_id.len() == 36 && authority.acquisition_id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    let token_ok = (1..=4096).contains(&authority.lease_token.len()) && authority.lease_token.bytes().all(|b| (0x21..=0x7e).contains(&b));
    if !acquisition_ok || !token_ok || Some(authority.round_id.as_str()) != round_id || authority.model_tag != model_tag || binding != Some(&authority.binding) {
        return Err("local_round_request_authority_mismatch");
    }
    Ok(authority.clone())
}

/// `buildManagedRoundNativeThreadConfig`: `model_provider` and the provider's
/// headers for this one operation (start, resume and fork read the same one).
pub fn round_thread_config(static_headers: &Map<String, Value>, authority: &RoundAuthority) -> Value {
    let mut headers = static_headers.clone();
    headers.insert(ROUND_CONTRACT_HEADER.into(), json!("v1"));
    headers.insert(ROUND_ACQUISITION_HEADER.into(), json!(authority.acquisition_id));
    headers.insert(ROUND_TOKEN_HEADER.into(), json!(authority.lease_token));
    let mut config = Map::new();
    config.insert("model_provider".into(), json!(MODEL_PROVIDER_ID));
    config.insert(format!("model_providers.{MODEL_PROVIDER_ID}.http_headers"), Value::Object(headers));
    Value::Object(config)
}

/// `managedRoundCodexThreadParameters`: the WHOLE request scope must be the
/// held round's own (nonce, token, instance binding and run id).
pub fn check_round_thread_config(authority: &RoundAuthority, config: Option<&Value>) -> Result<(), &'static str> {
    let refused = Err("local_round_native_config_required");
    let Some(config) = config else { return refused };
    let headers = &config[format!("model_providers.{MODEL_PROVIDER_ID}.http_headers").as_str()];
    let binding_ok = headers[INSTANCE_HEADER]
        .as_str()
        .and_then(|text| serde_json::from_str::<Value>(text).ok())
        .and_then(|row| row.as_object().cloned())
        .is_some_and(|row| row.len() == 4 && Value::Object(row) == authority.binding.to_json());
    if config["model_provider"] != MODEL_PROVIDER_ID
        || headers[ROUND_CONTRACT_HEADER] != "v1"
        || headers[ROUND_ACQUISITION_HEADER] != authority.acquisition_id.as_str()
        || headers[ROUND_TOKEN_HEADER] != authority.lease_token.as_str()
        || !binding_ok
        || headers[RUN_HEADER] != authority.round_id.as_str()
    {
        return refused;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Cache affinity.
// ---------------------------------------------------------------------------

/// `CodevalancheCodexLocalCacheAuthority`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CacheAuthority {
    pub tenant_id: String,
    pub user_id: String,
    pub identity_source: String,
    pub identity_provider: String,
    pub session_id: String,
    pub account_id: String,
    pub connection_id: String,
}

/// `deriveCodevalancheCodexLocalCacheAffinity`: absent or any blank field disables it.
pub fn cache_affinity(base: &str, model_tag: &str, continuity: &Continuity<'_>, authority: Option<&CacheAuthority>) -> Option<String> {
    let base = codex_home::base_url(base, false)?;
    let model_tag = trim_ecma(model_tag);
    let workspace = trim_ecma(continuity.workspace_id);
    let conversation = trim_ecma(continuity.conversation_id);
    let driver = continuity.driver_id.map(trim_ecma).filter(|d| !d.is_empty()).unwrap_or("creator-local");
    let authority = authority?;
    let identity = [
        &authority.tenant_id,
        &authority.user_id,
        &authority.identity_source,
        &authority.identity_provider,
        &authority.session_id,
        &authority.account_id,
        &authority.connection_id,
    ]
    .map(|value| trim_ecma(value).to_owned());
    if model_tag.is_empty() || workspace.is_empty() || conversation.is_empty() || identity.iter().any(String::is_empty) {
        return None;
    }
    let mut key = vec![json!("codevalanche-local-prefix-cache-affinity/v1")];
    key.extend(identity.iter().map(|value| json!(value)));
    key.extend([json!(workspace), json!(conversation), json!(base), json!(driver), json!(model_tag)]);
    Some(sha_hex(serde_json::to_string(&key).expect("a json value serializes").as_bytes()))
}

/// `resolveCodevalancheCodexLocalHomeBinding`: with a cache affinity, the v3
/// scope; otherwise the v2 scope `codex_home::home_binding` derives.
pub fn home_binding(base: &str, model_tag: &str, continuity: &Continuity<'_>, authority: Option<&CacheAuthority>) -> Option<(PathBuf, String)> {
    if trim_ecma(model_tag).is_empty() {
        return None;
    }
    let (home, scope) = codex_home::home_binding(base, continuity, false)?;
    let Some(affinity) = cache_affinity(base, model_tag, continuity, authority) else { return Some((home, scope)) };
    let scope = sha_hex(serde_json::to_string(&json!(["codevalanche-codex-local-session/v3", affinity])).expect("serializes").as_bytes());
    Some((home.parent().expect("a home has its parent").join(&scope), scope))
}

// ---------------------------------------------------------------------------
// Catalog and config.
// ---------------------------------------------------------------------------

/// `localAgentOutputTokenLimit`.
pub fn output_token_limit(window: Option<u64>) -> Option<u64> {
    window.map(|w| (w / 16).max(1))
}

/// `localAgentConfigLines`.
pub fn local_agent_config_lines(window: Option<u64>) -> Vec<String> {
    let mut lines = vec!["web_search = \"disabled\"".to_owned()];
    lines.extend(output_token_limit(window).map(|limit| format!("tool_output_token_limit = {limit}")));
    lines.extend(
        ["[features]", "multi_agent = false", "goals = false", "view_image = false", "", "[tools.experimental_request_user_input]", "enabled = false", "", "[tools.update_plan]", "enabled = true", ""]
            .map(str::to_owned),
    );
    lines
}

fn valid_window(window: Option<u64>) -> Result<(), HomeError> {
    match window {
        Some(w) if w == 0 || w > 9_007_199_254_740_991 => Err(HomeError { code: "invalid_context_window", message: "The loaded model context window must be a positive safe integer.".into() }),
        _ => Ok(()),
    }
}

/// `buildCodevalancheCodexLocalModelCatalog`: the served tag first (the pinned
/// row of the same slug, else the fallback model), then the pinned catalog.
pub fn model_catalog(model_tag: &str, window: Option<u64>, local_agent_policy: bool, sees_images: bool) -> Result<Value, HomeError> {
    valid_window(window)?;
    let metadata = fallback_metadata();
    let native = metadata["nativeCatalog"].as_array().cloned().unwrap_or_default();
    let known = native.iter().find(|model| model["slug"] == model_tag);
    let mut first = known.unwrap_or(&metadata["model"]).as_object().cloned().unwrap_or_default();
    first.insert("slug".into(), json!(model_tag));
    let display = known.map(|k| &k["display_name"]).filter(|d| !d.is_null()).cloned().unwrap_or_else(|| json!(model_tag));
    first.insert("display_name".into(), display);
    first.insert("input_modalities".into(), if sees_images { json!(["text", "image"]) } else { json!(["text"]) });
    first.insert("auto_review_model_override".into(), json!(model_tag));
    first.insert("apply_patch_tool_type".into(), json!("freeform"));
    if local_agent_policy {
        first.insert("model_messages".into(), json!({"instructions_template": LOCAL_AGENT_INSTRUCTIONS, "instructions_variables": null}));
        if let Some(limit) = output_token_limit(window) {
            first.insert("truncation_policy".into(), json!({"mode": "tokens", "limit": limit}));
        }
    }
    if let Some(window) = window {
        first.insert("context_window".into(), json!(window));
        first.insert("max_context_window".into(), json!(window));
    }
    let mut models = vec![Value::Object(first)];
    models.extend(native.into_iter().filter(|model| model["slug"] != model_tag));
    Ok(json!({"models": models}))
}

/// The managed contract the config and the headers are built from
/// (`ManagedLocalHomeContract`, after the home has applied its rules).
#[derive(Default)]
pub struct Contract<'a> {
    pub instance_binding: Option<&'a Binding>,
    pub managed_run_id: Option<&'a str>,
    pub round: Option<&'a RoundAuthority>,
    pub terminal: Option<&'a TerminalContract>,
}

/// `managedRoundStaticHeaders`: every managed header, static and private for one operation.
pub fn round_static_headers(contract: &Contract<'_>, cache_affinity: Option<&str>) -> Map<String, Value> {
    let mut headers = Map::new();
    if let Some(binding) = contract.instance_binding {
        headers.insert(INSTANCE_HEADER.into(), json!(binding.to_json().to_string()));
        if let Some(run) = contract.managed_run_id {
            headers.insert(RUN_HEADER.into(), json!(run));
        }
    }
    if let Some(affinity) = cache_affinity.filter(|a| !a.is_empty()) {
        headers.insert(CACHE_AFFINITY_HEADER.into(), json!(affinity));
    }
    if contract.round.is_some() {
        headers.insert(ROUND_CONTRACT_HEADER.into(), json!("v1"));
    }
    if let Some(terminal) = contract.terminal {
        headers.insert(TERMINAL_CONTRACT_HEADER.into(), json!(TERMINAL_CONTRACT_VERSION));
        headers.insert(TERMINAL_CODEX_VERSION_HEADER.into(), json!(terminal.codex_version));
        headers.insert(TERMINAL_CODEX_SHA256_HEADER.into(), json!(terminal.codex_sha256));
    }
    headers
}

fn inline_table(pairs: impl IntoIterator<Item = (String, String)>) -> String {
    pairs.into_iter().map(|(key, value)| format!("{} = {}", toml_string(&key), toml_string(&value))).collect::<Vec<_>>().join(", ")
}

/// `buildCodevalancheCodexLocalEngineConfigToml` for the managed engine (the
/// loopback dialect, label and key variable; the gateway and external server
/// homes keep `codex_home::config_toml`).
pub struct ConfigInput<'a> {
    pub api_base_url: &'a str,
    pub model_tag: &'a str,
    pub window: Option<u64>,
    pub catalog_path: Option<&'a str>,
    pub local_agent_policy: bool,
    pub contract: &'a Contract<'a>,
    pub cache_affinity_env_key: Option<&'a str>,
    pub cache_affinity_value: Option<&'a str>,
    pub idle_timeout_ms: Option<u64>,
}
pub fn config_toml(input: &ConfigInput<'_>) -> Result<String, HomeError> {
    valid_window(input.window)?;
    let contract = input.contract;
    let mut lines = vec![
        "# Generated by Codevalanche for ONE run. Not user configuration.".to_owned(),
        format!("model = {}", toml_string(input.model_tag)),
        format!("model_provider = {}", toml_string(MODEL_PROVIDER_ID)),
    ];
    if let Some(window) = input.window {
        lines.push(format!("model_context_window = {window}"));
        lines.push(format!("model_auto_compact_token_limit = {}", codex_home::auto_compact_token_limit(window)));
    }
    if let Some(path) = input.catalog_path.filter(|p| !p.is_empty()) {
        lines.push(format!("model_catalog_json = {}", toml_string(path)));
    }
    if input.local_agent_policy {
        lines.extend(local_agent_config_lines(input.window));
    }
    lines.push(String::new());
    lines.push(format!("[model_providers.{MODEL_PROVIDER_ID}]"));
    lines.push(format!("name = {}", toml_string("Codevalanche Local AI Engine")));
    lines.push(format!("base_url = {}", toml_string(input.api_base_url)));
    lines.push(format!("wire_api = {}", toml_string("responses")));
    lines.push(format!("env_key = {}", toml_string(LOCAL_ENGINE_API_KEY_ENV)));
    let cache_env = input.cache_affinity_env_key.filter(|k| !k.is_empty());
    if contract.round.is_some() {
        let headers = round_static_headers(contract, input.cache_affinity_value);
        lines.push(format!("http_headers = {{ {} }}", inline_table(headers.into_iter().map(|(k, v)| (k, v.as_str().unwrap_or("").to_owned())))));
    } else if contract.instance_binding.is_some() {
        let mut pairs = Vec::new();
        pairs.extend(cache_env.map(|key| (CACHE_AFFINITY_HEADER.to_owned(), key.to_owned())));
        pairs.push((INSTANCE_HEADER.to_owned(), INSTANCE_ENV.to_owned()));
        if contract.managed_run_id.is_some() {
            pairs.push((RUN_HEADER.to_owned(), RUN_ENV.to_owned()));
        }
        lines.push(format!("env_http_headers = {{ {} }}", inline_table(pairs)));
    } else if let Some(key) = cache_env {
        lines.push(format!("env_http_headers = {{ {} }}", inline_table([(CACHE_AFFINITY_HEADER.to_owned(), key.to_owned())])));
    }
    // Only the STREAM is never retried: a cut answer ends honestly.
    if let Some(terminal) = contract.terminal {
        lines.push("stream_max_retries = 0".into());
        if contract.round.is_none() {
            lines.push(format!(
                "http_headers = {{ {} }}",
                inline_table([
                    (TERMINAL_CONTRACT_HEADER.to_owned(), TERMINAL_CONTRACT_VERSION.to_owned()),
                    (TERMINAL_CODEX_VERSION_HEADER.to_owned(), terminal.codex_version.clone()),
                    (TERMINAL_CODEX_SHA256_HEADER.to_owned(), terminal.codex_sha256.clone()),
                ])
            ));
        }
    }
    if let Some(ms) = input.idle_timeout_ms.filter(|ms| *ms <= 9_007_199_254_740_991) {
        lines.push(format!("stream_idle_timeout_ms = {ms}"));
    }
    lines.push(String::new());
    Ok(lines.join("\n"))
}

// ---------------------------------------------------------------------------
// Publication.
// ---------------------------------------------------------------------------

fn is_catalog_name(name: &str) -> bool {
    name.strip_prefix("local-model-catalog-")
        .and_then(|rest| rest.strip_suffix(".json"))
        .is_some_and(|digest| digest.len() == 64 && digest.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
}
/// `CATALOG_REFERENCE.exec(text)?.[0]`: the first catalog name a config names.
fn first_catalog_reference(text: &str) -> Option<String> {
    let needle = "local-model-catalog-";
    let mut from = 0;
    while let Some(at) = text[from..].find(needle) {
        let start = from + at;
        let candidate = text.get(start..start + needle.len() + 64 + 5)?;
        if is_catalog_name(candidate) {
            return Some(candidate.to_owned());
        }
        from = start + 1;
    }
    None
}
fn read_text(path: &Path) -> Result<Option<String>, String> {
    match std::fs::read(path) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// `publishManagedLocalConfig`: the immutable catalog first, then the config
/// that names it; then every other catalog but the one the previous config
/// named is collected (best effort). Same-process writers of one home are
/// serialized; the immutable names cover other processes.
pub fn publish(home: &Path, catalog: &str, config: &dyn Fn(&str) -> String) -> Result<(), String> {
    static PENDING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _serial = PENDING.lock().unwrap_or_else(|e| e.into_inner());
    let catalog_path = home.join(format!("local-model-catalog-{}.json", sha_hex(catalog.as_bytes())));
    match read_text(&catalog_path)? {
        Some(existing) if existing != catalog => return Err("local_catalog_generation_collision".into()),
        Some(_) => {}
        None => write_file_atomic_durable(&catalog_path, catalog.as_bytes()).map_err(|e| e.code)?,
    }
    let config_path = home.join("config.toml");
    let text = config(&catalog_path.to_string_lossy());
    let previous = read_text(&config_path)?;
    if previous.as_deref() != Some(text.as_str()) {
        write_file_atomic_durable(&config_path, text.as_bytes()).map_err(|e| e.code)?;
    }
    let keep = [catalog_path.file_name().map(|n| n.to_string_lossy().into_owned()), previous.as_deref().and_then(first_catalog_reference)];
    if let Ok(entries) = std::fs::read_dir(home) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let regular = entry.file_type().is_ok_and(|t| t.is_file());
            if regular && is_catalog_name(&name) && !keep.iter().flatten().any(|kept| *kept == name) {
                // A catalog still open elsewhere is collected next time.
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The home.
// ---------------------------------------------------------------------------

const HOME_UNAVAILABLE: &str = "native_codex_home_unavailable";

pub(super) struct GeneratedWriteHome {
    root: PathBuf,
    path: PathBuf,
    identity: (u64, u64),
}

impl GeneratedWriteHome {
    pub(super) fn prepare(root: &Path, path: &Path) -> Result<Self, &'static str> {
        prepare_write_home(root, path)?;
        validate_run_home(root, path)?;
        let identity = Self::directory_identity(path).ok_or(HOME_UNAVAILABLE)?;
        Ok(Self { root: root.to_owned(), path: path.to_owned(), identity })
    }

    fn directory_identity(path: &Path) -> Option<(u64, u64)> {
        let stat = fsx::lstat(path).ok()?;
        (stat.dir && !stat.link).then_some((stat.dev, stat.ino))
    }

    pub(super) fn assert_current(&self) -> Result<(), &'static str> {
        validate_run_home(&self.root, &self.path)?;
        if Self::directory_identity(&self.path) != Some(self.identity) {
            return Err(HOME_UNAVAILABLE);
        }
        Ok(())
    }
}

/// What a managed engine run's home is made from.
pub struct ManagedInput<'a> {
    pub sees_images: bool,
    pub base: &'a str,
    pub token: &'a str,
    pub model_tag: &'a str,
    pub window: Option<u64>,
    pub instance_binding: Option<&'a Binding>,
    pub managed_run_id: Option<&'a str>,
    pub round: Option<&'a RoundAuthority>,
    pub terminal: Option<&'a TerminalContract>,
    /// The conversation's continuity. Without one the home is a throwaway
    /// directory under `temp_root`, removed by [`ManagedHome::dispose`].
    pub continuity: Option<&'a Continuity<'a>>,
    /// Where a throwaway home is made (absolute; else the system temp directory).
    pub temp_root: Option<&'a Path>,
    pub cache_authority: Option<&'a CacheAuthority>,
    pub idle_timeout_ms: u64,
}
pub struct ManagedHome {
    pub home: PathBuf,
    /// The grant under the configured key name (and, without a round, the
    /// instance binding, run id and cache affinity the headers name).
    pub env: Env,
    pub credential_scope: String,
    /// Round only: this operation's native thread config (start, resume, fork).
    pub thread_config: Option<Value>,
    pub(super) write_home: Option<GeneratedWriteHome>,
    /// A home made without continuity belongs to this one run.
    temporary: bool,
}
impl ManagedHome {
    /// `dispose()`: a throwaway home is removed; a conversation's home stays.
    pub fn dispose(&self) {
        if self.temporary {
            let _ = std::fs::remove_dir_all(&self.home);
        }
    }
}

/// `mkdtemp(path.join(root, "codevalanche-codex-local-"))`: a new private directory.
fn make_temp_home(root: &Path) -> std::io::Result<PathBuf> {
    const ALPHABET: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    for _ in 0..64 {
        let suffix: String = (0..6).map(|_| ALPHABET[rand::random::<usize>() % ALPHABET.len()] as char).collect();
        let path = root.join(format!("codevalanche-codex-local-{suffix}"));
        let mut made = std::fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut made, 0o700);
        match made.create(&path) {
            Ok(()) => return Ok(path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "no free temporary home name"))
}

fn write_failed(message: impl std::fmt::Display) -> HomeError {
    HomeError { code: "write_failed", message: format!("Codevalanche could not create the isolated Codex home for this local run: {message}") }
}
fn plain(code: &'static str) -> HomeError {
    HomeError { code, message: code.into() }
}

/// `createCodevalancheCodexLocalEngineHome` for the managed engine, with the
/// conversation's continuity (the only shape the run path builds).
pub fn create_managed_home(input: &ManagedInput<'_>) -> Result<ManagedHome, HomeError> {
    let managed_driver = input.continuity.and_then(|c| c.driver_id).is_none_or(|d| d.is_empty() || d == super::engine::DRIVER_ID);
    let mut instance_binding = input.instance_binding;
    let captured;
    if let Some(round) = input.round {
        // Captured once, before any IO, and only for the loopback engine.
        if !managed_driver {
            return Err(plain("local_round_request_authority_mismatch"));
        }
        captured = capture_round(round, input.instance_binding, input.managed_run_id, trim_ecma(input.model_tag)).map_err(plain)?;
        let loopback = url::Url::parse(input.base).ok().and_then(|u| u.host_str().map(str::to_owned));
        if !loopback.is_some_and(|host| ["127.0.0.1", "localhost", "[::1]"].contains(&host.as_str())) {
            return Err(plain("local_round_endpoint_required"));
        }
        instance_binding = Some(&captured.binding);
    }
    valid_window(input.window)?;
    if let Some(binding) = instance_binding.filter(|_| managed_driver) {
        if input.window != Some(binding.context_window_tokens) {
            return Err(HomeError { code: "invalid_context_window", message: "local_engine_instance_context_mismatch".into() });
        }
    }
    let api_base = codex_home::base_url(input.base, false)
        .ok_or_else(|| HomeError { code: "invalid_base_url", message: "The Codevalanche Local AI Engine base URL is not an absolute http(s) URL.".into() })?;
    let token = trim_ecma(input.token);
    if token.is_empty() {
        return Err(HomeError { code: "invalid_token", message: "The per-run Codevalanche Local AI Engine grant is missing.".into() });
    }
    let model_tag = trim_ecma(input.model_tag);
    if model_tag.is_empty() {
        return Err(HomeError { code: "invalid_model_tag", message: "The Codevalanche-served local model tag is missing.".into() });
    }
    let (home, credential_scope) = match input.continuity {
        Some(continuity) => home_binding(input.base, model_tag, continuity, input.cache_authority).ok_or_else(|| write_failed("codex_local_session_scope_invalid"))?,
        None => {
            let root = input.temp_root.filter(|root| root.is_absolute()).map_or_else(std::env::temp_dir, Path::to_path_buf);
            (make_temp_home(&root).map_err(|e| write_failed(format!("{}: {e}", e.kind())))?, String::new())
        }
    };
    let affinity = input.continuity.and_then(|continuity| cache_affinity(input.base, model_tag, continuity, input.cache_authority));
    let round = input.round.filter(|_| managed_driver);
    let contract = if managed_driver {
        Contract { instance_binding, managed_run_id: input.managed_run_id, round, terminal: input.terminal.filter(|_| instance_binding.is_some()) }
    } else {
        Contract::default()
    };
    let thread_config = contract.round.map(|round| round_thread_config(&round_static_headers(&contract, affinity.as_deref()), round));
    let catalog_path = managed_driver.then(|| home.join("local-model-catalog.json"));
    let config = |catalog: Option<&str>| {
        config_toml(&ConfigInput {
            api_base_url: &api_base,
            model_tag,
            window: input.window,
            catalog_path: catalog,
            local_agent_policy: managed_driver,
            contract: &contract,
            cache_affinity_env_key: affinity.as_ref().filter(|_| contract.round.is_none()).map(|_| CACHE_AFFINITY_ENV),
            cache_affinity_value: affinity.as_deref().filter(|_| contract.round.is_some()),
            idle_timeout_ms: Some(input.idle_timeout_ms),
        })
    };
    let catalog = model_catalog(model_tag, input.window, true, managed_driver && input.sees_images).map_err(|e| write_failed(e.message))?;
    let write_home = input
        .continuity
        .map(|continuity| GeneratedWriteHome::prepare(continuity.root_dir, &home))
        .transpose()
        .map_err(write_failed)?;
    if contract.instance_binding.is_some() {
        let config_error = std::cell::RefCell::new(None);
        let text = |path: &str| config(Some(path)).unwrap_or_else(|e| { *config_error.borrow_mut() = Some(e.message); String::new() });
        publish(&home, &catalog.to_string(), &text).map_err(write_failed)?;
        if let Some(message) = config_error.into_inner() {
            return Err(write_failed(message));
        }
    } else {
        if let Some(path) = &catalog_path {
            write_file_atomic_durable(path, catalog.to_string().as_bytes()).map_err(|e| write_failed(e.code))?;
        }
        let text = config(catalog_path.as_ref().map(|p| p.to_string_lossy()).as_deref()).map_err(|e| write_failed(e.message))?;
        write_file_atomic_durable(&home.join("config.toml"), text.as_bytes()).map_err(|e| write_failed(e.code))?;
    }
    let mut env = Env::new();
    env.insert(LOCAL_ENGINE_API_KEY_ENV.into(), token.to_owned());
    if contract.round.is_none() {
        if let Some(affinity) = &affinity {
            env.insert(CACHE_AFFINITY_ENV.into(), affinity.clone());
        }
        if let Some(binding) = instance_binding.filter(|_| managed_driver) {
            env.insert(INSTANCE_ENV.into(), binding.to_json().to_string());
            if let Some(run) = input.managed_run_id {
                env.insert(RUN_ENV.into(), run.into());
            }
        }
    }
    Ok(ManagedHome { home, env, credential_scope, thread_config, write_home, temporary: input.continuity.is_none() })
}
