//! The `zai` row of the text route (`lib/ai/providers/zaiTextModelRuntime.ts`
//! over `anthropicRuntime.ts`): Z.ai's API-key models, spoken to over its
//! Anthropic-shape endpoint with a Bearer key. One buffered request, no
//! streaming, no retry (Z.ai's own errors are normalized as not retryable), the
//! key from the call's lease or, for a legacy connection, the environment.
//!
//! What reaches a caller is bounded evidence: a status, a failure class and a
//! Codevalanche code. The provider's body, the endpoint, the key and the
//! transport's own reason never leave this module.
use super::{zai_contract, RouteError, Scope};
use crate::{
    cancellation::Cancellation,
    compatible_cloud::{TextError, TextResult},
    connections_runtime::RuntimeAuthority,
    trim_ecma, Context, HttpRequest, TransportError,
};
use serde_json::{json, Map, Value};
use std::io::Read;

pub const MESSAGES_API_URL: &str = "https://api.z.ai/api/anthropic/v1/messages";
const API_VERSION: &str = "2023-06-01";
/// The `remote_api` class limits of the outbound client.
pub(super) const MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;
pub(super) const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
pub(super) const TOTAL_TIMEOUT_MS: u64 = 310_000;
const SUMMARY_LIMIT: usize = 300;

/// A typed Z.ai failure: `ZaiTextModelRuntimeError` or `TextModelProviderError`.
#[derive(Debug, Clone, PartialEq)]
pub struct ProviderFailure {
    pub name: &'static str,
    pub message: String,
    pub code: &'static str,
    pub status: Option<u16>,
    pub failure_class: &'static str,
    pub retryable: bool,
    pub provider_id: Option<&'static str>,
    pub cause_code: Option<&'static str>,
}
impl ProviderFailure {
    fn zai(code: &'static str, detail: &str, status: Option<u16>, failure_class: &'static str) -> Self {
        Self { name: "ZaiTextModelRuntimeError", message: format!("{code}: {detail}"), code, status, failure_class, retryable: false, provider_id: None, cause_code: None }
    }
    /// `createTextModelProviderResponseError("zai", cause, { retryable: false })`.
    fn response(cause: &'static str) -> Self {
        Self::response_for("zai", cause, false)
    }
    /// `createTextModelProviderResponseError(provider, cause, { retryable })`.
    pub(super) fn response_for(provider: &'static str, cause: &'static str, retryable: bool) -> Self {
        let message = match cause {
            "malformed_json" => format!("{provider} provider returned malformed JSON."),
            "invalid_response" => format!("{provider} provider returned an invalid response."),
            "reasoning_only_response" => format!("{provider} model returned reasoning but no answer text."),
            _ => format!("{provider} provider returned an empty response."),
        };
        Self {
            name: "TextModelProviderError",
            message,
            code: "text_model_provider_response_invalid",
            status: None,
            failure_class: "schema_validation",
            retryable,
            provider_id: Some(provider),
            cause_code: Some(cause),
        }
    }
}

/// What went wrong inside the exchange, before `normalizeZaiError` names it.
enum Failure {
    /// Any error of the runtime's own: a malformed answer shape, a prompt it
    /// cannot carry, a cache count that contradicts its input.
    Internal,
    /// `Anthropic request failed with status N: <summary>`.
    Status { status: u16, summary: String },
    Transport(TransportError),
    /// The request body is over the class limit; nothing was sent.
    RequestTooLarge,
    /// `empty_response` / `malformed_json`.
    Response(&'static str),
}

/// JS `\s` (and `String.prototype.trim`).
pub(super) fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// `normalizeZaiError`, for a failure that is not an abort.
fn normalize(failure: Failure) -> ProviderFailure {
    match failure {
        Failure::Response(cause) => ProviderFailure::response(cause),
        Failure::Internal => ProviderFailure::zai("zai_request_failed", "Z.ai request failed.", None, "unknown"),
        Failure::RequestTooLarge => ProviderFailure::zai("zai_request_too_large", "Z.ai request body exceeds Codevalanche's remote API limit.", None, "schema_validation"),
        Failure::Transport(error) => match error {
            TransportError::Timeout | TransportError::Busy | TransportError::Upstream => {
                ProviderFailure::zai("zai_network_error", "Z.ai transport exceeded a bounded remote phase.", None, "network_timeout")
            }
            TransportError::AddressForbidden | TransportError::TooLarge | TransportError::Cancelled => {
                ProviderFailure::zai("zai_request_failed", "Z.ai transport was refused before completion.", None, "unknown")
            }
        },
        Failure::Status { status, summary } => {
            let known = Some(status);
            if status == 401 || status == 403 {
                return ProviderFailure::zai("zai_not_signed_in", "Z.ai rejected the API credential.", known, "auth");
            }
            if status == 429 || summary.to_lowercase().contains("quota") {
                return ProviderFailure::zai("zai_quota_unavailable", "Z.ai quota is currently unavailable.", known, "rate_limit");
            }
            if summary.contains("model_context_window_exceeded") {
                return ProviderFailure::zai("zai_context_exceeded", "Z.ai rejected the request context length.", known, "unknown");
            }
            if summary.contains("sensitive") {
                return ProviderFailure::zai("zai_content_sensitive", "Z.ai rejected the request content.", known, "unknown");
            }
            if summary.contains("network_error") {
                return ProviderFailure::zai("zai_network_error", "Z.ai transport failed before completion.", known, "network_timeout");
            }
            let class = if (500..=599).contains(&status) { "provider_5xx" } else { "unknown" };
            ProviderFailure::zai("zai_request_failed", "Z.ai request failed.", known, class)
        }
    }
}

// ---------------------------------------------------------------------------
// The error body summary (`summarizeProviderErrorBody`).
// ---------------------------------------------------------------------------

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}
/// `String(number)` for a JSON number.
fn number_text(number: &serde_json::Number) -> String {
    if let Some(whole) = number.as_i64() {
        return whole.to_string();
    }
    if let Some(whole) = number.as_u64() {
        return whole.to_string();
    }
    let value = number.as_f64().unwrap_or(0.0);
    if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{value:.0}")
    } else {
        value.to_string()
    }
}

/// The value patterns of the logger's redaction (`SECRET_VALUES`): provider
/// keys, bearer tokens and key-like query parameters become `[redacted]`.
/// The logger's diagnostic-text pass (paths, addresses) is not applied: this
/// summary is only classified, never shown.
fn redact(text: &str) -> String {
    const R: &str = "[redacted]";
    let chars: Vec<char> = text.chars().collect();
    let run = |from: usize, accept: &dyn Fn(char) -> bool| chars[from..].iter().take_while(|c| accept(**c)).count();
    let starts = |at: usize, word: &str, fold: bool| {
        let mut position = at;
        for expected in word.chars() {
            match chars.get(position) {
                Some(c) if (fold && c.to_ascii_lowercase() == expected) || *c == expected => position += 1,
                _ => return None,
            }
        }
        Some(position)
    };
    // Pass 1 and 2: keys and bearer tokens, then pass 3: query parameters.
    let mut stage = String::new();
    let mut at = 0;
    while at < chars.len() {
        let boundary = at == 0 || !is_word(chars[at - 1]);
        let mut matched: Option<usize> = None;
        let mut prefix: &str = "";
        if boundary {
            let class_dash = |c: char| is_word(c) || c == '-';
            if let Some(after) = starts(at, "AIza", false) {
                if run(after, &class_dash) >= 35 {
                    matched = Some(after + 35);
                }
            }
            if matched.is_none() {
                if let Some(after) = starts(at, "sk-", false) {
                    let length = run(after, &class_dash);
                    if length >= 16 {
                        matched = Some(after + length);
                    }
                }
            }
            if matched.is_none() {
                if let Some(after) = starts(at, "github_pat_", false) {
                    let length = run(after, &is_word);
                    if length >= 20 {
                        matched = Some(after + length);
                    }
                }
            }
            if matched.is_none() && chars.get(at) == Some(&'g') && chars.get(at + 1) == Some(&'h') && matches!(chars.get(at + 2), Some('p' | 'o' | 'u' | 's' | 'r')) && chars.get(at + 3) == Some(&'_') {
                let length = run(at + 4, &|c: char| c.is_ascii_alphanumeric());
                if length >= 20 {
                    matched = Some(at + 4 + length);
                }
            }
            if matched.is_none() {
                if let Some(after) = starts(at, "bearer", true) {
                    let spaces = run(after, &is_space);
                    if spaces > 0 {
                        let token = run(after + spaces, &|c: char| is_word(c) || ".~+/=-".contains(c));
                        if token >= 8 {
                            prefix = "Bearer ";
                            matched = Some(after + spaces + token);
                        }
                    }
                }
            }
        }
        match matched {
            Some(end) => {
                if prefix.is_empty() {
                    stage.push_str(R);
                } else {
                    // `$1` keeps the word as it was written.
                    stage.extend(&chars[at..at + 6]);
                    stage.push(' ');
                    stage.push_str(R);
                }
                at = end;
            }
            None => {
                stage.push(chars[at]);
                at += 1;
            }
        }
    }
    let chars: Vec<char> = stage.chars().collect();
    let mut out = String::new();
    let mut at = 0;
    while at < chars.len() {
        out.push(chars[at]);
        if matches!(chars[at], '?' | '&') {
            let lower: String = chars[at + 1..].iter().take(14).collect::<String>().to_lowercase();
            let names = ["access_token", "api_key", "api-key", "apikey", "token", "key"];
            if let Some(name) = names.iter().find(|name| lower.starts_with(&format!("{name}="))) {
                let value_start = at + 1 + name.len() + 1;
                let length = chars[value_start..].iter().take_while(|c| !matches!(**c, '&' | '#' | '"' | '\'' | '\\') && !is_space(**c)).count();
                if length > 0 {
                    out.extend(&chars[at + 1..value_start]);
                    out.push_str(R);
                    at = value_start + length;
                    continue;
                }
            }
        }
        at += 1;
    }
    out
}

/// `.replace(/\[redacted:[a-z_]+\]/gu, "[redacted]")`.
fn markers(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find("[redacted:") {
        let after = &rest[at + "[redacted:".len()..];
        let kind = after.chars().take_while(|c| c.is_ascii_lowercase() || *c == '_').count();
        if kind > 0 && after[kind..].starts_with(']') {
            out.push_str(&rest[..at]);
            out.push_str("[redacted]");
            rest = &after[kind + 1..];
        } else {
            out.push_str(&rest[..at + 1]);
            rest = &rest[at + 1..];
        }
    }
    out.push_str(rest);
    out
}

/// `summarizeProviderErrorBody`: a bounded one-line summary, never the raw body.
pub(super) fn summarize(raw: &str) -> String {
    summarize_with(raw, None)
}

/// The same summary, shown to a person: the diagnostic pipeline of the product
/// (`redactCodevalancheDiagnosticTextStrict`) rewrites it as well, when the host gives it.
pub(super) fn summarize_with(raw: &str, diagnostics: Option<&dyn super::DiagnosticRedaction>) -> String {
    let summary = match serde_json::from_str::<Value>(raw) {
        Ok(parsed) => {
            let error = match &parsed {
                Value::Object(map) => Some(map.get("error").filter(|value| !value.is_null()).unwrap_or(&parsed)),
                Value::Array(_) => Some(&parsed),
                _ => None,
            };
            match error {
                Some(Value::Object(record)) => ["type", "code", "status", "message"]
                    .iter()
                    .filter_map(|field| match record.get(*field) {
                        Some(Value::String(text)) => Some(format!("{field}={text}")),
                        Some(Value::Number(number)) => Some(format!("{field}={}", number_text(number))),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join(" "),
                Some(Value::String(text)) => text.clone(),
                _ => String::new(),
            }
        }
        Err(_) => raw.to_owned(),
    };
    let mut one_line = String::new();
    let mut gap = false;
    for c in summary.chars() {
        if is_space(c) {
            gap = true;
        } else {
            if gap && !one_line.is_empty() {
                one_line.push(' ');
            }
            gap = false;
            one_line.push(c);
        }
    }
    let mut one_line = redact(&one_line);
    if let Some(diagnostics) = diagnostics {
        // `redactSecretValuesInText`: the strict pass, then its `[redacted:kind]` markers read `[redacted]`.
        one_line = markers(&diagnostics.strict(&one_line));
    }
    if one_line.is_empty() {
        return "(no readable error body)".into();
    }
    if one_line.encode_utf16().count() > SUMMARY_LIMIT {
        let mut kept = String::new();
        let mut units = 0;
        for c in one_line.chars() {
            units += c.len_utf16();
            if units > SUMMARY_LIMIT {
                break;
            }
            kept.push(c);
        }
        return format!("{kept}…");
    }
    one_line
}

// ---------------------------------------------------------------------------
// Request.
// ---------------------------------------------------------------------------

pub(super) fn escape_attribute(value: &str) -> String {
    value.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}
/// `serializeTextModelPromptForProvider` over a text prompt; anything else (an
/// attachment prompt, an assistant turn) is something this transport cannot carry.
fn serialize_prompt(prompt: Option<&Value>) -> Result<String, Failure> {
    match prompt {
        Some(Value::String(text)) => Ok(text.clone()),
        Some(Value::Array(turns)) => {
            let mut parts = Vec::with_capacity(turns.len());
            for turn in turns {
                let (Some(role), Some(content)) = (turn.get("role").and_then(Value::as_str), turn.get("content").and_then(Value::as_str)) else { return Err(Failure::Internal) };
                parts.push(match role {
                    "system" => format!("<system_message>\n{content}\n</system_message>"),
                    "user" => content.to_owned(),
                    "tool" => match turn.get("toolName").and_then(Value::as_str) {
                        Some(name) => format!("<tool_result name=\"{}\">\n{content}\n</tool_result>", escape_attribute(name)),
                        None => return Err(Failure::Internal),
                    },
                    _ => return Err(Failure::Internal),
                });
            }
            Ok(parts.join("\n\n"))
        }
        _ => Err(Failure::Internal),
    }
}

/// `stripZaiPrefix`.
fn strip_prefix(model_id: &str) -> String {
    let trimmed = trim_ecma(model_id);
    let lower = trimmed.to_lowercase();
    for prefix in ["zai-plan:", "zai:"] {
        if lower.starts_with(prefix) {
            return trimmed[prefix.len()..].to_owned();
        }
    }
    trimmed.to_owned()
}

fn request_body(options: &Value, max_tokens: &Value, extra: Value, prompt: &str) -> Value {
    let mut body = Map::new();
    body.insert("model".into(), json!(strip_prefix(options.get("modelId").and_then(Value::as_str).unwrap_or_default())));
    body.insert("max_tokens".into(), max_tokens.clone());
    body.insert("temperature".into(), options.get("temperature").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!(0.1)));
    if let Some(system) = options.get("systemInstruction").filter(|value| !value.is_null()) {
        body.insert("system".into(), system.clone());
    }
    body.insert("messages".into(), json!([{"role": "user", "content": prompt}]));
    if let Value::Object(fields) = extra {
        body.extend(fields);
    }
    Value::Object(body)
}

// ---------------------------------------------------------------------------
// Answer.
// ---------------------------------------------------------------------------

/// `String(value)` for what a part's `text` can be.
pub(super) fn js_string(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number_text(number),
        Value::Array(items) => items.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}
/// `normalizeCodevalancheProviderTokenCount`: a finite, non-negative number, rounded.
pub(super) fn count(value: Option<&Value>) -> Option<f64> {
    let number = value?.as_f64()?;
    (number.is_finite() && number >= 0.0).then(|| number.round())
}
pub(super) fn number(value: Option<f64>) -> Value {
    match value {
        None => Value::Null,
        // A whole count prints as an integer, as `JSON.stringify` prints it, up to what a `u64` holds.
        Some(n) if n < 1.8e19 => json!(n as u64),
        Some(n) => serde_json::Number::from_f64(n).map_or(Value::Null, Value::Number),
    }
}

/// The text and usage row of an answer (`invokeAnthropicInConnection`, the buffered path).
fn answer(raw: &[u8], model_id: &str) -> Result<TextResult, Failure> {
    let decoded = String::from_utf8_lossy(raw);
    let body = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    if body.chars().all(is_space) {
        return Err(Failure::Response("empty_response"));
    }
    let payload: Value = serde_json::from_str(body).map_err(|_| Failure::Response("malformed_json"))?;
    if payload.is_null() {
        return Err(Failure::Internal);
    }
    let text = match payload.get("content") {
        None | Some(Value::Null) => String::new(),
        Some(Value::Array(parts)) => {
            let mut text = String::new();
            for part in parts {
                if part.is_null() {
                    return Err(Failure::Internal);
                }
                text.push_str(&part.get("text").map(js_string).unwrap_or_default());
            }
            text
        }
        Some(_) => return Err(Failure::Internal),
    };
    if text.chars().all(is_space) {
        return Err(Failure::Response("empty_response"));
    }
    // `parseZaiReportedUsage`, then `buildTextModelUsage` under the inclusive reading.
    let usage = payload.get("usage").filter(|usage| usage.is_object() || usage.is_array());
    let (input, output, cache_read, cache_creation) = match usage {
        Some(usage) => (count(usage.get("input_tokens")), count(usage.get("output_tokens")), count(usage.get("cache_read_input_tokens")), count(usage.get("cache_creation_input_tokens"))),
        None => (None, None, None, None),
    };
    let reported_id = usage.and_then(|_| payload.get("id")).and_then(Value::as_str).filter(|id| !id.chars().all(is_space)).map(|id| json!(id));
    let request_id = reported_id.or_else(|| payload.get("id").cloned()).unwrap_or(Value::Null);
    if let Some(input) = input {
        if cache_read.unwrap_or(0.0) + cache_creation.unwrap_or(0.0) > input {
            return Err(Failure::Internal);
        }
    }
    let total = input.zip(output).map(|(input, output)| input + output);
    let source = if input.is_some() || output.is_some() || total.is_some() { "provider" } else { "unavailable" };
    Ok(TextResult {
        text,
        usage: json!({
            "provider": "zai", "modelId": model_id, "providerRequestId": request_id,
            "inputTokens": number(input), "outputTokens": number(output), "totalTokens": number(total),
            "cacheReadInputTokens": number(cache_read), "cacheCreationInputTokens": number(cache_creation), "reasoningOutputTokens": null,
            "source": source,
        }),
    })
}

fn read_bounded(mut reader: impl Read) -> Result<Vec<u8>, Failure> {
    let mut raw = Vec::new();
    reader.by_ref().take(MAX_RESPONSE_BYTES as u64 + 1).read_to_end(&mut raw).map_err(|_| Failure::Internal)?;
    if raw.len() > MAX_RESPONSE_BYTES {
        return Err(Failure::Transport(TransportError::TooLarge));
    }
    Ok(raw)
}

// ---------------------------------------------------------------------------
// The call.
// ---------------------------------------------------------------------------

/// `invokeZaiTextModel` for a `zai:` model, inside the connection the route captured.
pub(super) fn invoke(context: &Context, authority: &RuntimeAuthority, options: &Value, cancel: &Cancellation, scope: Scope) -> Result<TextResult, RouteError> {
    let plain = |message: &str| RouteError::Text(TextError::Code(message.to_owned()));
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let current = || match &scope {
        Scope::Lease(lease) => authority.is_current(lease),
        Scope::Ambient => authority.is_ambient_current(Some("zai")),
        Scope::Detached => true,
    };
    // `readCodevalancheConnectionRunCredential`: the lease's key, or the legacy environment key.
    let read_key = || -> Result<String, &'static str> {
        match &scope {
            Scope::Lease(lease) => authority.read_credential(lease),
            _ if !current() => Err("connection_run_lease_stale"),
            _ => Ok(context.env("ZAI_API_KEY").map(trim_ecma).unwrap_or_default().to_owned()),
        }
    };
    // `runTextModelWithConnectionCredentials` keeps the run's key up front.
    read_key().map_err(plain)?;
    let effort = options.get("reasoningEffort").and_then(Value::as_str);
    let requested = options.get("maxOutputTokens").filter(|value| !value.is_null());
    let extra = zai_contract::reasoning_body(model_id, "zai", effort, requested).map_err(|message| plain(&message))?;
    let max_tokens = zai_contract::byok_max_tokens(model_id, requested).map_err(|message| plain(&message))?;
    if !trim_ecma(model_id).to_lowercase().starts_with("zai:") {
        return Err(plain(&format!("zai_request_failed: unsupported model id \"{model_id}\" for Z.ai runtime.")));
    }
    let key = read_key().map_err(plain)?;
    if key.is_empty() {
        return Err(plain("zai_api_key_missing: ZAI_API_KEY is missing. Add a Z.ai API key in Desktop settings."));
    }
    let failed = |failure: Failure| -> RouteError {
        // A fence that landed during the call is the error, whatever the call said.
        if !current() {
            return plain("connection_run_lease_stale");
        }
        if cancel.is_cancelled() || matches!(failure, Failure::Transport(TransportError::Cancelled)) {
            return RouteError::Text(TextError::Aborted);
        }
        RouteError::Provider(normalize(failure))
    };
    let exchange = || -> Result<TextResult, Failure> {
        if cancel.is_cancelled() {
            return Err(Failure::Transport(TransportError::Cancelled));
        }
        let prompt = serialize_prompt(options.get("prompt"))?;
        if !current() {
            return Err(Failure::Internal);
        }
        let body = crate::json_compat::to_vec(&request_body(options, &max_tokens, extra.clone(), &prompt)).map_err(|_| Failure::Internal)?;
        if body.len() > MAX_REQUEST_BYTES {
            return Err(Failure::RequestTooLarge);
        }
        let request = HttpRequest {
            method: "POST".into(),
            url: MESSAGES_API_URL.into(),
            headers: [
                ("content-type".to_owned(), "application/json".to_owned()),
                ("authorization".to_owned(), format!("Bearer {key}")),
                ("anthropic-version".to_owned(), API_VERSION.to_owned()),
            ]
            .into(),
            body,
            timeout_ms: TOTAL_TIMEOUT_MS,
            max_bytes: MAX_RESPONSE_BYTES,
            purpose: "remote_api",
        };
        let response = context.transport.stream_cancellable(request, cancel.clone()).map_err(Failure::Transport)?;
        let raw = read_bounded(response.reader)?;
        if !(200..300).contains(&response.status) {
            return Err(Failure::Status { status: response.status, summary: summarize(&String::from_utf8_lossy(&raw)) });
        }
        answer(&raw, model_id)
    };
    match exchange() {
        Ok(result) => Ok(result),
        Err(failure) => Err(failed(failure)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_summary_keeps_the_classifying_fields_and_hides_key_shapes() {
        assert_eq!(summarize(r#"{"error":{"type":"t","code":7,"message":"sk-abcdefghijklmnopqrstuvwxyz bad"}}"#), "type=t code=7 message=[redacted] bad");
        assert_eq!(summarize("  Bearer abcdefgh12345  more "), "Bearer [redacted] more");
        assert_eq!(summarize("see https://x.test/?api_key=SECRETVALUE&a=1"), "see https://x.test/?api_key=[redacted]&a=1");
        assert_eq!(summarize("123"), "(no readable error body)");
        assert_eq!(summarize(&"x".repeat(400)).encode_utf16().count(), 301);
    }
}
