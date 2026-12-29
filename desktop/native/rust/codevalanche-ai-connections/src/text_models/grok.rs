//! The `grok` row of the text route: xAI's Responses API with the person's API key
//! (`grokResponsesRuntime.ts`, `invokeGrokResponsesTextModel`). One attested
//! model, plain text only: structured output, reasoning controls, attachments and
//! assistant turns are refused with the named codes Node gives them, and a failed
//! call is not retried (the row bypasses `createProvider`).
//!
//! Every error is Node's `GrokResponsesError`, `<code>: <detail>`, where the detail
//! never carries the provider's own words (a failed status names only the status).
//! The credential is removed from every string of an error before it leaves, as
//! the connection scope does it.
//!
//! The two phase deadlines Node arms on top of the outbound class's own (30 s for
//! the headers and between two events of a stream) are the transport's here: a call
//! that exceeds the total deadline before the headers read as Node's
//! `grok_timeout`, as does a body still unfinished at the deadline; a stream that
//! breaks off reads as the outbound client's `transport_failed`.
use super::{
    anthropic::{hide, message_array, plain, positive_safe_integer, serialize_prompt, truthy},
    classify,
    openai::{model_name, pump},
    resolve_provider,
    zai::{count, is_space, js_string, number, ProviderFailure, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, TOTAL_TIMEOUT_MS},
    RouteError, Scope,
};
use crate::{
    cancellation::Cancellation,
    compatible_cloud::{sse, TextError, TextResult},
    connections_runtime::RuntimeAuthority,
    trim_ecma, Context, HttpRequest, TransportError,
};
use serde_json::{json, Map, Value};
use std::io::Read;

const ENDPOINT: &str = "https://api.x.ai/v1/responses";

/// `new GrokResponsesError(code, detail)`, with no further evidence.
fn failure(code: &'static str, detail: &str) -> RouteError {
    evidence(code, detail, None, "unknown", false)
}
/// `new GrokResponsesError(code, detail, { status, failureClass, retryable })`.
fn evidence(code: &'static str, detail: &str, status: Option<u16>, failure_class: &'static str, retryable: bool) -> RouteError {
    RouteError::Provider(ProviderFailure { name: "GrokResponsesError", message: format!("{code}: {detail}"), code, status, failure_class, retryable, provider_id: None, cause_code: None })
}
/// The deadline of a phase (`abortForTimeout`).
fn timeout(phase: &str) -> RouteError {
    evidence("grok_timeout", &format!("Responses {phase} deadline exceeded."), None, "network_timeout", true)
}
/// `createGrokHttpError`.
fn http_error(status: u16) -> RouteError {
    let (failure_class, retryable) = match status {
        401 | 403 => ("auth", false),
        429 => ("rate_limit", true),
        500..=599 => ("provider_5xx", true),
        _ => ("unknown", false),
    };
    evidence("grok_http_error", &format!("Responses request failed with status {status}."), Some(status), failure_class, retryable)
}

/// A string field that is not blank (`readStringField`).
fn text_field<'a>(source: &'a Value, name: &str) -> Option<&'a str> {
    source.get(name).and_then(Value::as_str).filter(|text| !text.chars().all(is_space))
}

/// `assertGrokTextInvocation`: what the route refuses before it is given a key.
fn assert_invocation(options: &Value) -> Result<(String, String), RouteError> {
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    match resolve_provider(model_id) {
        Err(_) => return Err(failure("grok_model_mismatch", &format!("Model \"{model_id}\" is not a qualified Grok model."))),
        Ok(provider) if provider != "grok" => return Err(failure("grok_model_mismatch", &format!("Model \"{model_id}\" does not belong to Grok."))),
        Ok(_) => {}
    }
    let Some(("grok", selected)) = classify(model_id) else {
        return Err(failure("grok_model_mismatch", &format!("Model \"{model_id}\" is not a qualified Grok model.")));
    };
    match options.get("prompt") {
        Some(Value::String(_)) => {}
        Some(Value::Array(turns)) if message_array(turns) => {}
        Some(Value::Array(_)) => return Err(failure("grok_multipart_unsupported", "Grok chat-only accepts text prompts.")),
        _ => return Err(failure("grok_option_unsupported", "Grok chat-only accepts text prompts.")),
    }
    if options.get("responseFormat").and_then(Value::as_str) == Some("json") || options.get("jsonSchema").is_some() {
        return Err(failure("grok_json_schema_unsupported", "Grok chat-only does not expose structured output."));
    }
    if options.get("reasoningEffort").is_some() {
        return Err(failure("grok_reasoning_unsupported", "Grok reasoning controls are not attested."));
    }
    // `temperature` is forwarded verbatim; only a value that is not a finite number is refused.
    if options.get("temperature").is_some_and(|value| !value.is_number()) {
        return Err(failure("grok_option_unsupported", "temperature must be a finite number."));
    }
    if options.get("maxOutputTokens").is_some_and(|value| positive_safe_integer(value).is_none()) {
        return Err(failure("grok_option_unsupported", "maxOutputTokens must be a positive safe integer."));
    }
    Ok((format!("grok:{selected}"), selected))
}

/// `buildGrokResponsesRequestBody`.
fn request_body(options: &Value, streaming: bool) -> Result<Value, RouteError> {
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let prompt = serialize_prompt(options.get("prompt"))?;
    let mut body = Map::new();
    body.insert("model".into(), json!(model_name(model_id)));
    body.insert("input".into(), json!([{"role": "user", "content": [{"type": "input_text", "text": prompt}]}]));
    if let Some(system) = options.get("systemInstruction").filter(|system| truthy(Some(system))) {
        body.insert("instructions".into(), system.clone());
    }
    if let Some(limit) = options.get("maxOutputTokens").filter(|limit| limit.is_number()) {
        body.insert("max_output_tokens".into(), limit.clone());
    }
    if let Some(temperature) = options.get("temperature").filter(|value| value.is_number()) {
        body.insert("temperature".into(), temperature.clone());
    }
    if streaming {
        body.insert("stream".into(), json!(true));
    }
    Ok(Value::Object(body))
}

/// `extractGrokUsage`: the kernel's `grok` reading, then `buildTextModelUsage` (inclusive).
fn usage_of(terminal: &Value, model_id: &str) -> Result<Value, RouteError> {
    let usage = terminal.get("usage").filter(|usage| usage.is_object() || usage.is_array());
    let field = |name: &str| usage.and_then(|usage| count(usage.get(name)));
    let nested = |outer: &str, inner: &str| usage.and_then(|usage| usage.get(outer)).and_then(|details| count(details.get(inner)));
    let (input, output, reported_total) = (field("input_tokens"), field("output_tokens"), field("total_tokens"));
    // A payload that reports no token at all is absent: its breakdowns are not read either.
    let reported = input.is_some() || output.is_some() || reported_total.is_some();
    let id = text_field(terminal, "id").or_else(|| text_field(terminal, "response_id"));
    let cache_read = if reported { nested("input_tokens_details", "cached_tokens") } else { None };
    let reasoning = if reported { nested("output_tokens_details", "reasoning_tokens") } else { None };
    if let (Some(input), Some(cache)) = (input.filter(|_| reported), cache_read) {
        if cache > input {
            return Err(plain(format!(
                "text_model_cache_accounting_invariant_violated: cache-read ({}) + cache-creation (unknown) exceeds total input ({}).",
                js_string(&number(Some(cache))),
                js_string(&number(Some(input)))
            )));
        }
    }
    // A total its own parts refute is dropped, and the parts' sum stands in for it.
    let total = input.zip(output).map(|(input, output)| input + output).or(reported_total);
    Ok(json!({
        "provider": "grok", "modelId": model_id, "providerRequestId": id.map_or(Value::Null, |id| json!(id)),
        "inputTokens": number(input), "outputTokens": number(output), "totalTokens": number(total),
        "cacheReadInputTokens": number(cache_read), "cacheCreationInputTokens": null, "reasoningOutputTokens": number(reasoning),
        "source": if input.is_some() || output.is_some() || total.is_some() { "provider" } else { "unavailable" },
    }))
}

/// `extractGrokResponseText`.
fn terminal_text(terminal: &Value) -> String {
    if let Some(text) = text_field(terminal, "output_text") {
        return text.to_owned();
    }
    let Some(output) = terminal.get("output").and_then(Value::as_array) else { return String::new() };
    let mut text = String::new();
    for item in output {
        let Some(content) = item.get("content").and_then(Value::as_array) else { continue };
        for part in content {
            if part.is_object() && part.get("type").and_then(Value::as_str) == Some("output_text") {
                text.push_str(text_field(part, "text").unwrap_or_default());
            }
        }
    }
    text
}

/// `finalizeGrokResponsesResult`.
fn finalize(terminal: &Value, streamed: &str, model_id: &str, qualified: &str, selected: &str) -> Result<TextResult, RouteError> {
    if let Some(executed) = text_field(terminal, "model") {
        if model_name(executed) != selected {
            return Err(failure("grok_terminal_model_mismatch", &format!("Terminal model \"{executed}\" differs from selected model \"{qualified}\".")));
        }
    }
    let text = if streamed.is_empty() { terminal_text(terminal) } else { streamed.to_owned() };
    if text.chars().all(is_space) {
        return Err(failure("grok_response_invalid", "Responses terminal payload did not include text output."));
    }
    Ok(TextResult { usage: usage_of(terminal, model_id)?, text })
}

/// The decoded body of a buffered answer: a record, or the invalid-payload error.
fn buffered(raw: &[u8]) -> Result<Value, RouteError> {
    let decoded = String::from_utf8_lossy(raw);
    let body = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    let payload: Value = serde_json::from_str(body).map_err(|_| failure("grok_response_invalid", "Responses endpoint returned malformed JSON."))?;
    if payload.is_object() || payload.is_array() {
        Ok(payload)
    } else {
        Err(failure("grok_response_invalid", "Responses endpoint returned an invalid payload."))
    }
}

/// `readGrokResponsesStream`.
fn read_stream(body: Box<dyn Read + Send>, cancel: &Cancellation, model_id: &str, names: (&str, &str), on_delta: &mut dyn FnMut(&str)) -> Result<TextResult, RouteError> {
    let mut text = String::new();
    let mut terminal: Option<Value> = None;
    let outcome = (|| {
        let broken = |error: std::io::Error| match error.kind() {
            std::io::ErrorKind::TimedOut => timeout("SSE first-event/idle"),
            _ => plain("transport_failed: Outbound transport failed."),
        };
        pump(body, cancel, true, false, broken, |item| {
            let (named, data) = match item {
                sse::Item::Done | sse::Item::Event(_) => return Ok(()),
                sse::Item::Named { event, data } => (event, data),
            };
            let malformed = || failure("grok_response_invalid", "Responses stream returned malformed JSON.");
            let payload: Value = serde_json::from_str(&data).map_err(|_| malformed())?;
            if !(payload.is_object() || payload.is_array()) {
                return Err(malformed());
            }
            let kind = if named.is_empty() { text_field(&payload, "type").unwrap_or_default().to_owned() } else { named };
            match kind.as_str() {
                "response.output_text.delta" => {
                    if let Some(delta) = text_field(&payload, "delta") {
                        text.push_str(delta);
                        on_delta(delta);
                    }
                }
                "response.completed" => terminal = payload.get("response").filter(|response| response.is_object() || response.is_array()).cloned(),
                "response.incomplete" | "response.failed" | "error" => return Err(failure("grok_stream_incomplete", &format!("Responses stream ended with {kind}."))),
                _ => {}
            }
            Ok(())
        })?;
        match &terminal {
            None => Err(failure("grok_stream_incomplete", "Responses stream ended before response.completed.")),
            Some(terminal) => finalize(terminal, &text, model_id, names.0, names.1),
        }
    })();
    match outcome {
        Ok(result) => Ok(result),
        Err(error) if text.is_empty() || matches!(error, RouteError::Text(TextError::Partial { .. })) => Err(error),
        Err(error) => {
            let usage = match &terminal {
                Some(terminal) => Some(usage_of(terminal, model_id)?),
                None => None,
            };
            let aborted = cancel.is_cancelled() || matches!(error, RouteError::Text(TextError::Aborted));
            Err(RouteError::Text(TextError::Partial { partial_text: text, usage, aborted }))
        }
    }
}

/// `invokeGrokResponsesTextModel`, inside the connection the route captured.
pub(super) fn invoke(context: &Context, authority: &RuntimeAuthority, options: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation, scope: Scope) -> Result<TextResult, RouteError> {
    // The options are checked before the connection scope is entered.
    let (qualified, selected) = assert_invocation(options)?;
    let current = || match &scope {
        Scope::Lease(lease) => authority.is_current(lease),
        Scope::Ambient => authority.is_ambient_current(Some("grok")),
        Scope::Detached => true,
    };
    let read_key = || -> Result<String, &'static str> {
        match &scope {
            Scope::Lease(lease) => authority.read_credential(lease),
            _ if !current() => Err("connection_run_lease_stale"),
            _ => Ok(context.env("XAI_API_KEY").map(trim_ecma).unwrap_or_default().to_owned()),
        }
    };
    // The run keeps its key up front for the redaction of whatever fails.
    let captured = read_key().map_err(plain)?;
    let outcome = exchange(context, options, stream, cancel, &current, &read_key, (&qualified, &selected));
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
    names: (&str, &str),
) -> Result<TextResult, RouteError> {
    let aborted = || RouteError::Text(TextError::Aborted);
    let stale = || plain("connection_run_lease_stale");
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    if cancel.is_cancelled() {
        return Err(aborted());
    }
    let key = read_key().map_err(plain)?;
    if key.is_empty() {
        return Err(failure("grok_api_key_missing", "XAI_API_KEY is missing."));
    }
    let body = crate::json_compat::to_vec(&request_body(options, stream.is_some())?).map_err(|_| plain("grok_request_failed"))?;
    if body.len() > MAX_REQUEST_BYTES {
        // The outbound client refuses it before the wire, and the refusal reads as a failure before the headers.
        return Err(failure("grok_network_error", "Responses request failed before response headers were received."));
    }
    if !current() {
        return Err(stale());
    }
    let request = HttpRequest {
        method: "POST".into(),
        url: ENDPOINT.into(),
        headers: [("content-type", "application/json".to_owned()), ("authorization", format!("Bearer {key}"))].into_iter().map(|(name, value)| (name.to_owned(), value)).collect(),
        body,
        timeout_ms: TOTAL_TIMEOUT_MS,
        max_bytes: MAX_RESPONSE_BYTES,
        purpose: "remote_api",
    };
    let response = context.transport.stream_cancellable(request, cancel.clone()).map_err(|error| {
        if !current() {
            stale()
        } else if cancel.is_cancelled() || matches!(error, TransportError::Cancelled) {
            aborted()
        } else if matches!(error, TransportError::Timeout) {
            timeout("response headers")
        } else {
            let detail = "Responses request failed before response headers were received.";
            match error {
                TransportError::AddressForbidden | TransportError::TooLarge => failure("grok_network_error", detail),
                _ => evidence("grok_network_error", detail, None, "network_timeout", true),
            }
        }
    })?;
    if !(200..300).contains(&response.status) {
        return Err(http_error(response.status));
    }
    let Some(on_delta) = stream else {
        let mut raw = Vec::new();
        let read = response.reader.take(MAX_RESPONSE_BYTES as u64 + 1).read_to_end(&mut raw);
        if cancel.is_cancelled() {
            return Err(aborted());
        }
        if read.as_ref().is_err_and(|error| error.kind() == std::io::ErrorKind::TimedOut) {
            return Err(timeout("JSON body"));
        }
        if read.is_err() || raw.len() > MAX_RESPONSE_BYTES {
            return Err(failure("grok_response_invalid", "Responses endpoint returned malformed JSON."));
        }
        return finalize(&buffered(&raw)?, "", model_id, names.0, names.1);
    };
    read_stream(response.reader, cancel, model_id, names, on_delta)
}
