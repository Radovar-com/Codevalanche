//! The `openai` row of the text route: OpenAI's own API with the person's key
//! (`invokeOpenAiNativeTextModel` in `nativeTextModels.ts`, `openAiStreaming.ts`).
//! A text prompt without a reasoning effort goes to Chat Completions; an
//! attachment prompt or a reasoning effort goes to the Responses API. Either
//! way a 400 that rejects `temperature` is sent once more without it, the answer
//! streams when the caller observes the text, and the errors are Node's plain
//! messages with the captured key removed.
//!
//! Node calls the global `fetch` here, so a transport failure reads `fetch failed`
//! (and a body that breaks off reads `terminated`), not an outbound-client code.
use super::{
    anthropic::{hide, plain, truthy},
    driver,
    zai::{count, escape_attribute, is_space, js_string, number, summarize_with, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES, TOTAL_TIMEOUT_MS},
    DiagnosticRedaction, ProviderFailure, RouteError, Scope,
};
use crate::{
    cancellation::Cancellation,
    compatible_cloud::{sse, TextError, TextResult},
    connections_runtime::RuntimeAuthority,
    trim_ecma, Context, HttpRequest, HttpStreamResponse, TransportError,
};
use serde_json::{json, Map, Value};
use std::io::Read;

const CHAT_URL: &str = "https://api.openai.com/v1/chat/completions";
const RESPONSES_URL: &str = "https://api.openai.com/v1/responses";
const ASSISTANT_TURN: &str = "text_model_assistant_turn_unsupported: This provider flattens the prompt into one turn and cannot carry an assistant turn.";
const TEXT_ONLY: &str = "OpenAI chat completions adapter only accepts text prompts.";
const TEXT_DOCUMENTS: [&str; 6] = ["application/markdown", "application/svg+xml", "image/svg+xml", "text/markdown", "text/plain", "text/x-markdown"];

/// `isTextModelMessageArray`.
fn message_array(turns: &[Value]) -> bool {
    turns.iter().all(|turn| {
        let (Some(role), Some(_)) = (turn.get("role").and_then(Value::as_str), turn.get("content").and_then(Value::as_str)) else { return false };
        matches!(role, "system" | "user" | "assistant") || (role == "tool" && turn.get("toolName").and_then(Value::as_str).is_some())
    })
}
/// `isTextModelTextPrompt`.
fn text_prompt(prompt: Option<&Value>) -> bool {
    match prompt {
        Some(Value::String(_)) => true,
        Some(Value::Array(turns)) => message_array(turns),
        _ => false,
    }
}
/// `formatTextModelMessageForProvider`.
fn format_turn(turn: &Value) -> Result<String, RouteError> {
    let content = turn.get("content").and_then(Value::as_str).unwrap_or_default();
    match turn.get("role").and_then(Value::as_str).unwrap_or_default() {
        "system" => Ok(format!("<system_message>\n{content}\n</system_message>")),
        "tool" => Ok(format!("<tool_result name=\"{}\">\n{content}\n</tool_result>", escape_attribute(turn.get("toolName").and_then(Value::as_str).unwrap_or_default()))),
        "assistant" => Err(plain(ASSISTANT_TURN)),
        _ => Ok(content.to_owned()),
    }
}
/// `serializeTextModelPromptForProvider`.
fn serialize(prompt: &Value) -> Result<String, RouteError> {
    match prompt {
        Value::String(text) => Ok(text.clone()),
        Value::Array(turns) => Ok(turns.iter().map(format_turn).collect::<Result<Vec<_>, _>>()?.join("\n\n")),
        _ => Err(plain(TEXT_ONLY)),
    }
}

/// `stripProviderPrefix`.
pub(super) fn model_name(model_id: &str) -> String {
    let trimmed = trim_ecma(model_id);
    match trimmed.find(':') {
        Some(at) if at > 0 && driver(&trimmed[..at]).is_some() => trimmed[at + 1..].to_owned(),
        _ => trimmed.to_owned(),
    }
}

/// `toOpenAiResponseJsonSchema`: `const` becomes a one-value `enum`, `oneOf` becomes `anyOf`.
fn schema_value(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(schema_value).collect()),
        Value::Object(map) => {
            let mut normalized = Map::new();
            for (key, entry) in map {
                match (key.as_str(), entry) {
                    ("const", _) => {}
                    ("oneOf", Value::Array(items)) => {
                        normalized.insert("anyOf".into(), Value::Array(items.iter().map(schema_value).collect()));
                    }
                    _ => {
                        normalized.insert(key.clone(), schema_value(entry));
                    }
                }
            }
            if let Some(constant) = map.get("const") {
                if !matches!(normalized.get("enum"), Some(Value::Array(_))) {
                    normalized.insert("enum".into(), json!([constant]));
                    if !truthy(normalized.get("type")) {
                        let kind = match constant {
                            Value::Number(_) => "number",
                            Value::Bool(_) => "boolean",
                            Value::Array(_) => "array",
                            Value::Object(_) => "object",
                            Value::Null => "null",
                            Value::String(_) => "string",
                        };
                        normalized.insert("type".into(), json!(kind));
                    }
                }
            }
            Value::Object(normalized)
        }
        other => other.clone(),
    }
}
/// `resolveOpenAiJsonSchemaForModel`: the caller's schema, or any object.
fn json_schema(options: &Value) -> (Option<Value>, Value, Value) {
    match options.get("jsonSchema").filter(|schema| schema.is_object()) {
        Some(schema) => (
            schema.get("name").cloned(),
            schema_value(schema.get("schema").unwrap_or(&Value::Null)),
            schema.get("strict").filter(|strict| !strict.is_null()).cloned().unwrap_or(json!(false)),
        ),
        None => (Some(json!("json_response")), json!({"type": "object", "additionalProperties": true}), json!(false)),
    }
}

fn temperature(options: &Value) -> Value {
    options.get("temperature").filter(|value| !value.is_null()).cloned().unwrap_or_else(|| json!(0.1))
}

/// `buildOpenAiRequestBody` (Chat Completions).
fn chat_body(options: &Value, with_temperature: bool, streaming: bool) -> Result<Value, RouteError> {
    if !text_prompt(options.get("prompt")) {
        return Err(plain(TEXT_ONLY));
    }
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let mut messages = Vec::new();
    if let Some(system) = options.get("systemInstruction").filter(|system| truthy(Some(system))) {
        messages.push(json!({"role": "system", "content": system}));
    }
    match options.get("prompt") {
        Some(Value::String(text)) => messages.push(json!({"role": "user", "content": text})),
        Some(Value::Array(turns)) => {
            for turn in turns {
                let content = turn.get("content").cloned().unwrap_or_default();
                messages.push(if turn.get("role").and_then(Value::as_str) == Some("system") { json!({"role": "system", "content": content}) } else { json!({"role": "user", "content": format_turn(turn)?}) });
            }
        }
        _ => unreachable!("checked above"),
    }
    let mut body = Map::new();
    body.insert("model".into(), json!(model_name(model_id)));
    body.insert("messages".into(), Value::Array(messages));
    if options.get("responseFormat").and_then(Value::as_str) == Some("json") {
        let (name, schema, strict) = json_schema(options);
        let mut format = serde_json::Map::new();
        format.extend(name.map(|name| ("name".to_owned(), name)));
        format.insert("schema".into(), schema);
        format.insert("strict".into(), strict);
        body.insert("response_format".into(), json!({"type": "json_schema", "json_schema": format}));
    }
    if with_temperature {
        body.insert("temperature".into(), temperature(options));
    }
    if let Some(limit) = options.get("maxOutputTokens").filter(|limit| limit.is_number()) {
        body.insert("max_completion_tokens".into(), limit.clone());
    }
    if streaming {
        body.insert("stream".into(), json!(true));
        body.insert("stream_options".into(), json!({"include_usage": true}));
    }
    Ok(Value::Object(body))
}

/// `normalizeBase64ForProvider`.
fn base64_text(value: &str) -> String {
    let trimmed = trim_ecma(value);
    let body = match trimmed.strip_prefix("data:").and_then(|_| trimmed.find(',')) {
        Some(at) => &trimmed[at + 1..],
        None => trimmed,
    };
    body.chars().filter(|c| !is_space(*c)).collect()
}
/// `Buffer.from(text, "base64").toString("utf8")` with NUL removed: lenient, as Node's decoder is.
fn decode_document(data: &str) -> String {
    use base64::{engine::general_purpose::STANDARD_NO_PAD, Engine};
    let letters: String = base64_text(data).chars().take_while(|c| *c != '=').filter_map(|c| match c {
        'A'..='Z' | 'a'..='z' | '0'..='9' | '+' | '/' => Some(c),
        '-' => Some('+'),
        '_' => Some('/'),
        _ => None,
    }).collect();
    let usable = letters.len() - letters.len() % 4 + match letters.len() % 4 { 0 | 1 => 0, other => other };
    let bytes = STANDARD_NO_PAD.decode(&letters[..usable]).unwrap_or_default();
    String::from_utf8_lossy(&bytes).replace('\0', "")
}
pub(super) fn property_of_null(value: &Value, name: &str) -> Result<(), RouteError> {
    if value.is_null() {
        return Err(plain(format!("Cannot read properties of null (reading '{name}')")));
    }
    Ok(())
}
/// `buildOpenAiResponsesContent`.
fn responses_content(prompt: Option<&Value>) -> Result<Vec<Value>, RouteError> {
    let parts = match prompt {
        Some(Value::String(_)) => return Ok(vec![json!({"type": "input_text", "text": serialize(prompt.expect("some"))?})]),
        Some(Value::Array(turns)) if message_array(turns) => return Ok(vec![json!({"type": "input_text", "text": serialize(prompt.expect("some"))?})]),
        Some(Value::Array(parts)) => parts,
        None => return Err(plain("Cannot read properties of undefined (reading 'map')")),
        Some(Value::Null) => return Err(plain("Cannot read properties of null (reading 'map')")),
        Some(_) => return Err(plain("prompt.map is not a function")),
    };
    let text_of = |part: &Value, name: &str| part.get(name).and_then(Value::as_str).unwrap_or_default().to_owned();
    let mut content = Vec::new();
    for part in parts {
        property_of_null(part, "type")?;
        match part.get("type").and_then(Value::as_str) {
            Some("text") => content.push(json!({"type": "input_text", "text": part.get("text").cloned().unwrap_or_default()})),
            Some("image") => content.push(json!({
                "type": "input_image",
                "image_url": format!("data:{};base64,{}", text_of(part, "mimeType"), base64_text(&text_of(part, "data"))),
                "detail": part.get("detail").filter(|detail| !detail.is_null()).cloned().unwrap_or(json!("auto")),
            })),
            _ => {
                let Some(mime) = part.get("mimeType").and_then(Value::as_str) else { return Err(plain("Cannot read properties of undefined (reading 'trim')")) };
                if TEXT_DOCUMENTS.contains(&trim_ecma(mime).to_lowercase().as_str()) {
                    let name = part.get("fileName").filter(|name| truthy(Some(name))).map(js_string).unwrap_or_else(|| "attachment".into());
                    content.push(json!({"type": "input_text", "text": format!("Attached document: {name} ({mime})\n\n{}", decode_document(&text_of(part, "data")))}));
                } else {
                    let mut file = json!({"type": "input_file", "file_data": format!("data:{mime};base64,{}", base64_text(&text_of(part, "data")))});
                    if let Some(name) = part.get("fileName").filter(|name| !name.is_null()) {
                        file["filename"] = name.clone();
                    }
                    content.push(file);
                }
            }
        }
    }
    Ok(content)
}
/// `buildOpenAiResponsesRequestBody`.
fn responses_body(options: &Value, with_temperature: bool, streaming: bool) -> Result<Value, RouteError> {
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let mut body = Map::new();
    body.insert("model".into(), json!(model_name(model_id)));
    if let Some(instructions) = options.get("systemInstruction") {
        body.insert("instructions".into(), instructions.clone());
    }
    body.insert("input".into(), json!([{"role": "user", "content": responses_content(options.get("prompt"))?}]));
    match options.get("responseFormat").and_then(Value::as_str) {
        Some("json") => {
            let (name, schema, strict) = json_schema(options);
            let mut format = serde_json::Map::new();
            format.insert("type".into(), json!("json_schema"));
            format.extend(name.map(|name| ("name".to_owned(), name)));
            format.insert("schema".into(), schema);
            format.insert("strict".into(), strict);
            body.insert("text".into(), json!({"format": format}));
        }
        Some("text") => {
            body.insert("text".into(), json!({"format": {"type": "text"}}));
        }
        _ => {}
    }
    if let Some(effort) = options.get("reasoningEffort").and_then(Value::as_str).filter(|effort| !effort.is_empty()) {
        match effort {
            "max" | "ultra" => return Err(plain(format!("openai_reasoning_effort_unsupported:{effort}"))),
            "extra_high" => body.insert("reasoning".into(), json!({"effort": "xhigh"})),
            other => body.insert("reasoning".into(), json!({"effort": other})),
        };
    }
    if with_temperature {
        body.insert("temperature".into(), temperature(options));
    }
    if let Some(limit) = options.get("maxOutputTokens").filter(|limit| limit.is_number()) {
        body.insert("max_output_tokens".into(), limit.clone());
    }
    if streaming {
        body.insert("stream".into(), json!(true));
    }
    Ok(Value::Object(body))
}

// ---------------------------------------------------------------------------
// Answers.
// ---------------------------------------------------------------------------

fn empty() -> RouteError {
    RouteError::Provider(ProviderFailure::response_for("openai", "empty_response", true))
}
fn require_text(text: String) -> Result<String, RouteError> {
    if text.chars().all(is_space) {
        Err(empty())
    } else {
        Ok(text)
    }
}
/// `extractOpenAiUsage` (the kernel's `openai` reading, then `buildTextModelUsage` inclusive).
fn usage_of(payload: &Value, model_id: &str) -> Value {
    let usage = payload.get("usage").filter(|usage| usage.is_object() || usage.is_array());
    let field = |first: &str, second: &str| {
        let chosen = usage.and_then(|usage| usage.get(first).filter(|value| !value.is_null()).or_else(|| usage.get(second)));
        count(chosen)
    };
    let (input, output) = (field("prompt_tokens", "input_tokens"), field("completion_tokens", "output_tokens"));
    let reported_total = usage.and_then(|usage| count(usage.get("total_tokens")));
    let total = input.zip(output).map(|(input, output)| input + output).or(reported_total);
    let named = |name: &str| payload.get(name).and_then(Value::as_str).filter(|id| !id.chars().all(is_space)).map(|id| json!(id));
    let source = if input.is_some() || output.is_some() || total.is_some() { "provider" } else { "unavailable" };
    json!({
        "provider": "openai", "modelId": model_id, "providerRequestId": named("id").or_else(|| named("response_id")).unwrap_or(Value::Null),
        "inputTokens": number(input), "outputTokens": number(output), "totalTokens": number(total),
        "cacheReadInputTokens": null, "cacheCreationInputTokens": null, "reasoningOutputTokens": null, "source": source,
    })
}

/// `extractOpenAiText`.
fn chat_text(payload: &Value) -> Result<String, RouteError> {
    property_of_null(payload, "choices")?;
    // `choices?.[0]`: an array's first entry, or an object's "0" property.
    let first = match payload.get("choices") {
        Some(Value::Array(choices)) => choices.first(),
        Some(Value::Object(choices)) => choices.get("0"),
        _ => None,
    };
    let content = first.and_then(|choice| choice.get("message")).and_then(|message| message.get("content"));
    Ok(match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items.iter().map(|item| item.get("text").and_then(Value::as_str).unwrap_or_default()).collect(),
        _ => String::new(),
    })
}
/// `extractOpenAiResponsesText`.
fn responses_text(payload: &Value) -> Result<String, RouteError> {
    property_of_null(payload, "output_text")?;
    if let Some(Value::String(text)) = payload.get("output_text") {
        return Ok(text.clone());
    }
    let output = match payload.get("output") {
        None | Some(Value::Null) => return Ok(String::new()),
        Some(Value::Array(output)) => output,
        Some(_) => return Err(plain("payload.output?.flatMap is not a function")),
    };
    let mut text = String::new();
    for item in output {
        property_of_null(item, "content")?;
        let content = item.get("content").filter(|content| truthy(Some(content)));
        let entries: Vec<&Value> = match content {
            None => Vec::new(),
            Some(Value::Array(entries)) => entries.iter().collect(),
            Some(single) => vec![single],
        };
        for entry in entries {
            property_of_null(entry, "text")?;
            if let Some(Value::String(part)) = entry.get("text") {
                text.push_str(part);
            }
        }
    }
    Ok(text)
}

fn parse_body(raw: &[u8]) -> Result<Value, RouteError> {
    let decoded = String::from_utf8_lossy(raw);
    let body = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    if body.chars().all(is_space) {
        return Err(empty());
    }
    serde_json::from_str(body).map_err(|_| RouteError::Provider(ProviderFailure::response_for("openai", "malformed_json", true)))
}

// ---------------------------------------------------------------------------
// Streams.
// ---------------------------------------------------------------------------

struct Streamed {
    text: String,
    usage: Option<Value>,
}
type Partial = (RouteError, Streamed);

/// `readSseStream`: every event to `handle`, until the stream ends (or, with `stop_on_done`, `[DONE]`).
/// `broken` is what a body that fails mid-read reads as.
pub(super) fn pump(mut body: Box<dyn Read + Send>, cancel: &Cancellation, named: bool, stop_on_done: bool, broken: &str, mut handle: impl FnMut(sse::Item) -> Result<(), RouteError>) -> Result<(), RouteError> {
    let check = || if cancel.is_cancelled() { Err(RouteError::Text(TextError::Aborted)) } else { Ok(()) };
    let parse = |error: sse::Error| match error {
        sse::Error::InvalidUtf8 => plain("SSE stream contains invalid UTF-8."),
        sse::Error::EventTooLarge => plain(format!("SSE event exceeded the {}-character limit.", sse::EVENT_CHARACTER_LIMIT)),
    };
    let mut parser = if named { sse::Parser::with_names() } else { sse::Parser::new() };
    let mut buffer = vec![0u8; 16 * 1024];
    check()?;
    loop {
        let read = body.read(&mut buffer);
        check()?;
        let count = read.map_err(|_| plain(broken))?;
        if count == 0 {
            break;
        }
        for item in parser.push(&buffer[..count]).map_err(parse)? {
            check()?;
            let done = matches!(item, sse::Item::Done);
            handle(item)?;
            if done && stop_on_done {
                return Ok(());
            }
        }
    }
    for item in parser.finish().map_err(parse)? {
        check()?;
        let done = matches!(item, sse::Item::Done);
        handle(item)?;
        if done && stop_on_done {
            return Ok(());
        }
    }
    Ok(())
}
fn event_json(data: &str, provider: &str) -> Result<Value, RouteError> {
    serde_json::from_str(data).map_err(|error| plain(format!("{provider} stream returned invalid JSON: {error}")))
}
fn delta_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => parts.iter().map(|part| part.get("text").and_then(Value::as_str).unwrap_or_default()).collect(),
        _ => String::new(),
    }
}

/// `readOpenAiChatCompletionsStream`.
fn read_chat_stream(body: Box<dyn Read + Send>, cancel: &Cancellation, model_id: &str, on_delta: &mut dyn FnMut(&str)) -> Result<Streamed, Partial> {
    let mut text = String::new();
    let mut id: Option<String> = None;
    let mut top: Option<Value> = None;
    let mut chosen: Option<Value> = None;
    let mut completed = false;
    let outcome = pump(body, cancel, false, true, "terminated", |item| {
        let data = match item {
            sse::Item::Done => {
                completed = true;
                return Ok(());
            }
            sse::Item::Event(data) | sse::Item::Named { data, .. } => data,
        };
        let payload = event_json(&data, "OpenAI")?;
        property_of_null(&payload, "error")?;
        if let Some(error) = payload.get("error").filter(|error| truthy(Some(error))) {
            let detail = error.get("message").filter(|message| truthy(Some(message))).map(js_string).unwrap_or_else(|| "unknown provider error".into());
            return Err(plain(format!("OpenAI stream failed: {detail}")));
        }
        if let Some(Value::String(found)) = payload.get("id") {
            if !found.chars().all(is_space) {
                id = Some(found.clone());
            }
        }
        if truthy(payload.get("usage")) {
            top = payload.get("usage").cloned();
        }
        let choices: &[Value] = payload.get("choices").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
        if let Some(usage) = choices.first().and_then(|choice| choice.get("usage")).filter(|usage| truthy(Some(usage))) {
            chosen = Some(usage.clone());
        }
        for choice in choices {
            property_of_null(choice, "delta")?;
            let delta = delta_text(choice.get("delta").and_then(|delta| delta.get("content")));
            if !delta.is_empty() {
                text.push_str(&delta);
                on_delta(&delta);
            }
        }
        Ok(())
    });
    let usage_of_stream = |id: &Option<String>, top: &Option<Value>, chosen: &Option<Value>| {
        let mut snapshot = Map::new();
        if let Some(id) = id {
            snapshot.insert("id".into(), json!(id));
        }
        if let Some(usage) = top.as_ref().or(chosen.as_ref()) {
            snapshot.insert("usage".into(), usage.clone());
        }
        usage_of(&Value::Object(snapshot), model_id)
    };
    let failure = match outcome {
        Ok(()) if completed => None,
        Ok(()) => Some(plain("OpenAI stream ended before the [DONE] terminal event.")),
        Err(error) => Some(error),
    };
    let usage = Some(usage_of_stream(&id, &top, &chosen));
    match failure {
        None => Ok(Streamed { text, usage }),
        Some(error) => Err((error, Streamed { text, usage })),
    }
}

/// `readOpenAiResponsesStream`.
fn read_responses_stream(body: Box<dyn Read + Send>, cancel: &Cancellation, model_id: &str, on_delta: &mut dyn FnMut(&str)) -> Result<Streamed, Partial> {
    let mut text = String::new();
    let mut finished: Option<Value> = None;
    let outcome = pump(body, cancel, true, false, "terminated", |item| {
        let (named, data) = match item {
            sse::Item::Done | sse::Item::Event(_) => return Ok(()),
            sse::Item::Named { event, data } => (event, data),
        };
        let payload = event_json(&data, "OpenAI Responses")?;
        let kind = if named.is_empty() {
            property_of_null(&payload, "type")?;
            payload.get("type").and_then(Value::as_str).unwrap_or_default().to_owned()
        } else {
            named
        };
        match kind.as_str() {
            "response.output_text.delta" => {
                property_of_null(&payload, "delta")?;
                if let Some(delta) = payload.get("delta").filter(|delta| truthy(Some(delta))) {
                    let delta = js_string(delta);
                    text.push_str(&delta);
                    on_delta(&delta);
                }
            }
            "response.completed" => {
                property_of_null(&payload, "response")?;
                finished = payload.get("response").filter(|response| !response.is_null()).cloned();
            }
            "response.incomplete" | "response.failed" | "error" => {
                property_of_null(&payload, "error")?;
                let detail = match payload.get("error") {
                    Some(Value::String(detail)) => detail.clone(),
                    other => other
                        .and_then(|error| error.get("message"))
                        .filter(|message| truthy(Some(message)))
                        .or_else(|| payload.get("message").filter(|message| truthy(Some(message))))
                        .map(js_string)
                        .unwrap_or_else(|| kind.clone()),
                };
                return Err(plain(format!("OpenAI Responses stream failed: {detail}")));
            }
            _ => {}
        }
        Ok(())
    });
    let usage = finished.as_ref().map(|response| usage_of(response, model_id));
    let failure = match (&outcome, &finished) {
        (Ok(()), Some(_)) => None,
        (Ok(()), None) => Some(plain("OpenAI Responses stream ended before response.completed.")),
        (Err(_), _) => None,
    };
    match outcome {
        Err(error) => Err((error, Streamed { text, usage })),
        Ok(()) => match failure {
            Some(error) => Err((error, Streamed { text, usage })),
            None => {
                let response = finished.expect("completed");
                let final_text = if text.is_empty() { responses_text(&response).map_err(|error| (error, Streamed { text: String::new(), usage: None }))? } else { text };
                Ok(Streamed { text: final_text, usage: Some(usage_of(&response, model_id)) })
            }
        },
    }
}

// ---------------------------------------------------------------------------
// The call.
// ---------------------------------------------------------------------------

/// `invokeOpenAiNativeTextModel`, inside the connection the route captured.
pub(super) fn invoke(context: &Context, authority: &RuntimeAuthority, options: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation, scope: Scope, diagnostics: Option<&dyn DiagnosticRedaction>) -> Result<TextResult, RouteError> {
    let current = || match &scope {
        Scope::Lease(lease) => authority.is_current(lease),
        Scope::Ambient => authority.is_ambient_current(Some("openai")),
        Scope::Detached => true,
    };
    let read_key = || -> Result<String, &'static str> {
        match &scope {
            Scope::Lease(lease) => authority.read_credential(lease),
            _ if !current() => Err("connection_run_lease_stale"),
            _ => Ok(context.env("OPENAI_API_KEY").map(trim_ecma).unwrap_or_default().to_owned()),
        }
    };
    let captured = read_key().map_err(plain)?;
    exchange(context, options, stream, cancel, &current, &read_key, diagnostics).map_err(|error| match error {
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
    let model_id = options.get("modelId").and_then(Value::as_str).unwrap_or_default();
    let multipart = matches!(options.get("prompt"), Some(Value::Array(turns)) if !message_array(turns));
    let responses = multipart || options.get("reasoningEffort").and_then(Value::as_str).is_some_and(|effort| !effort.is_empty());
    let key = read_key().map_err(plain)?;
    if key.is_empty() {
        return Err(plain("OPENAI_API_KEY is missing."));
    }
    let streaming = stream.is_some();
    let url = if responses { RESPONSES_URL } else { CHAT_URL };
    let send = |with_temperature: bool| -> Result<HttpStreamResponse, RouteError> {
        if cancel.is_cancelled() {
            return Err(RouteError::Text(TextError::Aborted));
        }
        if !current() {
            return Err(plain("connection_run_lease_stale"));
        }
        let body = if responses { responses_body(options, with_temperature, streaming)? } else { chat_body(options, with_temperature, streaming)? };
        let body = crate::json_compat::to_vec(&body).map_err(|_| plain("OpenAI request body could not be written."))?;
        if body.len() > MAX_REQUEST_BYTES {
            return Err(plain("fetch failed"));
        }
        let request = HttpRequest {
            method: "POST".into(),
            url: url.into(),
            headers: [("content-type", "application/json".to_owned()), ("authorization", format!("Bearer {key}"))].into_iter().map(|(name, value)| (name.to_owned(), value)).collect(),
            body,
            timeout_ms: TOTAL_TIMEOUT_MS,
            max_bytes: MAX_RESPONSE_BYTES,
            purpose: "remote_api",
        };
        context.transport.stream_cancellable(request, cancel.clone()).map_err(|error| match error {
            TransportError::Cancelled => RouteError::Text(TextError::Aborted),
            _ if !current() => plain("connection_run_lease_stale"),
            _ => plain("fetch failed"),
        })
    };
    let read_all = |response: HttpStreamResponse| -> Result<Vec<u8>, RouteError> {
        let mut raw = Vec::new();
        let read = response.reader.take(MAX_RESPONSE_BYTES as u64 + 1).read_to_end(&mut raw);
        if cancel.is_cancelled() {
            return Err(RouteError::Text(TextError::Aborted));
        }
        read.map_err(|_| plain("terminated"))?;
        Ok(raw)
    };
    let mut response = send(true)?;
    let mut failed_body: Option<Vec<u8>> = None;
    if response.status == 400 {
        let raw = read_all(response)?;
        if unsupported_temperature(&raw) {
            response = send(false)?;
        } else {
            failed_body = Some(raw);
            response = HttpStreamResponse { status: 400, headers: Default::default(), reader: Box::new(std::io::empty()) };
        }
    }
    if !(200..300).contains(&response.status) {
        let status = response.status;
        let raw = match failed_body {
            Some(raw) => raw,
            None => read_all(response)?,
        };
        let which = if responses { "OpenAI Responses request" } else { "OpenAI request" };
        return Err(plain(format!("{which} failed with status {status}: {}", summarize_with(&String::from_utf8_lossy(&raw), diagnostics))));
    }
    let Some(on_delta) = stream else {
        let payload = parse_body(&read_all(response)?)?;
        let text = require_text(if responses { responses_text(&payload)? } else { chat_text(&payload)? })?;
        return Ok(TextResult { text, usage: usage_of(&payload, model_id) });
    };
    let streamed = if responses { read_responses_stream(response.reader, cancel, model_id, on_delta) } else { read_chat_stream(response.reader, cancel, model_id, on_delta) };
    match streamed {
        Ok(streamed) => Ok(TextResult { text: require_text(streamed.text)?, usage: streamed.usage.expect("a finished stream has its usage") }),
        Err((error, streamed)) => {
            if streamed.text.is_empty() {
                return Err(error);
            }
            let aborted = cancel.is_cancelled() || matches!(error, RouteError::Text(TextError::Aborted));
            Err(RouteError::Text(TextError::Partial { partial_text: streamed.text, usage: streamed.usage, aborted }))
        }
    }
}

/// `isUnsupportedTemperatureError`: the provider names `temperature`, or the legacy message with no parameter.
fn unsupported_temperature(raw: &[u8]) -> bool {
    let Ok(parsed) = serde_json::from_slice::<Value>(raw) else { return false };
    let Some(error) = parsed.get("error").filter(|error| truthy(Some(error))) else { return false };
    match error.get("param") {
        Some(Value::String(param)) if param == "temperature" => return true,
        Some(Value::String(param)) if !param.is_empty() => return false,
        _ => {}
    }
    error.get("code").and_then(Value::as_str) == Some("unsupported_value") && error.get("message").and_then(Value::as_str).is_some_and(|message| message.starts_with("Unsupported value: 'temperature'"))
}
