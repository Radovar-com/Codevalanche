//! The `anthropic` row of the text route: Anthropic's own Messages API with the
//! person's API key (`anthropicRuntime.ts`, `invokeAnthropic`, the default
//! transport). The wire shape is the one Z.ai mimics ([`super::zai`]); what is
//! Anthropic's own here: the credential travels in `x-api-key`, an unset token
//! limit is read from the model's own record (`GET /v1/models/<id>`, kept for
//! the life of the process), cache buckets are reported beside `input_tokens`
//! and are summed into it (the vendor's own statement), and the answer streams
//! as server-sent events whenever the caller observes the text.
//!
//! The errors are Node's own plain errors: a failed status is
//! `Anthropic request failed with status N: <summary>`, a refused request is
//! the outbound client's `<code>: <detail>`. The credential is removed from
//! every string of an error before it leaves (`redactConnectionCredentialError`).
use super::{
    classify,
    zai::{count, escape_attribute, is_space, js_string, number, summarize_with, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, TOTAL_TIMEOUT_MS},
    DiagnosticRedaction, ProviderFailure, RouteError, Scope,
};
use crate::{
    cancellation::Cancellation,
    compatible_cloud::{sse, TextError, TextResult},
    connections_runtime::RuntimeAuthority,
    trim_ecma, Context, HttpRequest, TransportError,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
use std::sync::{Mutex, OnceLock};

const MESSAGES_API_URL: &str = "https://api.anthropic.com/v1/messages";
const MODELS_API_URL: &str = "https://api.anthropic.com/v1/models";
const API_VERSION: &str = "2023-06-01";

/// `anthropicNativeMaxTokensCache`: only completed reads are kept.
fn limits() -> &'static Mutex<HashMap<String, u64>> {
    static LIMITS: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    LIMITS.get_or_init(Default::default)
}

pub(super) fn plain(message: impl Into<String>) -> RouteError {
    RouteError::Text(TextError::Code(message.into()))
}

/// The outbound client's error for what the transport refused: its code and detail.
fn refused(error: TransportError) -> RouteError {
    plain(match error {
        TransportError::Timeout => "response_total_timeout: Outbound request exceeded its total class deadline.",
        TransportError::Busy => "queue_full: Outbound class queue is full.",
        TransportError::Upstream => "transport_failed: Outbound transport failed.",
        TransportError::AddressForbidden => "address_forbidden: Resolved address class is forbidden for this outbound class.",
        TransportError::TooLarge => "response_body_too_large: Outbound response exceeds its class byte limit.",
        TransportError::Cancelled => return RouteError::Text(TextError::Aborted),
    })
}

/// `stripAnthropicPrefix`.
fn model_name(model_id: &str) -> String {
    match classify(model_id) {
        Some(("anthropic", model)) => model,
        _ => trim_ecma(model_id).to_owned(),
    }
}

pub(super) fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

/// `Number.isSafeInteger(value) && value > 0`.
pub(super) fn positive_safe_integer(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number > 0.0 && number <= 9_007_199_254_740_991.0).then_some(number as u64)
}

/// `isTextModelMessageArray`.
pub(super) fn message_array(turns: &[Value]) -> bool {
    turns.iter().all(|turn| {
        let (Some(role), Some(_)) = (turn.get("role").and_then(Value::as_str), turn.get("content").and_then(Value::as_str)) else { return false };
        matches!(role, "system" | "user" | "assistant") || (role == "tool" && turn.get("toolName").and_then(Value::as_str).is_some())
    })
}

/// `assertAnthropicTextPrompt`: a string or a transcript of text turns.
fn assert_text_prompt(prompt: Option<&Value>) -> Result<(), RouteError> {
    match prompt {
        Some(Value::String(_)) => Ok(()),
        Some(Value::Array(turns)) if message_array(turns) => Ok(()),
        _ => Err(plain("anthropic_multipart_unsupported: Anthropic BYOK text transport cannot read attachments.")),
    }
}

/// `serializeTextModelPromptForProvider` over a prompt that passed the check above.
pub(super) fn serialize_prompt(prompt: Option<&Value>) -> Result<String, RouteError> {
    match prompt {
        Some(Value::String(text)) => Ok(text.clone()),
        Some(Value::Array(turns)) => {
            let mut parts = Vec::with_capacity(turns.len());
            for turn in turns {
                let content = turn.get("content").and_then(Value::as_str).unwrap_or_default();
                parts.push(match turn.get("role").and_then(Value::as_str).unwrap_or_default() {
                    "system" => format!("<system_message>\n{content}\n</system_message>"),
                    "tool" => format!("<tool_result name=\"{}\">\n{content}\n</tool_result>", escape_attribute(turn.get("toolName").and_then(Value::as_str).unwrap_or_default())),
                    "assistant" => return Err(plain("text_model_assistant_turn_unsupported: This provider flattens the prompt into one turn and cannot carry an assistant turn.")),
                    _ => content.to_owned(),
                });
            }
            Ok(parts.join("\n\n"))
        }
        _ => Err(plain("anthropic_multipart_unsupported: Anthropic BYOK text transport cannot read attachments.")),
    }
}

/// `buildAnthropicMessagesRequestBody`, with the stream flag the transport attests.
fn request_body(options: &Value, max_tokens: u64, stream: bool) -> Result<Value, RouteError> {
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let prompt = serialize_prompt(options.get("prompt"))?;
    let mut body = Map::new();
    body.insert("model".into(), json!(model_name(model_id)));
    body.insert("max_tokens".into(), json!(max_tokens));
    body.insert("temperature".into(), options.get("temperature").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!(0.1)));
    if let Some(system) = options.get("systemInstruction") {
        body.insert("system".into(), system.clone());
    }
    if stream {
        body.insert("stream".into(), json!(true));
    }
    body.insert("messages".into(), json!([{"role": "user", "content": prompt}]));
    Ok(Value::Object(body))
}

/// `buildAnthropicRequestHeaders` (`x-api-key`).
fn headers(key: &str) -> BTreeMap<String, String> {
    [("content-type", "application/json".to_owned()), ("x-api-key", key.to_owned()), ("anthropic-version", API_VERSION.to_owned())]
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value))
        .collect()
}

// ---------------------------------------------------------------------------
// Usage.
// ---------------------------------------------------------------------------

/// `readAnthropicShapeUsageCounts` and `buildTextModelUsage` under the declared
/// exclusive reading, over `{ id, usage }` (the body, or a stream's snapshot).
fn usage_of(payload: &Value, model_id: &str) -> Value {
    let usage = payload.get("usage").filter(|usage| usage.is_object() || usage.is_array());
    let field = |name: &str| usage.and_then(|usage| count(usage.get(name)));
    let (input, output, cache_read, cache_creation) = (field("input_tokens"), field("output_tokens"), field("cache_read_input_tokens"), field("cache_creation_input_tokens"));
    let reported_id = usage.and_then(|_| payload.get("id")).and_then(Value::as_str).filter(|id| !id.chars().all(is_space)).map(|id| json!(id));
    let request_id = reported_id.or_else(|| payload.get("id").cloned()).unwrap_or(Value::Null);
    // Anthropic's `input_tokens` is the uncached remainder: the input is the sum of its three parts,
    // and a part that was not reported leaves the input unknown.
    let input = match (input, cache_read, cache_creation) {
        (Some(input), Some(read), Some(creation)) => Some(input + read + creation),
        _ => None,
    };
    let total = input.zip(output).map(|(input, output)| input + output);
    let source = if input.is_some() || output.is_some() || total.is_some() { "provider" } else { "unavailable" };
    json!({
        "provider": "anthropic", "modelId": model_id, "providerRequestId": request_id,
        "inputTokens": number(input), "outputTokens": number(output), "totalTokens": number(total),
        "cacheReadInputTokens": number(cache_read), "cacheCreationInputTokens": number(cache_creation), "reasoningOutputTokens": null,
        "source": source,
    })
}

fn empty() -> RouteError {
    RouteError::Provider(ProviderFailure::response_for("anthropic", "empty_response", true))
}

/// The answer of a buffered call.
fn buffered(raw: &[u8], model_id: &str) -> Result<TextResult, RouteError> {
    let decoded = String::from_utf8_lossy(raw);
    let body = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    if body.chars().all(is_space) {
        return Err(empty());
    }
    let payload: Value = serde_json::from_str(body).map_err(|_| RouteError::Provider(ProviderFailure::response_for("anthropic", "malformed_json", true)))?;
    if payload.is_null() {
        return Err(plain("Cannot read properties of null (reading 'content')"));
    }
    let text = match payload.get("content") {
        None | Some(Value::Null) => String::new(),
        Some(Value::Array(parts)) => {
            let mut text = String::new();
            for part in parts {
                if part.is_null() {
                    return Err(plain("Cannot read properties of null (reading 'text')"));
                }
                text.push_str(&part.get("text").map(js_string).unwrap_or_default());
            }
            text
        }
        Some(_) => return Err(plain("payload.content?.map is not a function")),
    };
    if text.chars().all(is_space) {
        return Err(empty());
    }
    Ok(TextResult { text, usage: usage_of(&payload, model_id) })
}

// ---------------------------------------------------------------------------
// The stream.
// ---------------------------------------------------------------------------

/// A property read of a decoded event: a `null` payload is a TypeError.
fn property<'a>(payload: &'a Value, name: &str) -> Result<Option<&'a Value>, RouteError> {
    if payload.is_null() {
        return Err(plain(format!("Cannot read properties of null (reading '{name}')")));
    }
    Ok(payload.get(name))
}

/// `mergeAnthropicStreamUsage`: only a reported number overwrites.
fn merge(previous: &mut Map<String, Value>, reported: Option<&Value>) {
    let Some(Value::Object(fields)) = reported else { return };
    for (key, value) in fields {
        if key != "__proto__" && value.is_number() {
            previous.insert(key.clone(), value.clone());
        }
    }
}

struct Streamed {
    text: String,
    snapshot: Value,
}

/// `readAnthropicMessageStream`: the text and the usage snapshot, or the error and what was published before it.
fn read_stream(mut body: Box<dyn Read + Send>, cancel: &Cancellation, on_delta: &mut dyn FnMut(&str)) -> Result<Streamed, (RouteError, Streamed)> {
    let mut text = String::new();
    let mut id: Option<String> = None;
    let mut usage = Map::new();
    let mut completed = false;
    let outcome: Result<(), RouteError> = (|| {
        let check = || if cancel.is_cancelled() { Err(RouteError::Text(TextError::Aborted)) } else { Ok(()) };
        let mut handle = |item: sse::Item| -> Result<(), RouteError> {
            let (named, data) = match item {
                sse::Item::Done | sse::Item::Event(_) => return Ok(()),
                sse::Item::Named { event, data } => (event, data),
            };
            let payload: Value = serde_json::from_str(&data).map_err(|error| plain(format!("Anthropic stream returned invalid JSON: {error}")))?;
            let kind = if named.is_empty() {
                match property(&payload, "type")? {
                    Some(Value::String(kind)) => kind.clone(),
                    _ => String::new(),
                }
            } else {
                named
            };
            match kind.as_str() {
                "message_start" => {
                    let message = property(&payload, "message")?.filter(|message| !message.is_null());
                    if let Some(Value::String(found)) = message.and_then(|message| message.get("id")) {
                        if !found.chars().all(is_space) {
                            id = Some(found.clone());
                        }
                    }
                    merge(&mut usage, message.and_then(|message| message.get("usage")));
                }
                "content_block_delta" => {
                    let delta = property(&payload, "delta")?.filter(|delta| !delta.is_null());
                    if delta.and_then(|delta| delta.get("type")).and_then(Value::as_str) == Some("text_delta") {
                        let fragment = delta.and_then(|delta| delta.get("text"));
                        if truthy(fragment) {
                            let fragment = js_string(fragment.expect("truthy"));
                            text.push_str(&fragment);
                            on_delta(&fragment);
                        }
                    }
                }
                "message_delta" => merge(&mut usage, property(&payload, "usage")?),
                "message_stop" => completed = true,
                "error" => {
                    let error = property(&payload, "error")?;
                    let detail = match error {
                        Some(Value::String(detail)) => detail.clone(),
                        Some(Value::Null) | None => "unknown provider error".to_owned(),
                        Some(error) => match error.get("message").filter(|message| truthy(Some(message))) {
                            Some(message) => js_string(message),
                            None => "unknown provider error".to_owned(),
                        },
                    };
                    return Err(plain(format!("Anthropic stream failed: {detail}")));
                }
                // `ping` and unknown future event types are ignored.
                _ => {}
            }
            Ok(())
        };
        let mut parser = sse::Parser::with_names();
        let mut buffer = vec![0u8; 16 * 1024];
        let parse = |error: sse::Error| match error {
            sse::Error::InvalidUtf8 => plain("SSE stream contains invalid UTF-8."),
            sse::Error::EventTooLarge => plain(format!("SSE event exceeded the {}-character limit.", sse::EVENT_CHARACTER_LIMIT)),
        };
        check()?;
        loop {
            let read = body.read(&mut buffer);
            check()?;
            let count = read.map_err(|_| plain("transport_failed: Outbound transport failed."))?;
            if count == 0 {
                break;
            }
            for item in parser.push(&buffer[..count]).map_err(parse)? {
                check()?;
                handle(item)?;
            }
        }
        for item in parser.finish().map_err(parse)? {
            check()?;
            handle(item)?;
        }
        if completed {
            Ok(())
        } else {
            Err(plain("Anthropic stream ended before message_stop."))
        }
    })();
    let mut snapshot = Map::new();
    if let Some(id) = id {
        snapshot.insert("id".into(), json!(id));
    }
    snapshot.insert("usage".into(), Value::Object(usage));
    let streamed = Streamed { text, snapshot: Value::Object(snapshot) };
    match outcome {
        Ok(()) => Ok(streamed),
        Err(error) => Err((error, streamed)),
    }
}

// ---------------------------------------------------------------------------
// The call.
// ---------------------------------------------------------------------------

/// `redactConnectionCredentialError`: the captured key is `[redacted]` in every string of the error.
pub(super) fn hide(error: RouteError, key: &str) -> RouteError {
    if key.is_empty() {
        return error;
    }
    let scrub = |text: &str| text.replace(key, "[redacted]");
    match error {
        RouteError::Text(TextError::Code(message)) => RouteError::Text(TextError::Code(scrub(&message))),
        RouteError::Text(TextError::Partial { partial_text, usage, aborted }) => {
            let usage = usage.map(|usage| serde_json::from_str(&scrub(&usage.to_string())).unwrap_or(Value::Null));
            RouteError::Text(TextError::Partial { partial_text: scrub(&partial_text), usage, aborted })
        }
        other => other,
    }
}

/// The model's own output limit, read once per process (`resolveAnthropicModelMaxTokens`).
fn native_limit(context: &Context, key: &str, model: &str, current: &dyn Fn() -> bool, cancel: &Cancellation) -> Result<u64, RouteError> {
    if let Some(known) = limits().lock().unwrap_or_else(|e| e.into_inner()).get(model) {
        return Ok(*known);
    }
    let stale = || plain("connection_run_lease_stale");
    if !current() {
        return Err(stale());
    }
    let request = HttpRequest {
        method: "GET".into(),
        url: format!("{MODELS_API_URL}/{}", encode_component(model)),
        headers: headers(key),
        body: Vec::new(),
        timeout_ms: TOTAL_TIMEOUT_MS,
        max_bytes: MAX_RESPONSE_BYTES,
        purpose: "remote_api",
    };
    let response = context.transport.stream_cancellable(request, cancel.clone()).map_err(|error| if current() { refused(error) } else { stale() })?;
    if !(200..300).contains(&response.status) {
        return Err(plain(format!("anthropic_model_capability_unavailable:{model}:{}", response.status)));
    }
    let raw = read_all(response.reader, cancel)?;
    let invalid = || plain(format!("anthropic_model_capability_invalid:{model}"));
    // A body that is not JSON is the parser's own `SyntaxError`; its message is the engine's, the class is the same.
    let payload: Value = serde_json::from_slice(&raw).map_err(|_| plain("Unexpected token in JSON."))?;
    if payload.is_null() {
        return Err(plain("Cannot read properties of null (reading 'max_tokens')"));
    }
    let limit = payload.get("max_tokens").and_then(positive_safe_integer).ok_or_else(invalid)?;
    if cancel.is_cancelled() {
        return Err(RouteError::Text(TextError::Aborted));
    }
    limits().lock().unwrap_or_else(|e| e.into_inner()).insert(model.to_owned(), limit);
    Ok(limit)
}

/// `encodeURIComponent`.
pub(super) fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn read_all(mut reader: impl Read, cancel: &Cancellation) -> Result<Vec<u8>, RouteError> {
    let mut raw = Vec::new();
    let read = reader.by_ref().take(MAX_RESPONSE_BYTES as u64 + 1).read_to_end(&mut raw);
    if cancel.is_cancelled() {
        return Err(RouteError::Text(TextError::Aborted));
    }
    read.map_err(|_| plain("transport_failed: Outbound transport failed."))?;
    if raw.len() > MAX_RESPONSE_BYTES {
        return Err(refused(TransportError::TooLarge));
    }
    Ok(raw)
}

/// `invokeAnthropic` for an `anthropic` model, inside the connection the route captured.
pub(super) fn invoke(context: &Context, authority: &RuntimeAuthority, options: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation, scope: Scope, diagnostics: Option<&dyn DiagnosticRedaction>) -> Result<TextResult, RouteError> {
    let current = || match &scope {
        Scope::Lease(lease) => authority.is_current(lease),
        Scope::Ambient => authority.is_ambient_current(Some("anthropic")),
        Scope::Detached => true,
    };
    // `readCodevalancheConnectionRunCredential`: the lease's key, or the legacy environment key.
    let read_key = || -> Result<String, &'static str> {
        match &scope {
            Scope::Lease(lease) => authority.read_credential(lease),
            _ if !current() => Err("connection_run_lease_stale"),
            _ => Ok(context.env("ANTHROPIC_API_KEY").map(trim_ecma).unwrap_or_default().to_owned()),
        }
    };
    // The run keeps its key up front for the redaction of whatever fails.
    let captured = read_key().map_err(plain)?;
    let outcome = exchange(context, options, stream, cancel, &current, &read_key, diagnostics);
    outcome.map_err(|error| match error {
        // A fence that landed during the call is the error an abort carries.
        RouteError::Text(TextError::Aborted) if !current() => plain("connection_run_lease_stale"),
        other => hide(other, &captured),
    })
}

fn exchange(
    context: &Context,
    options: &Value,
    stream: Option<&mut dyn FnMut(&str)>,
    cancel: &Cancellation,
    current: &dyn Fn() -> bool,
    read_key: &dyn Fn() -> Result<String, &'static str>,
    diagnostics: Option<&dyn DiagnosticRedaction>,
) -> Result<TextResult, RouteError> {
    let aborted = || RouteError::Text(TextError::Aborted);
    let stale = || plain("connection_run_lease_stale");
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    if cancel.is_cancelled() {
        return Err(aborted());
    }
    let key = read_key().map_err(plain)?;
    if key.is_empty() {
        return Err(plain("ANTHROPIC_API_KEY is missing."));
    }
    assert_text_prompt(options.get("prompt"))?;
    let name = model_name(model_id);
    // `options.maxOutputTokens !== undefined`: a stated limit (even a null one) is never looked up.
    let max_tokens = match options.get("maxOutputTokens") {
        Some(stated) => positive_safe_integer(stated).ok_or_else(|| plain(format!("anthropic_native_max_tokens_unavailable:{name}")))?,
        None => native_limit(context, &key, &name, current, cancel)?,
    };
    if cancel.is_cancelled() {
        return Err(aborted());
    }
    let streaming = stream.is_some();
    if !current() {
        return Err(stale());
    }
    let body = crate::json_compat::to_vec(&request_body(options, max_tokens, streaming)?).map_err(|_| plain("anthropic_request_failed"))?;
    if body.len() > MAX_REQUEST_BYTES {
        return Err(plain("request_body_too_large: Outbound request body exceeds its class limit."));
    }
    let request = HttpRequest {
        method: "POST".into(),
        url: MESSAGES_API_URL.into(),
        headers: headers(&key),
        body,
        timeout_ms: TOTAL_TIMEOUT_MS,
        max_bytes: MAX_RESPONSE_BYTES,
        purpose: "remote_api",
    };
    // `beforeDispatch`: a lease that was fenced on the way to the wire is the error, whatever the wire said.
    let response = context.transport.stream_cancellable(request, cancel.clone()).map_err(|error| if current() { refused(error) } else { stale() })?;
    if !(200..300).contains(&response.status) {
        let raw = read_all(response.reader, cancel)?;
        return Err(plain(format!("Anthropic request failed with status {}: {}", response.status, summarize_with(&String::from_utf8_lossy(&raw), diagnostics))));
    }
    let Some(on_delta) = stream else {
        let raw = read_all(response.reader, cancel)?;
        return buffered(&raw, model_id);
    };
    match read_stream(response.reader, cancel, on_delta) {
        Ok(streamed) => {
            if streamed.text.chars().all(is_space) {
                return Err(empty());
            }
            Ok(TextResult { usage: usage_of(&streamed.snapshot, model_id), text: streamed.text })
        }
        Err((error, streamed)) => {
            if streamed.text.is_empty() {
                return Err(error);
            }
            let flagged = cancel.is_cancelled() || matches!(error, RouteError::Text(TextError::Aborted));
            Err(RouteError::Text(TextError::Partial { usage: Some(usage_of(&streamed.snapshot, model_id)), partial_text: streamed.text, aborted: flagged }))
        }
    }
}
