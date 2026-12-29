//! The text-model route: `invokeTextModelWithUsage` (`lib/ai/textModels.ts`),
//! the one seam every text caller passes. In the order Node runs it:
//!
//! 1. `validateTextModelInvocation`: the provider a model id names, the
//!    reasoning-effort rule of that provider, the billing mode the id implies.
//! 2. `withCodevalancheConnectionRunCredentials`: the connection's lease,
//!    captured once and held for the whole call.
//! 3. `assertCodevalancheDesktopSecretAuthorityCurrent`, for every provider that
//!    is not a local one.
//! 4. the provider.
//!
//! Native providers: `openai-compatible-cloud` (a managed endpoint), `anthropic`
//! (Anthropic's own API, [`anthropic`]), `zai`
//! (Z.ai BYOK over its Anthropic-shape endpoint, [`zai`]) and the loud refusal
//! Node gives `anthropic-cli`, which runs only through its native agent runtime
//! ([`claude_cli`]). A model id that names another provider is validated
//! exactly as Node does and then answers [`RouteError::Unavailable`] with the
//! provider's id: nothing here imitates a provider that is not ported. The
//! spend ledger around the seam (`invokeTextModelWithUsageLedger`) is not part
//! of it; the log and usage events of the seam itself are ([`events`]).
use crate::{
    cancellation::Cancellation,
    compatible_cloud::{self, Provider, TextError, TextResult},
    connections_runtime::{legacy_alias, RunLease, RuntimeAuthority},
    trim_ecma, Context,
};
use serde_json::Value;
use std::sync::Arc;
use std::time::Instant;

mod anthropic;
mod chat_family;
mod chat_family_contract;
mod claude_cli;
mod grok;
mod openai;
pub mod events;
#[cfg(feature = "gemini")]
mod gemini;
mod retry;
mod zai;
mod zai_contract;
mod zai_plan;
pub mod zai_plan_server;

pub use chat_family::FamilyFailure;
pub use events::{redact_like_the_log, CallIdentity, EventRecord, TextEvents, TextUsageSink, UsageEntry};
pub use zai::ProviderFailure;
pub use zai_plan::{ChannelError, Spawn, ZcodeChannel, ZcodeLauncher};

/// The product's diagnostic text pipeline (`redactCodevalancheDiagnosticTextStrict`): paths, addresses,
/// credentials of every shape. The host that owns it hands it over; a provider's error text that a
/// person can read passes through it.
pub trait DiagnosticRedaction: Send + Sync {
    fn strict(&self, text: &str) -> String;
}

/// What a used-up subscription window carries: the provider, model, when it
/// resets and the code the provider gave. The prompt was not accepted and no
/// output was produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubscriptionQuota {
    pub provider: &'static str,
    pub model_id: String,
    pub auth_route: &'static str,
    pub reset_at: Option<String>,
    pub rate_limit_type: Option<String>,
}

const LOCAL_NOT_INSTALLED: &str = "Local AI runtime is not installed in this server process, so local models cannot run the agent loop here. Select a cloud model or restart Codevalanche.";
const STALE_AUTHORITY: &str = "Codevalanche credential authority is stale or revoked; remote model invocation was blocked.";

/// How the route refused or failed. `Invalid` and `Stale` carry Node's own
/// message; `Text` is the provider's code or its partial output.
#[derive(Debug)]
pub enum RouteError {
    /// `TextModelInvocationValidationError`.
    Invalid(String),
    /// `CodevalancheDesktopSecretAuthorityError`.
    Stale,
    /// A provider with no native route yet.
    Unavailable(&'static str),
    /// A provider's typed error (`ZaiTextModelRuntimeError`, `TextModelProviderError`).
    Provider(ProviderFailure),
    /// A typed error of the chat-completions family (`MoonshotChatCompletionsError` and its siblings).
    Family(FamilyFailure),
    Text(TextError),
    /// A subscription window that is used up (`CodevalancheSubscriptionQuotaExhaustedError`).
    Quota(SubscriptionQuota),
}
impl RouteError {
    /// The message Node's error carries (what a caller prints or maps).
    pub fn message(&self) -> String {
        match self {
            Self::Invalid(message) => message.clone(),
            Self::Stale => STALE_AUTHORITY.into(),
            Self::Unavailable(provider) => format!("text_provider_unavailable:{provider}"),
            Self::Provider(failure) => failure.message.clone(),
            Self::Family(failure) => failure.message.clone(),
            Self::Text(TextError::Code(code)) => code.clone(),
            Self::Text(TextError::Aborted) => "Operation aborted.".into(),
            Self::Text(TextError::Partial { .. }) => "TEXT_MODEL_PARTIAL_OUTPUT".into(),
            Self::Quota(_) => "subscription_quota_exhausted".into(),
        }
    }
}

/// `SUPPORTED_AI_PROVIDER_IDS`.
const PROVIDERS: [&str; 14] = [
    "gemini", "grok", "openai", "anthropic", "anthropic-cli", "zai", "zai-plan", "moonshot", "meta", "deepseek", "creator-local", "lmstudio", "openai-compatible-local",
    "openai-compatible-cloud",
];
const LOCAL: [&str; 3] = ["creator-local", "lmstudio", "openai-compatible-local"];

/// `resolveCodevalancheProviderDriverAlias`, from the one registry: canonical
/// id, `claude`, `claude-cli`, `codevalanche-local`.
fn driver(prefix: &str) -> Option<&'static str> {
    crate::harness::driver_alias(prefix)
}

fn unsupported(normalized: &str) -> RouteError {
    let provider = normalized.find(':').map(|at| &normalized[..at]).filter(|name| !name.is_empty());
    RouteError::Invalid(match provider {
        Some(name) => format!("Text model provider \"{name}\" is not supported by the generic text runtime."),
        None => format!("Text model id \"{}\" does not identify a supported provider.", if normalized.is_empty() { "(empty)" } else { normalized }),
    })
}

/// `resolveTextModelProviderId`.
pub fn resolve_provider(model_id: &str) -> Result<&'static str, RouteError> {
    let normalized = trim_ecma(model_id).to_lowercase();
    if matches!(normalized.as_str(), "auto" | "codevalanche-auto") {
        return Err(RouteError::Invalid("Auto model routing must resolve to a concrete supported model before text invocation.".into()));
    }
    if let Some(at) = normalized.find(':') {
        let (prefix, model) = (&normalized[..at], &normalized[at + 1..]);
        let Some(id) = driver(prefix) else { return Err(unsupported(&normalized)) };
        if model.is_empty() {
            return Err(unsupported(&normalized));
        }
        // The canonical CLI id keeps its native-agent route; only the legacy `claude:` spelling reaches text.
        if id == "anthropic-cli" && !normalized.starts_with("claude:") {
            return Err(unsupported(&normalized));
        }
        return PROVIDERS.iter().find(|known| **known == id).copied().ok_or_else(|| unsupported(&normalized));
    }
    let bare = normalized.as_str();
    if bare.starts_with("glm-") {
        Ok("zai")
    } else if ["gpt-", "chatgpt-", "o1", "o3", "o4"].iter().any(|start| bare.starts_with(start)) {
        Ok("openai")
    } else if bare.starts_with("claude-") {
        Ok("anthropic")
    } else if bare.starts_with("gemini-") {
        Ok("gemini")
    } else {
        Err(unsupported(&normalized))
    }
}

/// `classifyCodevalancheModelSelection`, the `qualified` arm: the driver a
/// `driver:model` id names and the model, kept byte for byte.
fn classify(value: &str) -> Option<(&'static str, String)> {
    let trimmed = trim_ecma(value);
    if matches!(trimmed.to_lowercase().as_str(), "auto" | "codevalanche-auto") {
        return None;
    }
    let at = trimmed.find(':')?;
    let id = driver(&trimmed[..at])?;
    let model = &trimmed[at + 1..];
    (!model.is_empty()).then(|| (id, model.to_owned()))
}

/// The provider's reasoning-effort rule (`assertTextModelInvocationSelection`).
fn effort_rule(provider: &'static str, options: &Value) -> Result<(), RouteError> {
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let effort = options.get("reasoningEffort").and_then(Value::as_str);
    match provider {
        "zai" | "zai-plan" => {
            let max = options.get("maxOutputTokens").filter(|value| !value.is_null());
            return zai_contract::reasoning_body(model_id, provider, effort, max).map(drop).map_err(RouteError::Invalid);
        }
        "anthropic-cli" => return claude_cli::normalize_effort(model_id, effort).map(drop).map_err(RouteError::Invalid),
        _ => {}
    }
    let Some(effort) = effort else { return Ok(()) };
    let high = matches!(effort, "max" | "ultra");
    let refused = match provider {
        "anthropic" | "grok" | "moonshot" | "meta" | "deepseek" => Some(format!("{provider}_reasoning_effort_unsupported:{effort}")),
        "gemini" | "openai" if high => Some(format!("{provider}_reasoning_effort_unsupported:{effort}")),
        provider if LOCAL.contains(&provider) && high => Some(format!("local_reasoning_effort_unsupported:{provider}:{effort}")),
        _ => None,
    };
    refused.map_or(Ok(()), |message| Err(RouteError::Invalid(message)))
}

/// The billing mode the provider catalog gives a provider
/// (`resolveCodevalancheDesktopAiProviderBillingMode`): the CLI and the Coding
/// Plan are subscriptions, the local runtimes cost nothing per call, the rest
/// are metered.
fn billing_mode(provider: &str) -> &'static str {
    match provider {
        "anthropic-cli" | "zai-plan" => "subscription",
        provider if LOCAL.contains(&provider) => "local",
        _ => "metered_api",
    }
}

/// `validateTextModelInvocation`: pure, before any credential, network or process work.
pub fn validate(options: &Value) -> Result<&'static str, RouteError> {
    let provider = resolve_provider(options.get("modelId").and_then(Value::as_str).unwrap_or_default())?;
    effort_rule(provider, options)?;
    // `resolveCodevalancheAiBillingMode`: the catalog's mode is the authority; a caller that names another is refused.
    let authoritative = billing_mode(provider);
    if let Some(given) = options.get("billingMode").and_then(Value::as_str).filter(|mode| !mode.is_empty() && *mode != authoritative) {
        return Err(RouteError::Invalid(format!("codevalanche_ai_billing_mode_authority_mismatch:{given}:{authoritative}")));
    }
    Ok(provider)
}

/// What the call captured for the provider (`withCodevalancheConnectionRunCredentials`).
#[derive(Clone)]
pub(crate) enum Scope {
    /// A provider with no credential connection.
    Detached,
    /// The provider's ambient environment key: no stored default.
    Ambient,
    Lease(RunLease),
}

/// The providers that take a credential connection (`CODEVALANCHE_CONNECTION_CREDENTIAL_PROVIDER_IDS`, those this route knows).
const CREDENTIAL: [&str; 9] = ["anthropic", "openai", "gemini", "deepseek", "grok", "zai", "moonshot", "meta", compatible_cloud::FAMILY];

pub struct TextModels {
    context: Context,
    authority: Arc<RuntimeAuthority>,
    cloud: Provider,
    events: Option<Arc<dyn TextEvents>>,
    usage: Option<Arc<dyn TextUsageSink>>,
    zcode: Option<Arc<dyn ZcodeLauncher>>,
    diagnostics: Option<Arc<dyn DiagnosticRedaction>>,
}
impl TextModels {
    pub fn new(context: Context, authority: Arc<RuntimeAuthority>) -> Self {
        Self { cloud: Provider::new(context.clone(), authority.clone()), context, authority, events: None, usage: None, zcode: None, diagnostics: None }
    }
    /// The sink of the seam's log and usage events.
    pub fn with_events(mut self, events: Arc<dyn TextEvents>) -> Self {
        self.events = Some(events);
        self
    }

    /// What starts the ZCode app-server of a `zai-plan` call (the product's own by default).
    pub fn with_zcode_launcher(mut self, launcher: Arc<dyn ZcodeLauncher>) -> Self {
        self.zcode = Some(launcher);
        self
    }

    /// The diagnostic pipeline that rewrites provider error text a person can read.
    pub fn with_diagnostic_redaction(mut self, diagnostics: Arc<dyn DiagnosticRedaction>) -> Self {
        self.diagnostics = Some(diagnostics);
        self
    }

    /// The sink of the per-call usage the usage views show.
    pub fn with_usage(mut self, usage: Arc<dyn TextUsageSink>) -> Self {
        self.usage = Some(usage);
        self
    }

    /// `capture({ providerId, connectionId })`: the connection of the call, or Node's code.
    fn capture(&self, options: &Value, provider: &str) -> Result<Scope, TextError> {
        let given = options.get("connectionId").and_then(Value::as_str);
        let code = |code: &str| TextError::Code(code.to_owned());
        if !CREDENTIAL.contains(&provider) {
            return if given.is_some_and(|id| id.starts_with("cvconn_")) { Err(code("connection_provider_mismatch")) } else { Ok(Scope::Detached) };
        }
        let connection = given.map_or_else(|| format!("codevalanche-secret://{provider}"), str::to_owned);
        if provider == compatible_cloud::FAMILY && !connection.starts_with("cvconn_") {
            return Err(code("connection_instance_unknown"));
        }
        let known = connection.starts_with("cvconn_")
            || legacy_alias(provider).as_deref() == Some(connection.as_str())
            || connection == format!("codevalanche-secret://{provider}")
            || connection == format!("secret://{provider}");
        if !known {
            return Err(code("connection_instance_unknown"));
        }
        match self.authority.capture(&connection, provider) {
            Ok(Some(lease)) => Ok(Scope::Lease(lease)),
            Ok(None) => Ok(Scope::Ambient),
            Err(failure) => Err(code(failure)),
        }
    }

    /// `invokeTextModelWithUsage`. `stream` observes published text; `cancel` is the caller's signal.
    pub fn invoke(&self, options: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation) -> Result<TextResult, RouteError> {
        self.invoke_as(options, stream, cancel, &CallIdentity::default())
    }

    /// The same call, with the identity the usage event is attributed to.
    pub fn invoke_as(&self, options: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation, identity: &CallIdentity) -> Result<TextResult, RouteError> {
        let provider = validate(options)?;
        // The lease of the call: captured here, in Node's order, and held by the provider.
        let scope = self.capture(options, provider).map_err(RouteError::Text)?;
        // The final common seam: a rotated secret authority blocks every non-local provider.
        if !LOCAL.contains(&provider) && !self.context.secret_authority_current() {
            return Err(RouteError::Stale);
        }
        let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
        let started = Instant::now();
        if let Some(sink) = &self.events {
            events::started(sink.as_ref(), provider, model_id, options);
        }
        let outcome = self.provider_call(provider, options, stream, cancel, scope);
        let latency_ms = started.elapsed().as_millis() as u64;
        if let Some(sink) = &self.usage {
            let usage = outcome.as_ref().ok().map(|result| &result.usage);
            sink.record(UsageEntry::of(provider, model_id, latency_ms, billing_mode(provider), identity, usage));
        }
        if let Some(sink) = &self.events {
            match &outcome {
                Ok(result) => events::completed(sink.as_ref(), provider, model_id, latency_ms, &result.usage, identity),
                Err(error) => events::failed(sink.as_ref(), provider, model_id, latency_ms, error, identity),
            }
        }
        outcome
    }

    /// One attempt of the `anthropic` row, as the oracle runs it (no retries, no events): validation, the lease, the provider.
    #[cfg(test)]
    fn invoke_native_attempt(&self, options: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation) -> Result<TextResult, RouteError> {
        let provider = validate(options)?;
        let scope = self.capture(options, provider).map_err(RouteError::Text)?;
        match provider {
            "anthropic" => anthropic::invoke(&self.context, &self.authority, options, stream, cancel, scope, self.diagnostics.as_deref()),
            "openai" => openai::invoke(&self.context, &self.authority, options, stream, cancel, scope, self.diagnostics.as_deref()),
            "grok" => grok::invoke(&self.context, &self.authority, options, stream, cancel, scope),
            other => Err(RouteError::Unavailable(other)),
        }
    }

    fn provider_call(&self, provider: &'static str, options: &Value, mut stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation, scope: Scope) -> Result<TextResult, RouteError> {
        match provider {
            compatible_cloud::FAMILY => match scope {
                Scope::Lease(lease) => self.cloud.invoke_text_in(options, stream, cancel, Some(lease)).map_err(RouteError::Text),
                _ => Err(RouteError::Text(TextError::Code("connection_run_configuration_unavailable".into()))),
            },
            // `createProvider`: a call that already published text is never replayed.
            "anthropic" | "openai" => {
                let committed = std::cell::Cell::new(false);
                let observed = stream.is_some();
                retry::with_retry(cancel, &|| !committed.get(), &retry::wait, || {
                    let mut forward = |delta: &str| {
                        if !delta.is_empty() {
                            committed.set(true);
                            if let Some(sink) = stream.as_mut() {
                                sink(delta);
                            }
                        }
                    };
                    let sink: Option<&mut dyn FnMut(&str)> = if observed { Some(&mut forward) } else { None };
                    let call = if provider == "openai" { openai::invoke } else { anthropic::invoke };
                    call(&self.context, &self.authority, options, sink, cancel, scope.clone(), self.diagnostics.as_deref())
                })
            }
            // `createProvider`: every attempt under the retry policy (a Z.ai error says it is not retryable).
            "zai" => retry::with_retry(cancel, &|| true, &retry::wait, || zai::invoke(&self.context, &self.authority, options, cancel, scope.clone())),
            "zai-plan" => {
                let launcher: Arc<dyn ZcodeLauncher> = self.zcode.clone().unwrap_or_else(|| Arc::new(zai_plan_server::Process::from_context(&self.context)));
                retry::with_retry(cancel, &|| true, &retry::wait, || zai_plan::invoke(&self.context, launcher.as_ref(), options, cancel))
            }
            // The Responses row bypasses `createProvider`: one attempt, never replayed.
            "grok" => grok::invoke(&self.context, &self.authority, options, stream, cancel, scope),
            // `invokeLocalNativeTextModel`: Node installs no local invoker in the product (the seam exists for
            // a composition root that never calls it), so a local model's text call ends with this refusal.
            local if LOCAL.contains(&local) => Err(RouteError::Text(TextError::Code(LOCAL_NOT_INSTALLED.into()))),
            // `createProvider`: every attempt under the retry policy, a call that published text is never replayed.
            #[cfg(feature = "gemini")]
            "gemini" => gemini::call(&self.context, &self.authority, options, stream, cancel, scope, &retry::wait),
            // Without the native Gemini client the row is not ported in this build.
            #[cfg(not(feature = "gemini"))]
            "gemini" => Err(RouteError::Unavailable("gemini")),
            // The family's rows bypass `createProvider`: no retry, no fallback.
            "deepseek" | "moonshot" | "meta" => {
                let family = chat_family_contract::of(provider).expect("a chat-completions provider has a table");
                chat_family::invoke(&self.context, &self.authority, family, options, stream, cancel, scope)
            }
            // Node's provider row for the CLI throws this for every call: the CLI generates only through its native agent runtime.
            "anthropic-cli" => Err(RouteError::Text(TextError::Code(claude_cli::NO_TEXT_BACKEND.into()))),
            // Nothing past validation is imitated for a provider that is not native.
            other => Err(RouteError::Unavailable(other)),
        }
    }
}

#[cfg(test)]
#[path = "../../../../../../tests/adapters/text-replay.rs"]
mod text_replay;
#[cfg(test)]
#[path = "../../../../../../tests/adapters/zai-text.rs"]
mod zai_replay;
#[cfg(all(test, feature = "gemini"))]
#[path = "../../../../../../tests/adapters/gemini-text.rs"]
mod gemini_replay;
#[cfg(test)]
#[path = "../../../../../../tests/adapters/compatible-cloud.rs"]
mod compatible_cloud_replay;
#[cfg(test)]
#[path = "../../../../../../tests/adapters/anthropic-text.rs"]
mod anthropic_replay;
#[cfg(test)]
#[path = "../../../../../../tests/adapters/openai-text.rs"]
mod openai_replay;
#[cfg(test)]
#[path = "../../../../../../tests/adapters/grok-text.rs"]
mod grok_replay;
#[cfg(test)]
#[path = "../../../../../../tests/adapters/chat-family-text.rs"]
mod chat_family_replay;

/// The alias resolver reads the one registry; the 1.1.36 copy stays here only
/// as evidence that every prefix resolves as before.
#[cfg(test)]
mod registry_alias {
    use super::driver;
    use crate::trim_ecma;

    fn driver_1_1_36(prefix: &str) -> Option<&'static str> {
        let normalized = trim_ecma(prefix).to_lowercase();
        if let Some(id) = ["openai", "codex", "anthropic", "anthropic-cli", "gemini", "deepseek", "grok", "zai", "zai-plan", "moonshot", "meta", "openrouter", "creator-local", "lmstudio", "openai-compatible-local", "openai-compatible-cloud", "acp", "opencode", "pi", "muse"]
            .iter()
            .find(|id| **id == normalized)
        {
            return Some(id);
        }
        match normalized.as_str() {
            "claude" | "claude-cli" => Some("anthropic-cli"),
            "codevalanche-local" => Some("creator-local"),
            _ => None,
        }
    }

    #[test]
    fn every_prefix_resolves_as_in_1_1_36() {
        let mut prefixes: Vec<String> = crate::harness::provider_driver_ids().to_vec();
        for extra in ["", " ", "claude", "Claude-CLI", " claude-cli ", "codevalanche-local", "CODEX", " codex ", "unknown", "codex:", "openai-compatible", "kimi", "zcode", "gemini-cli"] {
            prefixes.push(extra.into());
        }
        for prefix in &prefixes {
            assert_eq!(driver(prefix), driver_1_1_36(prefix), "{prefix:?}");
        }
    }
}
