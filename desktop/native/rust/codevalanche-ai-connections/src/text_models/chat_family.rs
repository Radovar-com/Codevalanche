//! The chat-completions family of the text route: `deepseek`, `moonshot` and
//! `meta` (`deepseekChatCompletionsRuntime.ts`, `moonshotChatCompletionsRuntime.ts`,
//! `metaChatCompletionsRuntime.ts`). One request, one reader and one error
//! vocabulary, three contract tables ([`super::chat_family_contract`]). Like the
//! cloud provider ([`crate::compatible_cloud`]) they speak OpenAI's
//! chat-completions dialect and read its server-sent events with the same
//! reader; unlike it they have fixed endpoints, a key from the call's lease (or
//! the legacy environment), a transcript that keeps the `assistant` role, and
//! no retry: the provider rows bypass `createProvider`, so a failure is the
//! caller's to retry.
//!
//! What reaches a caller is Node's own text: `<code>: <sentence>`. The lease's
//! key is `[redacted]` in every string of an error that leaves; a successful
//! answer is not rewritten.
use super::chat_family_contract::{Family, Model};
use super::{
    zai::{count, is_space, js_string, number},
    RouteError, Scope,
};
use crate::{
    cancellation::Cancellation,
    compatible_cloud::{
        stream::{self, object, truthy, Frames},
        Abort, Failure, TextError, TextResult,
    },
    connections_runtime::RuntimeAuthority,
    trim_ecma, Context, HttpRequest, TransportError,
};
use serde_json::{json, Value};
use std::io::Read;

const MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const TOTAL_TIMEOUT_MS: u64 = 310_000;

/// A typed error of the family (`MoonshotChatCompletionsError` and its siblings):
/// the code, the message (`<code>: <sentence>`) and the status the provider answered with.
#[derive(Debug, Clone, PartialEq)]
pub struct FamilyFailure {
    pub name: &'static str,
    pub code: String,
    pub message: String,
    pub status: Option<u16>,
}

fn plain(message: impl Into<String>) -> RouteError {
    RouteError::Text(TextError::Code(message.into()))
}
fn refuse(family: &Family, reason: &str, detail: &str) -> RouteError {
    RouteError::Family(FamilyFailure { name: family.error_name, code: family.code(reason), message: family.message(reason, detail), status: None })
}
/// A failure inside the exchange that carries a family error's message.
fn coded(family: &Family, reason: &str, detail: &str) -> Failure {
    Failure::Code(family.message(reason, detail))
}
/// What a [`Failure::Code`] of the exchange is as an error: the code is what precedes the first `: `.
fn from_code(family: &Family, message: String) -> RouteError {
    let code = message.split(": ").next().unwrap_or_default().to_owned();
    RouteError::Family(FamilyFailure { name: family.error_name, code, message, status: None })
}
fn invalid(family: &Family) -> Failure {
    coded(family, "response_invalid", &format!("{} returned an invalid chat-completions response.", family.label))
}

/// `isTextModelMessageArray`.
fn message_array(turns: &[Value]) -> bool {
    turns.iter().all(|turn| {
        let (Some(role), Some(_)) = (turn.get("role").and_then(Value::as_str), turn.get("content").and_then(Value::as_str)) else { return false };
        matches!(role, "system" | "user" | "assistant") || (role == "tool" && turn.get("toolName").and_then(Value::as_str).is_some())
    })
}
/// `Number.isSafeInteger`.
fn safe_integer(value: &Value) -> Option<f64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && number.abs() <= 9_007_199_254_740_991.0).then_some(number)
}

/// `assert<Provider>TextInvocation`: the model the call names and the refusals that need no network.
fn assert_invocation(family: &Family, options: &Value) -> Result<&'static Model, RouteError> {
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let Some(model) = family.resolve(model_id) else { return Err(refuse(family, "model_mismatch", &family.model_refusal(model_id))) };
    match options.get("prompt") {
        Some(Value::String(_)) => {}
        Some(Value::Array(turns)) if message_array(turns) => {}
        Some(Value::Array(_)) => return Err(refuse(family, "multipart_unsupported", &family.text_only())),
        _ => return Err(refuse(family, "option_unsupported", &family.text_only())),
    }
    if options.get("responseFormat").and_then(Value::as_str) == Some("json") || options.get("jsonSchema").is_some() {
        return Err(refuse(family, "json_schema_unsupported", &family.structured_output()));
    }
    if options.get("reasoningEffort").is_some() {
        return Err(refuse(family, "reasoning_unsupported", family.reasoning_refusal));
    }
    if let Some(limit) = options.get("maxOutputTokens") {
        if !safe_integer(limit).is_some_and(|value| value > 0.0 && value <= model.ceiling as f64) {
            return Err(refuse(family, "option_unsupported", &family.output_limit(model)));
        }
    }
    Ok(model)
}

fn escape_attribute(value: &str) -> String {
    value.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
}

/// `build<Provider>ChatTranscript`: `assistant` stays `assistant`, a tool turn is a user turn
/// carrying its fence, every turn has content. A refusal is the transcript error wrapped in the
/// family's own (so its code appears twice, as it does in Node).
fn transcript(family: &Family, options: &Value) -> Result<Vec<Value>, RouteError> {
    let refused = |detail: String| {
        let inner = family.message("transcript_invalid", &detail);
        refuse(family, "transcript_invalid", &inner)
    };
    let content = |text: &str, label: &str| -> Result<(), RouteError> { if text.is_empty() { Err(refused(family.empty_turn(label))) } else { Ok(()) } };
    let mut messages = Vec::new();
    if let Some(system) = options.get("systemInstruction").filter(|value| truthy(Some(value))) {
        messages.push(json!({"role": "system", "content": system}));
    }
    match options.get("prompt") {
        Some(Value::String(text)) => {
            content(text, "prompt")?;
            messages.push(json!({"role": "user", "content": text}));
        }
        Some(Value::Array(turns)) if message_array(turns) => {
            if turns.is_empty() {
                return Err(refused(family.no_messages()));
            }
            for (index, turn) in turns.iter().enumerate() {
                let (role, text) = (turn.get("role").and_then(Value::as_str).unwrap_or_default(), turn.get("content").and_then(Value::as_str).unwrap_or_default());
                let sent = if role == "tool" { format!("<tool_result name=\"{}\">\n{text}\n</tool_result>", escape_attribute(turn.get("toolName").and_then(Value::as_str).unwrap_or_default())) } else { text.to_owned() };
                content(&sent, &format!("prompt[{index}]"))?;
                let wire = match role {
                    "system" => "system",
                    "assistant" => "assistant",
                    _ => "user",
                };
                messages.push(json!({"role": wire, "content": sent}));
            }
        }
        _ => return Err(refused(family.text_array_only())),
    }
    Ok(messages)
}

/// `build<Provider>RequestBody`.
fn request_body(family: &Family, model: &Model, options: &Value, streaming: bool) -> Result<Value, RouteError> {
    let mut body = serde_json::Map::new();
    body.insert("model".into(), json!(model.wire));
    body.insert("messages".into(), Value::Array(transcript(family, options)?));
    if let Some(limit) = options.get("maxOutputTokens").and_then(Value::as_f64) {
        body.insert(family.limit_field.into(), json!(limit as u64));
    }
    if family.temperature_by_model && !model.reasons {
        if let Some(temperature) = options.get("temperature").filter(|value| value.is_number()) {
            body.insert("temperature".into(), temperature.clone());
        }
    }
    if streaming {
        body.insert("stream".into(), json!(true));
        body.insert("stream_options".into(), json!({"include_usage": true}));
    }
    Ok(Value::Object(body))
}

// ---------------------------------------------------------------------------
// Usage.
// ---------------------------------------------------------------------------

/// `parse<Provider>ReportedUsage` and `buildTextModelUsage` (inclusive input, a total closed over
/// input and output): the provider's counts, the request id, and the cache-read split when the
/// provider reported any count at all. `Err` is a cache split that does not fit its input.
fn usage_row(family: &Family, model_id: &str, id: Option<&str>, usage: Option<&Value>) -> Result<Value, Failure> {
    let record = usage.filter(|usage| usage.is_object() || usage.is_array());
    let counts = |name: &str| record.and_then(|usage| count(object(Some(usage)).get(name)));
    let details = |parent: &str, name: &str| record.and_then(|usage| count(object(object(Some(usage)).get(parent)).get(name)));
    let input = counts("prompt_tokens").or_else(|| counts("input_tokens"));
    let output = counts("completion_tokens").or_else(|| counts("output_tokens"));
    let reported_total = counts("total_tokens");
    let mut cache_read = counts(family.usage.cache_field).or_else(|| details("prompt_tokens_details", "cached_tokens"));
    let mut reasoning = if family.usage.reasoning_tokens { details("completion_tokens_details", "reasoning_tokens") } else { None };
    // The registry's door drops a report that carries no token count, and its cache and reasoning fields with it.
    if family.usage.through_door && input.is_none() && output.is_none() && reported_total.is_none() {
        (cache_read, reasoning) = (None, None);
    }
    if input.is_some_and(|input| cache_read.unwrap_or(0.0) > input) {
        return Err(Failure::Other);
    }
    // A reported total that its own parts refute is dropped, and the sum stands in.
    let total = match input.zip(output) {
        Some((input, output)) => Some(input + output),
        None => reported_total,
    };
    let source = if input.is_some() || output.is_some() || total.is_some() { "provider" } else { "unavailable" };
    Ok(json!({
        "provider": family.provider, "modelId": model_id, "providerRequestId": id,
        "inputTokens": number(input), "outputTokens": number(output), "totalTokens": number(total),
        "cacheReadInputTokens": number(cache_read), "cacheCreationInputTokens": null, "reasoningOutputTokens": number(reasoning),
        "source": source,
    }))
}

/// `readStringField(payload, ["id"])`.
fn request_id(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|id| !id.chars().all(is_space))
}

// ---------------------------------------------------------------------------
// The answer.
// ---------------------------------------------------------------------------

/// `String(value)` in a template: `null` is `null`.
fn template(value: &Value) -> String {
    if value.is_null() {
        "null".into()
    } else {
        js_string(value)
    }
}

/// The terminal-model check both paths run: a model that is not the selected one is refused, never relabelled.
struct Identity<'a> {
    family: &'a Family,
    model: &'a Model,
    reasoning: String,
}
impl Identity<'_> {
    fn check(&self, wire: Option<&str>) -> Result<(), Failure> {
        match wire {
            Some(wire) if wire != self.model.wire => Err(Failure::Code(self.family.message("terminal_model_mismatch", &self.family.terminal_mismatch(wire, self.model)))),
            _ => Ok(()),
        }
    }
}
impl Frames for Identity<'_> {
    fn inspect(&mut self, _: &Value) -> Result<(), Failure> {
        Ok(())
    }
    fn model(&mut self, reported: Option<&str>) -> Result<(), Failure> {
        self.check(reported)
    }
    fn reasoning(&mut self, text: &str) {
        self.reasoning.push_str(text);
    }
}

/// `payload.choices?.[0]`.
fn first_choice(payload: &Value) -> Option<&Value> {
    match payload.get("choices") {
        Some(Value::Array(items)) => items.first(),
        Some(other @ Value::Object(_)) => other.get("0"),
        _ => None,
    }
}

/// `extract<Provider>VisibleText`: a string, or the text of every part; a null part is a TypeError.
fn visible_text(payload: &Value) -> Result<String, Failure> {
    let content = first_choice(payload).and_then(|choice| object(choice.get("message")).get("content"));
    match content {
        Some(Value::String(text)) => Ok(text.clone()),
        Some(Value::Array(parts)) => {
            let mut text = String::new();
            for part in parts {
                if part.is_null() {
                    return Err(Failure::Other);
                }
                if let Some(Value::String(piece)) = object(Some(part)).get("text") {
                    text.push_str(piece);
                }
            }
            Ok(text)
        }
        _ => Ok(String::new()),
    }
}

/// The answer of a buffered call (`readXJsonResponse`, the terminal-model check, the text, the usage).
fn buffered(family: &Family, model: &Model, model_id: &str, raw: &[u8]) -> Result<TextResult, Failure> {
    let decoded = String::from_utf8_lossy(raw);
    let body = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    if body.chars().all(is_space) {
        return Err(coded(family, "response_invalid", &format!("{} returned an empty response.", family.label)));
    }
    let payload: Value = serde_json::from_str(body).map_err(|_| coded(family, "response_invalid", &format!("{} returned malformed JSON.", family.label)))?;
    if !(payload.is_object() || payload.is_array()) {
        return Err(coded(family, "response_invalid", &format!("{} returned an invalid response object.", family.label)));
    }
    let identity = Identity { family, model, reasoning: String::new() };
    match payload.get("model") {
        None => {}
        Some(Value::String(wire)) => identity.check(Some(wire))?,
        Some(other) => return Err(Failure::Code(family.message("terminal_model_mismatch", &family.terminal_mismatch(&template(other), model)))),
    }
    let text = visible_text(&payload)?;
    if trim_ecma(&text).is_empty() {
        let reasoning = match first_choice(&payload).and_then(|choice| object(choice.get("message")).get("reasoning_content")) {
            Some(Value::String(text)) => text.as_str(),
            _ => "",
        };
        let (reason, detail) = family.answerless(reasoning, "response", model);
        return Err(coded(family, reason, &detail));
    }
    let usage = usage_row(family, model_id, request_id(payload.get("id")), payload.get("usage"))?;
    Ok(TextResult { text, usage })
}

/// The key is `[redacted]` in every string of an error that leaves (`redactConnectionCredentialError`).
pub(super) fn hide(error: RouteError, key: &str) -> RouteError {
    if key.is_empty() {
        return error;
    }
    let scrub = |text: &str| text.replace(key, "[redacted]");
    match error {
        RouteError::Text(TextError::Code(message)) => RouteError::Text(TextError::Code(scrub(&message))),
        RouteError::Family(failure) => RouteError::Family(FamilyFailure { message: scrub(&failure.message), code: scrub(&failure.code), ..failure }),
        RouteError::Text(TextError::Partial { partial_text, usage, aborted }) => {
            let usage = usage.map(|usage| serde_json::from_str(&scrub(&usage.to_string())).unwrap_or(Value::Null));
            RouteError::Text(TextError::Partial { partial_text: scrub(&partial_text), usage, aborted })
        }
        other => other,
    }
}

// ---------------------------------------------------------------------------
// The call.
// ---------------------------------------------------------------------------

/// `invoke<Provider>ChatCompletionsTextModel` for a model of the family, inside the connection the route captured.
pub(super) fn invoke(
    context: &Context,
    authority: &RuntimeAuthority,
    family: &'static Family,
    options: &Value,
    stream: Option<&mut dyn FnMut(&str)>,
    cancel: &Cancellation,
    scope: Scope,
) -> Result<TextResult, RouteError> {
    let model = assert_invocation(family, options)?;
    let current = || match &scope {
        Scope::Lease(lease) => authority.is_current(lease),
        Scope::Ambient => authority.is_ambient_current(Some(family.provider)),
        Scope::Detached => true,
    };
    // `readCodevalancheConnectionRunCredential`: the lease's key, or the legacy environment key.
    let read_key = || -> Result<String, &'static str> {
        match &scope {
            Scope::Lease(lease) => authority.read_credential(lease),
            _ if !current() => Err("connection_run_lease_stale"),
            _ => Ok(context.env(family.env_var).map(trim_ecma).unwrap_or_default().to_owned()),
        }
    };
    // The run keeps its key up front for the redaction of whatever fails.
    let captured = read_key().map_err(plain)?;
    exchange(context, family, model, options, stream, cancel, &current, &read_key).map_err(|error| match error {
        // A fence that landed during the call is the error an abort carries.
        RouteError::Text(TextError::Aborted) if !current() => plain("connection_run_lease_stale"),
        other => hide(other, &captured),
    })
}

fn read_body(mut reader: impl Read) -> Result<Vec<u8>, Failure> {
    let mut raw = Vec::new();
    reader.by_ref().take(MAX_RESPONSE_BYTES as u64 + 1).read_to_end(&mut raw).map_err(|_| Failure::Other)?;
    if raw.len() > MAX_RESPONSE_BYTES {
        return Err(Failure::Other);
    }
    Ok(raw)
}

#[allow(clippy::too_many_arguments)]
fn exchange(
    context: &Context,
    family: &'static Family,
    model: &'static Model,
    options: &Value,
    stream: Option<&mut dyn FnMut(&str)>,
    cancel: &Cancellation,
    current: &dyn Fn() -> bool,
    read_key: &dyn Fn() -> Result<String, &'static str>,
) -> Result<TextResult, RouteError> {
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    if cancel.is_cancelled() {
        return Err(RouteError::Text(TextError::Aborted));
    }
    let key = read_key().map_err(plain)?;
    if key.is_empty() {
        return Err(refuse(family, "api_key_missing", &family.key_missing()));
    }
    // Built before any socket exists: a transcript refusal surfaces as itself.
    let body = crate::json_compat::to_vec(&request_body(family, model, options, stream.is_some())?).map_err(|_| from_code(family, invalid_message(family)))?;
    if !current() {
        return Err(plain("connection_run_lease_stale"));
    }
    // A request over the class limit is refused by the outbound client, which a fetch reports as its network error.
    let network = || -> RouteError {
        if !current() {
            plain("connection_run_lease_stale")
        } else if cancel.is_cancelled() {
            RouteError::Text(TextError::Aborted)
        } else {
            refuse(family, "network_error", &family.network())
        }
    };
    if body.len() > MAX_REQUEST_BYTES {
        return Err(network());
    }
    let request = HttpRequest {
        method: "POST".into(),
        url: family.endpoint.to_owned(),
        headers: [("content-type".to_owned(), "application/json".to_owned()), ("authorization".to_owned(), format!("Bearer {key}"))].into(),
        body,
        timeout_ms: TOTAL_TIMEOUT_MS,
        max_bytes: MAX_RESPONSE_BYTES,
        purpose: "remote_api",
    };
    let response = match context.transport.stream_cancellable(request, cancel.clone()) {
        Ok(response) => response,
        Err(TransportError::Cancelled) if current() => return Err(RouteError::Text(TextError::Aborted)),
        Err(_) => return Err(network()),
    };
    if !(200..300).contains(&response.status) {
        let (reason, sentence) = family.http(response.status);
        return Err(RouteError::Family(FamilyFailure { name: family.error_name, code: family.code(reason), message: family.message(reason, &sentence), status: Some(response.status) }));
    }
    let outcome = answer(family, model, model_id, response.reader, stream, cancel);
    outcome.map_err(|failure| match failure {
        Failure::Partial { text, usage, aborted } => RouteError::Text(TextError::Partial { partial_text: text, usage, aborted }),
        Failure::Code(message) => from_code(family, message),
        // Any other error: the caller's abort, else the family's own invalid response.
        Failure::Other if cancel.is_cancelled() => RouteError::Text(TextError::Aborted),
        Failure::Other => from_code(family, invalid_message(family)),
    })
}

fn invalid_message(family: &Family) -> String {
    family.message("response_invalid", &format!("{} returned an invalid chat-completions response.", family.label))
}

/// The buffered answer, or the stream read as the shared chat-completions reader reads it.
fn answer(
    family: &'static Family,
    model: &'static Model,
    model_id: &str,
    reader: Box<dyn Read + Send>,
    stream: Option<&mut dyn FnMut(&str)>,
    cancel: &Cancellation,
) -> Result<TextResult, Failure> {
    let Some(observer) = stream else {
        return buffered(family, model, model_id, &read_body(reader)?);
    };
    let abort = Abort::caller(cancel.clone());
    let mut identity = Identity { family, model, reasoning: String::new() };
    let usage = |id: Option<&str>, usage: Option<&Value>| usage_row(family, model_id, id, usage);
    let streamed = stream::read(reader, &abort, &mut identity, &usage, &mut |delta: &str| {
        observer(delta);
        Ok(())
    })?;
    if trim_ecma(&streamed.text).is_empty() {
        let (reason, detail) = family.answerless(&identity.reasoning, "stream", model);
        return Err(coded(family, reason, &detail));
    }
    Ok(TextResult { text: streamed.text, usage: streamed.usage })
}

#[cfg(test)]
mod tests {
    use crate::text_models::chat_family_contract::{DEEPSEEK, META, MOONSHOT};

    #[test]
    fn the_three_tables_have_their_own_endpoints_credentials_and_limits() {
        for (family, endpoint, key, limit) in [
            (&DEEPSEEK, "https://api.deepseek.com/v1/chat/completions", "DEEPSEEK_API_KEY", "max_tokens"),
            (&MOONSHOT, "https://api.moonshot.ai/v1/chat/completions", "MOONSHOT_API_KEY", "max_completion_tokens"),
            (&META, "https://api.meta.ai/v1/chat/completions", "META_API_KEY", "max_completion_tokens"),
        ] {
            assert_eq!((family.endpoint, family.env_var, family.limit_field), (endpoint, key, limit));
        }
    }

    #[test]
    fn deepseek_reads_its_retired_ids_as_flash_and_the_others_match_exactly() {
        assert_eq!(DEEPSEEK.resolve("  DeepSeek:DeepSeek-Chat ").map(|model| model.wire), Some("deepseek-flash"));
        assert_eq!(DEEPSEEK.resolve("deepseek:deepseek-reasoner").map(|model| model.wire), Some("deepseek-flash"));
        assert_eq!(DEEPSEEK.resolve("deepseek:deepseek-v4-pro").map(|model| model.wire), Some("deepseek-v4-pro"));
        assert!(DEEPSEEK.resolve("deepseek:deepseek").is_none());
        assert!(MOONSHOT.resolve("Moonshot:kimi-k3").is_none());
        assert!(MOONSHOT.resolve("moonshot:kimi-k3").is_some());
        assert!(META.resolve(" meta:muse-spark-1.3").is_none());
    }
}
