//! What a run needs from the models owner before it may launch: admission of
//! an external local server choice (`codevalancheDesktopLocalServerNativeLaunch.ts`)
//! and the provider's activation (`resolveCodevalancheDesktopLiveExternalAgentExecutionAuthority`).
use super::{
    evidence::Settings,
    native_protocol::{self, wire},
};
use crate::{trim_ecma, Context};
use serde_json::Value;
use std::time::{Duration, Instant};

/// Codex requires a named env key even for an unauthenticated local server.
pub const TOKEN: &str = "codevalanche-local-no-auth";
/// `CODEVALANCHE_LOCAL_SERVER_ADMISSION_DEADLINE_MS`.
const DEADLINE: Duration = Duration::from_millis(5000);
const TIMEOUT: &str = "The selected local server did not answer within the admission deadline. It may still be starting or loading a model; nothing was concluded about what it supports.";
const UNREACHABLE: &str = "The configured local server could not be reached or its response was invalid.";

/// Why a local server did not admit the run, with the incumbent's code and words.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Refusal {
    pub reason: String,
    pub code: String,
    pub message: String,
}

fn refusal(reason: &str, code: &str, message: &str) -> Refusal {
    Refusal { reason: reason.into(), code: code.into(), message: message.into() }
}

/// A server that listed the exact model and confirmed the protocol.
#[derive(Clone, Debug)]
pub struct LocalLaunch {
    /// The endpoint as Settings or the environment declared it.
    pub base_url: String,
    /// `<base>/v1`: where the inventory and the protocol answered.
    pub api_root: String,
    pub token: &'static str,
    window: Option<u64>,
    observed: Instant,
}

impl LocalLaunch {
    /// `projectCodevalancheLocalServerCapacity(...).effectiveWindowTokens`:
    /// the loaded window when the reading is for this exact endpoint (as the
    /// harness is told it) and no older than one admission deadline.
    pub fn effective_window(&self, harness_base: &str) -> Option<u64> {
        let endpoint = url::Url::parse(harness_base).ok().map(|parsed| {
            let mut endpoint = parsed.as_str().trim_end_matches('/').to_owned();
            if !endpoint.ends_with("/v1") {
                endpoint.push_str("/v1");
            }
            endpoint
        });
        (endpoint.as_deref() == Some(self.api_root.as_str()) && self.observed.elapsed() <= DEADLINE)
            .then_some(self.window)
            .flatten()
    }
}

fn definitions() -> Vec<Value> {
    crate::json_compat::from_str(include_str!("shipped-catalog.json"))
        .ok()
        .and_then(|catalog| catalog["providers"].as_array().cloned())
        .unwrap_or_default()
}

/// The provider's row as Node's settings reader gives it: a provider the file
/// does not hold keeps its shipped default.
fn provider_row(settings: &Settings, id: &str) -> Option<Value> {
    if settings.configured(id) {
        return Some(settings.config(id));
    }
    crate::defaults::desktop_settings()["providers"]
        .as_array()?
        .iter()
        .find(|row| row["providerId"] == id)
        .cloned()
}

fn declared(ctx: &Context) -> bool {
    ["CODEVALANCHE_DESKTOP_SETTINGS_PATH", "CODEVALANCHE_DESKTOP_USER_DATA_DIR"]
        .iter()
        .any(|name| ctx.env(name).is_some_and(|value| !trim_ecma(value).is_empty()))
}

/// `validateCodevalancheDesktopProviderBaseUrlOverride` for a local provider.
fn override_invalid(text: &str) -> bool {
    let trimmed = trim_ecma(text);
    if trimmed.is_empty() {
        return false;
    }
    let Ok(parsed) = url::Url::parse(trimmed) else { return true };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return true;
    }
    let host = parsed.host_str().unwrap_or("").trim().to_lowercase();
    let host = host.strip_prefix('[').unwrap_or(&host);
    let host = host.strip_suffix(']').unwrap_or(host);
    if host == "localhost" || host == "::1" || host == "0:0:0:0:0:0:0:1" {
        return false;
    }
    let octets = host.split('.').collect::<Vec<_>>();
    let decimal = |part: &&str| {
        !part.is_empty() && part.len() <= 3 && part.bytes().all(|b| b.is_ascii_digit()) && part.parse::<u32>().is_ok_and(|n| n <= 255)
    };
    !(octets.len() == 4 && octets.iter().all(decimal) && octets[0] == "127")
}

/// `resolveCodevalancheDesktopLocalAiBaseUrlForInvocation`: Settings are re-read
/// per invocation, and a declared-but-unreadable configuration fails closed.
fn endpoint(ctx: &Context, driver: &str) -> Option<String> {
    let (key, default) = match driver {
        "lmstudio" => ("CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL", "http://127.0.0.1:1234"),
        "openai-compatible-local" => ("CODEVALANCHE_DESKTOP_OPENAI_COMPATIBLE_LOCAL_BASE_URL", "http://127.0.0.1:8080"),
        _ => return None,
    };
    let fallback = ctx
        .env(key)
        .map(trim_ecma)
        .filter(|value| !value.is_empty() && !override_invalid(value))
        .unwrap_or(default)
        .to_owned();
    if !declared(ctx) {
        return Some(fallback);
    }
    let settings = Settings::load(ctx);
    if !settings.ready {
        return None;
    }
    let config = provider_row(&settings, driver)?;
    if config["enabled"] != true {
        return None;
    }
    match config["baseUrlOverride"].as_str().map(trim_ecma).filter(|value| !value.is_empty()) {
        Some(over) if override_invalid(over) => None,
        Some(over) => Some(over.to_owned()),
        None => Some(fallback),
    }
}

/// `buildCodevalancheCodexLocalEngineBaseUrl` for the loopback server.
fn api_root(base: &str) -> Option<String> {
    let trimmed = trim_ecma(base).trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let parsed = url::Url::parse(trimmed).ok()?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return None;
    }
    Some(if trimmed.ends_with("/v1") { trimmed.to_owned() } else { format!("{trimmed}/v1") })
}

fn unavailable(deadline: Instant) -> (&'static str, &'static str, &'static str) {
    if Instant::now() >= deadline {
        ("timeout", "local_server_timeout", TIMEOUT)
    } else {
        ("transport_failed", "local_server_unavailable", UNREACHABLE)
    }
}

/// A positive safe integer, as JavaScript's `Number.isSafeInteger` reads it.
fn safe_positive(value: &Value) -> Option<u64> {
    value
        .as_f64()
        .filter(|n| n.fract() == 0.0 && *n > 0.0 && *n <= 9_007_199_254_740_991.0)
        .map(|n| n as u64)
}

/// Optional metadata uses the admitted origin, path prefix and remaining
/// admission budget. Missing metadata must not change the protocol verdict.
fn supplemental_window(
    ctx: &Context,
    scope: &str,
    api_root: &str,
    driver: &str,
    model: &str,
    single_model: bool,
    deadline: Instant,
) -> Option<u64> {
    let path = match driver {
        "lmstudio" => "api/v0/models",
        "openai-compatible-local" => "props",
        _ => return None,
    };
    let base = api_root.strip_suffix("/v1")?;
    let reply = wire(
        ctx,
        format!("{scope}\0{path}"),
        "GET",
        format!("{base}/{path}"),
        Value::Null,
        deadline.min(Instant::now() + Duration::from_secs(1)),
    )?;
    if !(200..300).contains(&reply.status) {
        return None;
    }
    if driver == "lmstudio" {
        let mut loaded = reply.body["data"].as_array()?.iter().filter(|row| {
            row["id"].as_str() == Some(model) && row["state"] == "loaded"
        });
        let row = loaded.next()?;
        return loaded.next().is_none().then(|| safe_positive(&row["loaded_context_length"])).flatten();
    }
    // llama.cpp reports a per-slot window. A server-wide value cannot
    // identify one of several models unless the alias names it explicitly.
    match reply.body.get("model_alias") {
        Some(alias) if alias.as_str() != Some(model) => return None,
        None if !single_model => return None,
        _ => {}
    }
    safe_positive(&reply.body["default_generation_settings"]["n_ctx"])
        .or_else(|| safe_positive(&reply.body["n_ctx"]))
}

/// Metadata-only admission of `model` on `driver` for `protocol` (`responses`
/// for Codex, `messages` for Claude Code).
pub fn local_server_launch(ctx: &Context, driver: &str, model: &str, protocol: &str) -> Result<LocalLaunch, Refusal> {
    let explicit = match driver {
        "lmstudio" => ctx.env("CODEVALANCHE_DESKTOP_LMSTUDIO_BASE_URL"),
        _ => ctx.env("CODEVALANCHE_DESKTOP_OPENAI_COMPATIBLE_LOCAL_BASE_URL"),
    };
    if explicit.is_some_and(override_invalid) {
        return Err(refusal(
            "endpoint_invalid",
            "local_server_endpoint_invalid",
            "The declared local endpoint is invalid; the default server was not substituted.",
        ));
    }
    let Some((base_url, api_root)) = endpoint(ctx, driver).and_then(|base| api_root(&base).map(|root| (base, root))) else {
        return Err(refusal(
            "endpoint_unavailable",
            "local_server_endpoint_unavailable",
            "The selected local server is disabled or its configured endpoint is unavailable.",
        ));
    };
    let parsed = url::Url::parse(&api_root).map_err(|_| {
        refusal("endpoint_unavailable", "local_server_endpoint_unavailable", "The selected local server is disabled or its configured endpoint is unavailable.")
    })?;
    if !parsed.username().is_empty()
        || !parsed.password().unwrap_or("").is_empty()
        || !parsed.query().unwrap_or("").is_empty()
        || !parsed.fragment().unwrap_or("").is_empty()
    {
        return Err(refusal(
            "endpoint_invalid",
            "local_server_endpoint_invalid",
            "The local server endpoint must not contain credentials, a query, or a fragment.",
        ));
    }
    let deadline = Instant::now() + DEADLINE;
    let scope = format!("{}\0{driver}\0{api_root}", ctx.user_data.display());
    // The inventory is read every time: it is the exact-model check, which no
    // memory may answer, and the generation the remembered verdict is scoped to.
    let Some(inventory) = wire(ctx, format!("{scope}\0models"), "GET", format!("{api_root}/models"), Value::Null, deadline) else {
        let (reason, code, message) = unavailable(deadline);
        return Err(refusal(reason, code, message));
    };
    if !(200..300).contains(&inventory.status) {
        return Err(match inventory.status {
            401 | 403 => refusal(
                "auth_required",
                "local_server_authentication_required",
                "This local server requires authentication that this connection has not supplied.",
            ),
            408 | 425 | 429 | 500.. => {
                refusal("temporarily_unavailable", "local_server_unavailable", "The selected local server did not return its model inventory.")
            }
            _ => refusal("protocol_mismatch", "local_server_unavailable", "The selected local server did not return its model inventory."),
        });
    }
    // `(await models.json()).data ?? []`: invalid JSON, `null`, a non-list `data`
    // and a `null` row all throw there; any other value simply has no models.
    let observed = Instant::now();
    let rows = match &inventory.body {
        Value::Null => None,
        Value::Object(object) => match object.get("data") {
            None | Some(Value::Null) => Some(Vec::new()),
            Some(Value::Array(rows)) => Some(rows.clone()),
            Some(_) => None,
        },
        _ => Some(Vec::new()),
    }
    .filter(|rows| rows.iter().all(|row| !row.is_null()));
    let Some(rows) = rows else {
        return Err(refusal("transport_failed", "local_server_unavailable", UNREACHABLE));
    };
    let ids = rows.iter().filter_map(|row| row["id"].as_str()).filter(|id| !id.is_empty()).map(str::to_owned).collect::<Vec<_>>();
    if !ids.iter().any(|id| id == model) {
        return Err(refusal("model_absent", "local_server_model_unavailable", "The exact selected model is no longer offered by this local server."));
    }
    let generation = native_protocol::fingerprint(&ids);
    let Some(verdict) = native_protocol::verdict(ctx, &scope, &api_root, protocol, &generation, deadline) else {
        let (reason, code, message) = unavailable(deadline);
        return Err(refusal(reason, code, message));
    };
    let text = |name: &str| verdict[name].as_str().unwrap_or("").to_owned();
    if verdict["kind"] != "confirmed" {
        // An unsettled answer names why; a settled refusal names its kind.
        let reason = if verdict["kind"] == "unsettled" { text("reason") } else { text("kind") };
        return Err(Refusal { reason, code: text("code"), message: text("message") });
    }
    let window = rows.iter().find(|row| row["id"].as_str() == Some(model)).and_then(|row| {
        safe_positive(&row["loaded_context_length"])
            .or_else(|| safe_positive(&row["codevalanche"]["contextWindowTokens"]))
            .or_else(|| {
                if driver == "openai-compatible-local" {
                    safe_positive(&row["max_model_len"])
                } else {
                    None
                }
            })
    }).or_else(|| supplemental_window(ctx, &scope, &api_root, driver, model, ids.len() == 1, deadline));
    Ok(LocalLaunch { base_url, api_root, token: TOKEN, window, observed })
}

/// `"auto" | "enabled" | "disabled"` as Settings gives it to `provider_id`, or
/// `None` when Settings are unavailable or do not hold the provider.
pub fn provider_activation(ctx: &Context, provider_id: &str) -> Option<&'static str> {
    if !declared(ctx) {
        return None;
    }
    let definitions = definitions();
    let settings = Settings::load(ctx);
    if !settings.ready {
        return None;
    }
    let config = provider_row(&settings, provider_id)?;
    let kind = definitions.iter().find(|definition| definition["id"] == provider_id).and_then(|definition| definition["kind"].as_str());
    Some(match config["activation"].as_str() {
        Some("auto") => "auto",
        Some("enabled") => "enabled",
        Some("disabled") => "disabled",
        _ if kind == Some("remote_subscription") && config["enabled"] != true => "auto",
        _ if config["enabled"] == true => "enabled",
        _ => "disabled",
    })
}

/// The refusal a live run gets when its provider is not enabled
/// (`resolveCodevalancheDesktopLiveExternalAgentExecutionAuthority`): the code
/// and the words, or `None` when the provider's activation lets the run through
/// (or no catalog provider is named).
pub fn activation_refusal(ctx: &Context, provider_id: &str) -> Option<(&'static str, &'static str)> {
    if !definitions().iter().any(|definition| definition["id"] == provider_id) {
        return None;
    }
    match provider_activation(ctx, provider_id) {
        None => Some(("provider_settings_unavailable", "Provider settings are unavailable. Restore Settings and try again.")),
        Some("disabled") => Some(("provider_disabled", "This provider is disabled in Settings. Enable it before running this model.")),
        Some(_) => None,
    }
}
