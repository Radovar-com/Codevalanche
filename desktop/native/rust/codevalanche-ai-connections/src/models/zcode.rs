//! Existing official vendor JavaScript CLI metadata, owned by the native
//! supervisor. This launches the vendor, never the application's Node API.
use crate::accounts::{claude, profiles};
use crate::{storage, Context};
use serde_json::{json, Value};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::mpsc,
    time::{Duration, Instant},
};
const ID: &str = "zai-plan";

pub mod shared {
    //! The discovery probe and the run use the same local ZCode contract.
    use crate::connections_runtime::Value as HostValue;
    use crate::json_compat::to_host;
    use serde_json::json;

    /// The provider id this adapter declares in its OWN personal provider config.
    pub const NATIVE_PROVIDER_ID: &str = "codevalanche-zai-coding-plan";
    /// `ZCODE_NATIVE_MODELS`: `(modelId, contextWindow, maxOutputTokens, reasoning levels low to high)`.
    pub(super) const MODELS: [(&str, u64, u64, &[&str]); 2] = [
        ("GLM-5.2", 1_000_000, 64_000, &["disabled", "high", "max"]),
        ("GLM-5-Turbo", 200_000, 64_000, &["disabled", "high"]),
    ];

    /// The model's context window as the personal provider config declares it (what
    /// the session's `settings.model.available` reports back).
    pub fn context_window(model_id: &str) -> Option<u64> {
        MODELS.iter().find(|m| m.0 == model_id).map(|m| m.1)
    }

    /// `buildCodevalancheZCodePersonalProviderConfig`: the file the CLI reads at
    /// startup, written into the run's own home.
    pub fn personal_provider_config(api_key: &str) -> HostValue {
        personal_provider_config_with_extra(api_key, None)
    }

    /// An additional model verified for this local observation only.
    #[derive(Clone, Debug, PartialEq, Eq)]
    pub struct ConfirmedModel {
        pub native_id: String,
        pub model_id: String,
        pub context_window: u64,
        pub max_output_tokens: u64,
        pub reasoning_efforts: Vec<String>,
        pub default_reasoning_effort: Option<String>,
    }

    // Only the translations the current native adapter knows.
    const EFFORTS: [(&str, &str); 3] = [("low", "disabled"), ("high", "high"), ("extra_high", "max")];

    impl ConfirmedModel {
        pub fn reasoning_level(&self, effort: &str) -> Option<&'static str> {
            self.reasoning_efforts.iter().any(|e| e == effort).then_some(())?;
            EFFORTS.iter().find(|e| e.0 == effort).map(|e| e.1)
        }
    }

    /// Structural eligibility alone cannot authorize an invocation.
    pub fn confirmed_from_row(row: &serde_json::Value) -> Option<ConfirmedModel> {
        let reference = &row["ref"];
        if reference["providerId"] != NATIVE_PROVIDER_ID || row["supportsToolCall"] != true
            || row.get("enabled").is_some_and(|v| v != true)
            || row["reasoning"].get("enabled").is_some_and(|v| v != true)
        {
            return None;
        }
        let native_id = reference["modelId"].as_str()?;
        if !native_id.as_bytes().first()?.is_ascii_alphanumeric()
            || !native_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
            || MODELS.iter().any(|m| m.0.eq_ignore_ascii_case(native_id))
        {
            return None;
        }
        let positive = |v: &serde_json::Value| v.as_u64().filter(|n| (1..=9_007_199_254_740_991).contains(n));
        let context_window = positive(&row["contextWindow"])?;
        let max_output_tokens = positive(&row["maxOutputTokens"])?;
        if max_output_tokens > context_window {
            return None;
        }
        let reasoning = &row["reasoning"];
        let mut levels = std::collections::BTreeSet::new();
        for entry in reasoning["levels"].as_array()? {
            let level = entry["value"].as_str()?;
            if !levels.insert(level) || entry.get("enabled").is_some_and(|v| v != true) {
                return None;
            }
        }
        let reasoning_efforts: Vec<String> = EFFORTS.iter()
            .filter(|pair| levels.contains(pair.1)).map(|pair| pair.0.to_owned()).collect();
        if reasoning_efforts.is_empty() {
            return None;
        }
        let default_reasoning_effort = match reasoning.get("defaultLevel") {
            None => None,
            Some(value) => {
                let level = value.as_str()?;
                Some(EFFORTS.iter().find(|pair| pair.1 == level && levels.contains(level))?.0.to_owned())
            }
        };
        Some(ConfirmedModel {
            native_id: native_id.to_owned(),
            model_id: native_id.to_ascii_lowercase(),
            context_window, max_output_tokens, reasoning_efforts, default_reasoning_effort,
        })
    }

    /// Only admission supplies an extra, after a fresh session has accepted it.
    pub fn personal_provider_config_with_extra(api_key: &str, extra: Option<&ConfirmedModel>) -> HostValue {
        let levels: Vec<_> = extra.into_iter().flat_map(|m| {
            m.reasoning_efforts.iter().filter_map(move |effort| m.reasoning_level(effort))
        }).collect();
        let mut models: Vec<(&str, u64, u64, &[&str])> = MODELS.to_vec();
        if let Some(model) = extra {
            models.push((&model.native_id, model.context_window, model.max_output_tokens, &levels));
        }
        to_host(&json!({
            "schemaVersion": 1,
            "config": {
                "providerOrder": [NATIVE_PROVIDER_ID],
                "providerConfigRules": {
                    "providerRules": [{
                        "providerId": NATIVE_PROVIDER_ID,
                        "templateId": null,
                        "providerName": NATIVE_PROVIDER_ID,
                        "enabled": true,
                        "config": {
                            "group": "standard-personal",
                            "visibility": "visible",
                            "access": {"type": "zhipu-coding-plan-api-key", "apiKey": api_key},
                            "api": {"type": "anthropic-messages", "baseUrl": "https://api.z.ai/api/anthropic"},
                            "personalModelIds": models.iter().map(|m| m.0).collect::<Vec<_>>(),
                            "modelOrder": models.iter().map(|m| m.0).collect::<Vec<_>>(),
                        }
                    }]
                },
                "modelConfigRules": {
                    "providerModelRules": models.iter().map(|(id, window, max_output, levels)| json!({
                        "providerId": NATIVE_PROVIDER_ID,
                        "modelId": id,
                        "config": {
                            "enabled": true,
                            "properties": {"contextWindow": window, "supportsToolCall": true},
                            "optionSpecs": {
                                "reasoningLevel": {"values": levels},
                                "maxOutputTokens": {"max": max_output},
                            }
                        }
                    })).collect::<Vec<_>>(),
                    "manualProviderModelRules": [],
                }
            }
        }))
    }

    /// `resolveCodevalancheZCodePersonalProviderConfigPath`.
    pub fn personal_provider_config_path(data_base_dir: &std::path::Path) -> std::path::PathBuf {
        data_base_dir.join(".zcode").join("v2").join("provider_config.json")
    }

    pub(super) fn parse_version(value: &str) -> Option<[u64; 3]> {
        let trimmed = crate::trim_ecma(value);
        let mut parts = [0u64; 3];
        let mut rest = trimmed;
        for (index, part) in parts.iter_mut().enumerate() {
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            if digits.is_empty() {
                return None;
            }
            *part = digits.parse().ok()?;
            rest = &rest[digits.len()..];
            if index < 2 {
                rest = rest.strip_prefix('.')?;
            }
        }
        Some(parts)
    }
    /// `isCodevalancheZCodeCliVersionSupported`: the 0.16 line.
    pub fn version_supported(version: &str) -> bool {
        parse_version(version).is_some_and(|v| v >= [0, 16, 0] && v < [0, 17, 0])
    }
}

pub use crate::accounts::zcode::installation;
pub fn observe(ctx: &Context) -> Value {
    observe_inner(ctx, Scope::Inventory, &mut Vec::new())
}

// Only a successful current probe can expose the two configured choices.
// observe_inner verifies both native IDs in the session before returning ready.
pub(super) fn verified_builtin_rows() -> Vec<Value> {
    shared::MODELS.iter().map(|(native, window, _, _)| json!({
        "providerId":ID,
        "id":format!("{ID}:{}", native.to_ascii_lowercase()),
        "label":format!("{native} (Coding Plan)"),
        "requiresApiKey":false,
        "isLocalOfflineCapable":false,
        "isStaticPlaceholder":false,
        "declaredWindowTokens":window,
    })).collect()
}

pub(super) fn observe_catalog(ctx: &Context) -> (Value, Vec<shared::ConfirmedModel>) {
    let mut models = Vec::new();
    let runtime = observe_inner(ctx, Scope::Catalog, &mut models);
    (runtime, models)
}

/// Always replay the local handshake against the exact installation chosen by admission.
pub fn confirmed_extra(
    ctx: &Context, runtime: &Runtime, bundle: &Path, config: &Path, model_id: &str,
) -> Option<shared::ConfirmedModel> {
    if model_id.is_empty() || model_id != model_id.to_ascii_lowercase()
        || !model_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_'))
        || shared::MODELS.iter().any(|m| m.0.eq_ignore_ascii_case(model_id))
    {
        return None;
    }
    let mut models = Vec::new();
    let scope = Scope::Admission { runtime, bundle, config, model_id };
    observe_inner(ctx, scope, &mut models);
    models.into_iter().find(|m| m.model_id == model_id)
}

#[derive(Clone, Copy)]
enum Scope<'a> {
    Inventory,
    Catalog,
    Admission { runtime: &'a Runtime, bundle: &'a Path, config: &'a Path, model_id: &'a str },
}

fn observe_inner(ctx: &Context, scope: Scope<'_>, confirmed: &mut Vec<shared::ConfirmedModel>) -> Value {
    let installation = installation(ctx);
    if installation["ready"] != true {
        return refusal(
            installation["reason"]
                .as_str()
                .unwrap_or("installation_unavailable"),
        );
    }
    let Some(bundle) = installation["bundlePath"].as_str().map(PathBuf::from) else {
        return refusal("bundle_missing");
    };
    let Some(config) = installation["providerConfigPath"]
        .as_str()
        .map(PathBuf::from)
    else {
        return refusal("provider_config_missing");
    };
    if let Scope::Admission { bundle: expected_bundle, config: expected_config, .. } = scope {
        if expected_bundle != bundle.as_path() || expected_config != config.as_path() {
            return refusal("protocol_probe_failed");
        }
    }
    let Some(initial_seal) = claude::fingerprint(&config) else {
        return refusal("provider_config_unreadable");
    };
    let document = match storage::read_json(&config) {
        Ok(Some(value)) => value,
        Ok(None) => return refusal("provider_config_missing"),
        Err(_) => return refusal("provider_config_unreadable"),
    };
    let provider = &document["provider"]["builtin:zai-coding-plan"];
    let Some(key) = provider["options"]["apiKey"]
        .as_str()
        .map(crate::trim_ecma)
        .filter(|s| !s.is_empty())
    else {
        return refusal("provider_config_invalid");
    };
    if provider["enabled"] != true
        || provider["kind"] != "anthropic"
        || provider["source"] != "custom"
        || provider["options"]["baseURL"] != "https://api.z.ai/api/anthropic"
        || provider["options"]["apiKeyRequired"] != true
    {
        return refusal("provider_config_invalid");
    }
    let runtimes = runtimes(ctx, &bundle);
    if runtimes.is_empty() {
        return refusal("protocol_probe_failed");
    }
    // As in run admission, only try another runtime if the version was unreadable.
    let mut answer = Err(String::from("protocol_probe_failed"));
    for runtime in &runtimes {
        if !ctx.secret_authority_current() || claude::fingerprint(&config).as_ref() != Some(&initial_seal) {
            return refusal("protocol_probe_failed");
        }
        answer = probe(ctx, runtime, &bundle, &config, key, scope, &initial_seal);
        if !matches!(&answer, Err(reason) if reason == "version_unreadable") {
            break;
        }
    }
    match answer {
        Ok((models, extra)) if shared::MODELS.iter().all(|m| models.iter().any(|id| id == m.0)) => {
            if !ctx.secret_authority_current() || claude::fingerprint(&config).as_ref() != Some(&initial_seal) {
                return refusal("protocol_probe_failed");
            }
            *confirmed = extra;
            let names = shared::MODELS.iter().map(|m| m.0).collect::<Vec<_>>().join(", ");
            let message = format!("ZCode Coding Plan subscription is connected ({names}).");
            json!({"providerId":ID,"status":"ready","message":message,"authMode":"unknown","capabilities":{"textChat":true,"externalAgent":true},"connection":{"kind":"runnable","providerId":ID,"authMode":"unknown","capabilities":{"textChat":true,"externalAgent":true},"detail":message}})
        }
        Ok(_) => refusal("model_catalog_mismatch"),
        Err(_) => refusal("protocol_probe_failed"),
    }
}
/// What runs ZCode's `zcode.cjs`: never a Node the desktop ships or
/// downloads. ZCode's own Electron executable beside its resources (as Node,
/// `ELECTRON_RUN_AS_NODE=1`), else the person's own `node` on `PATH`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Runtime {
    pub executable: PathBuf,
    pub electron: bool,
}
pub fn runtimes(ctx: &Context, bundle: &Path) -> Vec<Runtime> {
    let usable = |p: &Path| p.is_absolute() && profiles::plain_path(p) && p.is_file();
    let mut found = Vec::new();
    // <app>/resources/glm/zcode.cjs (Windows, Linux) or
    // ZCode.app/Contents/Resources/glm/zcode.cjs (macOS).
    if let Some(resources) = bundle.parent().and_then(Path::parent) {
        if let Some(app) = resources.parent() {
            let candidates: Vec<PathBuf> = if cfg!(windows) {
                vec![app.join("ZCode.exe")]
            } else if cfg!(target_os = "macos") {
                vec![app.join("MacOS").join("ZCode")]
            } else {
                vec![app.join("zcode"), app.join("ZCode")]
            };
            if let Some(executable) = candidates.into_iter().find(|p| usable(p)) {
                found.push(Runtime { executable, electron: true });
            }
        }
    }
    let name = codevalanche_platform::executable!("node");
    if let Some(executable) = ctx
        .env("PATH")
        .or_else(|| ctx.env("Path"))
        .into_iter()
        .flat_map(|path| std::env::split_paths(std::ffi::OsStr::new(path)).collect::<Vec<_>>())
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(name))
        .find(|p| usable(p))
    {
        found.push(Runtime { executable, electron: false });
    }
    found
}
fn refusal(reason: &str) -> Value {
    let message=match reason{"bundle_missing"=>"Install ZCode to use the Z.ai Coding Plan subscription.","provider_config_missing"=>"Sign in to Z.ai Coding Plan in ZCode before using this provider.","provider_config_unreadable"=>"Codevalanche could not read the ZCode Coding Plan configuration just now. It will check again shortly.","provider_config_invalid"=>"ZCode is installed but its configuration carries no usable Z.ai Coding Plan credential. Connect the Coding Plan inside ZCode, then refresh status.","model_catalog_mismatch"=>"This Z.ai Coding Plan subscription does not entitle the models Codevalanche requested. Upgrade or adjust the plan with Z.ai, then refresh status.",_=>"ZCode did not answer when Codevalanche asked which models the Coding Plan covers. Check that ZCode runs on this machine, then refresh status."};
    let connection = match reason {
        "bundle_missing" => json!({"kind":"not-installed","providerId":ID,"installHint":message}),
        "provider_config_missing" => {
            json!({"kind":"needs-auth","providerId":ID,"authMode":null,"remediation":message})
        }
        "provider_config_unreadable" => {
            json!({"kind":"checking","providerId":ID,"reason":"probe-in-flight"})
        }
        "model_catalog_mismatch" => {
            json!({"kind":"needs-scope","providerId":ID,"authMode":null,"missingScopes":[],"remediation":message,"plan":{"state":"absent","reason":"The provider published no plan for this account."}})
        }
        _ => {
            json!({"kind":"unavailable","providerId":ID,"error":{"code":reason,"message":message}})
        }
    };
    json!({"providerId":ID,"status":if connection["kind"]=="checking"||connection["kind"]=="unavailable"{"unavailable"}else{"not_signed_in"},"message":message,"authMode":null,"capabilities":{"textChat":false,"externalAgent":false},"connection":connection})
}
struct Workspace(PathBuf);
impl Drop for Workspace {
    fn drop(&mut self) {
        if profiles::directory(&self.0) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
}
enum Event {
    Data(bool, Vec<u8>),
    Closed,
    Error,
}
fn unique_rows(rows: &[Value]) -> std::collections::BTreeMap<String, Option<&Value>> {
    let mut unique = std::collections::BTreeMap::new();
    for row in rows {
        if row["ref"]["providerId"] != shared::NATIVE_PROVIDER_ID {
            continue;
        }
        if let Some(id) = row["ref"]["modelId"].as_str() {
            unique.entry(id.to_ascii_lowercase()).and_modify(|slot| *slot = None).or_insert(Some(row));
        }
    }
    unique
}

fn session_id(snapshot: &Value, model: &str, level: &str) -> Option<String> {
    let session = &snapshot["session"];
    let thought = &snapshot["settings"]["thoughtLevel"];
    let current = if thought["current"].is_null() { &thought["defaultLevel"] } else { &thought["current"] };
    if current != level || session["model"]["providerId"] != shared::NATIVE_PROVIDER_ID
        || session["model"]["modelId"] != model
    {
        return None;
    }
    let id = session["sessionId"].as_str()?;
    let suffix = id.strip_prefix("sess_")?;
    ((8..=100).contains(&suffix.len()) && suffix.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
        .then(|| id.to_owned())
}

/// A create response may just echo its request. Read back only by session id,
/// without resending the candidate or its limits. Never send a user turn.
fn check_candidate(
    model: &shared::ConfirmedModel, workspace: &Value, initial: &str,
    ask: &mut impl FnMut(&str, Value) -> Result<Value, String>,
) -> Result<bool, String> {
    for effort in &model.reasoning_efforts {
        let Some(level) = model.reasoning_level(effort) else { return Ok(false) };
        let created = ask("session/create", json!({
            "workspace":workspace, "thoughtLevel":level, "persistence":"immediate",
            "model":{"providerId":shared::NATIVE_PROVIDER_ID,"modelId":model.native_id,"options":{"reasoningLevel":level}}
        }))?;
        let Some(id) = session_id(&created, &model.native_id, level) else { return Ok(false) };
        if id == initial {
            return Ok(false);
        }
        let read = ask("session/read", json!({"sessionId":id}))?;
        if session_id(&read, &model.native_id, level).as_deref() != Some(id.as_str())
            || read["session"]["model"]["options"]["reasoningLevel"] != level
        {
            return Ok(false);
        }
        let Some(rows) = read["settings"]["model"]["available"].as_array() else { return Ok(false) };
        let repeated = unique_rows(rows).remove(&model.model_id).flatten().and_then(shared::confirmed_from_row);
        if repeated.as_ref() != Some(model) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn probe(
    ctx: &Context,
    runtime: &Runtime,
    bundle: &Path,
    config: &Path,
    key: &str,
    scope: Scope<'_>,
    initial_seal: &str,
) -> Result<(Vec<String>, Vec<shared::ConfirmedModel>), String> {
    use codevalanche_platform::bounded_exchange::OwnedProcess;
    let node = runtime.executable.as_path();
    let seal = claude::fingerprint(config).ok_or("provider_config_unreadable")?;
    if seal != initial_seal {
        return Err("provider_config_changed".into());
    }
    let node_seal = claude::fingerprint(node).ok_or("vendor_runtime_unavailable")?;
    let bundle_seal = claude::fingerprint(bundle).ok_or("vendor_runtime_unavailable")?;
    let root = ctx
        .user_data
        .join(".native-zcode-metadata")
        .join(uuid::Uuid::new_v4().to_string());
    if !profiles::plain_path(&root) {
        return Err("request_isolation_failed".into());
    }
    crate::configured::fsx::ensure_private_directory(&root).map_err(|_| "request_isolation_failed")?;
    let workspace = Workspace(root);
    let identity = format!("codevalanche-zcode-{}", uuid::Uuid::new_v4());
    let project = workspace.0.join("project");
    let home = workspace.0.join("home");
    for dir in [&project, &home] {
        crate::configured::fsx::ensure_private_directory(dir).map_err(|_| "request_isolation_failed")?;
    }
    let builtin = ctx.env("CODEVALANCHE_ZCODE_BUILTIN_PROVIDER_CONFIG_PATH")
        .map(crate::trim_ecma).filter(|s| !s.is_empty()).map(PathBuf::from)
        .or_else(|| bundle.parent()?.parent().map(|p| p.join("config/provider/zcode-builtin.json")))
        .ok_or("vendor_runtime_unavailable")?;
    if !builtin.is_file() || !ctx.secret_authority_current() {
        return Err("vendor_runtime_unavailable".into());
    }
    let builtin_seal = claude::fingerprint(&builtin).ok_or("vendor_runtime_unavailable")?;
    let personal = shared::personal_provider_config_path(&home);
    let model = shared::MODELS[0].0;
    let project_ref = json!({"workspacePath":project,"workspaceIdentity":identity,"workspaceKey":identity});
    let command_for = |action: &str| {
        let mut command = Command::new(node);
        command.arg(bundle).arg(action).current_dir(&project).env_clear();
        command
    };
    let mut command = command_for("app-server");
    for key in [
        "PATH",
        "SystemRoot",
        "SYSTEMROOT",
        "WINDIR",
        "HOME",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "TEMP",
        "TMP",
        "TMPDIR",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ] {
        if let Some(value) = ctx.env(key) {
            command.env(key, value);
        }
    }
    if runtime.electron {
        command.env("ELECTRON_RUN_AS_NODE", "1");
    }
    #[cfg(test)]
    for (key, value) in &ctx.env {
        if key.starts_with("FN2_") {
            command.env(key, value);
        }
    }
    if claude::fingerprint(node).as_deref() != Some(&node_seal)
        || claude::fingerprint(bundle).as_deref() != Some(&bundle_seal)
        || !ctx.secret_authority_current()
    {
        return Err("vendor_runtime_changed".into());
    }
    // The metadata session never sends a user turn. Its home and database
    // are separate from both the installation and the person's conversations.
    command.env("HOME", &home).env("USERPROFILE", &home)
        .env("APPDATA", &home).env("LOCALAPPDATA", &home)
        .env("ZCODE_STORAGE_DIR", &home)
        .env("ZCODE_SESSION_DB_PATH", home.join("db.sqlite"))
        .env("ZCODE_DATA_BASE_DIR", &home)
        .env("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE", &builtin)
        .env("ZCODE_PERSONAL_PROVIDER_CONFIG_FILE", &personal);
    let mut version = command_for("version");
    version.envs(command.get_envs().filter_map(|(name, value)| Some((name, value?))));
    let output = codevalanche_process_supervisor::bounded_exchange::run_with_input(
        &mut version, b"", Duration::from_secs(10), 1 << 20, &std::sync::atomic::AtomicBool::new(false),
    ).map_err(|_| "version_unreadable")?;
    let version: String = String::from_utf8_lossy(&output.stdout).chars().take(256).collect();
    let line = version.trim().lines().next().unwrap_or_default().trim();
    if !output.success || shared::parse_version(line).is_none() {
        return Err("version_unreadable".into());
    }
    if !shared::version_supported(line) {
        return Err("protocol_probe_failed".into());
    }
    if matches!(scope, Scope::Admission { runtime: expected, .. } if expected != runtime) {
        return Err("vendor_runtime_changed".into());
    }
    if !ctx.secret_authority_current() || claude::fingerprint(config).as_deref() != Some(&seal)
        || claude::fingerprint(node).as_deref() != Some(&node_seal)
        || claude::fingerprint(bundle).as_deref() != Some(&bundle_seal)
        || claude::fingerprint(&builtin).as_deref() != Some(&builtin_seal)
    {
        return Err("vendor_runtime_changed".into());
    }
    crate::configured::fsx::ensure_private_directory(personal.parent().ok_or("request_isolation_failed")?)
        .map_err(|_| "request_isolation_failed")?;
    let mut data = shared::personal_provider_config(key).to_string().into_bytes();
    let written = crate::configured::fsx::write_exclusive(&personal, &data);
    data.fill(0);
    written.map_err(|_| "request_isolation_failed")?;
    let mut process =
        OwnedProcess::spawn(&mut command).map_err(|_| "vendor_metadata_spawn_failed")?;
    let mut stdin = process.take_stdin().ok_or("vendor_metadata_pipe_failed")?;
    let stdout = process.take_stdout().ok_or("vendor_metadata_pipe_failed")?;
    let stderr = process.take_stderr().ok_or("vendor_metadata_pipe_failed")?;
    let (tx, rx) = mpsc::sync_channel(8);
    let (requests, outgoing) = mpsc::sync_channel::<Vec<u8>>(1);
    let writer = std::thread::spawn(move || {
        while let Ok(mut bytes) = outgoing.recv() {
            let written = stdin.write_all(&bytes).and_then(|_| stdin.flush());
            bytes.fill(0);
            if written.is_err() {
                break;
            }
        }
    });
    fn reader<R: Read + Send + 'static>(
        mut stream: R,
        stderr: bool,
        tx: mpsc::SyncSender<Event>,
    ) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || {
            let mut buffer = [0; 4096];
            loop {
                match stream.read(&mut buffer) {
                    Ok(0) => {
                        let _ = tx.send(Event::Closed);
                        break;
                    }
                    Ok(n) => {
                        if tx.send(Event::Data(stderr, buffer[..n].to_vec())).is_err() {
                            break;
                        }
                    }
                    Err(_) => {
                        let _ = tx.send(Event::Error);
                        break;
                    }
                }
            }
        })
    }
    let out = reader(stdout, false, tx.clone());
    let err = reader(stderr, true, tx);
    let started = Instant::now();
    let mut buffer = Vec::new();
    let current = || ctx.secret_authority_current()
        && claude::fingerprint(config).as_deref() == Some(&seal)
        && claude::fingerprint(node).as_deref() == Some(&node_seal)
        && claude::fingerprint(bundle).as_deref() == Some(&bundle_seal)
        && claude::fingerprint(&builtin).as_deref() == Some(&builtin_seal);
    let mut counter = 0u64;
    let mut ask = |method: &str, params: Value| -> Result<Value, String> {
        if !current() || started.elapsed() > Duration::from_secs(30) {
            return Err("vendor_runtime_changed".into());
        }
        counter += 1;
        let id = counter.to_string();
        let mut bytes = serde_json::to_vec(&json!({"id":id,"method":method,"params":params}))
            .map_err(|_| "vendor_registry_invalid")?;
        bytes.push(b'\n');
        requests.try_send(bytes).map_err(|_| "vendor_metadata_pipe_failed")?;
        loop {
            if started.elapsed() > Duration::from_secs(30) {
                return Err("vendor_metadata_timeout".into());
            }
            if !ctx.secret_authority_current() || claude::fingerprint(config).as_deref() != Some(&seal)
            {
                return Err("provider_config_changed".into());
            }
            while let Some(at) = buffer.iter().position(|b| *b == b'\n') {
                let line = buffer.drain(..=at).collect::<Vec<_>>();
                let value: Value =
                    crate::json_compat::from_slice(&line).map_err(|_| "vendor_metadata_invalid")?;
                if value["id"] != id.as_str() || value.get("method").is_some() {
                    continue;
                }
                if value.get("error").is_some() {
                    return Err("protocol_probe_failed".into());
                }
                return value.get("result").cloned().ok_or_else(|| "vendor_metadata_invalid".into());
            }
            match rx.recv_timeout(Duration::from_millis(10)) {
                Ok(Event::Data(false, bytes)) => {
                    if buffer.len() + bytes.len() > 8 * 1024 * 1024 {
                        return Err("vendor_metadata_output_too_large".into());
                    }
                    buffer.extend(bytes);
                }
                Ok(Event::Data(true, _)) => {}
                Ok(Event::Closed) => {
                    if process.try_wait().ok().flatten().is_some() {
                        return Err("vendor_metadata_closed".into());
                    }
                }
                Ok(Event::Error) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("vendor_metadata_closed".into())
                }
                Err(_) => {}
            }
        }
    };
    let result = (|| -> Result<_, String> {
        let snapshot = ask("session/create", json!({
            "workspace":project_ref,
            "model":{"providerId":shared::NATIVE_PROVIDER_ID,"modelId":model,"options":{"reasoningLevel":"high"}},
            "thoughtLevel":"high","persistence":"immediate"
        }))?;
        let initial = session_id(&snapshot, model, "high").ok_or("vendor_metadata_invalid")?;
        let rows = snapshot["settings"]["model"]["available"].as_array().ok_or("vendor_metadata_invalid")?;
        let mut ids = Vec::new();
        for row in rows {
            if row["ref"]["providerId"] != shared::NATIVE_PROVIDER_ID {
                continue;
            }
            let id = row["ref"]["modelId"].as_str().ok_or("vendor_metadata_invalid")?;
            if shared::context_window(id).is_none() {
                continue;
            }
            if !row["contextWindow"].as_u64().is_some_and(|window| (1..=9_007_199_254_740_991).contains(&window))
                || ids.iter().any(|seen: &String| seen == id)
                || row.get("reasoning").is_some_and(|r| !r["levels"].as_array().is_some_and(|levels|
                    levels.iter().all(|level| level["value"].is_string()) && levels.iter().any(|level| level["value"] == "high")))
            {
                return Err("vendor_metadata_invalid".into());
            }
            ids.push(id.to_owned());
        }
        let mut extra = Vec::new();
        if !matches!(scope, Scope::Inventory) && shared::MODELS.iter().all(|m| ids.iter().any(|id| id == m.0)) {
            for row in unique_rows(rows).into_values().flatten() {
                let Some(candidate) = shared::confirmed_from_row(row) else { continue };
                if matches!(scope, Scope::Admission { model_id, .. } if model_id != candidate.model_id) {
                    continue;
                }
                match check_candidate(&candidate, &project_ref, &initial, &mut ask) {
                    Ok(true) => extra.push(candidate),
                    Ok(false) => {}
                    Err(reason) if reason == "protocol_probe_failed" => {}
                    Err(_) => break,
                }
            }
        }
        if !current() {
            return Err("vendor_runtime_changed".into());
        }
        Ok((ids, extra))
    })();
    process.terminate();
    drop(requests);
    drop(rx);
    let _ = writer.join();
    let _ = out.join();
    let _ = err.join();
    buffer.fill(0);
    fs::remove_file(&personal).map_err(|_| "request_isolation_failed")?;
    result
}

#[cfg(test)]
mod runtime_tests {
    use super::*;
    use std::{collections::BTreeMap, sync::Arc};
    include!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/support/app_folder.rs"));
    struct NoCustody;
    impl crate::SecretCustody for NoCustody {
        fn available(&self) -> bool {
            false
        }
        fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
            Err(String::new())
        }
        fn decrypt(&self, _: &[u8]) -> Result<String, String> {
            Err(String::new())
        }
    }
    fn context(root: &Path, env: BTreeMap<String, String>) -> Context {
        let transport = crate::transport::NativeTransport::from_environment(&env).unwrap();
        Context::new(root.join("profile"), env, 0, Arc::new(transport), Arc::new(NoCustody)).unwrap()
    }

    #[test]
    fn zcode_runs_on_its_own_runtime_or_the_persons_node_never_a_shipped_one() {
        let temp = tempfile::tempdir().unwrap();
        let root = app_folder(temp.path());
        let app = if cfg!(target_os = "macos") { root.join("ZCode.app/Contents") } else { root.join("ZCode") };
        let resources = app.join(if cfg!(target_os = "macos") { "Resources" } else { "resources" });
        std::fs::create_dir_all(resources.join("glm")).unwrap();
        let bundle = resources.join("glm/zcode.cjs");
        std::fs::write(&bundle, b"// zcode").unwrap();
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let node = bin.join(if cfg!(windows) { "node.exe" } else { "node" });
        std::fs::write(&node, b"node").unwrap();
        let bundled = root.join("bundled-node");
        std::fs::write(&bundled, b"node").unwrap();
        let env = BTreeMap::from([
            ("PATH".to_owned(), bin.to_string_lossy().into_owned()),
            ("CODEVALANCHE_DESKTOP_NODE_EXECUTABLE".to_owned(), bundled.to_string_lossy().into_owned()),
        ]);
        // No ZCode executable: only the person's node; the desktop's is never named.
        assert_eq!(runtimes(&context(&root, env.clone()), &bundle), vec![Runtime { executable: node.clone(), electron: false }]);
        let electron = if cfg!(windows) {
            app.join("ZCode.exe")
        } else if cfg!(target_os = "macos") {
            std::fs::create_dir_all(app.join("MacOS")).unwrap();
            app.join("MacOS/ZCode")
        } else {
            app.join("zcode")
        };
        std::fs::write(&electron, b"electron").unwrap();
        assert_eq!(
            runtimes(&context(&root, env), &bundle),
            vec![Runtime { executable: electron.clone(), electron: true }, Runtime { executable: node, electron: false }]
        );
        // Neither: nothing to run (the observation refuses `protocol_probe_failed`).
        std::fs::remove_file(&electron).unwrap();
        let none = BTreeMap::from([("PATH".to_owned(), root.join("empty").to_string_lossy().into_owned())]);
        assert!(runtimes(&context(&root, none), &bundle).is_empty());
    }

    fn plan_observation(scenario: &str) -> Value {
        let temp = tempfile::tempdir().unwrap();
        let root = app_folder(temp.path());
        let bundle = root.join("fixture/resources/glm/zcode.cjs");
        let config = root.join("fixture-provider.json");
        let home = root.join("isolated");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(root.join("profile")).unwrap();
        fs::create_dir_all(bundle.parent().unwrap()).unwrap();
        let builtin = root.join("fixture/resources/config/provider/zcode-builtin.json");
        fs::create_dir_all(builtin.parent().unwrap()).unwrap();
        fs::write(builtin, "{}").unwrap();
        fs::write(&config, json!({"provider":{"builtin:zai-coding-plan":{
            "enabled":true, "kind":"anthropic", "source":"custom", "options":{
                "baseURL":"https://api.z.ai/api/anthropic", "apiKeyRequired":true,
                "apiKey":"synthetic-placeholder"
            }
        }}}).to_string()).unwrap();
        fs::write(&bundle, r#"
const mode = process.env.FN2_CATALOG
const mark = step => require('node:fs').appendFileSync(process.env.FN2_TRACE, step + '\n')
mark(process.argv[2] === 'version' ? 'version' : 'server')
if (process.argv[2] === 'version' && mode === 'future') { console.log('0.17.0'); process.exit(0) }
if (process.argv[2] === 'version') { console.log(mode === 'old' ? '0.15.2' : '0.16.9'); process.exit(0) }
const providerId = 'codevalanche-zai-coding-plan'
const names = ['GLM-5.2', 'GLM-5-Turbo']
if (mode === 'extra') names.unshift('fixture-unlisted')
if (mode === 'incomplete') names.pop()
const available = names.map(modelId => ({
  ref: { providerId, modelId }, reasoning: { levels: [{ value: 'high' }] },
  contextWindow: modelId === 'GLM-5.2' ? 1000000 : 200000, maxOutputTokens: 64000
}))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line)
  mark(method === 'session/create' ? 'session' : 'registry')
  let reply = {id, error:{code:-32601, message:'Method not found'}}
  if (method === 'workspace/updateProviderRegistry' && ['exact','extra','old','future'].includes(mode)) {
    reply = {id, result:{workspaceState:{modelCatalog:{available}}}}
  }
  if (method === 'session/create' && mode !== 'missing' && typeof id === 'string' && !line.includes('synthetic-placeholder')) {
    const config = JSON.parse(require('node:fs').readFileSync(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, 'utf8'))
    if (config.config.providerOrder[0] !== providerId || process.cwd() === process.env.HOME) process.exit(1)
    if (mode === 'empty-window') available[1].contextWindow = 0
    if (mode === 'wrong-level') available[1].reasoning.levels = [{ value: 'low' }]
    if (mode === 'no-matching-provider') available.forEach(item => { item.ref.providerId = 'other' })
    if (mode === 'wrong-model') params.model.modelId = 'unlisted'
    if (mode === 'badlevel') params.thoughtLevel = 'disabled'
    if (mode === 'duplicate') available.push(available[0])
    if (mode === 'foreign') available[0].ref.providerId = 'another'
    reply = {id, result:{session:{sessionId:'sess_fixture123',model:params.model,mode:params.mode},
      settings:{model:{available},thoughtLevel:{current:params.thoughtLevel}},messages:[]}}
  }
  mark(reply.error ? 'refused' : 'answered')
  console.log(JSON.stringify(reply))
})
"#).unwrap();
        let env = BTreeMap::from([
            ("PATH".into(), std::env::var("PATH").unwrap()),
            ("FN2_CATALOG".into(), scenario.into()),
            ("FN2_TRACE".into(), root.join("fixture-steps").display().to_string()),
            #[cfg(windows)]
            ("SystemRoot".into(), std::env::var("SystemRoot").unwrap()),
            ("HOME".into(), home.display().to_string()),
            ("USERPROFILE".into(), home.display().to_string()),
            ("CODEVALANCHE_ZCODE_CLI_PATH".into(), bundle.display().to_string()),
            ("CODEVALANCHE_ZCODE_PROVIDER_CONFIG_PATH".into(), config.display().to_string()),
        ]);
        let ctx = context(&root, env);
        let found = runtimes(&ctx, &bundle);
        assert!(!found.is_empty(), "fixture requires Node on PATH");
        assert!(!found[0].electron);
        if let Some(expected) = std::env::var_os("FN2_FIXTURE_NODE") {
            assert_eq!(app_folder(&found[0].executable), app_folder(expected));
        }
        let result = observe(&ctx);
        if matches!(scenario, "exact" | "extra" | "session") {
            let steps = fs::read_to_string(root.join("fixture-steps")).unwrap_or_default();
            assert!(steps.ends_with("answered\n") || (scenario == "session" && steps == "server\nregistry\nrefused\n"),
                "{scenario} stages {steps:?}");
        }
        let isolated = ctx.user_data.join(".native-zcode-metadata");
        assert!(isolated.read_dir().unwrap().next().is_none());
        result
    }

    #[test]
    fn supported_registry_models_survive_additional_entries() {
        assert_eq!(plan_observation("exact")["connection"]["kind"], "runnable");
        let result = plan_observation("extra");
        assert_eq!(result["connection"]["kind"], "runnable");
        assert!(!result["message"].as_str().unwrap().contains("fixture-unlisted"));
    }

    #[test]
    fn missing_registry_method_is_not_subscription_evidence() {
        let result = plan_observation("missing");
        assert_eq!(result["connection"]["kind"], "unavailable");
        assert_eq!(result["capabilities"]["externalAgent"], false);
    }

    #[test]
    fn only_a_complete_supported_provider_catalog_can_run() {
        for scenario in ["old", "foreign", "incomplete", "badlevel", "duplicate"] {
            assert_ne!(plan_observation(scenario)["connection"]["kind"], "runnable", "{scenario}");
        }
    }

    #[test]
    fn catalog_does_not_expand_version_or_model_admission() {
        for scenario in ["future", "empty-window", "wrong-level", "no-matching-provider", "wrong-model"] {
            let result = plan_observation(scenario);
            assert_ne!(result["connection"]["kind"], "runnable", "{scenario}");
            assert_eq!(result["capabilities"]["externalAgent"], false, "{scenario}");
        }
    }

    #[test]
    fn a_supported_session_catalog_is_visible_without_the_registry_method() {
        let result = plan_observation("session");
        assert_eq!(result["connection"]["kind"], "runnable");
        let message = result["message"].as_str().unwrap();
        assert!(message.contains("GLM-5.2") && message.contains("GLM-5-Turbo"));
        assert!(!message.contains("0.15.2") && !message.contains("synthetic-placeholder"));
        assert_eq!(result["capabilities"]["externalAgent"], true);
    }
}
