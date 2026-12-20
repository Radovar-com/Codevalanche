use super::*;

/// One complete SSE event, ready to go back on the wire. Only a frame whose
/// JSON payload carries llama-server's `timings` is rebuilt (with
/// `usage.codevalanche` added); everything else — including `[DONE]`, comment
/// lines and anything that does not parse — is returned unchanged, so the
/// verbatim guarantee still holds for every frame this process has nothing to
/// add to.
pub(super) fn decorate_parsed_event(event: &str, separator: &str, parsed: Option<Value>) -> String {
    if let Some(mut parsed) = parsed {
        if let Some(extension) = codevalanche_usage_extension(parsed.get("timings")) {
            put_usage_extension(&mut parsed, extension);
            return format!("data: {parsed}{separator}");
        }
    }
    format!("{event}{separator}")
}

/// One parsed upstream OpenAI streaming chunk, in the vocabulary BOTH protocol
/// facades translate from. The parse is shared so the two facades cannot
/// drift in what they read from the canonical executor's wire.
#[derive(Default, Debug)]
pub(crate) struct OpenAiStreamEvent {
    pub content: Option<String>,
    pub reasoning: Option<String>,
    pub tool_deltas: Vec<OpenAiToolCallDelta>,
    pub finish_reason: Option<String>,
    pub usage: Option<Value>,
    /// Host metadata, consumed only by the qualified Responses facade.
    pub request_budget: Option<Value>,
    /// llama-server's measured `timings` block, captured wherever it appears
    /// (it rides the final chunk beside `usage`). Captured, never discarded --
    /// the same lesson as the usage chunk.
    pub timings: Option<Value>,
    pub done: bool,
    pub error: Option<StreamFailure>,
}

#[derive(Debug)]
pub(crate) struct StreamFailure {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub retry_after_ms: Option<u64>,
}
impl From<String> for StreamFailure {
    fn from(message: String) -> Self {
        Self {
            code: "server_error".into(),
            message,
            retryable: false,
            retry_after_ms: None,
        }
    }
}

#[derive(Debug)]
pub(crate) struct OpenAiToolCallDelta {
    pub index: u64,
    pub id: Option<String>,
    pub name: Option<String>,
    pub arguments_fragment: Option<String>,
}

/// Inspect a decoded event without constructing text or tool deltas.
pub(super) fn stream_failure(parsed: &Value) -> Option<StreamFailure> {
    if let Some(error) = parsed.get("error").filter(|error| !error.is_null()) {
        let message = error
            .as_str()
            .map(str::to_string)
            .or_else(|| {
                error
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_else(|| error.to_string());
        let message = match parsed
            .get("detail")
            .and_then(Value::as_str)
            .filter(|detail| !detail.is_empty())
        {
            Some(detail) => format!("{message}: {detail}"),
            None => message,
        };
        return Some(StreamFailure {
            code: error
                .as_str()
                .or_else(|| error.get("code").and_then(Value::as_str))
                .or_else(|| error.get("type").and_then(Value::as_str))
                .unwrap_or("server_error")
                .into(),
            message,
            retryable: parsed
                .get("retryable")
                .or_else(|| error.get("retryable"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            retry_after_ms: parsed
                .get("retryAfterMs")
                .or_else(|| error.get("retryAfterMs"))
                .and_then(Value::as_u64),
        });
    }
    None
}

/// One SSE event's `data:` payload → the parsed chunk, or None for an empty
/// event or a payload that is not JSON (nothing is guessed from bytes this
/// process cannot read).
pub(crate) fn parse_openai_stream_payload(payload: &str) -> Option<OpenAiStreamEvent> {
    if payload.is_empty() {
        return None;
    }
    if payload == "[DONE]" {
        return Some(OpenAiStreamEvent {
            done: true,
            ..Default::default()
        });
    }
    let mut parsed: Value = serde_json::from_str(payload).ok()?;
    let mut event = OpenAiStreamEvent::default();
    event.error = stream_failure(&parsed);
    if let Some(fields) = parsed.as_object_mut() {
        event.usage = fields.remove("usage").filter(Value::is_object);
        event.timings = fields.remove("timings").filter(Value::is_object);
        event.request_budget = fields.remove("codevalanche_request_budget");
    }
    let choice = parsed
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first());
    event.finish_reason = choice
        .and_then(|choice| choice.get("finish_reason"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let delta = choice.and_then(|choice| choice.get("delta"));
    event.content = delta
        .and_then(|delta| delta.get("content"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    event.reasoning = delta
        .and_then(|delta| delta.get("reasoning_content"))
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    if let Some(tool_calls) = delta
        .and_then(|delta| delta.get("tool_calls"))
        .and_then(Value::as_array)
    {
        for tool_call in tool_calls {
            event.tool_deltas.push(OpenAiToolCallDelta {
                index: tool_call.get("index").and_then(Value::as_u64).unwrap_or(0),
                id: tool_call
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                name: tool_call
                    .get("function")
                    .and_then(|function| function.get("name"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                arguments_fragment: tool_call
                    .get("function")
                    .and_then(|function| function.get("arguments"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
        }
    }
    Some(event)
}

#[test]
fn budget_metadata_survives_standalone_and_combined_stream_events() {
    let budget = json!({"mode":"native_context","maxOutputTokens":768});
    for mut body in [json!({}), json!({"choices":[{"delta":{"content":"answer"}}],
        "timings":{"prompt_n":42},"usage":{"completion_tokens":1}})] {
        body["codevalanche_request_budget"] = budget.clone();
        let frame = parse_openai_stream_payload(&body.to_string()).unwrap();
        assert_eq!(frame.request_budget.as_ref(), Some(&budget));
        assert_eq!(frame.content.as_deref(), body["choices"][0]["delta"]["content"].as_str());
        assert_eq!(frame.timings.as_ref(), body.get("timings"));
        assert_eq!(frame.usage.as_ref(), body.get("usage"));
    }
    assert!(parse_openai_stream_payload("[DONE]").unwrap().request_budget.is_none());
}

/// Best-effort cancellation of an in-flight upstream generation, keyed by the
/// `requestId` this control plane MINTED and injected into the upstream chat
/// body. Called when the facade's client socket dies mid-stream: the tokens
/// have no reader anymore, so the engine host is told to stop generating them
/// (`POST /cancel`, its documented registry door). Best effort by design —
/// the client is already gone, so there is nobody to report a failure to.
pub(crate) fn cancel_upstream_request(host_port: u16, token: &str, request_id: &str) -> bool {
    let entered = Instant::now();
    let deadline = entered + Duration::from_millis(1500);
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_millis(250))
        .try_proxy_from_env(false)
        .max_idle_connections(0)
        .build();
    let mut attempts = 0;
    let mut last_status = None;
    let mut detail = String::new();
    let confirmed = loop {
        attempts += 1;
        let response = agent
            .post(&format!("http://127.0.0.1:{host_port}/cancel"))
            .set("Authorization", &format!("Bearer {token}"))
            .set("Content-Type", "application/json")
            .send_string(&json!({ "requestId": request_id }).to_string());
        let response = match response {
            Ok(response) | Err(ureq::Error::Status(_, response)) => Some(response),
            Err(error) => {
                detail = error.to_string();
                None
            }
        };
        if let Some(response) = response {
            let status = response.status();
            last_status = Some(status);
            let body = response.into_string().unwrap_or_default();
            let document = serde_json::from_str::<Value>(&body).unwrap_or(Value::Null);
            let accepted = (200..300).contains(&status)
                && document["ok"] == true
                && document["requestId"] == request_id
                && matches!(
                    document["state"].as_str(),
                    Some("cancelling" | "already_cancelling")
                );
            if accepted || (status == 409 && document["error"] == "cancel_request_already_finished")
            {
                break true;
            }
            detail = body;
        }
        if Instant::now() >= deadline {
            break false;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let diagnostic = format!("attempts={attempts}; confirmed={confirmed}; {detail}");
    crate::facade_log::record(&crate::facade_log::FacadePhase {
        request_id,
        route: "/cancel",
        phase: if confirmed {
            "cancel.confirmed"
        } else {
            "cancel.unconfirmed"
        },
        elapsed_ms: Some(entered.elapsed().as_millis() as u64),
        upstream_status: last_status,
        error_detail: Some(&diagnostic),
        ..Default::default()
    });
    confirmed
}

/// Keep a queued native client's disconnect observable before model admission.
/// Fast refusals retain their HTTP status. Once waiting becomes a stream, SSE
/// comments carry no generated content; delayed refusals use the same typed
/// error fields in an SSE error event. Cancellation names only this request.
/// `observe` is called with the failure BEFORE it is answered, whether the
/// refusal goes out as an HTTP status or as a terminal SSE `error` event.
///
/// It exists because this function OWNS the failure: it consumes it to write
/// the refusal, so the caller — the facade that has the journal — used to see
/// only `None` and could record nothing but "something upstream failed". The
/// buffered path journaled `upstreamStatus` and `upstreamBody`; the streaming
/// path, which is the one Codex uses, journaled neither. On 2026-09-20 that
/// asymmetry cost hours: ninety identical 6 ms refusals, and the engine's own
/// one-line explanation reached nobody.
pub(crate) struct ResponsesProgress {
    pub id: String,
    pub created_at: u64,
    pub sequence_number: u64,
    pub started: bool,
    pub(super) model: String,
    pub last_named: Instant,
}
impl ResponsesProgress {
    pub(super) fn snapshot(&self) -> Value {
        json!({ "id": self.id, "object": "response", "created_at": self.created_at,
            "status": "in_progress", "model": self.model, "output": [] })
    }
    pub(super) fn emit(
        &mut self,
        client: &mut dyn Write,
        event: &str,
        response: Value,
    ) -> std::io::Result<()> {
        let document =
            json!({ "type": event, "sequence_number": self.sequence_number, "response": response });
        self.sequence_number += 1;
        crate::write_sse_event_chunk(client, event, &document)
    }
    pub(super) fn beat(&mut self, client: &mut dyn Write) -> std::io::Result<()> {
        if !self.started {
            self.emit(client, "response.created", self.snapshot())?;
            self.started = true;
            self.emit(client, "response.in_progress", self.snapshot())?;
            self.last_named = Instant::now();
            return Ok(());
        }
        if self.last_named.elapsed() >= stream_keepalive_interval() {
            self.emit(client, "response.in_progress", self.snapshot())?;
            self.last_named = Instant::now();
            Ok(())
        } else {
            crate::write_flushed(client, b"e\r\n: keep-alive\n\n\r\n")
        }
    }
}

pub(super) fn facade_late_stream_error(failure: &UpstreamFailure, responses: bool) -> Value {
    if failure.detail == "round_request_cancelled" {
        return json!({"type":if responses{"server_error"}else{"api_error"},"code":"round_request_cancelled","message":"The round was released before output publication."});
    }
    if let Some(overflow) = read_context_window_exceeded(failure) {
        return json!({"type":"invalid_request_error","code":crate::CONTEXT_WINDOW_EXCEEDED_CODE,"source_code":crate::CONTEXT_WINDOW_EXCEEDED_CODE,
            "message":if responses { overflow.message() } else { overflow.messages_api_text() },
            "effectiveContextTokens":overflow.effective_tokens,"requestedTokens":overflow.requested_tokens});
    }
    if let Some(busy) = read_retryable_refusal(failure) {
        return json!({"type":if responses { "server_error" } else if busy.status == 429 { "rate_limit_error" } else { "overloaded_error" },
            "code":busy.code,"source_code":busy.code,"message":busy.message(),"retryable":true,"retryAfterMs":busy.retry_after_ms});
    }
    if let Some(code) = read_host_request_refusal(failure) {
        return json!({"type":"invalid_request_error","code":if responses { "invalid_prompt".to_string() } else { code.clone() },
            "source_code":code,"message":describe_upstream_refusal(failure)});
    }
    json!({"type":if responses { "server_error" } else { "api_error" },"code":"server_error","message":describe_upstream_refusal(failure)})
}

/// A queued client can disappear before the host returns any headers.
/// With another request active, start the existing disconnect probes after
/// a short refusal grace period. A lone request keeps the full HTTP window.
fn first_stream_beat(lease: &RequestLease, interval: Duration) -> Duration {
    if lease.leases.active() > 1 {
        interval.min(Duration::from_secs(1))
    } else {
        interval
    }
}

pub(crate) fn openai_stream_upstream_with_custody(
    request: tiny_http::Request,
    host_port: u16,
    token: &str,
    body: &Value,
    request_id: &str,
    responses_model: Option<&str>,
    refuse: fn(tiny_http::Request, UpstreamFailure),
    observe: &mut dyn FnMut(&UpstreamFailure),
    control_cancel: Option<&std::sync::atomic::AtomicBool>,
    lease: &RequestLease,
) -> Option<(
    Box<dyn std::io::Write + Send>,
    ureq::Response,
    Option<ResponsesProgress>,
)> {
    let mut request = Some(request);
    let mut client: Option<Box<dyn std::io::Write + Send>> = None;
    let mut progress = responses_model.map(|model| ResponsesProgress {
        id: crate::mint_id("resp"),
        created_at: crate::now_ms().unwrap_or(0) / 1000,
        sequence_number: 0,
        started: false,
        model: model.into(),
        last_named: Instant::now(),
    });
    let started_at = Instant::now();
    // Count before retaining this request's own round worker.
    let pre_header_delay = first_stream_beat(lease, stream_keepalive_interval());
    let mut commit_or_beat = |force_commit: bool| {
        if control_cancel.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Interrupted,
                "round request cancelled",
            ));
        }
        // 6 Dec 2026 (1.1.80.1): do NOT commit HTTP 200 SSE headers on the 250 ms
        // cancel-poll tick before `pre_header_delay` elapses, so upstream 4xx
        // refusals (such as context_window_exceeded after >250ms tokenization)
        // still reach the caller as true HTTP 400 with x-should-retry: false.
        if !force_commit && request.is_some() && started_at.elapsed() < pre_header_delay {
            return Ok(());
        }
        if let Some(request) = request.take() {
            client = Some(request.into_writer());
            crate::write_flushed(client.as_mut().unwrap().as_mut(), b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n")?;
        }
        let client = client.as_mut().unwrap().as_mut();
        if let Some(progress) = progress.as_mut() {
            progress.beat(client)
        } else {
            crate::write_flushed(client, b"e\r\n: keep-alive\n\n\r\n")
        }
    };
    let mut keepalive = || commit_or_beat(false);
    let mut result = wait_for_openai_stream_with_custody(
        host_port,
        token,
        // The facade retains its original for refusal diagnostics and tool checks.
        body.clone(),
        request_id,
        &mut keepalive,
        lease.retain_upstream(),
    );
    drop(keepalive);
    if control_cancel.is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Acquire)) {
        cancel_upstream_request(host_port, token, request_id);
        result = Err(UpstreamFailure {
            status: Some(409),
            body: json!({"error":{"code":"round_request_cancelled",
            "message":"The round was released before output publication."}})
            .to_string(),
            detail: "round_request_cancelled".into(),
        });
    } else if result.is_ok() && commit_or_beat(true).is_err() {
        cancel_upstream_request(host_port, token, request_id);
        return None;
    }
    drop(commit_or_beat);
    match result {
        Ok(response) => Some((client.take().unwrap(), response, progress)),
        Err(failure) => {
            observe(&failure);
            if let Some(request) = request.take() {
                refuse(request, failure);
            } else if let Some(client) = client.as_mut() {
                let error = facade_late_stream_error(&failure, responses_model.is_some());
                if let Some(progress) = progress.as_mut() {
                    let mut error = error;
                    if error["code"] == crate::CONTEXT_WINDOW_EXCEEDED_CODE {
                        error["code"] = json!("context_length_exceeded");
                    }
                    let mut failed = progress.snapshot();
                    failed["status"] = json!("failed");
                    failed["error"] = error;
                    let _ = progress.emit(client.as_mut(), "response.failed", failed);
                } else {
                    let _ = crate::write_sse_event_chunk(
                        client.as_mut(),
                        "error",
                        &json!({"type":"error","error":error}),
                    );
                }
                let _ = crate::write_flushed(client.as_mut(), b"0\r\n\r\n");
            }
            None
        }
    }
}

pub(super) fn wait_for_openai_stream(
    host_port: u16,
    token: &str,
    body: Value,
    request_id: &str,
    keepalive: &mut dyn FnMut() -> std::io::Result<()>,
) -> Result<ureq::Response, UpstreamFailure> {
    wait_for_openai_stream_with_custody(host_port, token, body, request_id, keepalive, None)
}

pub(super) fn wait_for_openai_stream_with_custody(
    host_port: u16,
    token: &str,
    body: Value,
    request_id: &str,
    keepalive: &mut dyn FnMut() -> std::io::Result<()>,
    worker_lease: Option<RequestLease>,
) -> Result<ureq::Response, UpstreamFailure> {
    let (sender, receiver) = std::sync::mpsc::sync_channel(1);
    let upstream_token = token.to_string();
    let id = request_id.to_string();
    let cancelled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let worker_cancelled = Arc::clone(&cancelled);
    std::thread::spawn(move || {
        let _custody = worker_lease;
        if worker_cancelled.load(std::sync::atomic::Ordering::Acquire) {
            return;
        }
        let response = openai_chat_upstream(host_port, &upstream_token, body);
        if worker_cancelled.load(std::sync::atomic::Ordering::Acquire) {
            cancel_upstream_request(host_port, &upstream_token, &id);
        }
        let _ = sender.send(response);
    });
    loop {
        let result = receiver.recv_timeout(Duration::from_millis(250));
        match result {
            Ok(response) => return response,
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                return Err(UpstreamFailure::transport(
                    "upstream worker disconnected".to_string(),
                ))
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
        }
        if keepalive().is_err() {
            cancelled.store(true, std::sync::atomic::Ordering::Release);
            // A disconnect can beat the upstream worker's registration. Retry
            // only that minted id until the host acknowledges it or the worker
            // returns; no process/model cancellation is involved.
            let deadline = Instant::now() + Duration::from_secs(2);
            while !cancel_upstream_request(host_port, token, request_id)
                && Instant::now() < deadline
            {
                if receiver.recv_timeout(Duration::from_millis(50)).is_ok() {
                    break;
                }
            }
            return Err(UpstreamFailure::transport(
                "chat client disconnected".to_string(),
            ));
        }
    }
}

/// THE PREFILL GAP, and why the facades no longer read the upstream inline.
///
/// `openai_stream_upstream_with_custody` above keeps the client alive only
/// until the upstream ANSWERS. llama-server answers as soon as it has queued
/// the task — the 200 and the headers go out immediately, through a chunked
/// content provider — and then says nothing at all until prefill is finished.
/// With a harness prompt of tens of thousands of bytes and only part of the
/// model on the GPU, that silence is minutes, and on 2026-09-13 it cost the
/// owner's local Codex turn two full restarts before the model's one correct
/// `shell` call survived.
///
/// A facade that blocks in `reader.read()` cannot speak during that silence.
/// So the socket read moves to a thread and the facade waits on a channel
/// instead: every idle tick is a chance to say "still working" on the wire the
/// caller speaks.
pub(crate) enum UpstreamChunk {
    Data(Vec<u8>),
    /// The upstream closed cleanly; the decoder still owes a `finish()`.
    Eof,
    Failed(String),
    /// Nothing arrived within the heartbeat interval.
    Idle,
}

#[derive(Debug)]
pub(crate) struct UpstreamFrames {
    pub frames: Vec<crate::stream_sse::SseFrame>,
    pub eof: bool,
}

impl UpstreamChunk {
    /// Idle leaves the decoder untouched. Even an empty batch can be a partial
    /// read, and EOF can release a final CR-delimited event before closing.
    pub(crate) fn decode(
        self,
        reader: &mut crate::stream_sse::SseFrameReader,
    ) -> Result<Option<UpstreamFrames>, StreamFailure> {
        let bytes = match self {
            Self::Idle => return Ok(None),
            Self::Failed(detail) => return Err(detail.into()),
            Self::Eof => Vec::new(),
            Self::Data(bytes) => bytes,
        };
        let eof = bytes.is_empty();
        let frames = if eof {
            reader.finish().map(|end| end.frames)
        } else {
            reader.push(&bytes)
        }
        .map_err(|error| format!("upstream stream decode: {error}"))?;
        Ok(Some(UpstreamFrames { frames, eof }))
    }
}

pub(crate) struct UpstreamPump {
    pub(super) receiver: std::sync::mpsc::Receiver<Result<Vec<u8>, String>>,
}

impl UpstreamPump {
    pub(crate) fn start(reader: Box<dyn std::io::Read + Send + Sync + 'static>) -> Self {
        Self::start_with_custody(reader, None)
    }
    pub(crate) fn start_with_custody(
        mut reader: Box<dyn std::io::Read + Send + Sync + 'static>,
        worker_lease: Option<RequestLease>,
    ) -> Self {
        let (sender, receiver) = std::sync::mpsc::sync_channel::<Result<Vec<u8>, String>>(4);
        std::thread::spawn(move || {
            let _custody = worker_lease;
            let mut chunk = vec![0u8; 16 * 1024];
            loop {
                match reader.read(&mut chunk) {
                    // An empty vector is the end-of-stream token: the reader is
                    // finished and the decoder has to be told so.
                    Ok(0) => {
                        let _ = sender.send(Ok(Vec::new()));
                        return;
                    }
                    Ok(read) => {
                        if sender.send(Ok(chunk[..read].to_vec())).is_err() {
                            // The facade is gone (client died, or the stream
                            // ended at `[DONE]`); nothing left to deliver to.
                            return;
                        }
                    }
                    Err(error) => {
                        let _ = sender.send(Err(format!("upstream stream read: {error}")));
                        return;
                    }
                }
            }
        });
        Self { receiver }
    }

    pub(crate) fn next(&mut self, idle: Duration) -> UpstreamChunk {
        match self.receiver.recv_timeout(idle) {
            Ok(Ok(bytes)) if bytes.is_empty() => UpstreamChunk::Eof,
            Ok(Ok(bytes)) => UpstreamChunk::Data(bytes),
            Ok(Err(detail)) => UpstreamChunk::Failed(detail),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => UpstreamChunk::Idle,
            // The worker returned without a goodbye token: treat it as the end
            // of the stream, exactly as a zero-length read is treated.
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => UpstreamChunk::Eof,
        }
    }
}

/// How long this process waits on ONE socket read from the engine host before
/// declaring the upstream dead.
///
/// It was 300 s, and 300 s is exactly the length of a prefill this machine
/// really produces: 26 of a 27B model's layers on the GPU, a ~40 KB harness
/// prompt, one `--parallel 1` slot. A facade that gives up at five minutes
/// answers `upstream stream read: timed out` to a run whose model is still
/// reading the prompt — it manufactures the very failure the heartbeat above
/// exists to prevent, on the other side of the same gap.
///
/// 15 minutes by default, overridable, so the ENGINE decides when it has
/// failed and the relay does not decide for it. This is a transport budget,
/// not a policy: a request the client abandons is still cancelled the instant
/// the client's socket dies, which is what `openai_stream_upstream_with_disconnect`
/// and `cancel_upstream_request` are for.
pub(crate) fn upstream_read_timeout() -> Duration {
    const DEFAULT_MS: u64 = 900_000;
    let configured = std::env::var("CODEVALANCHE_ENGINE_CONTROL_UPSTREAM_READ_TIMEOUT_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|ms| (1_000..=3_600_000).contains(ms))
        .unwrap_or(DEFAULT_MS);
    Duration::from_millis(configured)
}

/// How often a streaming facade re-states progress while the upstream is
/// silent.
///
/// Fifteen seconds for named progress; the independent 250 ms comment probe
/// detects disconnects without changing this consumer cadence. The override
/// exists so a drill can make the interval observable inside a few seconds;
/// it is clamped so a typo cannot turn the heartbeat into a flood or into
/// silence.
pub(crate) fn stream_keepalive_interval() -> Duration {
    const DEFAULT_MS: u64 = 15_000;
    let configured = std::env::var("CODEVALANCHE_ENGINE_CONTROL_STREAM_KEEPALIVE_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<u64>().ok())
        .filter(|ms| (100..=120_000).contains(ms))
        .unwrap_or(DEFAULT_MS);
    Duration::from_millis(configured)
}

#[cfg(test)]
mod stream_chunk_tests {
    use super::*;

    #[test]
    fn stream_chunk_distinguishes_idle_partial_reads_and_final_events() {
        use UpstreamChunk::{Data, Eof, Idle};
        let mut reader = crate::stream_sse::SseFrameReader::new();
        let partial = Data(b"data: ok\r\r".to_vec()).decode(&mut reader).unwrap().unwrap();
        assert!(partial.frames.is_empty() && !partial.eof);
        assert!(Idle.decode(&mut reader).unwrap().is_none());
        let end = Eof.decode(&mut reader).unwrap().unwrap();
        assert!(end.eof);
        assert_eq!(end.frames[0].data, "ok");
        let mut reader = crate::stream_sse::SseFrameReader::new();
        let partial = Data(b"data: incomplete".to_vec()).decode(&mut reader).unwrap().unwrap();
        assert!(partial.frames.is_empty());
        assert!(Eof.decode(&mut reader).unwrap().unwrap().frames.is_empty());
    }

    #[test]
    fn stream_chunk_preserves_transport_and_terminal_decode_failures() {
        use UpstreamChunk::{Data, Eof, Failed};
        let mut reader = crate::stream_sse::SseFrameReader::new();
        let failure = Failed("read failed".into()).decode(&mut reader).unwrap_err();
        assert_eq!(failure.message, "read failed");
        for (bytes, limit, code) in [
            (&b"\xff"[..], 32, "invalid_utf8"),
            (&b"\xc3"[..], 32, "invalid_utf8"),
            (&b"data: oversized"[..], 8, "event_too_large"),
        ] {
            let mut reader = crate::stream_sse::SseFrameReader::with_limit(limit);
            let result = Data(bytes.to_vec()).decode(&mut reader);
            assert_eq!(result.is_ok(), bytes == b"\xc3");
            let error = result.and_then(|_| Eof.decode(&mut reader)).unwrap_err();
            assert!(error.message.starts_with(&format!("upstream stream decode: {code}:")));
            assert_eq!(error.code, "server_error");
            assert!(!error.retryable);
            assert_eq!(error.retry_after_ms, None);
        }
    }
}

#[cfg(test)]
mod pre_header_refusal_tests {
    use super::*;

    #[test]
    fn a_queued_disconnect_is_probed_without_shortening_the_solo_refusal_window() {
        let leases = Arc::new(Leases::default());
        let a = leases.acquire();
        let normal = Duration::from_secs(15);
        assert_eq!(first_stream_beat(&a, normal), normal);
        let b = leases.acquire();
        assert_eq!(first_stream_beat(&b, normal), Duration::from_secs(1));
        let fast = Duration::from_millis(300);
        assert_eq!(first_stream_beat(&b, fast), fast);
        drop(b);
        assert_eq!(first_stream_beat(&a, normal), normal);
    }

    #[test]
    fn a_400_refusal_after_250ms_is_still_delivered_as_http_400_not_200_sse() {
        // Mock upstream that takes 450 ms (past the 250 ms cancel-poll tick)
        // before returning HTTP 400 context_window_exceeded.
        let upstream = tiny_http::Server::http("127.0.0.1:0").expect("bind mock upstream");
        let upstream_port = upstream.server_addr().to_ip().unwrap().port();
        let upstream_handle = std::thread::spawn(move || {
            let req = upstream.recv().expect("upstream recv");
            std::thread::sleep(Duration::from_millis(450));
            let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).unwrap();
            let _ = req.respond(
                tiny_http::Response::from_string(
                    r#"{"error":"context_window_exceeded","done":true,"retryable":false,"requestedTokens":66000,"effectiveTokens":65536}"#,
                )
                .with_status_code(400)
                .with_header(header),
            );
        });

        let facade = tiny_http::Server::http("127.0.0.1:0").expect("bind mock facade");
        let facade_port = facade.server_addr().to_ip().unwrap().port();
        let facade_handle = std::thread::spawn(move || {
            let request = facade.recv().expect("facade recv");
            let mut observed = false;
            let leases = Arc::new(Leases::default());
            let _running = leases.acquire();
            let result = openai_stream_upstream_with_custody(
                request,
                upstream_port,
                "tok",
                &json!({"model":"qwen4","stream":true,"messages":[]}),
                "req_400_race",
                None,
                |req, failure| {
                    let header = tiny_http::Header::from_bytes(&b"x-should-retry"[..], &b"false"[..]).unwrap();
                    let _ = req.respond(
                        tiny_http::Response::from_string(failure.body)
                            .with_status_code(failure.status.unwrap_or(502))
                            .with_header(header),
                    );
                },
                &mut |_| {
                    observed = true;
                },
                None,
                &leases.acquire(),
            );
            assert!(result.is_none());
            assert!(observed);
        });

        let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(5)).build();
        let resp = agent
            .post(&format!("http://127.0.0.1:{facade_port}/v1/messages"))
            .set("Content-Type", "application/json")
            .send_string("{}");
        let (status, should_retry) = match resp {
            Ok(ok) => (ok.status(), ok.header("x-should-retry").map(str::to_owned)),
            Err(ureq::Error::Status(code, r)) => (code, r.header("x-should-retry").map(str::to_owned)),
            Err(e) => panic!("unexpected transport error: {e}"),
        };
        facade_handle.join().unwrap();
        upstream_handle.join().unwrap();
        assert_eq!(status, 400, "450ms HTTP 400 must not be downgraded to HTTP 200 SSE");
        assert_eq!(should_retry.as_deref(), Some("false"));
    }
}
