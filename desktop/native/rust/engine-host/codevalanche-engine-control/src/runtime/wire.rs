use super::*;

/// Terminal-frame state gathered WHILE a stream is translated: the finish
/// reason and the usage report arrive on late chunks (llama-server sends usage
/// only on the `stream_options.include_usage` chunk, immediately before
/// `[DONE]`), so they are CAPTURED as observed and spent once, on the single
/// terminal frame. Discarding them was the recorded R1-C6 lossy-translation
/// delta this closes.
#[derive(Default)]
pub struct ChatStreamState {
    pub finish_reason: Option<String>,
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

/// One buffered OpenAI-shaped chat body → one managed-dialect body. Pure so
/// the carried fields — reasoning, finish reason, usage→metrics — are
/// unit-testable without a socket.
pub fn translate_openai_buffered_to_native(tag: &str, parsed: &Value) -> Value {
    let choice = parsed
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first());
    let message = choice.and_then(|choice| choice.get("message"));
    let content = message
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut native_message = serde_json::Map::new();
    native_message.insert("role".to_string(), json!("assistant"));
    native_message.insert("content".to_string(), json!(content));
    if let Some(reasoning) = message
        .and_then(|message| message.get("reasoning_content"))
        .and_then(Value::as_str)
    {
        if !reasoning.is_empty() {
            native_message.insert("reasoning_content".to_string(), json!(reasoning));
        }
    }
    let finish_reason = choice
        .and_then(|choice| choice.get("finish_reason"))
        .and_then(Value::as_str)
        .unwrap_or("stop");
    let mut frame = serde_json::Map::new();
    frame.insert("model".to_string(), json!(tag));
    frame.insert("message".to_string(), Value::Object(native_message));
    frame.insert("done".to_string(), json!(true));
    frame.insert("done_reason".to_string(), json!(finish_reason));
    if let Some(metrics) = usage_to_metrics(parsed.get("usage")) {
        frame.insert("metrics".to_string(), metrics);
    }
    Value::Object(frame)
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
/// zeros nobody measured (the same law `usage_to_metrics` already follows).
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

/// OpenAI `usage` → the managed dialect's `metrics` record
/// (`lib/ai/providers/codevalancheLocalCapabilitySpi.ts`: camelCase counts under
/// `metrics`). Only counts the engine REPORTED are mapped; a missing usage
/// object yields None so the terminal frame omits `metrics` honestly instead
/// of publishing zeros nobody measured.
pub fn usage_to_metrics(usage: Option<&Value>) -> Option<Value> {
    let usage = usage.filter(|value| value.is_object())?;
    let mut metrics = serde_json::Map::new();
    for (openai_key, metrics_key) in [
        ("prompt_tokens", "inputTokens"),
        ("completion_tokens", "outputTokens"),
        ("total_tokens", "totalTokens"),
    ] {
        if let Some(count) = usage.get(openai_key).and_then(Value::as_u64) {
            metrics.insert(metrics_key.to_string(), json!(count));
        }
    }
    if metrics.is_empty() {
        return None;
    }
    Some(Value::Object(metrics))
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

/// Managed-dialect chat body → OpenAI-compatible chat body, for the llama
/// branch. The TS client speaks the codevalanche-native wire: sampling knobs live
/// under `options` (`num_predict`, `temperature`) and llama-server silently
/// IGNORES unknown fields — without this lift, temperature and the output
/// budget never reached the engine. `num_ctx` has no per-request equivalent
/// (context is fixed by the launch plan) and `keep_alive` is the supervisor's
/// job here, so both are dropped deliberately. `cache_prompt` turns on
/// llama-server's prefix cache: agent-loop turns share their long prompt
/// prefix, so re-evaluation drops from the whole prompt to the delta.
pub(super) fn translate_codevalanche_native_chat_body(mut body: Value) -> Value {
    let mut forward = serde_json::Map::new();
    for key in [
        "model",
        "messages",
        "stream",
        "requestId",
        "tools",
        "tool_choice",
        "parallel_tool_calls",
        "chat_template_kwargs",
        "codevalanche_request_budget",
    ] {
        // A tool schema, image or entire conversation may be several MiB.
        if let Some(value) = body.get_mut(key) {
            forward.insert(key.to_string(), value.take());
        }
    }
    if let Some(options) = body.get("options").and_then(Value::as_object) {
        if let Some(temperature) = options.get("temperature") {
            if !temperature.is_null() {
                forward.insert("temperature".to_string(), temperature.clone());
            }
        }
        if let Some(num_predict) = options.get("num_predict") {
            if !num_predict.is_null() {
                forward.insert("max_tokens".to_string(), num_predict.clone());
            }
        }
    }
    for key in [
        "temperature",
        "max_tokens",
        "response_format",
        "grammar",
        "json_schema",
    ] {
        if let (Some(value), false) = (body.get_mut(key), forward.contains_key(key)) {
            if !value.is_null() {
                forward.insert(key.to_string(), value.take());
            }
        }
    }
    forward.insert("cache_prompt".to_string(), Value::Bool(true));
    Value::Object(forward)
}

/// Streamed runs otherwise end WITHOUT an engine-measured usage report:
/// llama-server sends its final usage chunk only when
/// `stream_options.include_usage` is asked for, and the fake engine mirrors
/// that opt-in. Injected on every streaming upstream body (the engine host
/// forwards a well-formed `stream_options` object), so the terminal frame's
/// `metrics` can be the engine's own numbers rather than absent by default.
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

pub(super) fn translate_sse_payload(
    payload: &str,
    tag: &str,
    state: &mut ChatStreamState,
) -> Option<Value> {
    // One terminal per stream: after the goodbye or a failure nothing more
    // reaches the client, so a `[DONE]` behind an error cannot turn it back
    // into a normal finish.
    if payload.is_empty() || state.done_emitted {
        return None;
    }
    if payload == "[DONE]" {
        state.done_emitted = true;
        return Some(done_frame(tag, state));
    }
    // A failure envelope — the engine host's own `stream_truncation_envelope`
    // when the engine died mid-answer, its cancellation envelope, or
    // llama-server's `{"error":{...}}` — IS the stream's terminal. It used to
    // carry no `choices` and so translated to nothing, and the stream then
    // closed on `done_reason:"stop"`: a cut answer read as a finished one.
    let parsed: Value = serde_json::from_str(payload).ok()?;
    if let Some(failure) = stream_failure(&parsed) {
        state.done_emitted = true;
        return Some(json!({
            "model": tag,
            "error": failure.message,
            "done": true,
            "retryable": failure.retryable,
            "retryAfterMs": failure.retry_after_ms,
        }));
    }
    translate_native_chunk(&parsed, tag, state)
}

pub(super) fn translate_native_chunk(
    parsed: &Value,
    tag: &str,
    state: &mut ChatStreamState,
) -> Option<Value> {
    // Capture, never discard: the usage chunk (`stream_options.include_usage`
    // shape — empty choices, top-level usage object) and the finish chunk's
    // reason are the terminal frame's facts.
    state.observe(parsed);
    let choice = parsed
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first());
    if let Some(reason) = choice
        .and_then(|choice| choice.get("finish_reason"))
        .and_then(Value::as_str)
    {
        state.finish_reason = Some(reason.to_string());
    }
    let delta = choice.and_then(|choice| choice.get("delta"));
    let content = delta
        .and_then(|delta| delta.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let reasoning = delta
        .and_then(|delta| delta.get("reasoning_content"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if content.is_empty() && reasoning.is_empty() {
        return None;
    }
    let mut message = serde_json::Map::new();
    message.insert("role".to_string(), json!("assistant"));
    message.insert("content".to_string(), json!(content));
    if !reasoning.is_empty() {
        // A reasoning-only delta previously translated to NOTHING (the
        // recorded lossy-translation drop); it now travels beside content in
        // the managed dialect's own channel, which the TS stream reader
        // (`parseCodevalancheDesktopLocalAiStreamLine`) already consumes.
        message.insert("reasoning_content".to_string(), json!(reasoning));
    }
    Some(json!({
        "model": tag,
        "message": Value::Object(message),
        "done": false,
    }))
}

pub(super) fn done_frame(tag: &str, state: &ChatStreamState) -> Value {
    let mut frame = serde_json::Map::new();
    frame.insert("model".to_string(), json!(tag));
    frame.insert(
        "message".to_string(),
        json!({ "role": "assistant", "content": "" }),
    );
    frame.insert("done".to_string(), json!(true));
    frame.insert(
        "done_reason".to_string(),
        json!(state.finish_reason.as_deref().unwrap_or("stop")),
    );
    if let Some(metrics) = usage_to_metrics(state.usage.as_ref()) {
        frame.insert("metrics".to_string(), metrics);
    }
    Value::Object(frame)
}
