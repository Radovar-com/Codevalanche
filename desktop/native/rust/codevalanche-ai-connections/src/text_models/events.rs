//! The events of the text-model seam (`invokeTextModelWithUsage`): the
//! "started" / "completed" / "failed" log lines of `ai.textModels` and the
//! `AI usage attested.` usage event of `ai.usage` (`emitAiUsage`). They are
//! handed to a sink as data: the host decides where they are written and under
//! what redaction. Nothing here carries a prompt, a credential or a provider
//! payload: the model id, the provider, counts, the latency and the error's
//! name, code and message are all an event holds.
use super::{RouteError, TextError};
use serde_json::{json, Map, Value};

/// One log line: a level, the scope that wrote it, its message and its fields.
#[derive(Debug, Clone, PartialEq)]
pub struct EventRecord {
    pub level: &'static str,
    pub scope: &'static str,
    pub message: &'static str,
    pub fields: Value,
}
/// Where the seam's events go.
pub trait TextEvents: Send + Sync {
    fn record(&self, event: EventRecord);
}

/// One call's usage, for the usage views (display only: no reservation, no limit).
/// A count the provider did not report is `None`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UsageEntry {
    pub provider: String,
    pub model_id: String,
    pub success: bool,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    pub cache_read_tokens: Option<u64>,
    pub cache_creation_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
    pub source: Option<String>,
    pub latency_ms: u64,
    pub billing_mode: &'static str,
    pub request_id: Option<String>,
}
/// Where the per-call usage goes (a store, in the product).
pub trait TextUsageSink: Send + Sync {
    fn record(&self, usage: UsageEntry);
}

impl UsageEntry {
    pub(super) fn of(provider: &str, model_id: &str, latency_ms: u64, billing_mode: &'static str, identity: &CallIdentity, usage: Option<&Value>) -> Self {
        let count = |name: &str| usage.and_then(|usage| usage.get(name)).and_then(Value::as_u64);
        Self {
            provider: provider.to_owned(),
            model_id: model_id.to_owned(),
            success: usage.is_some(),
            input_tokens: count("inputTokens"),
            output_tokens: count("outputTokens"),
            total_tokens: count("totalTokens"),
            cache_read_tokens: count("cacheReadInputTokens"),
            cache_creation_tokens: count("cacheCreationInputTokens"),
            reasoning_tokens: count("reasoningOutputTokens"),
            source: usage.and_then(|usage| usage.get("source")).and_then(Value::as_str).map(str::to_owned),
            latency_ms,
            billing_mode,
            request_id: identity.request_id.clone().filter(|id| !id.is_empty()),
        }
    }
}

/// Who and which request the usage event is attributed to
/// (`resolveCurrentAiUsageActor`, `resolveCurrentAuditRequestId`). An unset
/// part reads `unknown`, as the reference does outside a tenant context.
#[derive(Debug, Clone, Default)]
pub struct CallIdentity {
    pub tenant_id: Option<String>,
    pub user_id: Option<String>,
    pub request_id: Option<String>,
}
impl CallIdentity {
    fn part(value: &Option<String>) -> String {
        value.as_deref().filter(|text| !text.is_empty()).unwrap_or("unknown").to_owned()
    }
}

/// The logger's rule for a field it will not print (`isSecretFieldName` and
/// the user-content names of `redactSecretsDeep`): its value reads `[redacted]`.
/// The reference applies it to every line it writes, so its usage lines show
/// no token count; an event here carries the numbers, and a sink that writes
/// lines the same way applies this first.
pub fn redact_like_the_log(fields: &Value) -> Value {
    fn secret(name: &str) -> bool {
        let lower = name.to_lowercase();
        let squeezed: String = lower.chars().filter(|c| !matches!(c, '-' | '_')).collect();
        if ["apikey", "xapikey", "xgoogapikey", "authorization", "proxyauthorization", "privatekey", "secret", "clientsecret", "signature", "token", "accesstoken", "refreshtoken", "idtoken", "password"].contains(&squeezed.as_str()) {
            return true;
        }
        // `api.?key` and `private.?key`: the word, one optional character, then `key`.
        let spaced = |first: &str| lower.match_indices(first).any(|(at, _)| {
            let rest = &lower[at + first.len()..];
            rest.starts_with("key") || rest.chars().next().is_some_and(|gap| rest[gap.len_utf8()..].starts_with("key"))
        });
        let named = ["password", "passwd", "credential", "secret", "token", "cookie", "authorization"].iter().any(|word| lower.contains(word)) || spaced("api") || spaced("private");
        named && !matches!(lower.as_str(), "tokens" | "tokencount")
    }
    fn content(name: &str) -> bool {
        let lower = name.to_lowercase();
        let named = ["prompt", "content", "conversation", "transcript", "clipboard", "requestbody", "responsebody", "filebytes", "filetext", "diff", "patch"].iter().any(|word| lower.contains(word))
            || matches!(lower.as_str(), "body" | "messages" | "input" | "output" | "completion" | "text");
        named && !["content-type", "content_type", "contenttype", "content-length", "content_length", "contentlength", "content-encoding", "content_encoding", "contentencoding", "content-disposition", "content_disposition", "contentdisposition"].contains(&lower.as_str())
    }
    match fields {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(name, value)| (name.clone(), if (secret(name) || content(name)) && !value.is_null() { json!("[redacted]") } else { redact_like_the_log(value) }))
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(redact_like_the_log).collect()),
        other => other.clone(),
    }
}

const TEXT_SCOPE: &str = "ai.textModels";
const USAGE_SCOPE: &str = "ai.usage";

/// `Text model invocation started.`
pub(super) fn started(sink: &dyn TextEvents, provider: &str, model_id: &str, options: &Value) {
    let mut fields = Map::new();
    fields.insert("provider".into(), json!(provider));
    fields.insert("modelId".into(), json!(model_id));
    let format = options.get("responseFormat").and_then(Value::as_str).filter(|text| !text.is_empty()).unwrap_or("text");
    fields.insert("responseFormat".into(), json!(format));
    if let Some(effort) = options.get("reasoningEffort").filter(|value| !value.is_null()) {
        fields.insert("reasoningEffort".into(), effort.clone());
    }
    fields.insert("maxOutputTokensPresent".into(), json!(options.get("maxOutputTokens").is_some_and(Value::is_number)));
    sink.record(EventRecord { level: "info", scope: TEXT_SCOPE, message: "Text model invocation started.", fields: Value::Object(fields) });
}

fn usage_event(sink: &dyn TextEvents, provider: &str, model_id: &str, tokens: (u64, u64), latency_ms: u64, identity: &CallIdentity, outcome: &str) {
    sink.record(EventRecord {
        level: "info",
        scope: USAGE_SCOPE,
        message: "AI usage attested.",
        fields: json!({
            "aiUsageModel": model_id, "aiUsageProvider": provider, "aiUsageTokensIn": tokens.0, "aiUsageTokensOut": tokens.1, "aiUsageLatencyMs": latency_ms,
            "actorTenantId": CallIdentity::part(&identity.tenant_id), "actorUserId": CallIdentity::part(&identity.user_id),
            "requestId": CallIdentity::part(&identity.request_id), "outcome": outcome,
        }),
    });
}

/// The usage event, then `Text model invocation completed.`
pub(super) fn completed(sink: &dyn TextEvents, provider: &str, model_id: &str, latency_ms: u64, usage: &Value, identity: &CallIdentity) {
    let count = |name: &str| usage.get(name).and_then(Value::as_u64);
    usage_event(sink, provider, model_id, (count("inputTokens").unwrap_or(0), count("outputTokens").unwrap_or(0)), latency_ms, identity, "success");
    sink.record(EventRecord {
        level: "info",
        scope: TEXT_SCOPE,
        message: "Text model invocation completed.",
        fields: json!({"provider": provider, "modelId": model_id, "latencyMs": latency_ms, "usageSource": usage.get("source").cloned().unwrap_or(Value::Null), "totalTokens": usage.get("totalTokens").cloned().unwrap_or(Value::Null)}),
    });
}

/// What the error logger keeps of an error: its type, message and own coded fields.
fn describe(error: &RouteError) -> (String, Value, Option<String>) {
    let message = error.message();
    match error {
        RouteError::Provider(failure) => {
            let mut err = json!({"type": failure.name, "message": message, "name": failure.name, "code": failure.code, "failureClass": failure.failure_class, "retryable": failure.retryable});
            if let Some(status) = failure.status {
                err["status"] = json!(status);
            }
            if let Some(id) = failure.provider_id {
                err["providerId"] = json!(id);
            }
            if let Some(cause) = failure.cause_code {
                err["causeCode"] = json!(cause);
            }
            (failure.name.to_owned(), err, Some(failure.code.to_owned()))
        }
        RouteError::Family(failure) => {
            let err = json!({"type": failure.name, "message": message, "name": failure.name, "code": failure.code, "status": failure.status});
            (failure.name.to_owned(), err, Some(failure.code.clone()))
        }
        RouteError::Text(TextError::Aborted) => ("AbortError".into(), json!({"type": "AbortError", "name": "AbortError", "message": message, "code": 20}), None),
        RouteError::Text(TextError::Partial { .. }) => ("TextModelPartialOutputError".into(), json!({"type": "TextModelPartialOutputError", "message": message, "name": "TextModelPartialOutputError"}), None),
        _ => ("Error".into(), json!({"type": "Error", "message": message, "name": "Error"}), None),
    }
}

/// The logger's code for an error record: a well-formed string code of the
/// error, else `CV_LOG_<scope>_<name>` (`aggregateRepeatedLogMethod`).
fn log_code(code: Option<&str>, name: &str) -> String {
    let well_formed = |text: &str| {
        let mut chars = text.chars();
        chars.next().is_some_and(|first| first.is_ascii_alphabetic()) && text.len() <= 128 && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '-'))
    };
    match code {
        Some(code) if well_formed(code) => code.to_owned(),
        _ => {
            let name: String = name.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '_' }).take(40).collect();
            format!("CV_LOG_ai_textModels_{name}")
        }
    }
}

/// The usage event of a failed call, then `Text model invocation failed.`
pub(super) fn failed(sink: &dyn TextEvents, provider: &str, model_id: &str, latency_ms: u64, error: &RouteError, identity: &CallIdentity) {
    usage_event(sink, provider, model_id, (0, 0), latency_ms, identity, "failure");
    let (name, err, code) = describe(error);
    sink.record(EventRecord {
        level: "error",
        scope: TEXT_SCOPE,
        message: "Text model invocation failed.",
        fields: json!({"err": err, "provider": provider, "modelId": model_id, "latencyMs": latency_ms, "code": log_code(code.as_deref(), &name)}),
    });
}

#[cfg(test)]
#[path = "../../../../../../tests/adapters/text-route-events.rs"]
mod replay;
