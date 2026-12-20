//! POST /v1/messages (+ /v1/messages/count_tokens) — the Anthropic Messages
//! FACADE over the one canonical executor.
//!
//! Consumer: Claude Code pointed at this loopback control plane
//! (`ANTHROPIC_BASE_URL` + the engine token as `x-api-key`). The facade
//! translates the Messages wire to the SAME OpenAI-style chat body
//! `handle_openai_chat` forwards, rides the SAME start-on-demand +
//! `chat_target()` upstream (always `http://127.0.0.1:{host_port}` — no
//! caller-supplied URL exists on this path), and translates the answer back.
//! It owns no agent loop, no second executor, and no model aliasing:
//! `find_by_tag` on the incoming model string, byte-exact, or a 404 in the
//! Anthropic error shape.
//!
//! Streaming speaks the NAMED-event Messages sequence (message_start →
//! content_block_* → message_delta → message_stop) via
//! `write_sse_event_chunk`; reasoning travels as a `thinking` block, streamed
//! tool arguments as `input_json_delta`. Backpressure is inherent — every
//! write is a blocking flushed chunk. A client that disconnects mid-stream
//! triggers a best-effort upstream cancel keyed by the `requestId` this
//! facade MINTED and injected into the upstream body (the engine host's
//! documented cancellation registry).

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::{json, Map, Value};

use crate::runtime::{
    cancel_upstream_request, parse_openai_stream_payload,
};
use crate::{
    mint_id, read_json_body_checked, respond_json, respond_json_error, start_and_target,
    write_flushed, write_sse_event_chunk, AppState, BodyRefusal,
};

// ---------------------------------------------------------------- refusals

/// The Anthropic error envelope: `{"type":"error","error":{type,message}}`,
/// plus the typed `code` this facade knows and the RC-4 `x-should-retry`
/// header. `code` defaults to the error type when the refusal has no finer
/// name; it is what the retry policy is decided from.
fn refuse(request: tiny_http::Request, status: u16, error_type: &str, message: &str) {
    refuse_typed(request, status, error_type, error_type, message);
}

fn refuse_typed(
    request: tiny_http::Request,
    status: u16,
    error_type: &str,
    code: &str,
    message: &str,
) {
    respond_json_error(
        request,
        status,
        code,
        &json!({
            "type": "error",
            "error": { "type": error_type, "message": message, "code": code },
        }),
    );
}

/// M8.3b: the Anthropic error envelope for a refusal the engine host declared
/// TRANSIENT. Pure, so the shape is testable without a socket.
///
/// `type` follows the Messages vocabulary: a 429 is a `rate_limit_error`, and
/// anything else the host declared retryable is an `overloaded_error` — the
/// name Claude Code already understands as "busy, come back", which an
/// anonymous `api_error` is not. `code` is the host's own typed name, verbatim.
pub(crate) fn retryable_refusal_document(refusal: &crate::runtime::RetryableRefusal) -> Value {
    json!({
        "type": "error",
        "error": {
            "type": if refusal.status == 429 { "rate_limit_error" } else { "overloaded_error" },
            "code": refusal.code,
            "message": refusal.message(),
            "retryAfterMs": refusal.retry_after_ms,
        },
    })
}

/// F-5: one upstream failure, answered in this facade's own error shape.
///
/// A prompt that does not fit the loaded window is a statement about the
/// REQUEST, so it becomes a 400 carrying the typed `context_window_exceeded`
/// code and the two numbers the engine measured — which makes it permanent, and
/// therefore `x-should-retry: false`, by the same law every 4xx here obeys.
/// A busy engine is the opposite statement — the host published a typed name
/// and a delay (M8.3b) — and is answered with that status, `x-should-retry:
/// true` and `Retry-After`. Everything else keeps the previous anonymous 502.
fn refuse_upstream(request: tiny_http::Request, failure: crate::runtime::UpstreamFailure) {
    if failure.detail=="round_request_cancelled" {refuse_typed(request,409,"api_error","round_request_cancelled","The round was released before message publication.");return;}
    if let Some(overflow) = crate::runtime::read_context_window_exceeded(&failure) {
        respond_json_error(
            request,
            400,
            crate::CONTEXT_WINDOW_EXCEEDED_CODE,
            &json!({
                "type": "error",
                "error": {
                    "type": "invalid_request_error",
                    "code": crate::CONTEXT_WINDOW_EXCEEDED_CODE,
                    "message": overflow.messages_api_text(),
                    "effectiveContextTokens": overflow.effective_tokens,
                    "requestedTokens": overflow.requested_tokens,
                },
            }),
        );
        return;
    }
    if let Some(busy) = crate::runtime::read_retryable_refusal(&failure) {
        let document = retryable_refusal_document(&busy);
        crate::runtime::respond_retryable_refusal(request, &busy, &document);
        return;
    }
    if let Some(code) = crate::runtime::read_host_request_refusal(&failure) {
        refuse_typed(request, 400, "invalid_request_error", &code, &crate::runtime::describe_upstream_refusal(&failure));
        return;
    }
    refuse_typed(
        request,
        502,
        "api_error",
        "upstream_error",
        &crate::runtime::describe_upstream_refusal(&failure),
    );
}

fn refuse_body(request: tiny_http::Request, refusal: BodyRefusal) {
    match refusal {
        BodyRefusal::TooLarge => refuse(
            request,
            400,
            "invalid_request_error",
            "request body exceeds the 8MiB limit",
        ),
        BodyRefusal::Malformed => refuse(
            request,
            400,
            "invalid_request_error",
            "request body is not a valid JSON object",
        ),
    }
}

// ---------------------------------------------------- request translation

/// Anthropic Messages request → the OpenAI-style chat body the canonical
/// executor forwards. Pure, so tool-id stability and every refusal are
/// unit-testable without a socket. `Err` is an invalid_request_error message.
pub(crate) fn translate_messages_request(body: &Value) -> Result<Value, String> {
    translate_messages_request_with_vision(body, false)
}

/// `vision`: the model was downloaded with its vision adapter and the engine
/// is started with `--mmproj`, so image blocks become OpenAI `image_url`
/// parts instead of a refusal.
pub(crate) fn translate_messages_request_with_vision(body: &Value, vision: bool) -> Result<Value, String> {
    let record = body
        .as_object()
        .ok_or_else(|| "request body must be a JSON object".to_string())?;
    let mut messages: Vec<Value> = Vec::new();
    let mut system_texts: Vec<String> = Vec::new();
    let mut deferred_system_texts: Vec<String> = Vec::new();

    if let Some(system) = record.get("system") {
        // 7 Dec 2026 (1.1.81.1): preserve llama-server's hot KV prefix cache.
        // Anthropic clients (Claude Code) mark the static system prefix with
        // `cache_control` and place dynamic per-turn reminders in trailing
        // uncached system blocks. Concatenating dynamic blocks into `messages[0]`
        // mutates the end of the leading system prompt on every turn, which
        // invalidates EVERY llama-server context checkpoint and forces a full
        // 36K–95K token re-prefill (2.5–10 min). Keep cached prefix blocks in
        // `messages[0]` and defer trailing uncached blocks to a trailing
        // `<system-reminder>` user message so the entire conversation prefix
        // stays bit-for-bit identical across turns.
        if let Some(blocks) = system.as_array() {
            let last_cached_idx = blocks
                .iter()
                .rposition(|block| block.get("cache_control").is_some_and(|v| !v.is_null()));
            if let Some(split_idx) = last_cached_idx.filter(|&idx| idx + 1 < blocks.len()) {
                let prefix_text = flatten_text_blocks(&Value::Array(blocks[..=split_idx].to_vec()), "system")?;
                if !prefix_text.is_empty() {
                    system_texts.push(prefix_text);
                }
                let suffix_text = flatten_text_blocks(&Value::Array(blocks[split_idx + 1..].to_vec()), "system")?;
                if !suffix_text.is_empty() {
                    deferred_system_texts.push(suffix_text);
                }
            } else {
                let text = flatten_text_blocks(system, "system")?;
                if !text.is_empty() {
                    system_texts.push(text);
                }
            }
        } else {
            let text = flatten_text_blocks(system, "system")?;
            if !text.is_empty() {
                system_texts.push(text);
            }
        }
    }

    let incoming = record
        .get("messages")
        .and_then(Value::as_array)
        .ok_or_else(|| "messages must be an array".to_string())?;
    for message in incoming {
        translate_one_message(message, &mut messages, &mut system_texts, vision)?;
    }
    // Leading system text (top-level cached prefix + any leading `role:"system"`
    // turns before the first user/assistant turn) lands in ONE leading system
    // message. Any `role:"system"` turn appearing *after* a user/assistant turn
    // is emitted in place as a `<system-reminder>` user turn (never hoisted
    // into `messages[0]`, which previously shifted the whole prompt by +35/+86
    // tokens and destroyed llama-server's KV cache on every turn).
    if !system_texts.is_empty() {
        messages.insert(
            0,
            json!({ "role": "system", "content": system_texts.join("\n\n") }),
        );
    }
    if !deferred_system_texts.is_empty() {
        let joined = deferred_system_texts.join("\n\n");
        messages.push(json!({
            "role": "user",
            "content": format!("<system-reminder>\n{joined}\n</system-reminder>"),
        }));
    }

    let mut openai = Map::new();
    openai.insert(
        "model".to_string(),
        record.get("model").cloned().unwrap_or(Value::Null),
    );
    openai.insert("messages".to_string(), Value::Array(messages));

    if let Some(tools) = record.get("tools") {
        let tools = tools
            .as_array()
            .ok_or_else(|| "tools must be an array".to_string())?;
        let translated: Vec<Value> = tools
            .iter()
            .map(|tool| {
                json!({
                    "type": "function",
                    "function": {
                        "name": tool.get("name").cloned().unwrap_or(Value::Null),
                        "description": tool.get("description").cloned().unwrap_or(Value::Null),
                        "parameters": tool.get("input_schema").cloned().unwrap_or(json!({})),
                    },
                })
            })
            .collect();
        openai.insert("tools".to_string(), Value::Array(translated));
    }

    if let Some(tool_choice) = record.get("tool_choice") {
        let kind = tool_choice
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "tool_choice must carry a type".to_string())?;
        let mapped = match kind {
            "auto" => json!("auto"),
            "any" => json!("required"),
            "none" => json!("none"),
            "tool" => {
                let name = tool_choice
                    .get("name")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "tool_choice of type tool must name the tool".to_string())?;
                json!({ "type": "function", "function": { "name": name } })
            }
            other => return Err(format!("unsupported tool_choice type: {other}")),
        };
        openai.insert("tool_choice".to_string(), mapped);
    }

    for (source, target) in [
        ("max_tokens", "max_tokens"),
        ("temperature", "temperature"),
        ("top_p", "top_p"),
        ("top_k", "top_k"),
    ] {
        if let Some(value) = record.get(source) {
            if !value.is_null() {
                openai.insert(target.to_string(), value.clone());
            }
        }
    }
    if let Some(stop_sequences) = record.get("stop_sequences") {
        if !stop_sequences.is_null() {
            openai.insert("stop".to_string(), stop_sequences.clone());
        }
    }
    // 6 Dec 2026 (1.1.80.1): forward Anthropic `thinking` controls instead of
    // dropping them on the floor so callers can bound or disable reasoning.
    if let Some(thinking) = record.get("thinking").and_then(Value::as_object) {
        match thinking.get("type").and_then(Value::as_str) {
            Some("disabled") => {
                openai.insert("chat_template_kwargs".to_string(), json!({ "enable_thinking": false }));
                openai.insert("reasoning_budget_tokens".to_string(), json!(0));
            }
            Some("enabled") | Some("adaptive") => {
                openai.insert("chat_template_kwargs".to_string(), json!({ "enable_thinking": true }));
                if let Some(budget) = thinking
                    .get("budget_tokens")
                    .and_then(Value::as_u64)
                    .and_then(|n| i32::try_from(n).ok())
                {
                    openai.insert("reasoning_budget_tokens".to_string(), json!(budget));
                }
            }
            _ => {}
        }
    }
    // `metadata` is deliberately ignored: nothing downstream can honor it.

    Ok(Value::Object(openai))
}

/// One Anthropic message → one or more OpenAI chat messages, appended in
/// block order (tool_result blocks become role:"tool" messages; remaining
/// text becomes the user/assistant message; tool_use blocks become
/// tool_calls). Tool ids pass through VERBATIM in both directions — the
/// incoming `tool_use.id` IS the OpenAI `tool_call.id`, and `tool_use_id` IS
/// `tool_call_id` — so a harness's correlation survives the round trip.
fn translate_one_message(
    message: &Value,
    out: &mut Vec<Value>,
    system_texts: &mut Vec<String>,
    vision: bool,
) -> Result<(), String> {
    let role = message.get("role").and_then(Value::as_str).unwrap_or("");
    // Claude Code sends in-array `role:"system"` turns. Leading ones (before
    // any non-system message) join `messages[0]`. Mid-conversation ones MUST
    // NOT be hoisted into `messages[0]` (hoisting mutates the leading system
    // prompt and wipes llama-server's entire KV cache on every turn), nor left
    // as `role:"system"` (Qwen's template refuses system-after-user). Emit
    // mid-conversation system turns in place as `<system-reminder>` user turns.
    if role == "system" {
        let text = flatten_text_blocks(
            message.get("content").unwrap_or(&Value::Null),
            "system",
        )?;
        if !text.is_empty() {
            if out.is_empty() {
                system_texts.push(text);
            } else {
                out.push(json!({
                    "role": "user",
                    "content": format!("<system-reminder>\n{text}\n</system-reminder>"),
                }));
            }
        }
        return Ok(());
    }
    if role != "user" && role != "assistant" {
        return Err(format!("unsupported message role: {role:?}"));
    }
    let content = message.get("content").cloned().unwrap_or(json!(""));

    if let Some(text) = content.as_str() {
        out.push(json!({ "role": role, "content": text }));
        return Ok(());
    }
    let blocks = content
        .as_array()
        .ok_or_else(|| "message content must be a string or an array of blocks".to_string())?;

    let mut text = String::new();
    let mut tool_calls: Vec<Value> = Vec::new();
    let mut reasoning = String::new();
    let mut emitted_tool_results = false;
    // Images of a vision model: the user's own, and those a tool returned
    // (Claude Code `Read` of a PNG). A chat `tool` message carries text only,
    // so a tool's images ride in the user message that follows its result.
    let mut images: Vec<Value> = Vec::new();
    for block in blocks {
        let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
        match block_type {
            "text" => {
                text.push_str(block.get("text").and_then(Value::as_str).unwrap_or(""));
            }
            "tool_use" => {
                let arguments = block.get("input").cloned().unwrap_or(json!({}));
                tool_calls.push(json!({
                    "id": block.get("id").cloned().unwrap_or(Value::Null),
                    "type": "function",
                    "function": {
                        "name": block.get("name").cloned().unwrap_or(Value::Null),
                        "arguments": arguments.to_string(),
                    },
                }));
            }
            "tool_result" => {
                let result_text = match block.get("content") {
                    None => String::new(),
                    Some(content) if vision => split_text_and_images(content, &mut images)?,
                    Some(content) => flatten_text_blocks(content, "tool_result")?,
                };
                out.push(json!({
                    "role": "tool",
                    "tool_call_id": block.get("tool_use_id").cloned().unwrap_or(Value::Null),
                    "content": result_text,
                }));
                emitted_tool_results = true;
            }
            "thinking" if role == "assistant" => {
                reasoning.push_str(block.get("thinking").and_then(Value::as_str).unwrap_or(""));
            }
            "thinking" | "redacted_thinking" => {}
            "image" if vision && role == "user" => images.push(image_url_part(block)?),
            "image" => return Err("Could not process image: this local engine accepts text blocks only".into()),
            other => {
                // The refusal NAMES the unsupported block (image, document,
                // …) — a text-only engine must say what it cannot see rather
                // than silently answering a different question.
                return Err(format!("unsupported {other} content block: this local engine accepts text, tool_use and tool_result blocks only"));
            }
        }
    }

    if !images.is_empty() {
        let mut parts = Vec::with_capacity(images.len() + 1);
        if !text.is_empty() {
            parts.push(json!({ "type": "text", "text": text }));
        }
        parts.extend(images);
        out.push(json!({ "role": "user", "content": parts }));
    } else if !tool_calls.is_empty() {
        let mut message = json!({ "role": role, "content": text, "tool_calls": tool_calls });
        if !reasoning.is_empty() { message["reasoning_content"] = json!(reasoning); }
        out.push(message);
    } else if !(emitted_tool_results && text.is_empty()) {
        let mut message = json!({ "role": role, "content": text });
        if !reasoning.is_empty() { message["reasoning_content"] = json!(reasoning); }
        out.push(message);
    }
    // else: a message whose blocks were ALL tool_results already produced its
    // role:"tool" messages; an extra empty message would be an invention.
    Ok(())
}

/// An Anthropic image block as an OpenAI `image_url` part (llama-server's
/// multimodal input): base64 becomes a data URL, a URL source passes as is.
fn image_url_part(block: &Value) -> Result<Value, String> {
    let source = block.get("source").unwrap_or(&Value::Null);
    let url = match source.get("type").and_then(Value::as_str) {
        Some("base64") => {
            let media_type = source.get("media_type").and_then(Value::as_str).unwrap_or("image/png");
            let data = source.get("data").and_then(Value::as_str).unwrap_or("");
            if data.is_empty() {
                return Err("Could not process image: the image block carries no data".into());
            }
            format!("data:{media_type};base64,{data}")
        }
        Some("url") => source.get("url").and_then(Value::as_str).unwrap_or("").to_string(),
        _ => return Err("Could not process image: unsupported image source".into()),
    };
    Ok(json!({ "type": "image_url", "image_url": { "url": url } }))
}

/// A tool result's text, with its image blocks moved to `images`.
fn split_text_and_images(content: &Value, images: &mut Vec<Value>) -> Result<String, String> {
    let Some(blocks) = content.as_array() else {
        return flatten_text_blocks(content, "tool_result");
    };
    let mut text_blocks = Vec::with_capacity(blocks.len());
    for block in blocks {
        if block.get("type").and_then(Value::as_str) == Some("image") {
            images.push(image_url_part(block)?);
        } else {
            text_blocks.push(block.clone());
        }
    }
    flatten_text_blocks(&Value::Array(text_blocks), "tool_result")
}

/// A string, or an array of text blocks concatenated. Anything non-text is
/// refused BY NAME.
fn flatten_text_blocks(content: &Value, context: &str) -> Result<String, String> {
    if let Some(text) = content.as_str() {
        return Ok(text.to_string());
    }
    let blocks = content
        .as_array()
        .ok_or_else(|| format!("{context} content must be a string or an array of blocks"))?;
    let mut text = String::new();
    for block in blocks {
        let block_type = block.get("type").and_then(Value::as_str).unwrap_or("");
        if block_type != "text" {
            return Err(format!("{}unsupported {block_type} content block in {context}: this local engine accepts text blocks only", if block_type == "image" { "Could not process image: " } else { "" }));
        }
        text.push_str(block.get("text").and_then(Value::as_str).unwrap_or(""));
    }
    Ok(text)
}

// --------------------------------------------------- response translation

/// finish_reason → stop_reason, the exact owner-approved map.
pub(crate) fn map_stop_reason(finish_reason: Option<&str>) -> &'static str {
    match finish_reason {
        Some("length") => "max_tokens",
        Some("tool_calls") => "tool_use",
        _ => "end_turn",
    }
}

/// The stop reason with the loaded window known: a `length` stop that FILLED
/// the window is `model_context_window_exceeded` (the Messages API's own
/// reason), not `max_tokens`. 6 Dec 2026 (Neon, Qwen4 on 32K): Claude Code read
/// a full window as its own 32000-token output cap ("exceeded the 32000 output
/// token maximum" after 1337 tokens) and retried the same overflowing turn.
/// The same split `/v1/responses` makes (`context_window_filled`).
pub(crate) fn stop_reason_in_window(
    finish_reason: Option<&str>,
    prompt_tokens: u64,
    completion_tokens: u64,
    context_window_tokens: Option<u64>,
) -> &'static str {
    if crate::facade_responses::context_window_filled(finish_reason, prompt_tokens, completion_tokens, context_window_tokens).is_some() {
        return "model_context_window_exceeded";
    }
    map_stop_reason(finish_reason)
}

/// A tool call's streamed/buffered `arguments` string → the tool_use `input`
/// object. An engine that emitted invalid JSON gets its bytes preserved under
/// a wrapper key rather than silently replaced with `{}`.
fn parse_tool_arguments(arguments: &str) -> Value {
    if arguments.trim().is_empty() {
        return json!({});
    }
    match serde_json::from_str::<Value>(arguments) {
        Ok(parsed) if parsed.is_object() => parsed,
        _ => json!({ "arguments": arguments }),
    }
}

/// Buffered OpenAI chat response → the Anthropic Messages response document.
/// The thinking block (when the engine emitted `reasoning_content`) comes
/// FIRST, matching the order the streaming path produces.
pub(crate) fn translate_messages_response(tag: &str, upstream: &Value, message_id: &str) -> Value {
    translate_messages_response_in_window(tag, upstream, message_id, None)
}

/// [`translate_messages_response`] with the window `tag` is loaded with.
pub(crate) fn translate_messages_response_in_window(tag: &str, upstream: &Value, message_id: &str, context_window_tokens: Option<u64>) -> Value {
    let choice = upstream
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first());
    let message = choice.and_then(|choice| choice.get("message"));
    let mut content: Vec<Value> = Vec::new();
    if let Some(reasoning) = message
        .and_then(|message| message.get("reasoning_content"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
    {
        content.push(json!({ "type": "thinking", "thinking": reasoning }));
    }
    let text = message
        .and_then(|message| message.get("content"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !text.is_empty() {
        content.push(json!({ "type": "text", "text": text }));
    }
    let mut saw_tool_use = false;
    if let Some(tool_calls) = message
        .and_then(|message| message.get("tool_calls"))
        .and_then(Value::as_array)
    {
        for tool_call in tool_calls {
            saw_tool_use = true;
            let arguments = tool_call
                .get("function")
                .and_then(|function| function.get("arguments"))
                .and_then(Value::as_str)
                .unwrap_or("");
            content.push(json!({
                "type": "tool_use",
                "id": tool_call.get("id").cloned().unwrap_or(Value::Null),
                "name": tool_call
                    .get("function")
                    .and_then(|function| function.get("name"))
                    .cloned()
                    .unwrap_or(Value::Null),
                "input": parse_tool_arguments(arguments),
            }));
        }
    }
    if content.is_empty() {
        content.push(json!({ "type": "text", "text": "" }));
    }
    let finish_reason = choice
        .and_then(|choice| choice.get("finish_reason"))
        .and_then(Value::as_str);
    let counts = |key: &str| upstream.get("usage").and_then(|usage| usage.get(key)).and_then(Value::as_u64).unwrap_or(0);
    let stop_reason = if saw_tool_use && finish_reason.is_none() {
        "tool_use"
    } else {
        stop_reason_in_window(finish_reason, counts("prompt_tokens"), counts("completion_tokens"), context_window_tokens)
    };
    let usage = upstream.get("usage");
    // 0 here means "the engine did not report this count", stated once: the
    // Messages shape requires the usage object, and the numbers relayed are
    // the engine's own whenever it produced any.
    let input_tokens = usage
        .and_then(|usage| usage.get("prompt_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output_tokens = usage
        .and_then(|usage| usage.get("completion_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let mut document = json!({
        "id": message_id,
        "type": "message",
        "role": "assistant",
        "model": tag,
        "content": content,
        "stop_reason": stop_reason,
        "stop_sequence": Value::Null,
        "usage": { "input_tokens": input_tokens.saturating_sub(cached_tokens(usage).unwrap_or(0)), "output_tokens": output_tokens },
    });
    // RC-5: the engine's measured prompt/generation timings ride the terminal
    if let Some(cached) = cached_tokens(usage) { document["usage"]["cache_read_input_tokens"] = json!(cached); }
    // document as a usage EXTENSION, never as an invented tokens-per-second.
    crate::runtime::attach_usage_extension(&mut document, upstream.get("timings"));
    document
}

// ------------------------------------------------------------- the handler

/// The route this facade records itself under in the phase journal.
const ROUTE: &str = "/v1/messages";

pub(crate) fn handle_messages(mut request: tiny_http::Request, state: &Arc<AppState>) {
    let entered = std::time::Instant::now();
    let (body, received_bytes) = match read_json_body_checked(&mut request) {
        Ok(measured) => measured,
        Err(refusal) => {
            refuse_body(request, refusal);
            return;
        }
    };
    // Exact model identity: the incoming string, byte for byte, against the
    // catalog and the store's own receipts (the one admission funnel every
    // runtime door shares). No aliasing, no normalization, no fallback.
    let tag = body.get("model").and_then(Value::as_str).unwrap_or("").to_string();
    let Some(entry) = crate::resolve_startable_entry(state, &tag) else {
        refuse_typed(
            request,
            404,
            "not_found_error",
            "model_not_found",
            &format!("model not found: {tag}"),
        );
        return;
    };
    let mut openai_body = match translate_messages_request_with_vision(&body, entry.vision_adapter().is_some()) {
        Ok(openai_body) => openai_body,
        Err(message) => {
            refuse(request, 400, "invalid_request_error", &message);
            return;
        }
    };
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    // Minted BEFORE the start-on-demand wait, so the journal's first line and
    // the model-ready line share one id and the wait itself is measurable.
    let request_id = mint_id("req");
    let cancelled=Arc::new(std::sync::atomic::AtomicBool::new(false));
    let phase = |phase: &'static str| crate::facade_log::FacadePhase {
        request_id: &request_id,
        route: ROUTE,
        phase,
        model: &tag,
        elapsed_ms: Some(entered.elapsed().as_millis() as u64),
        ..crate::facade_log::FacadePhase::default()
    };
    crate::facade_log::record(&crate::facade_log::FacadePhase {
        stream: Some(stream),
        request_bytes: Some(received_bytes),
        estimated_prompt_tokens: Some(crate::facade_log::estimate_tokens(received_bytes)),
        tool_count: Some(crate::facade_log::count_messages_tools(&body)),
        ..phase("request.received")
    });
    // F-02: `_lease` is bound for the whole handler, streaming included.
    let target=match round_authority::target(&request,state,&entry,Arc::clone(&cancelled)) {
        Ok(Some(target))=>Ok(target),Ok(None)=>start_and_target(state,&entry),Err(error)=>Err(error),
    };
    let (host_port, token, mut lease) = match target {
        Ok(target) => target,
        Err(refusal) => {
            crate::facade_log::record(&crate::facade_log::FacadePhase {
                error_code: Some(refusal.code),
                error_detail: Some(&refusal.message),
                ..phase("error")
            });
            // RC-4: the lifecycle refusal keeps its exact typed code so the
            // retry policy is decided from the CAUSE, not from the status.
            refuse_typed(
                request,
                refusal.http_status,
                "api_error",
                refusal.code,
                &format!("{}: {}", refusal.code, refusal.message),
            );
            return;
        }
    };
    crate::facade_log::record(&phase("model.ready"));
    if cancelled.load(std::sync::atomic::Ordering::Acquire){refuse_typed(request,409,"api_error","round_request_cancelled","The round was released.");return;}
    let settings = match crate::local_response_guard::prepare_request(&state.runtime, &entry, &mut openai_body) {
        Ok(settings) => settings,
        Err(refusal) => {
            refuse_typed(request, refusal.http_status, "invalid_request_error", refusal.code, &refusal.message);
            return;
        }
    };
    // Inspect the incoming turn before a deferred system reminder can become
    // the last user message. The normal speed profile still applies to all turns.
    apply_compaction_speed_caps(&body, &mut openai_body);
    drop(body);
    let loaded_window = settings.window;
    let scope = prefix_scope(lease.authenticated_round(), state.identity.generation, &entry, loaded_window);
    let mut pending = PendingToolResults::default();
    if let Some(messages) = openai_body.get_mut("messages").and_then(Value::as_array_mut) {
        pending = prepare_tool_results(messages, scope, received_bytes, global_tool_result_prefix_cache());
        if pending.restored > 0 || pending.compacted > 0 {
            state.runtime.record_prompt_edits(pending.restored, pending.compacted);
        }
    }
    apply_adaptive_speed_profile(&mut openai_body, settings.speed_profile);
    if let Some(map) = openai_body.as_object_mut() {
        map.insert("stream".to_string(), Value::Bool(stream));
        map.insert("requestId".to_string(), json!(request_id));
    }

    if !stream {
        match crate::runtime::buffered_round_authority::request(host_port,&token,openai_body.clone(),&request_id,lease,Arc::clone(&cancelled)) {
            Ok((upstream,mut lease)) => {
                if let Err(error)=lease.commit_round_authority(){refuse_typed(request,error.http_status,"api_error",error.code,&error.message);return;}
                pending.publish(&openai_body, global_tool_result_prefix_cache());
                state.runtime.record_engine_turn(upstream.get("usage"), upstream.get("timings"));
                let document = translate_messages_response_in_window(&tag, &upstream, &mint_id("msg"), loaded_window);
                let tool = document["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .find(|block| block.get("type").and_then(Value::as_str) == Some("tool_use"));
                crate::facade_log::record(&crate::facade_log::FacadePhase {
                    finish_reason: document["stop_reason"].as_str(),
                    prompt_tokens: document["usage"]["input_tokens"].as_u64(),
                    completion_tokens: document["usage"]["output_tokens"].as_u64(),
                    tool_name: tool.and_then(|block| block.get("name")).and_then(Value::as_str),
                    tool_arguments_bytes: tool
                        .and_then(|block| block.get("input"))
                        .map(|input| input.to_string().len()),
                    ..phase("response.completed")
                });
                respond_json(request, 200, &document);
            }
            Err(failure) => {
                crate::facade_log::record(&crate::facade_log::FacadePhase {
                    error_code: Some("upstream_error"),
                    error_detail: Some(&failure.detail),
                    upstream_status: failure.status,
                    upstream_body_excerpt: crate::facade_log::UpstreamErrorExcerpt::of(
                        &failure.body,
                        &openai_body,
                    ),
                    closed_by: Some("upstream"),
                    ..phase("error")
                });
                refuse_upstream(request, failure)
            }
        }
        return;
    }

    stream_messages(request, state, &tag, loaded_window, host_port, &token, &openai_body, &request_id, entered, &mut lease, &cancelled, pending);
}

/// The open content block of a Messages stream, by upstream channel.
enum OpenBlock {
    None,
    Thinking { index: u64 },
    Text { index: u64 },
    Tool { index: u64, upstream_index: u64 },
}

#[allow(clippy::too_many_arguments)]
fn stream_messages(
    request: tiny_http::Request,
    state: &Arc<AppState>,
    tag: &str,
    loaded_window: Option<u64>,
    host_port: u16,
    token: &str,
    openai_body: &Value,
    request_id: &str,
    entered: std::time::Instant,
    lease:&mut crate::runtime::RequestLease,cancelled:&std::sync::atomic::AtomicBool,
    pending: PendingToolResults,
) {
    let phase = |phase: &'static str| crate::facade_log::FacadePhase {
        request_id,
        route: ROUTE,
        phase,
        model: tag,
        elapsed_ms: Some(entered.elapsed().as_millis() as u64),
        ..crate::facade_log::FacadePhase::default()
    };
    // Same blindness, same wire, same fix as `/v1/responses`: the helper owns
    // the failure, so it is copied out before it is answered.
    let mut failure: Option<crate::runtime::UpstreamFailure> = None;
    let Some((mut client, upstream, _progress)) = crate::runtime::openai_stream_upstream_with_custody(
        request,
        host_port,
        token,
        openai_body,
        request_id,
        None,
        refuse_upstream,
        &mut |observed| failure = Some(observed.clone()),
        Some(cancelled),
        lease,
    ) else {
        let kept = crate::facade_log::persist_refused_request(openai_body);
        crate::facade_log::record(&crate::facade_log::FacadePhase {
            upstream_body_excerpt: failure
                .as_ref()
                .and_then(|failure| {
                    crate::facade_log::UpstreamErrorExcerpt::of(&failure.body, openai_body)
                }),
            ..phase("error").with_stream_refusal(failure.as_ref(), kept.as_deref())
        });
        return;
    };
    crate::facade_log::record(&phase("upstream.answered"));
    let message_id = mint_id("msg");
    // input_tokens is 0 at message_start because the engine reports usage only
    // at the END of a run; the terminal message_delta carries what it measured.
    let started = write_sse_event_chunk(
        client.as_mut(),
        "message_start",
        &json!({
            "type": "message_start",
            "message": {
                "id": message_id,
                "type": "message",
                "role": "assistant",
                "model": tag,
                "content": [],
                "stop_reason": Value::Null,
                "stop_sequence": Value::Null,
                "usage": { "input_tokens": 0, "output_tokens": 0 },
            },
        }),
    )
    .and_then(|()| write_sse_event_chunk(client.as_mut(), "ping", &json!({ "type": "ping" })));
    if started.is_err() {
        cancel_upstream_request(host_port, token, request_id);
        return;
    }

    // The upstream is read on its own thread so this loop can keep speaking
    // while llama-server prefills; `ping` is the Messages wire's OWN heartbeat,
    // so the gap is carried by the protocol rather than by an SSE comment the
    // client's idle timer may not even see.
    let mut pump = crate::runtime::UpstreamPump::start_with_custody(upstream.into_reader(),lease.retain_upstream());
    let heartbeat = crate::runtime::stream_keepalive_interval();
    // The ONE decode/framing contract (`stream_sse`): a socket read is neither
    // a UTF-8 character boundary nor an SSE event boundary.
    let mut events = crate::stream_sse::SseFrameReader::new();
    let mut open = OpenBlock::None;
    let mut round_output=round_authority::ToolOutput::new(lease.has_round_authority());
    let mut next_index: u64 = 0;
    let mut finish_reason: Option<String> = None;
    let mut usage: Option<Value> = None;
    let mut timings: Option<Value> = None;
    let mut client_gone = false;
    let mut upstream_error: Option<crate::runtime::StreamFailure> = None;
    let mut saw_done = false;
    let mut keepalives: u64 = 0;
    let mut first_token_seen = false;
    let mut tool_name: Option<String> = None;
    let mut tool_arguments_bytes: usize = 0;
    // W6 item 10: an obvious loop or a stall ends this ONE answer as a named error.
    let mut guard = crate::local_response_guard::StreamGuard::new(crate::local_response_guard::feature_enabled());

    // Keyed to the CLIENT's last byte, not the upstream's: a frame that
    // produces no content block leaves the client as silent as an idle socket
    // does, and only the client's clock can tell the two apart.
    let mut last_client_write = std::time::Instant::now();
    let mut last_disconnect_probe = std::time::Instant::now();
    macro_rules! probe_disconnect_if_due {
        ($label:lifetime) => {
            if last_disconnect_probe.elapsed() >= std::time::Duration::from_millis(250) {
                if write_flushed(client.as_mut(), b"e\r\n: keep-alive\n\n\r\n").is_err() {
                    client_gone = true;
                    break $label;
                }
                last_disconnect_probe = std::time::Instant::now();
            }
        };
    }
    macro_rules! heartbeat_if_due {
        ($label:lifetime) => {
            if last_client_write.elapsed() >= heartbeat {
                keepalives += 1;
                if write_sse_event_chunk(client.as_mut(), "ping", &json!({ "type": "ping" })).is_err()
                {
                    client_gone = true;
                    break $label;
                }
                last_client_write = std::time::Instant::now();
                crate::facade_log::record(&crate::facade_log::FacadePhase {
                    keepalives: Some(keepalives),
                    ..phase("stream.keepalive")
                });
            }
        };
    }

    'read: loop {
        if cancelled.load(std::sync::atomic::Ordering::Acquire) {
            cancel_upstream_request(host_port,token,request_id);
            upstream_error=Some(crate::runtime::StreamFailure{code:"round_request_cancelled".into(),message:"The round was released.".into(),retryable:false,retry_after_ms:None});break 'read;
        }
        let chunk = pump.next(heartbeat.min(std::time::Duration::from_millis(250)));
        let batch = match chunk.decode(&mut events) {
            Ok(Some(batch)) => batch,
            Ok(None) => {
                if let Some(code) = guard.on_idle(std::time::Instant::now()) { cancel_upstream_request(host_port, token, request_id); upstream_error = Some(crate::local_response_guard::stream_failure(code)); break 'read; }
                probe_disconnect_if_due!('read);
                heartbeat_if_due!('read);
                continue 'read;
            }
            Err(error) => {
                upstream_error = Some(error);
                break 'read;
            }
        };
        for frame in batch.frames {
            let Some(parsed) = parse_openai_stream_payload(&frame.data) else {
                continue;
            };
            if let Some(reported) = parsed.usage {
                usage = Some(reported);
            }
            if let Some(measured) = parsed.timings {
                timings = Some(measured);
            }
            if let Some(reason) = parsed.finish_reason {
                finish_reason = Some(reason);
            }
            if let Some(failure) = parsed.error { upstream_error = Some(failure); break 'read; }
            if parsed.done {
                saw_done = true;
                break 'read;
            }
            let texts = [parsed.content.as_deref(), parsed.reasoning.as_deref()].into_iter().chain(parsed.tool_deltas.iter().map(|d| d.arguments_fragment.as_deref()));
            if let Some(code) = guard.on_frame(texts, std::time::Instant::now()) { cancel_upstream_request(host_port, token, request_id); upstream_error = Some(crate::local_response_guard::stream_failure(code)); break 'read; }
            // Where prefill ended: everything before it is the model reading
            // the prompt, everything after it is generation.
            if !first_token_seen
                && (parsed.content.is_some()
                    || parsed.reasoning.is_some()
                    || !parsed.tool_deltas.is_empty())
            {
                first_token_seen = true;
                crate::facade_log::record(&crate::facade_log::FacadePhase {
                    keepalives: Some(keepalives),
                    ..phase("stream.first_token")
                });
            }
            for tool_delta in &parsed.tool_deltas {
                if let Some(name) = tool_delta.name.as_deref() {
                    if tool_name.is_none() {
                        tool_name = Some(name.to_string());
                    }
                }
                tool_arguments_bytes += tool_delta
                    .arguments_fragment
                    .as_deref()
                    .map(str::len)
                    .unwrap_or(0);
            }
            let content_client=round_output.writer(client.as_mut(),!parsed.tool_deltas.is_empty());
            let mut write_result: std::io::Result<()> = Ok(());
            if let Some(reasoning) = parsed.reasoning.as_deref() {
                write_result = ensure_block(
                    &mut *content_client,
                    &mut open,
                    &mut next_index,
                    BlockKind::Thinking,
                )
                .and_then(|index| {
                    write_sse_event_chunk(
                        &mut *content_client,
                        "content_block_delta",
                        &json!({
                            "type": "content_block_delta",
                            "index": index,
                            "delta": { "type": "thinking_delta", "thinking": reasoning },
                        }),
                    )
                });
            }
            if write_result.is_ok() {
                if let Some(text) = parsed.content.as_deref() {
                    write_result = ensure_block(
                        &mut *content_client,
                        &mut open,
                        &mut next_index,
                        BlockKind::Text,
                    )
                    .and_then(|index| {
                        write_sse_event_chunk(
                            &mut *content_client,
                            "content_block_delta",
                            &json!({
                                "type": "content_block_delta",
                                "index": index,
                                "delta": { "type": "text_delta", "text": text },
                            }),
                        )
                    });
                }
            }
            if write_result.is_ok() {
                for tool_delta in &parsed.tool_deltas {
                    write_result = ensure_block(
                        &mut *content_client,
                        &mut open,
                        &mut next_index,
                        BlockKind::Tool {
                            upstream_index: tool_delta.index,
                            id: tool_delta.id.as_deref(),
                            name: tool_delta.name.as_deref(),
                        },
                    )
                    .and_then(|index| {
                        match tool_delta.arguments_fragment.as_deref() {
                            Some(fragment) if !fragment.is_empty() => write_sse_event_chunk(
                                &mut *content_client,
                                "content_block_delta",
                                &json!({
                                    "type": "content_block_delta",
                                    "index": index,
                                    "delta": { "type": "input_json_delta", "partial_json": fragment },
                                }),
                            ),
                            _ => Ok(()),
                        }
                    });
                    if write_result.is_err() {
                        break;
                    }
                }
            }
            if write_result.is_err() {
                if round_output.exceeded(){
                    cancel_upstream_request(host_port,token,request_id);
                    upstream_error=Some(crate::runtime::StreamFailure{code:"round_tool_output_too_large".into(),message:"Round tool output exceeds 8 MiB.".into(),retryable:false,retry_after_ms:None});break 'read;
                }
                client_gone = true;
                break 'read;
            }
            if parsed.reasoning.is_some()
                || parsed.content.is_some()
                || !parsed.tool_deltas.is_empty()
            {
                last_client_write = std::time::Instant::now();
            }
            probe_disconnect_if_due!('read);
                heartbeat_if_due!('read);
        }
        if batch.eof {
            break 'read;
        }
    }

    if client_gone {
        crate::facade_log::record(&crate::facade_log::FacadePhase {
            closed_by: Some("client"),
            keepalives: Some(keepalives),
            ..phase("stream.closed")
        });
        // The reader is gone; the engine must not keep generating for nobody.
        cancel_upstream_request(host_port, token, request_id);
        return;
    }

    if upstream_error.is_none() && !saw_done {
        upstream_error = Some("upstream stream ended without [DONE]".to_string().into());
    }
    if let Some(failure) = upstream_error {
        let detail = failure.message;
        crate::facade_log::record(&crate::facade_log::FacadePhase {
            error_code: Some("upstream_error"),
            error_detail: Some(&detail),
            closed_by: Some("upstream"),
            keepalives: Some(keepalives),
            ..phase("error")
        });
        // Headers are on the wire; the failure is a NAMED error event, never
        // a silent truncation.
        let _ = write_sse_event_chunk(
            client.as_mut(),
            "error",
            &json!({ "type": "error", "error": { "type": if failure.retryable { "overloaded_error" } else { "api_error" }, "code": failure.code,
                "message": detail, "retryable": failure.retryable, "retryAfterMs": failure.retry_after_ms } }),
        );
        let _ = write_flushed(client.as_mut(), b"0\r\n\r\n");
        return;
    }

    if let Err(error)=lease.commit_round_authority(){round_authority::cancel_error(client.as_mut(),error.code);return;}
    if round_output.publish(client.as_mut()).is_err(){cancel_upstream_request(host_port,token,request_id);return;}
    crate::facade_log::record(&crate::facade_log::FacadePhase {
        finish_reason: finish_reason.as_deref(),
        prompt_tokens: usage
            .as_ref()
            .and_then(|usage| usage.get("prompt_tokens"))
            .and_then(Value::as_u64),
        completion_tokens: usage
            .as_ref()
            .and_then(|usage| usage.get("completion_tokens"))
            .and_then(Value::as_u64),
        keepalives: Some(keepalives),
        tool_name: tool_name.as_deref(),
        tool_arguments_bytes: tool_name.as_ref().map(|_| tool_arguments_bytes),
        closed_by: Some("facade"),
        ..phase("response.completed")
    });

    let closing = close_open_block(client.as_mut(), &mut open).and_then(|()| {
        let output_tokens = usage
            .as_ref()
            .and_then(|usage| usage.get("completion_tokens"))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let mut delta_usage = json!({ "output_tokens": output_tokens });
        if let Some(input_tokens) = usage
            .as_ref()
            .and_then(|usage| usage.get("prompt_tokens"))
            .and_then(Value::as_u64)
        {
            delta_usage["input_tokens"] = json!(input_tokens.saturating_sub(cached_tokens(usage.as_ref()).unwrap_or(0)));
        }
        if let Some(cached) = cached_tokens(usage.as_ref()) { delta_usage["cache_read_input_tokens"] = json!(cached); }
        if let Some(extension) = crate::runtime::codevalanche_usage_extension(timings.as_ref()) {
            delta_usage["codevalanche"] = extension;
        }
        state.runtime.record_engine_turn(usage.as_ref(), timings.as_ref());
        write_sse_event_chunk(
            client.as_mut(),
            "message_delta",
            &json!({
                "type": "message_delta",
                "delta": {
                    "stop_reason": stop_reason_in_window(
                        finish_reason.as_deref(),
                        usage.as_ref().and_then(|usage| usage.get("prompt_tokens")).and_then(Value::as_u64).unwrap_or(0),
                        output_tokens,
                        loaded_window,
                    ),
                    "stop_sequence": Value::Null,
                },
                "usage": delta_usage,
            }),
        )
    })
    .and_then(|()| {
        write_sse_event_chunk(client.as_mut(), "message_stop", &json!({ "type": "message_stop" }))
    })
    .and_then(|()| write_flushed(client.as_mut(), b"0\r\n\r\n"));
    if closing.is_err() {
        cancel_upstream_request(host_port, token, request_id);
    } else {
        pending.publish(openai_body, global_tool_result_prefix_cache());
    }
}

enum BlockKind<'a> {
    Thinking,
    Text,
    Tool {
        upstream_index: u64,
        id: Option<&'a str>,
        name: Option<&'a str>,
    },
}

/// Make the right content block current, closing the previous one when the
/// channel changes, and return its index. Emits content_block_start /
/// content_block_stop as needed.
fn ensure_block(
    client: &mut dyn std::io::Write,
    open: &mut OpenBlock,
    next_index: &mut u64,
    kind: BlockKind<'_>,
) -> std::io::Result<u64> {
    let matches = match (&*open, &kind) {
        (OpenBlock::Thinking { .. }, BlockKind::Thinking) => true,
        (OpenBlock::Text { .. }, BlockKind::Text) => true,
        (OpenBlock::Tool { upstream_index, .. }, BlockKind::Tool { upstream_index: incoming, .. }) => {
            upstream_index == incoming
        }
        _ => false,
    };
    if matches {
        return Ok(match &*open {
            OpenBlock::Thinking { index } | OpenBlock::Text { index } | OpenBlock::Tool { index, .. } => *index,
            OpenBlock::None => unreachable!("matches implies an open block"),
        });
    }
    close_open_block(client, open)?;
    let index = *next_index;
    *next_index += 1;
    let content_block = match &kind {
        BlockKind::Thinking => json!({ "type": "thinking", "thinking": "" }),
        BlockKind::Text => json!({ "type": "text", "text": "" }),
        BlockKind::Tool { id, name, .. } => json!({
            "type": "tool_use",
            // An engine that omitted the id gets a minted one — the block
            // must be addressable for the tool_result round trip.
            "id": id.map(str::to_string).unwrap_or_else(|| mint_id("toolu")),
            "name": name.unwrap_or(""),
            "input": {},
        }),
    };
    write_sse_event_chunk(
        client,
        "content_block_start",
        &json!({ "type": "content_block_start", "index": index, "content_block": content_block }),
    )?;
    *open = match kind {
        BlockKind::Thinking => OpenBlock::Thinking { index },
        BlockKind::Text => OpenBlock::Text { index },
        BlockKind::Tool { upstream_index, .. } => OpenBlock::Tool { index, upstream_index },
    };
    Ok(index)
}

fn close_open_block(client: &mut dyn std::io::Write, open: &mut OpenBlock) -> std::io::Result<()> {
    let index = match &*open {
        OpenBlock::None => return Ok(()),
        OpenBlock::Thinking { index } | OpenBlock::Text { index } | OpenBlock::Tool { index, .. } => *index,
    };
    write_sse_event_chunk(
        client,
        "content_block_stop",
        &json!({ "type": "content_block_stop", "index": index }),
    )?;
    *open = OpenBlock::None;
    Ok(())
}

// ------------------------------------------------------------ count_tokens

/// POST /v1/messages/count_tokens.
///
/// DOCUMENTED HEURISTIC, not model truth: this control plane holds no
/// tokenizer for the catalog's models, so the count is the deterministic
/// `ceil(total text characters / 4)` estimate over system + message text.
/// Claude Code probes this endpoint for budgeting; an honest estimate is
/// acceptable where a fabricated "exact" count would not be.
pub(crate) fn handle_count_tokens(mut request: tiny_http::Request, state: &Arc<AppState>) {
    let (body, _received_bytes) = match read_json_body_checked(&mut request) {
        Ok(measured) => measured,
        Err(refusal) => {
            refuse_body(request, refusal);
            return;
        }
    };
    let tag = body.get("model").and_then(Value::as_str).unwrap_or("");
    let Some(entry)=crate::resolve_startable_entry(state,tag) else {
        refuse(request, 404, "not_found_error", &format!("model not found: {tag}"));
        return;
    };
    let mut host_target: Option<(u16, String)> = None;
    let flag=Arc::new(std::sync::atomic::AtomicBool::new(false));
    match round_authority::target(&request,state,&entry,flag) {
        Ok(Some((host_port,token,mut lease))) => {
            if let Err(error)=lease.commit_round_authority(){refuse_typed(request,error.http_status,"api_error",error.code,&error.message);return;}
            host_target = Some((host_port, token));
        }
        Ok(None) => {
            if let Some((host_port, token, loaded_tag)) = state.runtime.chat_target() {
                if loaded_tag == entry.tag {
                    host_target = Some((host_port, token));
                }
            }
        }
        Err(error)=>{refuse_typed(request,error.http_status,"api_error",error.code,&error.message);return;},
    }
    respond_json(
        request,
        200,
        &json!({ "input_tokens": count_tokens_for_body(host_target, &body) }),
    );
}

/// 6 Dec 2026 (1.1.80.1): ask the loaded engine-host `/tokenize` (backed by
/// llama-server's `/apply-template` + `/tokenize`) for an exact BPE token
/// count; fall back to `estimate_input_tokens` only when no model is resident
/// or the tokenize call fails.
pub(crate) fn count_tokens_for_body(target: Option<(u16, String)>, body: &Value) -> u64 {
    if let Some((host_port, token)) = target {
        if let Ok(openai) = translate_messages_request(body) {
            let agent = ureq::AgentBuilder::new()
                .redirects(0)
                .timeout(std::time::Duration::from_secs(5))
                .build();
            let url = format!("http://127.0.0.1:{host_port}/tokenize");
            if let Ok(response) = agent
                .post(&url)
                .set("Authorization", &format!("Bearer {token}"))
                .set("Content-Type", "application/json")
                .send_string(&openai.to_string())
            {
                if let Ok(text) = response.into_string() {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                        if let Some(tokens) = parsed.get("input_tokens").and_then(Value::as_u64).filter(|n| *n > 0) {
                            return tokens;
                        }
                    }
                }
            }
        }
    }
    estimate_input_tokens(body)
}

fn cached_tokens(usage: Option<&Value>) -> Option<u64> {
    usage?.get("prompt_tokens_details")?.get("cached_tokens")?.as_u64()
}

pub(crate) fn estimate_input_tokens(body: &Value) -> u64 {
    let mut chars: u64 = 0;
    if let Some(system) = body.get("system") {
        chars += text_chars(system);
    }
    if let Some(messages) = body.get("messages").and_then(Value::as_array) {
        for message in messages {
            if let Some(content) = message.get("content") {
                chars += text_chars(content);
            }
        }
    }
    if let Some(tools) = body.get("tools").filter(|tools| !tools.is_null()) {
        chars = chars.saturating_add(tools.to_string().chars().count() as u64);
    }
    chars.div_ceil(4).max(1)
}

/// Characters of every string content / text block / tool payload reachable
/// from `value` — deliberately generous so the estimate errs toward the model
/// seeing MORE text, never less.
fn text_chars(value: &Value) -> u64 {
    match value {
        Value::String(text) => text.chars().count() as u64,
        Value::Array(blocks) => blocks.iter().map(text_chars).sum(),
        Value::Object(map) => {
            let mut chars = 0;
            for key in ["text", "thinking", "content"] {
                if let Some(inner) = map.get(key) {
                    chars += text_chars(inner);
                }
            }
            if let Some(input) = map.get("input") {
                chars += input.to_string().chars().count() as u64;
            }
            chars
        }
        _ => 0,
    }
}

#[path = "facade_build_log.rs"]
mod build_log;
use build_log::{compact_build_log, is_build_command};

// ---------------------------------- local KV-prefix & compaction acceleration

const MICROCOMPACT_SENTINEL: &str = "[Old tool result content cleared]";
const TOOL_PREFIX_CACHE_MAX_BYTES: usize = 24 * 1024 * 1024;
const TOOL_PREFIX_CACHE_MAX_ENTRY_BYTES: usize = 256 * 1024;
/// Compaction summaries already structure their own `<analysis>` + `<summary>`
/// in the output; disabling `<think>` and capping output at 1,536 tokens keeps
/// local MoE compaction under ~2 min (vs 6.5 min timeout -> infinite retry loop).
const COMPACTION_MAX_REASONING_TOKENS: i64 = 0;
const COMPACTION_MAX_OUTPUT_TOKENS: u64 = 1536;

// Keys and FIFO entries have fixed size. Bound the count independently of
// the payload budget so tiny values or conflicts cannot grow the map forever.
const MAX_PREFIX_ENTRIES: usize = 2048;
const MAX_TOOL_ID_BYTES: usize = 256;
type PrefixKey = [u8; 32];

fn fingerprint(fields: &[&[u8]]) -> PrefixKey {
    let mut hash = codevalanche_sha256::Sha256::new();
    for field in fields {
        hash.update(&(field.len() as u64).to_le_bytes());
        hash.update(field);
    }
    hash.finalize()
}

#[derive(Clone, Copy)]
struct PrefixScope {
    key: PrefixKey,
    window: u64,
}

fn prefix_scope(
    round: Option<(&str, u64)>,
    generation: u64,
    entry: &crate::catalog::CatalogEntry,
    window: Option<u64>,
) -> Option<PrefixScope> {
    let (id, epoch) = round?;
    let window = window.filter(|w| *w > 0)?;
    // Skip the time-based entropy fallback in mint_id. Only the server's
    // random round ID (already bound to one instance) may name a cache scope.
    let nonce = id.strip_prefix("round_")?;
    if nonce.len() != 32 || !nonce.bytes().all(|b| b.is_ascii_hexdigit())
        || generation == 0 || entry.model_id.is_empty() || entry.tag.is_empty()
        || entry.sha256.len() != 64 || !entry.sha256.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return None;
    }
    let key = fingerprint(&[
        nonce.as_bytes(), &epoch.to_le_bytes(), &generation.to_le_bytes(), &window.to_le_bytes(),
        entry.model_id.as_bytes(), entry.tag.as_bytes(), entry.sha256.as_bytes(),
    ]);
    Some(PrefixScope { key, window })
}

#[derive(Default)]
struct ToolResultPrefixCache {
    entries: HashMap<PrefixKey, Option<Arc<str>>>,
    order: VecDeque<PrefixKey>,
    total_bytes: usize,
}

impl ToolResultPrefixCache {
    fn insert(&mut self, key: PrefixKey, content: &str) {
        if let Some(existing) = self.entries.get_mut(&key) {
            // Different outputs for the exact same invocation are ambiguous.
            // Neither concurrent submission is allowed to win by racing.
            if let Some(previous) = existing {
                if previous.as_ref() != content {
                    self.total_bytes -= previous.len();
                    *existing = None;
                }
            }
            return;
        }
        let value = (!content.is_empty() && content.len() <= TOOL_PREFIX_CACHE_MAX_ENTRY_BYTES
            && content.trim() != MICROCOMPACT_SENTINEL).then(|| Arc::<str>::from(content));
        self.total_bytes += value.as_ref().map_or(0, |v| v.len());
        self.entries.insert(key, value);
        self.order.push_back(key);
        while self.total_bytes > TOOL_PREFIX_CACHE_MAX_BYTES || self.entries.len() > MAX_PREFIX_ENTRIES {
            let Some(oldest) = self.order.pop_front() else { break };
            if let Some(Some(removed)) = self.entries.remove(&oldest) {
                self.total_bytes -= removed.len();
            }
        }
    }
}

fn global_tool_result_prefix_cache() -> &'static Mutex<ToolResultPrefixCache> {
    static CACHE: OnceLock<Mutex<ToolResultPrefixCache>> = OnceLock::new();
    CACHE.get_or_init(Mutex::default)
}

#[derive(Default)]
struct PendingToolResults {
    // Index into the already-owned request. A refusal, cancellation or failed
    // stream drops this list without retaining a single byte of tool content.
    remember: Vec<(PrefixKey, usize)>,
    restored: u64,
    compacted: u64,
}

impl PendingToolResults {
    fn publish(self, body: &Value, cache: &Mutex<ToolResultPrefixCache>) {
        if self.remember.is_empty() { return; }
        let Ok(mut cache) = cache.lock() else { return };
        for (key, index) in self.remember {
            if let Some(text) = body["messages"][index]["content"].as_str() {
                cache.insert(key, text);
            }
        }
    }
}

struct ToolResult {
    index: usize,
    key: Option<PrefixKey>,
    build_log: bool,
}

/// Bind each result to a unique preceding assistant tool call. Never guess a
/// name from result text or accept ambiguous IDs, or IDs in a different turn.
fn bound_tool_results(messages: &[Value], scope: Option<PrefixScope>) -> Vec<ToolResult> {
    let mut calls: HashMap<&str, (usize, &Value, bool)> = HashMap::new();
    let mut assistant = None;
    let mut results = Vec::new();
    for (index, message) in messages.iter().enumerate() {
        if message["role"] == "tool" {
            let Some(id) = message["tool_call_id"].as_str() else { return Vec::new() };
            if id.is_empty() || id.len() > MAX_TOOL_ID_BYTES { return Vec::new(); }
            let Some((owner, call, consumed)) = calls.get_mut(id) else { return Vec::new() };
            if Some(*owner) != assistant || *consumed { return Vec::new(); }
            *consumed = true;
            let call: &Value = call;
            let Some(name) = call["function"]["name"].as_str() else { continue };
            let Some(args) = call["function"]["arguments"].as_str() else { continue };
            if call["type"] != "function" || name.is_empty() || name.len() > 256
                || args.is_empty() || args.len() > 64 * 1024
            {
                continue;
            }
            let key = scope.map(|s| fingerprint(&[&s.key, id.as_bytes(), name.as_bytes(), args.as_bytes()]));
            results.push(ToolResult { index, key, build_log: is_build_command(name, args) });
            continue;
        }
        assistant = None;
        if message["role"] != "assistant" { continue; }
        assistant = Some(index);
        for call in message["tool_calls"].as_array().into_iter().flatten() {
            let Some(id) = call["id"].as_str() else { return Vec::new() };
            if id.is_empty() || id.len() > MAX_TOOL_ID_BYTES || calls.len() >= MAX_PREFIX_ENTRIES
                || calls.insert(id, (index, call, false)).is_some()
            {
                return Vec::new();
            }
        }
    }
    results
}

fn prepare_tool_results(
    messages: &mut [Value],
    scope: Option<PrefixScope>,
    received_bytes: usize,
    cache: &Mutex<ToolResultPrefixCache>,
) -> PendingToolResults {
    let mut pending = PendingToolResults::default();
    let mut cleared = Vec::new();
    for ToolResult { index, key, build_log } in bound_tool_results(messages, scope) {
        let Some(text) = messages[index]["content"].as_str() else { continue };
        if let Some(key) = key {
            if text == MICROCOMPACT_SENTINEL {
                cleared.push((key, index));
                continue;
            }
            pending.remember.push((key, index));
        }
        if build_log {
            if let Some(smaller) = compact_build_log(text) {
                messages[index]["content"] = Value::String(smaller);
                pending.compacted += 1;
            }
        }
    }

    let Some(scope) = scope.filter(|_| !cleared.is_empty()) else { return pending };
    // Estimate the whole received request (including tools and reasoning).
    // Charge every added UTF-8 byte as a token, with the original 16K margin.
    // The host's exact prompt check remains authoritative.
    let ceiling = scope.window.saturating_mul(82) / 100;
    let mut estimate = (received_bytes as u64).div_ceil(3).saturating_add(16_384);
    let mut originals = Vec::with_capacity(cleared.len());
    {
        let Ok(cache) = cache.lock() else { return pending };
        for (key, index) in cleared {
            let Some(Some(original)) = cache.entries.get(&key) else { return pending };
            estimate = estimate.saturating_add(original.len() as u64);
            if estimate > ceiling { return pending; }
            originals.push((index, Arc::clone(original)));
        }
    }
    // All candidates fit and match. Copy only now, outside the cache lock.
    for (index, original) in originals {
        messages[index]["content"] = Value::String(original.to_string());
        pending.restored += 1;
    }
    pending
}

fn current_text(content: &Value) -> Option<&str> {
    if let Some(text) = content.as_str() { return Some(text.trim()); }
    let block = content.as_array()?.last()?;
    (block["type"] == "text").then(|| block["text"].as_str().map(str::trim)).flatten()
}

fn is_claude_compaction_request(body: &Value) -> bool {
    const TASK: &str = "Your task is to create a detailed summary of the conversation so far";
    let Some(messages) = body["messages"].as_array() else { return false };
    let Some(last) = messages.last().filter(|m| m["role"] == "user") else { return false };
    let Some(text) = current_text(&last["content"]) else { return false };
    // Claude may keep the full tool list. Only a current summary instruction
    // counts. A quoted XML example or an older summary request is inert.
    let task = |s: &str| s.strip_prefix(TASK).is_some_and(|tail|
        tail.is_empty() || tail.starts_with(['.', ',', '\n']));
    if task(text) { return true; }
    text == "Summarize." && (current_text(&body["system"]).is_some_and(task)
        || messages.first().filter(|m| m["role"] == "system")
            .and_then(|m| current_text(&m["content"])).is_some_and(task))
}

/// Bounds runaway thinking + output length on Claude Code's internal compaction
/// summary calls (observed live generating 5,007+ tokens / 6.5+ min and hitting
/// Claude Code's client timeout in an infinite retry loop).
fn apply_compaction_speed_caps(incoming: &Value, openai_body: &mut Value) {
    if !is_claude_compaction_request(incoming) {
        return;
    }
    let Some(map) = openai_body.as_object_mut() else {
        return;
    };
    map.insert(
        "reasoning_budget_tokens".to_string(),
        json!(COMPACTION_MAX_REASONING_TOKENS),
    );
    let kwargs = map
        .entry("chat_template_kwargs".to_string())
        .or_insert_with(|| json!({}));
    if let Some(obj) = kwargs.as_object_mut() {
        obj.insert("enable_thinking".to_string(), json!(false));
    } else {
        *kwargs = json!({ "enable_thinking": false });
    }
    let current_max = map.get("max_tokens").and_then(Value::as_u64);
    if current_max.is_none() || current_max.is_some_and(|n| n > COMPACTION_MAX_OUTPUT_TOKENS) {
        map.insert("max_tokens".to_string(), json!(COMPACTION_MAX_OUTPUT_TOKENS));
    }
}

/// Applies the user's selected `speedProfile` (`"turbo" | "balanced" | "deep"`)
/// and adapts the reasoning budget to the turn type: routine tool-continuation
/// turns (e.g. after a file read/grep/test) get a tighter thinking cap so the
/// agent moves rapidly through exploration loops while keeping deeper thinking
/// for user design/coding prompts. Never re-enables disabled thinking or raises
/// a tighter explicit client budget.
pub(crate) fn apply_adaptive_speed_profile(openai_body: &mut Value, speed_profile: &str) {
    let Some(map) = openai_body.as_object_mut() else {
        return;
    };
    if map
        .get("chat_template_kwargs")
        .and_then(|k| k.get("enable_thinking"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return;
    }
    let existing = map.get("reasoning_budget_tokens").and_then(Value::as_i64);
    if existing == Some(0) {
        return;
    }
    let is_tool_continuation = map
        .get("messages")
        .and_then(Value::as_array)
        .and_then(|msgs| {
            msgs.iter().rev().find(|m| {
                !(m.get("role").and_then(Value::as_str) == Some("user")
                    && m.get("content")
                        .and_then(Value::as_str)
                        .is_some_and(|s| s.starts_with("<system-reminder>\n")))
            })
        })
        .and_then(|m| m.get("role"))
        .and_then(Value::as_str)
        == Some("tool");
    let target_cap: i64 = match (speed_profile, is_tool_continuation) {
        ("turbo", true) => 256,
        ("turbo", false) => 512,
        ("deep", true) => 2048,
        ("deep", false) => 4096,
        (_, true) => 768,
        (_, false) => 2048,
    };
    let should_apply = match existing {
        None => true,
        Some(n) if n < 0 => true,
        Some(n) => n > target_cap,
    };
    if should_apply {
        map.insert("reasoning_budget_tokens".to_string(), json!(target_cap));
    }
}

// -------------------------------------------------------------------- tests

#[cfg(test)]
#[path = "facade_anthropic_tests.rs"]
mod tests;

#[cfg(test)]
mod native_request_census_guard {
    use super::*;
    #[test]
    fn g3_pinned_claude_request_fields_have_an_explicit_mapping_or_omission() {
        let capture: Value = serde_json::from_str(include_str!("../../../../../../tests/fixtures/local-engine-facade/claude-2.1.287-field-census.json")).unwrap();
        let forwarded = ["model", "messages", "system", "tools", "tool_choice", "max_tokens", "stream", "temperature", "top_p", "top_k", "stop_sequences", "thinking"];
        let omitted = [
            ("metadata", "provider diagnostics are not inference inputs"),
            ("context_management", "the native harness owns its history and the backing API has no cloud context-management operation"),
            ("safeguards", "this Anthropic API option has no matching field in the reviewed local engine contract"),
            ("output_config", "Anthropic output preferences have no reviewed mapping in this local chat contract; this existing omission remains explicit"),
        ];
        for field in capture["fields"].as_array().unwrap() {
            let name = field.as_str().unwrap();
            assert!(forwarded.contains(&name) || omitted.iter().any(|(field, reason)| *field == name && !reason.is_empty()),
                "new Claude request field needs an explicit transport decision: {name}");
        }
    }
}

#[path="anthropic_round_authority.rs"]
pub(crate) mod round_authority;
