use super::*;

/// Buffered (stream:false) OpenAI chat. Both backing modes ANSWER in the
/// OpenAI dialect already (the llama host natively, the generic host by its
/// contract — `proxy_chat_buffered` above parses `.choices[0].message` from
/// both), so the upstream body is returned verbatim; only the REQUEST needs
/// per-mode translation.
pub fn proxy_openai_chat_buffered(
    runtime: &RuntimeSupervisor,
    host_port: u16,
    token: &str,
    mut forced: Value,
) -> Result<Value, UpstreamFailure> {
    if let Some(map) = forced.as_object_mut() {
        map.insert("stream".to_string(), Value::Bool(false));
    }
    let response = openai_chat_upstream(host_port, token, forced)?;
    let text = response
        .into_string()
        .map_err(|error| format!("openai chat read: {error}"))?;
    let mut document: Value = serde_json::from_str(&text)
        .map_err(|error| format!("openai chat body invalid: {error}"))?;
    // RC-5: the engine's own measured timings become `usage.codevalanche`.
    runtime.record_engine_turn(document.get("usage"), document.get("timings"));
    let timings = document.get("timings").cloned();
    attach_usage_extension(&mut document, timings.as_ref());
    Ok(document)
}

/// Streaming OpenAI chat: the upstream's SSE events are relayed BYTE FOR BYTE
/// except for the one frame that carries llama-server's measured `timings`,
/// which gains `usage.codevalanche` (RC-5). Framing is per SSE event rather
/// than per socket read so that decoration can never split a frame; a payload
/// this process cannot parse is passed through untouched, exactly as before.
pub fn proxy_openai_chat_stream(
    runtime: &RuntimeSupervisor,
    client: &mut dyn std::io::Write,
    host_port: u16,
    token: &str,
    mut forced: Value,
) -> Result<(), UpstreamFailure> {
    let request_id = crate::mint_id("req");
    if let Some(map) = forced.as_object_mut() {
        map.insert("stream".to_string(), Value::Bool(true));
        map.insert("requestId".to_string(), json!(request_id));
    }
    let response = wait_for_openai_stream(host_port, token, forced, &request_id, &mut || {
        crate::write_flushed(client, b"e\r\n: keep-alive\n\n\r\n")
    })?;
    let mut pump = UpstreamPump::start(response.into_reader());
    // The ONE decode/framing contract (`stream_sse`). Each frame carries the
    // terminator bytes it arrived with, so CRLF is relayed as CRLF: this path
    // is verbatim and must stay verbatim.
    let mut events = crate::stream_sse::SseFrameReader::new();
    let mut trailing = String::new();
    let mut state = ChatStreamState::default();
    let relay = |client: &mut dyn std::io::Write, bytes: &[u8]| -> Result<(), String> {
        crate::write_flushed(client, format!("{:x}\r\n", bytes.len()).as_bytes())
            .map_err(|error| format!("openai chat relay write: {error}"))?;
        crate::write_flushed(client, bytes)
            .map_err(|error| format!("openai chat relay write: {error}"))?;
        crate::write_flushed(client, b"\r\n")
            .map_err(|error| format!("openai chat relay write: {error}"))
    };
    loop {
        let bytes = match pump.next(Duration::from_millis(250)) {
            UpstreamChunk::Data(bytes) => bytes,
            UpstreamChunk::Eof => Vec::new(),
            UpstreamChunk::Failed(detail) => return Err(detail.into()),
            UpstreamChunk::Idle => {
                if crate::write_flushed(client, b"e\r\n: keep-alive\n\n\r\n").is_err() {
                    cancel_upstream_request(host_port, token, &request_id);
                    return Err("chat client disconnected".to_string().into());
                }
                continue;
            }
        };
        let read = bytes.len();
        let decoded = if read == 0 {
            let end = events
                .finish()
                .map_err(|error| format!("openai chat relay decode: {error}"))?;
            trailing = end.trailing;
            end.frames
        } else {
            events
                .push(&bytes)
                .map_err(|error| format!("openai chat relay decode: {error}"))?
        };
        for event in decoded {
            let parsed = serde_json::from_str::<Value>(&event.data).ok();
            if !state.done_emitted {
                if event.data == "[DONE]" {
                    state.publish(runtime);
                    state.done_emitted = true;
                } else if let Some(chunk) = &parsed {
                    state.done_emitted = chunk.get("error").is_some_and(|e| !e.is_null());
                    state.observe(chunk);
                }
            }
            relay(
                client,
                decorate_parsed_event(&event.text, &event.separator, parsed).as_bytes(),
            )
            .map_err(|error| {
                cancel_upstream_request(host_port, token, &request_id);
                error
            })?;
        }
        if read == 0 {
            break;
        }
    }
    if !trailing.is_empty() {
        // Bytes with no blank line after them: the grammar dispatches no event
        // for them, but this relay is verbatim, so they still reach the client.
        relay(client, trailing.as_bytes())?;
    }
    crate::write_flushed(client, b"0\r\n\r\n")
        .map_err(|error| format!("openai chat relay terminator: {error}"))?;
    Ok(())
}

/// The OpenAI door's upstream call: the llama host speaks chat-completions
/// natively so the caller's body forwards verbatim; the generic host speaks
/// the codevalanche-native dialect, so the OpenAI body is translated first.
///
/// `pub(crate)` because the protocol FACADES (`/v1/messages`,
/// `/v1/responses`) translate their requests into exactly this OpenAI chat
/// body and then ride the SAME canonical upstream — no facade owns a second
/// executor or a second URL. The upstream is always
/// `http://127.0.0.1:{host_port}` from `chat_target()`; caller-supplied URLs
/// do not exist on this path.
///
/// F-5: the error carries the upstream's STATUS and BODY, not just a rendered
/// string. A refusal the backing engine typed (a prompt that does not fit the
/// loaded window) has to survive this hop, or every facade above can only
/// report "something upstream failed".
pub(crate) fn openai_chat_upstream(
    host_port: u16,
    token: &str,
    body: Value,
) -> Result<ureq::Response, UpstreamFailure> {
    let generic_backing = std::env::var("CODEVALANCHE_ENGINE_CONTROL_BACKING_EXE").is_ok();
    let (chat_path, forward) = if generic_backing {
        (
            "/api/chat",
            translate_openai_chat_body_to_codevalanche_native(&body),
        )
    } else {
        // W6-CACHE: keep the harness's prompt prefix in llama-server's KV cache
        // (kill switch `promptPrefixCache`; off = the body exactly as before,
        // which does not stop the server's own default caching).
        (
            "/v1/chat/completions",
            llama_facade_forward_body(body, crate::prompt_prefix::prompt_prefix_cache_enabled()),
        )
    };
    send_chat(host_port, token, chat_path, forward, "openai chat upstream")
}

/// Both dialects send exactly one owned document through the same HTTP path.
/// Release the JSON tree before waiting for a potentially slow first token.
fn send_chat(
    host_port: u16,
    token: &str,
    chat_path: &str,
    mut forward: Value,
    label: &str,
) -> Result<ureq::Response, UpstreamFailure> {
    inject_stream_usage_optin(&mut forward);
    let payload = forward.to_string();
    drop(forward);
    let agent = ureq::AgentBuilder::new()
        .timeout_read(upstream_read_timeout())
        .build();
    agent
        .post(&format!("http://127.0.0.1:{host_port}{chat_path}"))
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .send_string(&payload)
        .map_err(|error| match error {
            ureq::Error::Status(status, response) => UpstreamFailure {
                status: Some(status),
                body: response.into_string().unwrap_or_default(),
                detail: format!("{label}: status code {status}"),
            },
            error => UpstreamFailure::transport(format!("{label}: {error}")),
        })
}
