//! Managed `cvconn_` API-key connection runs: the lease a run captures, the
//! environment it is launched with, and the two ways it ends early
//! (`codevalancheConnectionsRunCredentials.ts`, `claudeCliRunCredentialBinding.ts`,
//! `codexCliRunCredentialBinding.ts`, `codexCliConnectionExecutionIdentity.ts`).
//!
//! The credential lives only in the run's environment, inside the lease and in
//! the child. Nothing here logs, journals or returns it in an error; every
//! refusal carries Node's code, and the sentences are Node's own.
use super::{codex_managed::GeneratedWriteHome, env::Env};
use crate::{error::AgentError, AgentResult};
use codevalanche_ai_connections::{
    accounts::codex_home::set_write_home,
    connections_runtime::{legacy_alias, Disposer, Listener, RunLease, RuntimeAuthority, PROVIDERS},
};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

/// Whether a `cvconn_` subscription choice that carries no `nativeSourceRef` is
/// refused, as Node refuses it. The composer's run selection copies the
/// picked choice's `options.nativeSourceRef` into the run's
/// `engine.modelChoice`, which becomes `policyContext.modelChoice`; a
/// reference that is present is always held to.
pub const REQUIRE_NATIVE_SOURCE_REFERENCE: bool = true;
/// `formatCodevalancheAgentExecutionRefusal("connection_new_run_unavailable")`
/// (and `managed_connection_new_run_unavailable`).
pub const NEW_RUN_UNAVAILABLE_MESSAGE: &str = "This connection cannot start a new task. Open AI Connections to check or enable it, then try again.";
/// `formatCodevalancheAgentExecutionRefusal("connection_run_lease_stale")` (and `connection_binding_unavailable`).
pub const ACCOUNT_CHANGED_MESSAGE: &str = "The AI app's account changed or is no longer available. Check the account under AI Providers, then try again.";
/// `readClaudeCliEnvironmentCredentialFailure`.
pub const CLAUDE_ROTATED_MESSAGE: &str = "The Anthropic credential selected for this run changed while it was active, so the run was stopped. Retry with the current credential.";

/// `CODEVALANCHE_DESKTOP_SECRET_PROVIDERS` (provider id, environment variable).
const SECRET_PROVIDERS: [(&str, &str); 10] = [
    ("anthropic", "ANTHROPIC_API_KEY"),
    ("openai", "OPENAI_API_KEY"),
    ("gemini", "GEMINI_API_KEY"),
    ("openrouter", "OPENROUTER_API_KEY"),
    ("deepseek", "DEEPSEEK_API_KEY"),
    ("grok", "XAI_API_KEY"),
    ("zai", "ZAI_API_KEY"),
    ("moonshot", "MOONSHOT_API_KEY"),
    ("meta", "META_API_KEY"),
    ("groq", "GROQ_API_KEY"),
];
const DELTA: &str = "CODEVALANCHE_DESKTOP_SHELL_ENV_DELTA";

fn env_var(provider: &str) -> Option<&'static str> {
    SECRET_PROVIDERS.iter().find(|(id, _)| *id == provider).map(|(_, name)| *name)
}
fn same(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.to_uppercase() == right.to_uppercase()
    } else {
        left == right
    }
}

/// `markCodevalancheDesktopAppProvidedCredential`: the delta gains the name once
/// and never a value.
fn mark_app_provided(env: &mut Env, name: &str) {
    let existing = env.iter().filter(|(key, _)| same(key, DELTA)).map(|(_, value)| value.as_str()).find(|value| !value.is_empty());
    let mut delta: serde_json::Map<String, serde_json::Value> = existing
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
        .and_then(|parsed| match parsed {
            serde_json::Value::Object(map) if map.get("v") == Some(&serde_json::json!(1)) && map.get("added").is_some_and(|a| a.is_array()) && map.get("original").is_some_and(|o| o.is_object()) => Some(map),
            _ => None,
        })
        .unwrap_or_else(|| serde_json::json!({"v": 1, "added": [], "original": {}}).as_object().cloned().expect("an object"));
    let added = delta.get_mut("added").and_then(|a| a.as_array_mut()).expect("an array");
    if !added.iter().filter_map(|a| a.as_str()).any(|a| same(a, name)) {
        added.push(serde_json::json!(name));
    }
    let keys: Vec<String> = env.keys().filter(|key| same(key, DELTA)).cloned().collect();
    for key in keys {
        env.remove(&key);
    }
    env.insert(DELTA.to_owned(), serde_json::Value::Object(delta).to_string());
}

/// What `bindCodevalancheConnectionRunEnvironment` returns, plus whether the
/// provider is one a connection can bind (the run then has a scope to watch).
pub struct Bound {
    pub env: Env,
    pub lease: Option<RunLease>,
    pub provider: Option<String>,
}

/// `capture` + `bindCodevalancheConnectionRunEnvironment`. `Err` is Node's code.
pub fn bind(authority: &RuntimeAuthority, provider_id: &str, connection_id: Option<&str>, env: &Env) -> Result<Bound, String> {
    if !PROVIDERS.contains(&provider_id) {
        if connection_id.is_some_and(|id| id.starts_with("cvconn_")) {
            return Err("connection_provider_mismatch".into());
        }
        return Ok(Bound { env: env.clone(), lease: None, provider: None });
    }
    if provider_id == "openai-compatible-cloud" && !connection_id.is_some_and(|id| id.starts_with("cvconn_")) {
        return Err("connection_instance_unknown".into());
    }
    let default = format!("codevalanche-secret://{provider_id}");
    let connection_id = connection_id.unwrap_or(&default);
    let alias = legacy_alias(provider_id);
    if !connection_id.starts_with("cvconn_") && Some(connection_id) != alias.as_deref() && connection_id != default && connection_id != format!("secret://{provider_id}") {
        return Err("connection_instance_unknown".into());
    }
    let lease = authority.capture(connection_id, provider_id).map_err(str::to_owned)?;
    let mut bound = env.clone();
    if let Some(lease) = &lease {
        let key = authority.read_credential(lease).map_err(str::to_owned)?;
        let names: Vec<String> = SECRET_PROVIDERS.iter().map(|(_, name)| name.to_uppercase()).chain(["ANTHROPIC_OAUTH_TOKEN".to_owned(), "ANTHROPIC_AUTH_TOKEN".to_owned()]).collect();
        bound.retain(|name, _| !names.contains(&name.to_uppercase()));
        if let Some(name) = env_var(provider_id) {
            mark_app_provided(&mut bound, name);
            bound.insert(name.to_owned(), key);
        }
    }
    Ok(Bound { env: bound, lease, provider: Some(provider_id.to_owned()) })
}

/// The error a failed bind raises. Claude files the code as its own message;
/// Codex files `connection_binding_unavailable`'s sentence and any code that is
/// not a `connection_*` one becomes `connection_binding_unavailable`.
pub fn bind_error(code: &str, claude: bool) -> AgentError {
    if claude {
        let code = if is_connection_code(code) { code } else { "connection_binding_unavailable" };
        return AgentError::new(409, code, code);
    }
    let code = if code.starts_with("connection_") { code } else { "connection_binding_unavailable" };
    AgentError::new(409, code, ACCOUNT_CHANGED_MESSAGE)
}
/// `/^connection_[a-z_]+$/u`.
fn is_connection_code(code: &str) -> bool {
    code.strip_prefix("connection_").is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
}

/// The connection a Claude run names to the authority: a managed id, or any id
/// once native has published a snapshot.
pub fn claude_connection<'a>(authority: &RuntimeAuthority, connection_id: &'a str) -> Option<&'a str> {
    (connection_id.starts_with("cvconn_") || authority.has_native_snapshot()).then_some(connection_id)
}

/// `fingerprintCodexManagedConnectionExecution`.
pub fn codex_execution_fingerprint(lease: &RunLease, route: &str, base_url: &str, credential: &str) -> String {
    let a = lease.activation();
    let value = serde_json::json!([
        "codevalanche-codex-managed-execution/v1", lease.connection_id(), lease.provider_id(), a["storeEpoch"], a["credentialRef"], a["policyId"], a["policyRevision"], route, base_url,
        Sha256::digest(credential.as_bytes()).iter().map(|b| format!("{b:02x}")).collect::<String>()
    ]);
    Sha256::digest(value.to_string().as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}
/// `resolveClaudeCliExecutionCredentialFingerprint` for a managed run: the
/// continuity binds the execution, not display metadata.
pub fn claude_managed_fingerprint(lease: &RunLease, fingerprint: &str) -> String {
    let a = lease.activation();
    let value = serde_json::json!(["managed-connection", lease.connection_id(), a["storeEpoch"], a["credentialRef"], a["policyId"], a["policyRevision"], fingerprint]);
    Sha256::digest(value.to_string().as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// What a run holds for as long as its reservation lives: the lease (or, for a
/// legacy run, the provider's ambient key), whether its turn has been
/// dispatched, and the one-shot registration that learns a connection stopped
/// being eligible for a new task while the run was still preparing.
pub struct ConnectionRun {
    authority: Arc<RuntimeAuthority>,
    provider: String,
    lease: Option<RunLease>,
    claude: bool,
    dispatched: AtomicBool,
    admission_lost: Arc<AtomicBool>,
    pending: Mutex<Option<Disposer>>,
    /// A native slot's or account's managed configuration, captured with the run.
    source: Option<codevalanche_ai_connections::configured::guard::RunGuard>,
    /// The sign-in a `cvconn_` account choice was observed under, checked again at dispatch.
    native: Option<codevalanche_ai_connections::feed::run_source::NativeRunSource>,
    write_home: Option<GeneratedWriteHome>,
}
impl ConnectionRun {
    pub fn new(authority: Arc<RuntimeAuthority>, provider: &str, lease: Option<RunLease>, claude: bool) -> Self {
        let admission_lost = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&admission_lost);
        let listener: Listener = Arc::new(move || flag.store(true, Ordering::SeqCst));
        let pending = authority.on_new_run_eligibility_change(lease.as_ref(), listener, Some(provider));
        Self { authority, provider: provider.to_owned(), lease, claude, dispatched: AtomicBool::new(false), admission_lost, pending: Mutex::new(Some(pending)), source: None, native: None, write_home: None }
    }
    /// A run of a native slot or account: no lease, no ambient key; the run is
    /// admitted by the managed configuration of its source
    /// (`captureCodevalancheDesktopManagedConnectionRunGuard`).
    pub fn of_source(authority: Arc<RuntimeAuthority>, provider: &str, claude: bool, source: codevalanche_ai_connections::configured::guard::RunGuard) -> Self {
        Self {
            authority,
            provider: provider.to_owned(),
            lease: None,
            claude,
            dispatched: AtomicBool::new(false),
            admission_lost: Arc::new(AtomicBool::new(false)),
            pending: Mutex::new(None),
            source: Some(source),
            native: None,
            write_home: None,
        }
    }
    pub fn with_native(mut self, native: Option<codevalanche_ai_connections::feed::run_source::NativeRunSource>) -> Self {
        self.native = native;
        self
    }
    pub fn lease(&self) -> Option<&RunLease> {
        self.lease.as_ref()
    }
    fn current(&self) -> bool {
        if self.source.is_some() {
            return true;
        }
        match &self.lease {
            Some(lease) => self.authority.is_current(lease),
            None => self.authority.is_ambient_current(Some(&self.provider)),
        }
    }
    fn eligible(&self) -> bool {
        if self.source.is_some() {
            return true;
        }
        match &self.lease {
            Some(lease) => self.authority.is_eligible_for_new_run(lease),
            None => self.authority.is_ambient_current(Some(&self.provider)),
        }
    }
    /// Zero-I/O in-memory lease revocation check while a retained CLI is silent.
    pub fn idle_revocation(&self) -> AgentResult<()> {
        if !self.current() {
            return Err(if self.claude {
                AgentError::new(409, "claude_cli_credential_rotated", CLAUDE_ROTATED_MESSAGE)
            } else {
                AgentError::new(409, "connection_run_lease_stale", ACCOUNT_CHANGED_MESSAGE)
            });
        }
        if !self.dispatched.load(Ordering::SeqCst) && (self.admission_lost.load(Ordering::SeqCst) || !self.eligible()) {
            return Err(AgentError::new(409, "connection_new_run_unavailable", NEW_RUN_UNAVAILABLE_MESSAGE));
        }
        Ok(())
    }
    /// The run's key stopped being the current one (`connection_run_lease_stale`;
    /// Claude files it as `claude_cli_credential_rotated`), or, before its turn
    /// is dispatched, the connection stopped accepting new tasks.
    pub fn assert_current(&self) -> AgentResult<()> {
        self.idle_revocation()?;
        if let Some(home) = &self.write_home {
            home.assert_current().map_err(|code| AgentError::new(409, code, code))?;
        }
        Ok(())
    }
    /// The turn is about to be dispatched: from here the run keeps its active
    /// authority through a metadata fence.
    pub fn admit_turn(&self) -> AgentResult<()> {
        self.assert_current()?;
        // The source's check, its fence, the check again: a configuration that
        // stopped allowing new tasks while the run was preparing refuses here.
        if let Some(native) = &self.native {
            native.assert_current().map_err(|code| AgentError::new(409, code, ACCOUNT_CHANGED_MESSAGE))?;
        }
        if let Some(source) = &self.source {
            source.begin().map_err(|code| AgentError::new(409, code, NEW_RUN_UNAVAILABLE_MESSAGE))?;
        }
        self.dispatched.store(true, Ordering::SeqCst);
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).take();
        Ok(())
    }
    /// `send(write)` / `adopt(handoff)`: a prompt is written under the source's
    /// fence, after the check, and refused when the source no longer allows it.
    /// A route with no configured source holds nothing.
    pub fn hold_prompt(&self) -> AgentResult<crate::ports::PromptHold> {
        match &self.source {
            Some(source) => source.begin().map(crate::ports::PromptHold::of).map_err(|code| AgentError::new(409, code, NEW_RUN_UNAVAILABLE_MESSAGE)),
            None => Ok(crate::ports::PromptHold::none()),
        }
    }
    /// The sentence a code this run raised is filed with.
    pub fn message(&self, code: &str) -> Option<String> {
        match code {
            "claude_cli_credential_rotated" => Some(CLAUDE_ROTATED_MESSAGE.to_owned()),
            "connection_run_lease_stale" | "native_source_context_changed" | "native_source_reference_required" => Some(ACCOUNT_CHANGED_MESSAGE.to_owned()),
            "connection_new_run_unavailable" | "managed_connection_new_run_unavailable" | "native_default_configuration_unavailable" => Some(NEW_RUN_UNAVAILABLE_MESSAGE.to_owned()),
            _ => None,
        }
    }
    /// The identity the Claude session store keys a managed run's sessions under.
    pub fn wrap_claude_fingerprint(&self, fingerprint: String) -> String {
        match &self.lease {
            Some(lease) => claude_managed_fingerprint(lease, &fingerprint),
            None => fingerprint,
        }
    }
}
impl std::fmt::Debug for ConnectionRun {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "ConnectionRun({}, leased: {})", self.provider, self.lease.is_some())
    }
}

/// `OPENAI_API_KEY`'s `codex-api-key-homes/<scope>` configuration
/// (`prepareCodevalancheCodexApiKeyHome`): nonsecret, the login stays per process.
const CODEX_API_KEY_CONFIG: &str = "# OpenAI API-key session storage. Authentication is per native process.\ncli_auth_credentials_store = \"ephemeral\"\nforced_login_method = \"api\"\nmodel_provider = \"openai\"\n";
#[cfg(windows)]
const CODEX_ELEVATED_CONFIG: &str = "\n[windows]\nsandbox = \"elevated\"\n";
pub const ANTHROPIC_API_BASE: &str = "https://api.anthropic.com";
pub const OPENAI_API_BASE: &str = "https://api.openai.com";

/// The Anthropic and OpenAI API-key routes: a managed connection's lease is
/// bound into the environment the run already has, and nothing else about the
/// route changes. A route that binds no connection passes through untouched.
pub fn api_key_launch(input: &super::launch::LaunchInput<'_>) -> AgentResult<(Env, Option<ConnectionRun>)> {
    let choice = input.choice;
    let (provider, claude) = match (choice.harness_id.as_str(), choice.driver_id.as_str()) {
        ("claude-code", "anthropic") => ("anthropic", true),
        ("codex", "openai") => ("openai", false),
        // A native source (a subscription account, Gemini, ZCode) keeps its own
        // custody; its managed configuration still decides whether a new task may start.
        _ => {
            let env = super::env::subscription_child(&choice.harness_id, input.raw_env);
            let Some(driver) = super::launch::source_driver(&choice.harness_id, &choice.driver_id) else { return Ok((env, None)) };
            // The account the choice was observed under comes first, as Node's factories check it.
            let native = super::launch::native_run_source(input, driver, REQUIRE_NATIVE_SOURCE_REFERENCE)?;
            let guard = super::launch::source_guard(input, driver)?;
            return Ok((env, Some(ConnectionRun::of_source(input.connections.clone(), driver, choice.harness_id == "claude-code", guard).with_native(native))));
        }
    };
    // Claude names the connection only when it is a managed id or native
    // published a snapshot; Codex always names it.
    let named = if claude { claude_connection(&input.connections, &choice.connection_id) } else { Some(choice.connection_id.as_str()) };
    let bound = bind(&input.connections, provider, named, input.raw_env).map_err(|code| bind_error(&code, claude))?;
    let mut run = ConnectionRun::new(input.connections.clone(), provider, bound.lease.clone(), claude);
    if !claude {
        // Codex logs the key in itself (`account/login/start`), so every
        // OpenAI API-key run, leased or ambient, gets its own ephemeral home.
        let (env, home) = codex_api_key_environment(bound.env, bound.lease.as_ref(), &input.ctx.user_data)?;
        run.write_home = Some(home);
        return Ok((env, Some(run)));
    }
    let Some(lease) = bound.lease else {
        return Ok((bound.env, Some(run)));
    };
    let key = bound.env.get(env_var(provider).unwrap_or_default()).cloned().unwrap_or_default();
    if key.trim().is_empty() {
        return Err(AgentError::new(409, "claude_cli_api_key_required", "claude_cli_api_key_required"));
    }
    // A managed Anthropic run gets its own home, never the person's subscription.
    let root = super::launch::claude_continuity_root(&bound.env).ok_or_else(|| AgentError::new(409, "claude_local_session_root_required", "claude_local_session_root_required"))?;
    let model = choice.model_id.as_str();
    if model.is_empty() || model.eq_ignore_ascii_case("auto") {
        return Err(AgentError::new(409, "ambiguous_model", "Claude CLI execution requires an exact model selection; Auto must be resolved before provider dispatch."));
    }
    let home = super::claude_home::create_home(
        ANTHROPIC_API_BASE,
        &key,
        &root,
        &super::claude_home::Continuity { workspace_id: input.workspace_id, conversation_id: input.conversation_id, model_id: model, driver_id: None, connection_id: Some(lease.connection_id()) },
    )
    .map_err(|error| AgentError::new(500, error.code, error.message))?;
    let mut environment = super::env::claude_child(&bound.env, &home.env);
    // Direct Anthropic credentials use x-api-key. Gateway/local launches
    // keep their separate bearer-token transport in claude_home.
    environment.remove("ANTHROPIC_AUTH_TOKEN");
    // Anthropic is the chosen provider here: the CLI runs as Anthropic ships it.
    environment.remove(super::claude_home::NONESSENTIAL_TRAFFIC_OFF.0);
    Ok((environment, Some(run)))
}

/// `prepareCodevalancheCodexApiKeyHome` + `buildCodevalancheCodexApiKeyChildEnv`:
/// the `codex-api-key-homes/<scope>` home (ephemeral credential storage, so the
/// key Codex is logged in with never lands in a home), scoped by the managed
/// execution or, for the ambient key, by the key's own digest. The person's
/// `OPENAI_BASE_URL`, another tool's `CODEX_API_KEY` and their own
/// `CODEX_HOME` never reach the child; the key itself stays for the plan's
/// stdin login.
fn codex_api_key_environment(env: Env, lease: Option<&RunLease>, root: &Path) -> AgentResult<(Env, GeneratedWriteHome)> {
    let key = env.get("OPENAI_API_KEY").map(String::as_str).unwrap_or_default();
    let home = codex_api_key_home(root, lease, key)?;
    let write_home = prepare_codex_api_key_config(root, &home)?;
    // A leased run already holds only its own key (`bind`); the ambient run
    // drops the other keys the app loaded.
    let mut child = if lease.is_some() { env } else { super::env::strip_loaded_provider_keys(&env, &["OPENAI_API_KEY"], &env) };
    child.retain(|name, _| !["OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_HOME"].contains(&name.to_uppercase().as_str()));
    set_write_home(&mut child, &home).map_err(|code| AgentError::new(409, code, code))?;
    Ok((child, write_home))
}

fn codex_api_key_home(root: &Path, lease: Option<&RunLease>, key: &str) -> AgentResult<std::path::PathBuf> {
    if key.trim().is_empty() {
        return Err(AgentError::new(409, "codex_cli_api_key_required", "The selected OpenAI API-key connection has no loaded API key."));
    }
    let scope = match lease {
        Some(lease) => codex_api_key_scope(lease, key),
        None => crate::runtime::plan_stores::codex_threads::api_key_credential_scope(key),
    };
    Ok(root.join("codex-api-key-homes").join(scope))
}

fn prepare_codex_api_key_config(root: &Path, home: &Path) -> AgentResult<GeneratedWriteHome> {
    let write_home = GeneratedWriteHome::prepare(root, home).map_err(|code| AgentError::new(409, code, code))?;
    let config_path = home.join("config.toml");
    let config = CODEX_API_KEY_CONFIG;
    #[cfg(windows)]
    let retained = codevalanche_ai_connections::accounts::codex_home::config_selects_elevated_sandbox(&config_path)
        .then(|| format!("{CODEX_API_KEY_CONFIG}{CODEX_ELEVATED_CONFIG}"));
    #[cfg(windows)]
    let config = retained.as_deref().unwrap_or(config);
    crate::runtime::plan_stores::claude_sessions::write_file_atomic_durable(&config_path, config.as_bytes())
        .map_err(|error| AgentError::new(500, error.code, error.message))?;
    Ok(write_home)
}

/// The Settings metadata action targets the same credential-scoped home as a run.
pub fn codex_api_key_settings_home(
    ctx: &codevalanche_ai_connections::Context,
    authority: &RuntimeAuthority,
    connection_id: &str,
    prepare: bool,
) -> AgentResult<std::path::PathBuf> {
    let bound = bind(authority, "openai", Some(connection_id), &ctx.env).map_err(|code| bind_error(&code, false))?;
    let key = bound.env.get("OPENAI_API_KEY").map(String::as_str).unwrap_or_default();
    let home = codex_api_key_home(&ctx.user_data, bound.lease.as_ref(), key)?;
    if prepare {
        prepare_codex_api_key_config(&ctx.user_data, &home)?;
    }
    Ok(home)
}

/// The scope a managed Codex API-key run's thread is recorded under
/// (`resolveCodevalancheCodexApiKeyHomeBinding`).
pub fn codex_api_key_scope(lease: &RunLease, key: &str) -> String {
    codex_execution_fingerprint(lease, "openai_api_key", OPENAI_API_BASE, key)
}

/// The routes whose launch binds a managed connection's lease: the Anthropic
/// and OpenAI API-key routes and the vendor gateways.
pub fn binds_lease(harness_id: &str, driver_id: &str) -> bool {
    matches!((harness_id, driver_id), ("claude-code", "anthropic") | ("codex", "openai"))
        || matches!(super::launch::route_of(harness_id, driver_id), Some(super::launch::Route::Gateway(_)))
}
