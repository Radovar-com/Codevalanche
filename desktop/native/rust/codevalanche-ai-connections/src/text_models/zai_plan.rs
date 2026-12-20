//! `invokeCodevalancheZCodeSubscriptionTextModel`: a `zai-plan:` text call is
//! one generation through the person's own ZCode app-server, on their Coding
//! Plan subscription, with no tools: the installation is looked at, a private
//! workspace is made, the app-server is started on it, the Coding Plan registry
//! is published, `workspace/generateText` is asked, and the workspace and the
//! process are removed whatever happened. The key never leaves ZCode's own
//! config and the process; a used-up subscription window is a typed quota
//! refusal (and is written to the usage store the composer's limit banner
//! reads), never a retry or a fallback to the metered API.
use super::{zai_contract, RouteError, SubscriptionQuota, TextError, TextResult};
use crate::compatible_cloud::TextError as Text;
use crate::{storage, trim_ecma, Cancellation, Context};
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

const CODING_PLAN_PROVIDER_ID: &str = "builtin:zai-coding-plan";
const QUOTA_CODES: [&str; 5] = ["insufficient_quota", "quota_exhausted", "quota_unavailable", "rate_limit_error", "subscription_quota_exhausted"];
const SHIPPED: &str = include_str!("../models/shipped-catalog.json");

/// Where the app-server runs: the person's own runtime, the ZCode bundle, the private workspace.
#[derive(Debug, Clone)]
pub struct Spawn {
    pub runtime: PathBuf,
    pub bundle: PathBuf,
    pub workspace: PathBuf,
}
/// How a request to the app-server ended without a result.
#[derive(Debug)]
pub enum ChannelError {
    /// The server answered with an error (`CodevalancheZCodeProtocolRequestError`).
    Rpc { code: i64, message: String, data: Value },
    Aborted,
    /// Anything else, by the code Node's client throws (`zcode_protocol_*`).
    Plain(String),
}
/// A started app-server: the requests this route makes of it, and its removal.
pub trait ZcodeChannel: Send {
    fn request(&mut self, method: &str, params: Value, cancel: &Cancellation) -> Result<Value, ChannelError>;
    /// Ends the process (stdin EOF, then the process tree). `Err` is Node's `zcode_protocol_process_tree_cleanup_failed`.
    fn dispose(&mut self) -> Result<(), String>;
}
/// Starts app-servers. The product's is [`super::zai_plan_server::Process`]; a test's is scripted.
pub trait ZcodeLauncher: Send + Sync {
    fn start(&self, spawn: &Spawn, cancel: &Cancellation) -> Result<Box<dyn ZcodeChannel>, String>;
}

fn plain(message: impl Into<String>) -> RouteError {
    RouteError::Text(Text::Code(message.into()))
}
fn aborted() -> RouteError {
    RouteError::Text(TextError::Aborted)
}

/// `isRecord` (an object that is not an array).
fn record(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}
/// A numeric field the way `Number(value)` reads it.
fn number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => trim_ecma(text).parse::<f64>().ok(),
        _ => None,
    }
}
fn has_status(value: &Value, target: f64, depth: usize) -> bool {
    let Some(map) = record(value).filter(|_| depth <= 4) else { return false };
    ["status", "statusCode", "httpStatus"].iter().any(|key| map.get(*key).and_then(number) == Some(target)) || map.values().any(|nested| has_status(nested, target, depth + 1))
}
fn quota_code(value: &Value, depth: usize) -> Option<String> {
    let map = record(value).filter(|_| depth <= 4)?;
    for key in ["code", "errorCode", "rateLimitType", "type"] {
        if let Some(candidate) = map.get(key).and_then(Value::as_str) {
            let normalized = trim_ecma(candidate).to_lowercase();
            if QUOTA_CODES.contains(&normalized.as_str()) {
                return Some(normalized);
            }
        }
    }
    map.values().find_map(|nested| quota_code(nested, depth + 1))
}
fn iso(milliseconds: i64) -> Option<String> {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(milliseconds).map(|date| date.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}
fn reset_at(value: &Value, depth: usize) -> Option<String> {
    let map = record(value).filter(|_| depth <= 4)?;
    for key in ["resetAt", "resetsAt"] {
        match map.get(key) {
            Some(Value::String(text)) => {
                if let Some(milliseconds) = parse_date(text) {
                    return iso(milliseconds);
                }
            }
            Some(Value::Number(count)) => {
                if let Some(count) = count.as_f64().filter(|count| count.is_finite() && *count > 0.0) {
                    let milliseconds = if count < 10_000_000_000.0 { count * 1_000.0 } else { count };
                    if let Some(date) = iso(milliseconds as i64) {
                        return Some(date);
                    }
                }
            }
            _ => {}
        }
    }
    map.values().find_map(|nested| reset_at(nested, depth + 1))
}
/// `Date.parse` over the forms a provider sends: RFC 3339, with or without fractions and offset words.
fn parse_date(text: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text).map(|date| date.timestamp_millis()).ok().or_else(|| {
        chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").ok().and_then(|day| day.and_hms_opt(0, 0, 0)).map(|time| time.and_utc().timestamp_millis())
    })
}
/// `quotaResetIsoToUnixSeconds`.
#[cfg(feature = "usage")]
fn reset_seconds(iso: Option<&str>) -> Option<i64> {
    iso.filter(|text| !trim_ecma(text).is_empty()).and_then(parse_date).map(|milliseconds| milliseconds.div_euclid(1_000))
}

/// `buildZCodeMessages`.
fn messages(options: &Value) -> Result<Vec<Value>, RouteError> {
    let mut out = Vec::new();
    if let Some(system) = options.get("systemInstruction").and_then(Value::as_str).filter(|text| !text.is_empty()) {
        out.push(json!({"role": "system", "content": system}));
    }
    match options.get("prompt") {
        Some(Value::String(text)) => out.push(json!({"role": "user", "content": text})),
        Some(Value::Array(items)) if items.iter().all(is_message) => {
            for item in items {
                let (role, content) = (item["role"].as_str().unwrap_or_default(), item["content"].as_str().unwrap_or_default());
                // A tool result has no native identity here: it keeps its evidence envelope as user text.
                out.push(if role == "tool" {
                    json!({"role": "user", "content": format!("<tool_result name=\"{}\">\n{content}\n</tool_result>", escape(item["toolName"].as_str().unwrap_or_default()))})
                } else {
                    json!({"role": role, "content": content})
                });
            }
        }
        Some(Value::Array(parts)) => {
            if parts.iter().any(|part| part["type"] != "text") {
                return Err(plain("zcode_subscription_multipart_unsupported"));
            }
            let text: Vec<&str> = parts.iter().map(|part| part["text"].as_str().unwrap_or_default()).collect();
            out.push(json!({"role": "user", "content": text.join("\n")}));
        }
        _ => return Err(plain("zcode_subscription_messages_empty")),
    }
    if options.get("responseFormat").and_then(Value::as_str) == Some("json") {
        let mut sections = vec!["Return only valid JSON. Do not include markdown fences or commentary.".to_owned()];
        if let Some(schema) = options.get("jsonSchema").filter(|schema| !schema.is_null()) {
            sections.push(format!("<json-schema>\n{}\n</json-schema>", crate::json_compat::stringify(schema)));
        }
        out.push(json!({"role": "system", "content": sections.join("\n\n")}));
    }
    if out.is_empty() {
        return Err(plain("zcode_subscription_messages_empty"));
    }
    Ok(out)
}
fn is_message(item: &Value) -> bool {
    let (Some(role), Some(_)) = (item.get("role").and_then(Value::as_str), item.get("content").and_then(Value::as_str)) else { return false };
    matches!(role, "system" | "user" | "assistant") || role == "tool" && item.get("toolName").is_some_and(Value::is_string)
}
fn escape(value: &str) -> String {
    value.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}

/// The Coding Plan registry the app-server is given: the shipped one, with the person's key and the time.
fn registry(key: &str, now_ms: i64) -> Value {
    fn fill(value: &mut Value, key: &str) {
        match value {
            Value::String(text) if text == "__NATIVE_ZCODE_CREDENTIAL__" => *text = key.to_owned(),
            Value::Array(rows) => rows.iter_mut().for_each(|row| fill(row, key)),
            Value::Object(map) => map.values_mut().for_each(|row| fill(row, key)),
            _ => {}
        }
    }
    let catalog: Value = crate::json_compat::from_str(SHIPPED).unwrap_or(Value::Null);
    let mut registry = catalog["zcodeRegistry"].clone();
    registry["generatedAt"] = json!(now_ms);
    fill(&mut registry, key);
    registry
}

/// `loadZCodeCodingPlanApiKey`: the Coding Plan key in ZCode's own config.
fn coding_plan_key(path: &Path) -> Result<String, String> {
    let document = match storage::read_json(path) {
        Ok(Some(document)) => document,
        _ => return Err("zcode_subscription_provider_config_unreadable".into()),
    };
    let provider = &document["provider"][CODING_PLAN_PROVIDER_ID];
    let key = provider["options"]["apiKey"].as_str().map(trim_ecma).filter(|key| !key.is_empty());
    match key {
        Some(key)
            if provider["enabled"] == true
                && provider["kind"] == "anthropic"
                && provider["source"] == "custom"
                && provider["options"]["baseURL"] == "https://api.z.ai/api/anthropic"
                && provider["options"]["apiKeyRequired"] == true =>
        {
            Ok(key.to_owned())
        }
        _ => Err("zcode_subscription_provider_config_invalid".into()),
    }
}

/// A private workspace folder, removed on drop.
struct Workspace(PathBuf);
impl Drop for Workspace {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The call: Node's order, one attempt (the route retries around it).
pub(super) fn invoke(context: &Context, launcher: &dyn ZcodeLauncher, options: &Value, cancel: &Cancellation) -> Result<TextResult, RouteError> {
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let qualified = super::classify(model_id).filter(|(driver, _)| *driver == "zai-plan");
    if qualified.is_none() {
        return Err(plain(format!("zcode_subscription_model_unsupported:{model_id}")));
    }
    let variant = zai_contract::zcode_variant(model_id, options.get("reasoningEffort").and_then(Value::as_str)).map_err(plain)?;
    let model_name = zai_contract::zcode_model_name(model_id).ok_or_else(|| plain(format!("zcode_model_unsupported:{model_id}")))?;
    // Without the accounts owner there is no installation to read: the call is
    // refused as not ready, never launched against a guessed bundle.
    #[cfg(feature = "accounts")]
    let installation = crate::accounts::zcode::installation(context);
    #[cfg(not(feature = "accounts"))]
    let installation = json!({"ready": false, "reason": "installation_unavailable"});
    if installation["ready"] != true {
        return Err(plain(format!("zcode_subscription_not_ready:{}", installation["reason"].as_str().unwrap_or("unknown"))));
    }
    if cancel.is_cancelled() {
        return Err(aborted());
    }
    let bundle = installation["bundlePath"].as_str().map(PathBuf::from).unwrap_or_default();
    let config = installation["providerConfigPath"].as_str().map(PathBuf::from).unwrap_or_default();
    // L5g: ZCode's own Electron beside its bundle (as Node), else the person's
    // own `node` on PATH; never a Node the desktop ships.
    #[cfg(feature = "models")]
    let runtime = crate::models::zcode::runtimes(context, &bundle).into_iter().next().map(|found| found.executable);
    #[cfg(not(feature = "models"))]
    let runtime: Option<PathBuf> = None;
    let Some(runtime) = runtime.filter(|path| path.is_absolute()) else {
        return Err(plain("zcode_protocol_launch_path_invalid"));
    };
    let folder = std::env::temp_dir().join(format!("codevalanche-zcode-subscription-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&folder).map_err(|_| plain("zcode_subscription_workspace_unavailable"))?;
    let workspace = Workspace(folder);
    let outcome = (|| {
        let mut channel = launcher.start(&Spawn { runtime, bundle, workspace: workspace.0.clone() }, cancel).map_err(plain)?;
        let result = generate(context, channel.as_mut(), &workspace.0, &config, options, model_id, model_name, variant, cancel);
        // The process goes whatever the call said; a cleanup that cannot be confirmed is the error.
        match (channel.dispose(), result) {
            (Err(error), _) => Err(plain(error)),
            (Ok(()), result) => result,
        }
    })();
    drop(workspace);
    match outcome {
        Err(error) if cancel.is_cancelled() => {
            let _ = error;
            Err(aborted())
        }
        other => other,
    }
}

#[allow(clippy::too_many_arguments)]
fn generate(context: &Context, channel: &mut dyn ZcodeChannel, workspace: &Path, config: &Path, options: &Value, model_id: &str, model_name: &str, variant: &str, cancel: &Cancellation) -> Result<TextResult, RouteError> {
    let identity = format!("codevalanche-zcode-{}", uuid::Uuid::new_v4());
    let protocol_workspace = json!({"workspacePath": workspace, "workspaceIdentity": identity, "workspaceKey": identity});
    let key = coding_plan_key(config).map_err(plain)?;
    let failed = |error: ChannelError| -> RouteError {
        match error {
            ChannelError::Aborted => aborted(),
            ChannelError::Plain(code) => plain(code),
            ChannelError::Rpc { data, .. } => {
                let quota = has_status(&data, 429.0, 0) || quota_code(&data, 0).is_some();
                if !quota {
                    return plain("zcode_protocol_request_failed");
                }
                let reset = reset_at(&data, 0);
                // Telemetry only: the limit banner reads it between turns, and a write that fails changes nothing.
                #[cfg(feature = "usage")]
                crate::usage::write_provider_usage(
                    context,
                    "zai-plan",
                    &json!({"fiveHourStatus": "rejected", "fiveHourResetsAt": reset_seconds(reset.as_deref()), "rateLimitType": null, "rateLimitObservedAt": context.now_ms}),
                    crate::usage::WriteOptions::default(),
                );
                RouteError::Quota(SubscriptionQuota {
                    provider: "zai-plan",
                    model_id: model_id.to_owned(),
                    auth_route: "zai_coding_plan_subscription",
                    reset_at: reset,
                    rate_limit_type: Some(quota_code(&data, 0).unwrap_or_else(|| "zcode_subscription_quota".into())),
                })
            }
        }
    };
    channel
        .request("workspace/updateProviderRegistry", json!({"workspace": protocol_workspace, "registry": registry(&key, context.now_ms), "includeWorkspaceState": false}), cancel)
        .map_err(failed)?;
    if cancel.is_cancelled() {
        return Err(aborted());
    }
    let result = channel
        .request(
            "workspace/generateText",
            json!({
                "workspace": protocol_workspace,
                "modelRef": {"providerId": CODING_PLAN_PROVIDER_ID, "modelId": model_name, "variant": variant},
                "messages": messages(options)?,
                "querySource": "codevalanche_text_model",
            }),
            cancel,
        )
        .map_err(failed)?;
    // `readProtocolText` then `requireTextModelProviderResponseText`.
    let Some(text) = result.get("text").and_then(Value::as_str).filter(|_| record(&result).is_some()) else {
        return Err(RouteError::Provider(super::zai::ProviderFailure::response_for("zai-plan", "invalid_response", true)));
    };
    if trim_ecma(text).is_empty() {
        return Err(RouteError::Provider(super::zai::ProviderFailure::response_for("zai-plan", "empty_response", true)));
    }
    Ok(TextResult {
        text: text.to_owned(),
        usage: json!({
            "provider": "zai-plan", "modelId": model_id, "inputTokens": null, "outputTokens": null, "totalTokens": null,
            "cacheReadInputTokens": null, "cacheCreationInputTokens": null, "reasoningOutputTokens": null, "source": "unavailable",
        }),
    })
}

#[cfg(test)]
#[path = "../../../../../../tests/adapters/zai-plan-text.rs"]
mod replay;
