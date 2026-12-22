use super::*;

/// EngineHostIdentity: baseUrl's port and `port` MUST agree — the contract
/// reader rejects a host that publishes two addresses.
pub(super) fn identity_document(config: &HostConfig) -> Value {
    json!({
        "engineName": config.engine_name,
        "engineVersion": config.engine_version,
        "dialect": config.dialect,
        "startup": "self-managed",
        "port": config.port,
        "baseUrl": format!("http://127.0.0.1:{}", config.port),
        // The protocol extension, ADVERTISED rather than assumed. A client
        // learns which versions this build can serve from the one unauthenticated
        // route, so version negotiation happens before a credential is spent and
        // before a request is composed. The six contract fields above are
        // untouched: `readEngineHostIdentity` ignores what it does not name, so
        // an identity carrying these still conforms.
        "protocolVersion": ENGINE_HOST_PROTOCOL_VERSION,
        "protocolVersions": ENGINE_HOST_SUPPORTED_PROTOCOL_VERSIONS,
        // F3 (WO-LOCAL-RUNTIME-BUS): capability discovery, advertised on the
        // same unauthenticated route as the protocol set and for the same
        // reason — a client learns what this build can DO before a credential
        // is spent. Additive: readers that do not name it ignore it. Honest:
        // this build serves chat over gguf text and nothing else, so that is
        // all it may claim.
        "capabilities": json!({
            "operations": ["chat"],
            "artifactFormats": ["gguf"],
            "modalities": ["text"],
        }),
        "engineInstanceId": config.engine_instance_id,
        "engineGeneration": config.generation(),
    })
}

/// The ATTRIBUTION record: which engine produced this generation, and what it
/// cost.
///
/// It exists because a usage ledger row that says "creator-local" names a
/// category, not a producer. Two hosts, two slots of one host, and the same
/// host before and after a reconfigure are four different engines that a
/// category cannot tell apart — so a row keyed on the category cannot answer
/// "which weights did I pay for", which is the only question the row is for.
///
/// Every field here is a fact this host OBSERVED. The token counts are the
/// engine's own, relayed unchanged, and when the engine reported none the
/// record says `usage: null` with `usageSource: "absent"` rather than carrying
/// a number this host invented.
pub(super) fn generation_document(
    config: &HostConfig,
    slot: Option<usize>,
    model: &str,
    request_id: Option<&str>,
    usage: Option<&Value>,
    finish: &str,
) -> Value {
    let (backing_pid, backing_port) = match config.slot_facts(slot) {
        Some((pid, port)) => (json!(pid), json!(port)),
        None => (Value::Null, Value::Null),
    };
    json!({
        "protocolVersion": ENGINE_HOST_PROTOCOL_VERSION,
        "engineInstanceId": config.engine_instance_id,
        "engineGeneration": config.generation(),
        "engineName": config.engine_name,
        "engineVersion": config.engine_version,
        "dialect": config.dialect,
        "hostPort": config.port,
        "slot": match slot {
            Some(slot) => json!(slot),
            None => Value::Null,
        },
        "backingPid": backing_pid,
        "backingPort": backing_port,
        "model": model,
        "requestId": match request_id {
            Some(id) => json!(id),
            None => Value::Null,
        },
        "finish": finish,
        "usage": usage.cloned().unwrap_or(Value::Null),
        "usageSource": if usage.is_some() { USAGE_SOURCE_ENGINE } else { USAGE_SOURCE_ABSENT },
    })
}

/// Attach the attribution record to a terminal document, for a caller that
/// asked for the protocol extension. A caller that did not gets the document
/// unchanged, byte for byte.
pub(super) fn attach_generation(
    document: &mut Value,
    protocol: Option<i64>,
    generation: impl FnOnce() -> Value,
) {
    if protocol.is_none() {
        return;
    }
    if let Some(object) = document.as_object_mut() {
        object.insert("codevalancheGeneration".to_string(), generation());
    }
}

/// The standalone SSE frame that carries attribution for a generation that
/// ENDED NORMALLY, emitted immediately before the engine's `[DONE]` goodbye.
///
/// Shaped as an OpenAI-compatible usage chunk (`choices: []`, top-level
/// `usage`) on purpose rather than as an invention: that is the shape
/// `stream_options.include_usage` already produces, and it is the shape the
/// product's own stream reader already accepts — `topLevelUsage` in
/// `parseCodevalancheDesktopLocalAiStreamLine` is read from exactly this frame. A
/// bespoke frame would have needed a bespoke reader on the other side.
pub(super) fn generation_frame(usage: Option<&Value>, generation: Value) -> Value {
    json!({
        "object": GENERATION_FRAME_OBJECT,
        "choices": [],
        "usage": usage.cloned().unwrap_or(Value::Null),
        "codevalancheGeneration": generation,
    })
}

/// The engine-reported usage object on a relayed frame, if this frame carries
/// one. Only a JSON OBJECT counts: `usage: null` is llama.cpp's way of saying
/// "not this chunk", and treating it as a report would overwrite a real one.
pub(super) fn harvest_usage(frame: &Value) -> Option<Value> {
    match frame.get("usage") {
        Some(usage) if usage.is_object() => Some(usage.clone()),
        _ => None,
    }
}

pub(super) fn health_document(config: &HostConfig) -> Value {
    json!({
        "ok": true,
        "pid": std::process::id(),
        "port": config.port,
        "engineName": config.engine_name,
    })
}

/// Terminal envelope for a failure the caller must NOT retry: retryable:false
/// travels with retryAfterMs null (contract: `readEngineHostFailureEnvelope`).
pub(super) fn refusal_envelope(error: &str) -> Value {
    json!({ "error": error, "done": true, "retryable": false, "retryAfterMs": Value::Null })
}

/// F-5: the typed name for "the prompt does not fit the loaded window". It is
/// a statement about the REQUEST, so it is deterministic: retrying the same
/// prompt cannot make it fit.
pub(crate) const CONTEXT_WINDOW_EXCEEDED_ERROR: &str = "context_window_exceeded";

/// What the backing engine measured when it refused an over-long prompt.
/// Either number may be absent — an older llama-server states the condition in
/// prose without the counts — and an absent number is published as `null`
/// rather than invented.
pub(crate) struct BackingContextOverflow {
    pub requested_tokens: Value,
    pub effective_tokens: Value,
}

/// Read llama.cpp's own context-overflow refusal out of the backing engine's
/// error body.
///
/// Two shapes are accepted, both of them llama-server's:
///   - the typed one, `error.type == "exceed_context_size_error"`, which
///     carries `n_prompt_tokens` and `n_ctx`; and
///   - the prose one older builds emit, recognised by its message.
/// Anything else returns None and keeps the previous anonymous relay, because a
/// host that guesses at an error it does not recognise is a host that mislabels
/// real infrastructure faults as user error.
pub(crate) fn read_backing_context_overflow(body: &str) -> Option<BackingContextOverflow> {
    let parsed: Value = serde_json::from_str(body).ok()?;
    let error = parsed.get("error")?;
    let typed = error.get("type").and_then(Value::as_str).unwrap_or("");
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_ascii_lowercase();
    let recognised = typed == "exceed_context_size_error"
        || message.contains("exceeds the available context size")
        || message.contains("exceed context size")
        || message.contains("input is too large to process");
    if !recognised {
        return None;
    }
    let count = |value: Option<&Value>| -> Value {
        value
            .and_then(Value::as_u64)
            .map(Value::from)
            .unwrap_or(Value::Null)
    };
    Some(BackingContextOverflow {
        requested_tokens: count(error.get("n_prompt_tokens")),
        effective_tokens: count(error.get("n_ctx")),
    })
}

/// How much of a backing engine's refusal body travels in the envelope.
///
/// 2 KiB, the same bound the control plane's journal uses for the same string,
/// because the thing worth reading is usually a long way in: llama-server's
/// template exceptions quote the offending line and column before they name the
/// error.
pub(super) const BACKING_BODY_MAX_BYTES: usize = 2048;

/// The backing engine's own words about a refusal, bounded and redacted.
///
/// MEASURED, 2026-09-20. `backing_engine_status_500` was published with the
/// status and nothing else: the body was read (to look for a context overflow)
/// and then dropped. Every local Codex turn on a resumed thread died on that
/// anonymous 500 for hours, and the sentence that explained it —
/// `Jinja Exception: System message must be at the beginning.` — existed, in
/// this process, in a variable that was discarded three lines later.
///
/// This is an ERROR DOCUMENT from a local engine, not conversation text: the
/// body of a non-2xx answer. It is still redacted with the same shape-based
/// rule the stderr tail uses, because a body this host did not write is a body
/// this host cannot vouch for.
pub(super) fn clamp_backing_body(body: &str) -> String {
    let redacted = redact_long_secret_runs(body.trim());
    if redacted.len() <= BACKING_BODY_MAX_BYTES {
        return redacted;
    }
    let mut end = BACKING_BODY_MAX_BYTES;
    while end > 0 && !redacted.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &redacted[..end])
}

/// The refusal for a backing engine that answered with a non-2xx status,
/// carrying BOTH the status and what it said.
pub(super) fn backing_status_envelope(code: u16, body: &str) -> Value {
    let mut envelope = refusal_envelope(&format!("backing_engine_status_{code}"));
    envelope["backingStatus"] = json!(code);
    let detail = clamp_backing_body(body);
    if !detail.is_empty() {
        envelope["backingBody"] = json!(detail);
    }
    envelope
}

pub(crate) fn read_backing_template_refusal(body: &str) -> Option<String> {
    let parsed: Value = serde_json::from_str(body).ok()?;
    let message = parsed.get("error")?.get("message")?.as_str()?;
    (message.contains("Jinja Exception:")
        || message.contains("Failed to parse tool call arguments as JSON"))
    .then(|| clamp_backing_body(message))
}

pub(super) fn refusal_envelope_with_detail(error: &str, detail: &str) -> Value {
    let mut envelope = refusal_envelope(error);
    envelope["detail"] = json!(detail);
    envelope
}

pub(super) fn refusal_envelope_with_field(error: &str, field: &str) -> Value {
    let mut envelope = refusal_envelope(error);
    envelope["field"] = json!(field);
    envelope
}

/// Terminal envelope for a retryable failure: retryable:true REQUIRES a
/// positive integer delay, so a zero is promoted to the smallest legal value
/// rather than emitting a non-conforming frame.
pub(super) fn retryable_envelope(error: &str, retry_after_ms: u64) -> Value {
    json!({ "error": error, "done": true, "retryable": true, "retryAfterMs": retry_after_ms.max(1) })
}

/// Terminal envelope for a cancelled generation. See `CANCELLED_REQUEST_ERROR`
/// for why it is `retryable:false`.
pub(super) fn cancellation_envelope() -> Value {
    refusal_envelope(CANCELLED_REQUEST_ERROR)
}

/// The optional cancellation handle a caller may attach to a chat request.
///
/// Absent means "this request is simply not cancellable" — the EngineHost chat
/// contract does not require the field, so omitting it stays legal. PRESENT
/// means it must be a bounded, non-empty, printable token: a malformed handle
/// is refused typed BEFORE the request occupies a slot, because a caller that
/// cannot name its request cannot cancel it and must learn that immediately
/// rather than discover it when the cancel silently does nothing.
///
/// The handle is a host-level concern and is deliberately NOT forwarded
/// upstream: it is not part of the EngineHost chat wire shape.
pub(super) fn read_request_id(body: &Value) -> Result<Option<String>, &'static str> {
    match body.get("requestId") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let id = raw.trim();
            if id.is_empty() {
                return Err("chat_request_id_empty");
            }
            if id.len() > MAX_REQUEST_ID_LEN {
                return Err("chat_request_id_too_long");
            }
            if !id.chars().all(|ch| ch.is_ascii_graphic()) {
                return Err("chat_request_id_not_printable");
            }
            Ok(Some(id.to_string()))
        }
        Some(_) => Err("chat_request_id_not_string"),
    }
}

#[cfg(test)]
pub(super) fn validate_chat_request(body: &Value) -> Result<Value, &'static str> {
    take_chat_request(&mut body.clone(), false)
}

// Both local facades emit the same content parts. Only the image bytes
// supplied with the turn may reach llama-server, never a path or a URL.
fn inline_image_part(part: &Value) -> bool {
    let image = &part["image_url"];
    if image.as_object().is_none_or(|o| o.len() != 1) { return false; }
    let Some((kind, data)) = image["url"].as_str().and_then(|s| s.split_once(',')) else { return false };
    if !matches!(kind, "data:image/png;base64" | "data:image/jpeg;base64"
        | "data:image/webp;base64" | "data:image/gif;base64") { return false; }
    let body = data.trim_end_matches('=');
    !body.is_empty() && data.len().is_multiple_of(4) && data.len() - body.len() <= 2
        && body.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/'))
}

fn image_message(content: &Value) -> bool {
    let Some(parts) = content.as_array() else { return false };
    let mut image = false;
    for part in parts {
        if part.as_object().is_none_or(|o| o.len() != 2) { return false; }
        match part["type"].as_str() {
            Some("text") if part["text"].is_string() => {}
            Some("image_url") if inline_image_part(part) => image = true,
            _ => return false,
        }
    }
    image
}

/// Validate before admission. Move only contract fields to the upstream
/// document. Protocol, request ID and budget remain available to the host.
/// A refused request is discarded, including any fields already consumed.
pub(super) fn take_chat_request(body: &mut Value, vision: bool) -> Result<Value, &'static str> {
    let record = match body.as_object_mut() {
        Some(record) => record,
        None => return Err("chat_request_not_object"),
    };
    let model = record
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if model.is_empty() {
        return Err("chat_model_missing");
    }
    let stream = match record.get("stream").and_then(Value::as_bool) {
        Some(stream) => stream,
        None => return Err("chat_stream_not_boolean"),
    };
    let messages = match record.get("messages").and_then(Value::as_array) {
        Some(messages) if !messages.is_empty() => messages,
        _ => return Err("chat_messages_missing"),
    };
    for message in messages {
        let role = message.get("role").and_then(Value::as_str).unwrap_or("");
        // TOOL-CALLING EXTENSION (additive, for the protocol facades): the
        // `tool` role and assistant `tool_calls` are part of the OpenAI chat
        // wire both backing dialects accept. Every legacy shape validates
        // exactly as before; the new shapes are validated, never coerced:
        //   - role "tool" requires a string content AND a string tool_call_id;
        //   - an assistant message carrying a `tool_calls` ARRAY may have a
        //     null/absent content (the OpenAI shape for pure tool turns);
        //   - user images require a managed visual engine and inline data;
        //   - everything else still requires string content.
        let has_tool_calls = match message.get("tool_calls") {
            None | Some(Value::Null) => false,
            Some(Value::Array(_)) => true,
            Some(_) => return Err("chat_tool_calls_not_array"),
        };
        if role == "tool" {
            if vision && role == "user" && !has_tool_calls && image_message(&message["content"]) {
            continue;
        }
        if message.get("content").and_then(Value::as_str).is_none() {
                return Err("chat_content_not_string");
            }
            if message
                .get("tool_call_id")
                .and_then(Value::as_str)
                .is_none()
            {
                return Err("chat_tool_call_id_not_string");
            }
            continue;
        }
        if !ENGINE_HOST_MESSAGE_ROLES.contains(&role) {
            return Err("chat_role_unknown");
        }
        if vision && role == "user" && !has_tool_calls && image_message(&message["content"]) {
            continue;
        }
        if message.get("content").and_then(Value::as_str).is_none() {
            let content_absent = matches!(message.get("content"), None | Some(Value::Null));
            if !(role == "assistant" && has_tool_calls && content_absent) {
                return Err("chat_content_not_string");
            }
        }
    }
    let mut forwarded = json!({ "model": model, "messages": null, "stream": stream });
    forwarded["messages"] = record.remove("messages").ok_or("chat_messages_missing")?;
    // Tool declarations and the streaming usage opt-in travel when present and
    // WELL-FORMED; a malformed one is refused rather than stripped, because a
    // caller that sent it meant it.
    if let Some(tools) = record.get_mut("tools") {
        if !tools.is_null() {
            if !tools.is_array() {
                return Err("chat_tools_not_array");
            }
            forwarded["tools"] = tools.take();
        }
    }
    if let Some(tool_choice) = record.get_mut("tool_choice") {
        if !tool_choice.is_null() {
            if !tool_choice.is_string() && !tool_choice.is_object() {
                return Err("chat_tool_choice_invalid");
            }
            forwarded["tool_choice"] = tool_choice.take();
        }
    }
    if let Some(stream_options) = record.get_mut("stream_options") {
        if !stream_options.is_null() {
            if !stream_options.is_object() {
                return Err("chat_stream_options_not_object");
            }
            forwarded["stream_options"] = stream_options.take();
        }
    }
    // Preserve the native caller's reasoning and tool scheduling preferences
    // across this second transport boundary as well as the Responses facade.
    // Explicit b10453 request controls. No model-name-based effort mapping or
    // default is introduced here; template support remains model-specific.
    if let Some(value) = record.get_mut("chat_template_kwargs").filter(|v| !v.is_null()) {
        if !value.is_object() {
            return Err("chat_template_kwargs_not_object");
        }
        if value
            .get("enable_thinking")
            .is_some_and(|v| !v.is_boolean())
        {
            return Err("chat_enable_thinking_not_boolean");
        }
        forwarded["chat_template_kwargs"] = value.take();
    }
    if let Some(value) = record
        .get_mut("reasoning_budget_tokens")
        .filter(|v| !v.is_null())
    {
        if !value
            .as_i64()
            .is_some_and(|n| (-1..=i32::MAX as i64).contains(&n))
        {
            return Err("chat_reasoning_budget_tokens_invalid");
        }
        forwarded["reasoning_budget_tokens"] = value.take();
    }
    if let Some(value) = record
        .get_mut("reasoning_budget_message")
        .filter(|v| !v.is_null())
    {
        if !value.is_string() {
            return Err("chat_reasoning_budget_message_not_string");
        }
        forwarded["reasoning_budget_message"] = value.take();
    }
    if let Some(value) = record
        .get_mut("reasoning_effort")
        .filter(|value| !value.is_null())
    {
        if !value.as_str().is_some_and(|effort| !effort.is_empty()) {
            return Err("chat_reasoning_effort_not_string");
        }
        forwarded["reasoning_effort"] = value.take();
    }
    if let Some(value) = record
        .get_mut("parallel_tool_calls")
        .filter(|value| !value.is_null())
    {
        if !value.is_boolean() {
            return Err("chat_parallel_tool_calls_not_boolean");
        }
        forwarded["parallel_tool_calls"] = value.take();
    }
    // THE CALLER'S SAMPLING CONTRACT TRAVELS, OR THE HOST IS NOT THE SAME ENGINE.
    if let Some(value) = record.get_mut("stop").filter(|value| !value.is_null()) {
        if !(value.is_string()
            || value
                .as_array()
                .is_some_and(|values| values.iter().all(Value::is_string)))
        {
            return Err("chat_stop_not_string_or_string_array");
        }
        forwarded["stop"] = value.take();
    }
    if let Some(value) = record
        .get_mut("response_format")
        .filter(|value| !value.is_null())
    {
        if !value.is_object() {
            return Err("chat_response_format_not_object");
        }
        forwarded["response_format"] = value.take();
    }
    //
    // Measured 2026-08-07 by the three-arm parity drill: forwarding only
    // model/messages/stream made this host non-deterministic where the two
    // incumbent arms were exact — arms A and B produced ONE output hash per run
    // index, this host produced THREE, on identical prompt bytes, 15 runs out of
    // 15. `lib/desktop/codevalancheDesktopLocalAiInvocation.ts` sends `temperature`
    // and `max_tokens` on exactly this wire, and both were being dropped in
    // silence. That is what blocked the default flip: a host that answers a
    // different question than it was asked, with no error and no receipt.
    //
    // Each field is still REFUSED rather than coerced when it is present and
    // malformed — the contract's own posture — and absent stays absent so the
    // engine's own defaults keep applying.
    for field in [
        "temperature",
        "top_p",
        "top_k",
        "seed",
        "max_tokens",
        "repeat_penalty",
    ] {
        let Some(value) = record.get_mut(field) else {
            continue;
        };
        if value.is_null() {
            continue;
        }
        if !value.is_number() {
            return Err("chat_sampling_field_not_number");
        }
        if field == "max_tokens"
            && !(value.as_u64().is_some_and(|count| count > 0)
                || matches!(value.as_i64(), Some(-1 | -2)))
        {
            return Err("chat_output_limit_invalid");
        }
        forwarded[field] = value.take();
    }
    // `cache_prompt` is a BOOLEAN and belongs with them: llama.cpp reuses a
    // cached prefix unless told otherwise, and a reused prefix changes greedy
    // output. Measured 2026-08-08 on identical prompt bytes — cached_tokens=0
    // reproduces the incumbent's hash, cached_tokens=93 produces a different,
    // self-consistent one. A caller that cannot turn the cache off cannot ask
    // for a reproducible answer.
    if let Some(value) = record.get_mut("cache_prompt") {
        if !value.is_null() {
            if !value.is_boolean() {
                return Err("chat_cache_prompt_not_boolean");
            }
            forwarded["cache_prompt"] = value.take();
        }
    }
    Ok(forwarded)
}
