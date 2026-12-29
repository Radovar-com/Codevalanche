use super::*;

/// What a relayed stream says about its own turn. The engine reports usage and
/// timings on late chunks (llama-server sends usage only on the
/// `stream_options.include_usage` chunk, immediately before `[DONE]`), so they
/// are kept as seen and published once, at the end.
#[derive(Default)]
pub struct ChatStreamState {
    pub usage: Option<Value>,
    pub done_emitted: bool,
    timings: Option<Value>,
}

impl ChatStreamState {
    // The engine can send usage and timings in separate frames.
    pub(super) fn observe(&mut self, parsed: &Value) {
        if let Some(usage) = parsed.get("usage").filter(|v| v.is_object()) {
            self.usage = Some(usage.clone());
        }
        if let Some(timings) = parsed.get("timings").filter(|v| v.is_object()) {
            self.timings = Some(timings.clone());
        }
    }

    pub(super) fn publish(&self, runtime: &RuntimeSupervisor) {
        runtime.record_engine_turn(self.usage.as_ref(), self.timings.as_ref());
    }
}

/// llama-server's `timings` -> the ONE usage extension the product reads
/// (RC-5 / Patch C).
///
/// llama-server reports what it MEASURED: `prompt_n` / `prompt_ms` for prompt
/// evaluation and `predicted_n` / `predicted_ms` for generation. Those four
/// numbers are the only honest source of a tokens-per-second figure, and they
/// travel here under exactly the names the telemetry consumer reads:
/// `promptTokens`, `promptMs`, `predictedTokens`, `predictedMs`.
///
/// Nothing is derived and nothing is defaulted: a field the engine did not
/// report is ABSENT, and an engine that reported no timings at all yields
/// None, so the terminal frame omits the extension rather than publishing
/// zeros nobody measured.
pub fn codevalanche_usage_extension(timings: Option<&Value>) -> Option<Value> {
    let timings = timings.filter(|value| value.is_object())?;
    let measured = |key: &str| timings.get(key).and_then(Value::as_f64)
        .filter(|number| number.is_finite() && *number >= 0.0);
    let extension = MeasuredTiming {
        prompt_tokens: measured("prompt_n"),
        prompt_ms: measured("prompt_ms"),
        predicted_tokens: measured("predicted_n"),
        predicted_ms: measured("predicted_ms"),
    };
    (extension != MeasuredTiming::default()).then(|| json!(extension))
}

use serde::Serialize;

#[derive(Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeasuredTiming {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub predicted_tokens: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub predicted_ms: Option<f64>,
}

/// Put the extension on a `usage` object in place. When the response carries
/// no usage object at all, one is CREATED holding only the extension: the
/// container is not a measurement, and the consumer reads `usage.codevalanche`.
pub fn attach_usage_extension(document: &mut Value, timings: Option<&Value>) {
    let Some(extension) = codevalanche_usage_extension(timings) else {
        return;
    };
    put_usage_extension(document, extension);
}

pub(super) fn put_usage_extension(document: &mut Value, extension: Value) {
    let Some(map) = document.as_object_mut() else {
        return;
    };
    let usage = map
        .entry("usage".to_string())
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    if let Some(usage_map) = usage.as_object_mut() {
        usage_map.insert("codevalanche".to_string(), extension);
    }
}

/// OpenAI chat-completions body → codevalanche-native chat body: sampling knobs
/// move under `options` (`max_tokens` becomes `num_predict`), everything the
/// native dialect cannot express is dropped BY NAME here rather than
/// silently misforwarded. `requestId` (the engine host's cancellation handle)
/// and `stream_options` (the usage opt-in the host forwards) are carried —
/// both are host-level fields valid on either dialect door.
pub fn translate_openai_chat_body_to_codevalanche_native(body: &Value) -> Value {
    let mut native = serde_json::Map::new();
    for key in [
        "model",
        "messages",
        "stream",
        "requestId",
        "stream_options",
        "tools",
        "tool_choice",
        "parallel_tool_calls",
        "codevalanche_request_budget",
    ] {
        if let Some(value) = body.get(key) {
            native.insert(key.to_string(), value.clone());
        }
    }
    let mut options = serde_json::Map::new();
    if let Some(temperature) = body.get("temperature") {
        if !temperature.is_null() {
            options.insert("temperature".to_string(), temperature.clone());
        }
    }
    if let Some(max_tokens) = body.get("max_tokens") {
        if !max_tokens.is_null() {
            options.insert("num_predict".to_string(), max_tokens.clone());
        }
    }
    if !options.is_empty() {
        native.insert("options".to_string(), Value::Object(options));
    }
    Value::Object(native)
}

/// Normalize the one OpenAI role spelling that llama.cpp's Qwen chat templates
/// do not accept. Modern OpenAI SDKs serialize an agent's instruction block as
/// `developer`; llama.cpp's Qwen3.8 template accepts the same content as the
/// semantically equivalent `system` role and otherwise rejects the request with
/// HTTP 400 before inference. This is a transport compatibility transform only:
/// content, ordering, tools, and the selected model remain untouched.
pub(super) fn normalize_llama_chat_body(mut normalized: Value) -> Value {
    let Some(messages) = normalized.get_mut("messages").and_then(Value::as_array_mut) else {
        return normalized;
    };
    for message in messages {
        if message.get("role").and_then(Value::as_str) == Some("developer") {
            if let Some(object) = message.as_object_mut() {
                object.insert("role".to_string(), Value::String("system".to_string()));
            }
        }
    }
    normalized
}

/// The facade path's llama-server body: the harness's chat body, normalized,
/// with the prompt-prefix reuse request when `prefix_cache` is on
/// (`prompt_prefix.rs`). Pure, so the exact forwarded bytes are testable.
pub(crate) fn llama_facade_forward_body(body: Value, prefix_cache: bool) -> Value {
    let mut forward = normalize_llama_chat_body(body);
    crate::prompt_prefix::request_prompt_prefix_reuse(&mut forward, prefix_cache);
    forward
}

/// Streamed runs otherwise end WITHOUT an engine-measured usage report:
/// llama-server sends its final usage chunk only when
/// `stream_options.include_usage` is asked for, and the fake engine mirrors
/// that opt-in. Injected on every streaming upstream body (the engine host
/// forwards a well-formed `stream_options` object), so the usage a
/// client reads is the engine's own numbers rather than absent by default.
pub(super) fn inject_stream_usage_optin(body: &mut Value) {
    let wants_stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    if !wants_stream {
        return;
    }
    if let Some(map) = body.as_object_mut() {
        map.entry("stream_options".to_string())
            .or_insert_with(|| json!({ "include_usage": true }));
    }
}
