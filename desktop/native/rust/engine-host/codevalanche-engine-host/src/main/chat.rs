use super::*;

/// The SSE response head this host writes by hand.
///
/// Hand-written on purpose, and this is the whole reason streaming works.
/// tiny_http's `Response`/`respond` path wraps the body in
/// `chunked_transfer::Encoder`, which accumulates up to 8 KiB before it emits
/// anything, and `Response::raw_print` documents "does not flush the writer" —
/// it drives the body with a bare `io::copy`. A short generation fits entirely
/// inside that buffer, so every token would reach the client at once, at the
/// very end. Measured on this machine before the change: 12 tokens paced 60 ms
/// apart left the host as ONE chunk at 730 ms — the same shape as a fully
/// buffered reply, and a test that only checked the text would never notice.
/// Taking the raw writer is the only way to flush per frame.
///
/// The framing is `Transfer-Encoding: chunked`, written by hand for the same
/// reason. It is SELF-TERMINATING (`0\r\n\r\n`), so the client learns the body
/// ended from the body itself rather than from a connection teardown —
/// tiny_http's `SequentialWriter::drop` only hands the baton to the next
/// response, it never shuts the socket down, so a `Connection: close` body
/// would leave the caller blocked until its own timeout.
pub(super) const SSE_RESPONSE_HEAD: &[u8] = b"HTTP/1.1 200 OK\r\n\
Content-Type: text/event-stream\r\n\
Cache-Control: no-cache\r\n\
Transfer-Encoding: chunked\r\n\
\r\n";

/// The chunked-body terminator: the zero-length chunk that ends the response.
pub(super) const SSE_RESPONSE_TERMINATOR: &[u8] = b"0\r\n\r\n";

/// The terminal frame for an upstream stream that stopped without its
/// `data: [DONE]` goodbye — mid-stream engine death. The client gets a
/// contract-conforming failure envelope instead of a silent truncation. In
/// self-managed mode the truncation additionally triggers detection + respawn
/// of THAT slot, and the frame carries the MEASURED respawn duration as its
/// retry delay.
pub(super) fn stream_truncation_envelope(config: &HostConfig, slot: Option<usize>, idle_expired: bool) -> Value {
    match (&config.backing, slot) {
        (Backing::Proxy { .. }, _) => refusal_envelope("backing_engine_stream_ended_without_done"),
        (Backing::Managed(_), None) => {
            refusal_envelope("backing_engine_stream_ended_without_done; backing_slot_unknown")
        }
        (Backing::Managed(_), Some(slot)) => match recover_managed_slot(config, slot, idle_expired) {
            Ok(Some(measured_respawn_ms)) => retryable_envelope(
                "backing_engine_stream_ended_without_done; backing_engine_respawned",
                measured_respawn_ms,
            ),
            // Alive engine that truncated its own stream: an engine bug, not a
            // crash — retrying without a respawn would replay it.
            Ok(None) => refusal_envelope("backing_engine_stream_ended_without_done"),
            Err(failure) => failure.envelope(),
        },
    }
}

/// Raw bytes out to the client, flushed immediately.
///
/// The flush IS the feature: without it the bytes wait in a buffer until the
/// generation ends, which is indistinguishable from not streaming at all.
pub(super) fn write_flushed(client: &mut dyn Write, bytes: &[u8]) -> std::io::Result<()> {
    client.write_all(bytes)?;
    client.flush()
}

/// One SSE payload as a single HTTP chunk, flushed immediately.
///
/// An empty payload is skipped rather than written: a zero-length chunk is the
/// chunked-encoding TERMINATOR, so emitting one mid-stream would end the
/// response early and silently truncate the answer.
pub(super) fn write_chunk(client: &mut dyn Write, payload: &[u8]) -> std::io::Result<()> {
    if payload.is_empty() {
        return Ok(());
    }
    write_flushed(client, format!("{:x}\r\n", payload.len()).as_bytes())?;
    client.write_all(payload)?;
    write_flushed(client, b"\r\n")
}

/// An SSE response carrying nothing but one terminal envelope frame.
///
/// Used when a request is cancelled BEFORE its stream ever started: a caller
/// that asked for a stream always gets a stream, so it parses one code path.
pub(super) fn respond_terminal_stream(request: tiny_http::Request, envelope: &Value) {
    let mut client = request.into_writer();
    if write_flushed(&mut client, SSE_RESPONSE_HEAD).is_err() {
        return;
    }
    let _ = write_chunk(&mut client, format!("data: {envelope}\n\n").as_bytes());
    let _ = write_flushed(&mut client, SSE_RESPONSE_TERMINATOR);
}

/// Incremental relay of the backing engine's SSE stream: every upstream line is
/// written AND FLUSHED to the client as it arrives, so a token is visible to
/// the caller while the engine is still generating the next one.
///
/// Cancellation is checked at every frame boundary, and the moment it is
/// observed the relay RETURNS. Returning is what does the work: it drops the
/// upstream reader, which closes the socket to the backing engine, which makes
/// the engine's next write fail, which stops it generating. Tokens already
/// written to the caller are left exactly as delivered — the product's rule for
/// a stream cut short is that partial output survives and the run is reported
/// incomplete (see `CANCELLED_REQUEST_ERROR`).
pub(super) fn stream_through(
    request: tiny_http::Request,
    upstream: Box<dyn Read + Send + Sync>,
    config: &Arc<HostConfig>,
    slot: Option<usize>,
    request_id: Option<&str>,
    protocol: Option<i64>,
    model: &str,
    request_budget: Option<&Value>,
) {
    let cancelled = |id: Option<&str>| id.is_some_and(|id| config.cancellations.is_cancelled(id));
    let mut client = request.into_writer();
    if write_flushed(&mut client, SSE_RESPONSE_HEAD).is_err() {
        return;
    }
    if let Some(budget) = request_budget {
        if write_chunk(
            &mut client,
            format!(
                "data: {}\n\n",
                json!({"codevalanche_request_budget":budget})
            )
            .as_bytes(),
        )
        .is_err()
        {
            return;
        }
    }
    let mut upstream = BufReader::new(upstream);
    let mut saw_done = false;
    let mut idle_expired = false;
    // The engine's own token counts, taken from whichever relayed frame carried
    // them last. Harvested rather than counted: this host relays bytes, and a
    // token count it derived from those bytes would be its own tokenizer's
    // answer to a question only the engine's tokenizer can answer.
    let mut engine_usage: Option<Value> = None;
    // Cancellation may only be acted on at an SSE FRAME boundary — after a
    // blank line, never between a `data:` line and the blank line that closes
    // it. Cutting in mid-frame would splice the terminal envelope into an
    // unterminated frame and hand the caller malformed SSE, which is a worse
    // failure than the one being reported.
    let mut at_frame_boundary = true;
    loop {
        if at_frame_boundary && cancelled(request_id) {
            // The upstream reader is dropped on return, closing the socket to
            // the backing engine so its next write fails and it stops
            // generating. Tokens already written stay written.
            if let Some(id) = request_id {
                config.cancellations.finish(id);
            }
            let mut envelope = cancellation_envelope();
            // A cancelled generation is still a generation: it occupied an
            // engine and burned whatever the engine had already produced. Its
            // attribution travels on the terminal frame for the same reason a
            // completed one's does — a ledger that only learns about runs that
            // finished under-counts exactly the runs a user interrupted.
            attach_generation(&mut envelope, protocol, || {
                generation_document(
                    config,
                    slot,
                    model,
                    request_id,
                    engine_usage.as_ref(),
                    GENERATION_FINISH_CANCELLED,
                )
            });
            let _ = write_chunk(&mut client, format!("data: {envelope}\n\n").as_bytes());
            let _ = write_flushed(&mut client, SSE_RESPONSE_TERMINATOR);
            return;
        }
        let mut line = String::new();
        match upstream.read_line(&mut line) {
            Ok(0) => break,
            Err(error) => {
                idle_expired = is_upstream_timeout(&error);
                break;
            }
            Ok(_) => {}
        }
        // Usage is read from the relayed frame BEFORE the frame is forwarded,
        // so the terminal record can carry it even though the frame that held
        // it has already gone to the client. Only for a caller that asked for
        // the protocol extension: a legacy stream must not pay a JSON parse per
        // token for a record nobody will read.
        if protocol.is_some() {
            if let Some(payload) = line.trim().strip_prefix("data: ") {
                if payload != "[DONE]" {
                    if let Ok(frame) = serde_json::from_str::<Value>(payload) {
                        if let Some(usage) = harvest_usage(&frame) {
                            engine_usage = Some(usage);
                        }
                    }
                }
            }
        }
        if line.trim() == "data: [DONE]" {
            saw_done = true;
            // The last checkpoint, and the one that makes a `Cancelled` answer
            // a promise: retiring this request and reading its cancelled flag
            // is ONE atomic step, so a cancel that arrived while the goodbye
            // was in flight still wins and the caller never sees `[DONE]`
            // after being told its cancel took effect.
            if request_id.is_some_and(|id| config.cancellations.finish(id)) {
                let mut envelope = cancellation_envelope();
                attach_generation(&mut envelope, protocol, || {
                    generation_document(
                        config,
                        slot,
                        model,
                        request_id,
                        engine_usage.as_ref(),
                        GENERATION_FINISH_CANCELLED,
                    )
                });
                let _ = write_chunk(&mut client, format!("data: {envelope}\n\n").as_bytes());
                let _ = write_flushed(&mut client, SSE_RESPONSE_TERMINATOR);
                return;
            }
            // The generation ran to the engine's goodbye. Attribution goes out
            // BEFORE `[DONE]` rather than after it: `[DONE]` is end-of-stream
            // for every reader in this repository, so a frame written after it
            // is a frame written to a client that has already stopped reading.
            if protocol.is_some() {
                let frame = generation_frame(
                    engine_usage.as_ref(),
                    generation_document(
                        config,
                        slot,
                        model,
                        request_id,
                        engine_usage.as_ref(),
                        GENERATION_FINISH_STOP,
                    ),
                );
                if write_chunk(&mut client, format!("data: {frame}\n\n").as_bytes()).is_err() {
                    return;
                }
            }
        }
        // A blank line closes the current SSE frame; anything else opens or
        // continues one.
        at_frame_boundary = line.trim().is_empty();
        if write_chunk(&mut client, line.as_bytes()).is_err() {
            // The caller is gone: stop pulling tokens the caller cannot read.
            return;
        }
        if saw_done {
            // The goodbye frame IS end-of-stream, so stop reading here rather
            // than waiting for an upstream EOF: an engine that holds its
            // connection open after `[DONE]` would block this relay forever
            // (tiny_http's own writer never shuts a socket down, so engines
            // built on it do exactly that). The blank line that completes the
            // SSE frame is written rather than waited for.
            let _ = write_chunk(&mut client, b"\n");
            break;
        }
    }
    if !saw_done && cancelled(request_id) {
        if !at_frame_boundary {
            let _ = write_chunk(&mut client, b"\n");
        }
        if let Some(id) = request_id {
            config.cancellations.finish(id);
        }
        let mut envelope = cancellation_envelope();
        attach_generation(&mut envelope, protocol, || {
            generation_document(
                config,
                slot,
                model,
                request_id,
                engine_usage.as_ref(),
                GENERATION_FINISH_CANCELLED,
            )
        });
        let _ = write_chunk(&mut client, format!("data: {envelope}\n\n").as_bytes());
        let _ = write_flushed(&mut client, SSE_RESPONSE_TERMINATOR);
        return;
    }
    if !saw_done {
        let mut envelope = stream_truncation_envelope(config, slot, idle_expired);
        if idle_expired {
            if let Some(error) = envelope["error"].as_str() {
                envelope["error"] = json!(format!("backing_engine_response_timeout; {error}"));
            }
        }
        // Attribution is built AFTER the truncation envelope, which is also
        // what recovers the slot: the pid it names is therefore the engine that
        // is live NOW, and a reader comparing it against the pid on an earlier
        // record can SEE that the engine was replaced.
        attach_generation(&mut envelope, protocol, || {
            generation_document(
                config,
                slot,
                model,
                request_id,
                engine_usage.as_ref(),
                GENERATION_FINISH_TRUNCATED,
            )
        });
        let _ = write_chunk(&mut client, format!("data: {envelope}\n\n").as_bytes());
    }
    let _ = write_flushed(&mut client, SSE_RESPONSE_TERMINATOR);
}

/// Only an unsupported streaming transport (None) can fall back. An error
/// after attempting the POST must never replay a generation.
fn post_chat<T, E>(
    streaming: bool,
    cancellable: impl FnOnce() -> Option<Result<T, E>>,
    fallback: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    streaming.then(cancellable).flatten().unwrap_or_else(fallback)
}

#[test]
fn chat_transport_constructs_only_the_required_client_and_never_replays_errors() {
    let unexpected = || -> Result<u8, u8> { panic!("unexpected fallback POST") };
    assert_eq!(post_chat(true, || Some(Ok(1)), unexpected), Ok(1));
    assert_eq!(post_chat(true, || Some(Err(2)), unexpected), Err(2));
    assert_eq!(post_chat(true, || None, || Ok::<_, u8>(3)), Ok(3));
    assert_eq!(
        post_chat(false, || panic!("buffered request tried streaming"), || Ok::<_, u8>(4)),
        Ok(4),
    );
}

pub(super) fn handle_chat(mut request: tiny_http::Request, config: &Arc<HostConfig>) {
    let mut raw = String::new();
    if request.as_reader().read_to_string(&mut raw).is_err() {
        respond_json(
            request,
            400,
            &refusal_envelope("chat_request_body_unreadable"),
        );
        return;
    }
    let mut parsed: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => {
            respond_json(request, 400, &refusal_envelope("chat_request_unparseable"));
            return;
        }
    };
    drop(raw);
    // Fail-closed: validation happens BEFORE admission and BEFORE transport —
    // a malformed request must never occupy a slot or a queue place.
    let has_parts = parsed["messages"].as_array().is_some_and(|messages| {
        messages.iter().any(|message| message["content"].is_array())
    });
    let vision = has_parts && matches!(&config.backing, Backing::Managed(_))
        && config.spawn_plan.lock().is_ok_and(|plan| {
            matches!(plan.as_ref().map(|p| &p.launch),
                Some(BackingLaunch::LlamaServer(launch)) if launch.mmproj_path.is_some())
        });
    let mut forward_body = match take_chat_request(&mut parsed, vision) {
        Ok(body) => body,
        Err(code) => {
            respond_json(request, 400, &refusal_envelope(code));
            return;
        }
    };
    // The protocol version is settled BEFORE admission, alongside the other
    // request-shape refusals: a caller speaking a version this build does not
    // implement must learn that instead of being served the legacy answer and
    // left to discover the missing attribution by its absence.
    let protocol = match read_protocol_version(&parsed) {
        Ok(protocol) => protocol,
        Err(ProtocolRefusal::NotInteger) => {
            respond_json(
                request,
                400,
                &refusal_envelope("chat_protocol_version_not_integer"),
            );
            return;
        }
        Err(ProtocolRefusal::Unsupported) => {
            respond_json(
                request,
                400,
                &refusal_envelope("chat_protocol_version_unsupported"),
            );
            return;
        }
    };
    let model = forward_body["model"].as_str().unwrap_or("").to_string();
    let request_id = match read_request_id(&parsed) {
        Ok(request_id) => request_id,
        Err(code) => {
            respond_json(request, 400, &refusal_envelope(code));
            return;
        }
    };
    let wants_stream = forward_body["stream"] == Value::Bool(true);
    // ASK the engine for its token counts. Without this an OpenAI-compatible
    // engine streams deltas and never reports usage at all, so the attribution
    // record would be permanently `usageSource: "absent"` — a protocol that
    // promises usage and structurally cannot deliver it. Sent only for a caller
    // that opted in, so a legacy request's forwarded body is unchanged, and
    // only on the streaming path: a buffered reply already carries `usage`.
    if protocol.is_some() && wants_stream && config.dialect == "openai-compatible" {
        forward_body["stream_options"] = json!({ "include_usage": true });
    }
    // The cancellation handle is claimed BEFORE admission: a duplicate id is
    // refused before it can occupy a slot or a queue place, because a cancel
    // naming an id two live requests share would stop an unknowable one.
    let registration = match &request_id {
        None => None,
        Some(id) => match config.cancellations.register(id) {
            Ok(generation) => Some(RequestRegistration {
                registry: &config.cancellations,
                id: id.clone(),
                generation,
            }),
            Err(RegisterRefusal::DuplicateId) => {
                respond_json(request, 409, &refusal_envelope("chat_request_id_duplicate"));
                return;
            }
        },
    };
    // Admission (self-managed mode): lease a slot, queue bounded-FIFO when all
    // are busy, refuse typed when the queue is full. The RAII lease releases
    // the slot on every exit path once the response has been written.
    let lease = match &config.backing {
        Backing::Proxy { .. } => None,
        Backing::Managed(pool) => match pool.scheduler.acquire_cancellable(
            SLOT_WAIT_TIMEOUT,
            Some(&|| {
                request_id
                    .as_deref()
                    .is_some_and(|id| config.cancellations.is_cancelled(id))
            }),
        ) {
            Ok(slot) => slot.map(|slot| SlotLease::chat(pool, slot)),
            Err(SlotRefusal::QueueFull) => {
                respond_json(
                    request,
                    429,
                    &retryable_envelope("slot_queue_full", QUEUE_REFUSAL_RETRY_AFTER_MS),
                );
                return;
            }
            Err(SlotRefusal::WaitTimeout) => {
                respond_json(
                    request,
                    503,
                    &retryable_envelope("slot_wait_timeout", QUEUE_REFUSAL_RETRY_AFTER_MS),
                );
                return;
            }
        },
    };
    let slot = lease.as_ref().map(|lease| lease.slot);
    // Fail-closed cancellation checkpoint, BEFORE the side effect: a request
    // cancelled while it waited for a slot never reaches an engine at all. No
    // tokens are generated, so there is no partial output to preserve.
    if let Some(id) = request_id.as_deref() {
        if config.cancellations.is_cancelled(id) {
            config.cancellations.finish(id);
            let mut envelope = cancellation_envelope();
            // No engine ran, so there is no usage to report and the record says
            // so — `usageSource: "absent"` here is a FACT, not a gap.
            attach_generation(&mut envelope, protocol, || {
                generation_document(
                    config,
                    slot,
                    &model,
                    Some(id),
                    None,
                    GENERATION_FINISH_CANCELLED,
                )
            });
            if wants_stream {
                respond_terminal_stream(request, &envelope);
            } else {
                respond_json(request, 409, &envelope);
            }
            return;
        }
    }
    // The engine's address AND the credential it demands, read together under
    // one lock. Taking them separately would let a respawn between the two
    // hand this request one engine's URL and another engine's key.
    let (chat_url, upstream_auth) = match &config.backing {
        Backing::Proxy { chat_url } => (chat_url.clone(), None),
        Backing::Managed(_) => {
            let index = slot.expect("managed chat always holds a slot lease");
            match managed_slot_transport(config, index) {
                Ok(transport) => transport,
                Err(failure) => {
                    let status = failure.status();
                    let envelope = failure.envelope();
                    respond_json(request, status, &envelope);
                    return;
                }
            }
        }
    };
    let request_budget = match request_budget::apply(
        config,
        slot,
        &parsed,
        &mut forward_body,
        &chat_url,
        upstream_auth.as_deref(),
    ) {
        Ok(proof) => proof,
        Err((status, envelope)) => {
            respond_json(request, status, &envelope);
            return;
        }
    };
    drop(parsed);
    if request_id
        .as_deref()
        .is_some_and(|id| config.cancellations.is_cancelled(id))
    {
        if wants_stream {
            respond_terminal_stream(request, &cancellation_envelope());
        } else {
            respond_json(request, 409, &cancellation_envelope());
        }
        return;
    }
    let idle_watch = UpstreamIdleWatch::new();
    let response = post_chat(
        wants_stream,
        || {
            let signal = request_id
                .as_deref()
                .map(|id| config.cancellations.signal(id))
                .unwrap_or_else(|| Arc::new(AtomicBool::new(false)));
            cancellable_stream::post(
                &chat_url,
                upstream_auth.as_deref(),
                &forward_body,
                signal,
                |socket| {
                    if let Some(id) = request_id.as_deref() {
                        if let Ok(cancel_socket) = socket.try_clone() {
                            config.cancellations.attach_upstream(id, cancel_socket);
                        }
                    }
                    idle_watch.attach(socket);
                },
            )
        },
        || {
            let mut upstream = ureq::AgentBuilder::new()
                .timeout_read(upstream_idle_timeout())
                .build()
                .post(&chat_url);
            if let Some(header) = upstream_auth.as_deref() {
                upstream = upstream.set("Authorization", header);
            }
            upstream.send_json(&forward_body).map(|response| response.into_reader())
        },
    )
    .map(|reader| idle_watch.reader(reader));
    drop(forward_body);
    match response {
        Err(ureq::Error::Status(code, response)) => {
            // F-5: a prompt longer than the loaded context window is the one
            // backing-engine status that is NOT an infrastructure failure — it
            // is an answer about the request, and llama.cpp says so precisely
            // (`n_prompt_tokens` against `n_ctx`). Collapsing it into an
            // anonymous 502 threw those numbers away and made a permanent,
            // caller-fixable condition look like a transient upstream fault.
            let detail = response.into_string().unwrap_or_default();
            if let Some(overflow) = read_backing_context_overflow(&detail) {
                let mut envelope = refusal_envelope(CONTEXT_WINDOW_EXCEEDED_ERROR);
                envelope["requestedTokens"] = overflow.requested_tokens;
                envelope["effectiveTokens"] = overflow.effective_tokens;
                attach_generation(&mut envelope, protocol, || {
                    generation_document(
                        config,
                        slot,
                        &model,
                        request_id.as_deref(),
                        None,
                        GENERATION_FINISH_TRUNCATED,
                    )
                });
                respond_json(request, 400, &envelope);
                drop(lease);
                drop(registration);
                return;
            }
            if code == 500 {
                if let Some(sentence) = read_backing_template_refusal(&detail) {
                    let mut envelope =
                        refusal_envelope_with_detail("backing_engine_template_refused", &sentence);
                    attach_generation(&mut envelope, protocol, || {
                        generation_document(
                            config,
                            slot,
                            &model,
                            request_id.as_deref(),
                            None,
                            GENERATION_FINISH_TRUNCATED,
                        )
                    });
                    respond_json(request, 400, &envelope);
                    return;
                }
            }
            let mut envelope = backing_status_envelope(code, &detail);
            attach_generation(&mut envelope, protocol, || {
                generation_document(
                    config,
                    slot,
                    &model,
                    request_id.as_deref(),
                    None,
                    GENERATION_FINISH_TRUNCATED,
                )
            });
            respond_json(request, 502, &envelope);
        }
        Err(_error)
            if request_id
                .as_deref()
                .is_some_and(|id| config.cancellations.is_cancelled(id)) =>
        {
            // The cancel shut the engine socket before its response head
            // arrived (prefill, or before the first token). No token reached
            // the caller, so this is the pre-engine checkpoint's outcome and it
            // takes the same shape: a caller that asked for a stream gets a
            // stream ending in the typed envelope, never a buffered 409.
            if let Some(id) = request_id.as_deref() {
                config.cancellations.finish(id);
            }
            let mut envelope = cancellation_envelope();
            attach_generation(&mut envelope, protocol, || {
                generation_document(
                    config,
                    slot,
                    &model,
                    request_id.as_deref(),
                    None,
                    GENERATION_FINISH_CANCELLED,
                )
            });
            if wants_stream {
                respond_terminal_stream(request, &envelope);
            } else {
                respond_json(request, 409, &envelope);
            }
        }
        Err(error) => {
            let mut envelope = backing_failure_envelope(
                config,
                slot,
                &if idle_watch.timed_out() || is_upstream_timeout(&error) {
                    "backing_engine_response_timeout".into()
                } else {
                    format!("backing_engine_unreachable: {error}")
                },
            );
            attach_generation(&mut envelope, protocol, || {
                generation_document(
                    config,
                    slot,
                    &model,
                    request_id.as_deref(),
                    None,
                    GENERATION_FINISH_TRUNCATED,
                )
            });
            respond_json(request, 502, &envelope);
        }
        Ok(mut upstream) if !wants_stream => match {
            let mut body = String::new();
            upstream.read_to_string(&mut body).map(|_| body)
        } {
            Ok(body) => {
                // A buffered reply cannot be interrupted mid-flight, so this is
                // its cancellation checkpoint — and it is the same atomic
                // retire-and-read used by the streaming path, so the answer a
                // cancel got and the answer the caller gets always agree. A
                // cancelled buffered reply is DISCARDED rather than delivered:
                // nothing was streamed, so there is no partial output the
                // caller is owed, and handing back a full answer to someone who
                // asked to stop would be the opposite of cancelling.
                if request_id
                    .as_deref()
                    .is_some_and(|id| config.cancellations.finish(id))
                {
                    let mut envelope = cancellation_envelope();
                    attach_generation(&mut envelope, protocol, || {
                        generation_document(
                            config,
                            slot,
                            &model,
                            request_id.as_deref(),
                            None,
                            GENERATION_FINISH_CANCELLED,
                        )
                    });
                    respond_json(request, 409, &envelope);
                } else {
                    // A buffered reply already carries the engine's own `usage`
                    // object; the attribution record is added BESIDE it, under
                    // its own key, so the reply the engine wrote is still the
                    // reply the caller receives. If the body is not a JSON
                    // object this host relays it untouched rather than wrapping
                    // it — a relay that reshapes an answer it did not
                    // understand is a relay that can corrupt one.
                    let body = match (protocol, request_budget.as_ref()) {
                        (None, None) => body,
                        _ => match serde_json::from_str::<Value>(&body) {
                            Ok(mut document) if document.is_object() => {
                                if let Some(budget) = request_budget.as_ref() {
                                    document["codevalanche_request_budget"] = budget.clone();
                                }
                                let usage = harvest_usage(&document);
                                attach_generation(&mut document, protocol, || {
                                    generation_document(
                                        config,
                                        slot,
                                        &model,
                                        request_id.as_deref(),
                                        usage.as_ref(),
                                        GENERATION_FINISH_STOP,
                                    )
                                });
                                document.to_string()
                            }
                            _ => body,
                        },
                    };
                    let header = tiny_http::Header::from_bytes(
                        &b"Content-Type"[..],
                        &b"application/json"[..],
                    )
                    .expect("static header");
                    let response = tiny_http::Response::from_string(body).with_header(header);
                    let _ = request.respond(response);
                }
            }
            Err(error) => {
                let code = if is_upstream_timeout(&error) {
                    "backing_engine_response_timeout"
                } else {
                    "backing_engine_reply_unreadable"
                };
                let mut envelope = backing_failure_envelope(config, slot, code);
                attach_generation(&mut envelope, protocol, || {
                    generation_document(
                        config,
                        slot,
                        &model,
                        request_id.as_deref(),
                        None,
                        GENERATION_FINISH_TRUNCATED,
                    )
                });
                respond_json(request, 502, &envelope);
            }
        },
        Ok(upstream) => stream_through(
            request,
            upstream,
            config,
            slot,
            request_id.as_deref(),
            protocol,
            &model,
            request_budget.as_ref(),
        ),
    }
    // `lease` (if any) drops here: the slot returns to the pool only after the
    // full response — streamed or buffered — has been written to the client.
    drop(lease);
    // `registration` (if any) drops last, retiring the id so a later cancel is
    // answered `AlreadyFinished` rather than a stale `Cancelled`.
    drop(registration);
}

/// Cancel an in-flight request by its `requestId`.
///
/// Every outcome is typed and distinct. Nothing here can panic on a hostile
/// body, and nothing is silently ignored: an id this host never saw is REFUSED
/// with a conforming terminal envelope, so a caller that cancelled the wrong
/// thing learns it instead of believing the work stopped.
pub(super) fn handle_cancel(mut request: tiny_http::Request, config: &HostConfig) {
    let mut raw = String::new();
    if request.as_reader().read_to_string(&mut raw).is_err() {
        respond_json(
            request,
            400,
            &refusal_envelope("cancel_request_body_unreadable"),
        );
        return;
    }
    let parsed: Value = match serde_json::from_str(&raw) {
        Ok(value) => value,
        Err(_) => {
            respond_json(
                request,
                400,
                &refusal_envelope("cancel_request_unparseable"),
            );
            return;
        }
    };
    let request_id = match read_request_id(&parsed) {
        Ok(Some(request_id)) => request_id,
        // A cancel that names nothing cannot be honoured, so it is refused
        // rather than accepted into a no-op.
        Ok(None) => {
            respond_json(request, 400, &refusal_envelope("cancel_request_id_missing"));
            return;
        }
        Err(code) => {
            respond_json(request, 400, &refusal_envelope(code));
            return;
        }
    };
    match config.cancellations.cancel(&request_id) {
        CancelOutcome::Cancelled => respond_json(
            request,
            200,
            &json!({ "ok": true, "requestId": request_id, "state": "cancelling" }),
        ),
        CancelOutcome::AlreadyCancelling => respond_json(
            request,
            200,
            &json!({ "ok": true, "requestId": request_id, "state": "already_cancelling" }),
        ),
        CancelOutcome::AlreadyFinished => respond_json(
            request,
            409,
            &refusal_envelope("cancel_request_already_finished"),
        ),
        CancelOutcome::Unknown => {
            respond_json(request, 404, &refusal_envelope("cancel_request_unknown"))
        }
    }
}
