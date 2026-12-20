use super::*;

/// One failure of the canonical upstream call, with enough of the answer kept
/// to classify it. `body` is the upstream's own error document (empty when the
/// failure was a transport one and there is no answer to keep).
/// `Clone` so a facade can keep a copy for its journal: the streaming relay
/// CONSUMES the failure to write the refusal, and a journal line cannot be
/// built from a value that has already been moved.
#[derive(Clone)]
pub(crate) struct UpstreamFailure {
    pub status: Option<u16>,
    pub body: String,
    pub detail: String,
}

impl UpstreamFailure {
    /// A failure with no upstream answer behind it: a socket error, an
    /// unreadable reply, a body this process could not parse.
    pub(crate) fn transport(detail: String) -> Self {
        Self {
            status: None,
            body: String::new(),
            detail,
        }
    }
}

/// A plain detail string is a TRANSPORT failure by construction: there is no
/// upstream answer behind it to classify. This keeps every existing `?` on the
/// relay paths working while the status-bearing failures stay distinguishable.
impl From<String> for UpstreamFailure {
    fn from(detail: String) -> Self {
        Self::transport(detail)
    }
}

impl std::fmt::Display for UpstreamFailure {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.detail)
    }
}

/// F-5: the caller-fixable refusal hidden inside an upstream failure — the
/// prompt is longer than the window the model is loaded with.
///
/// Two documents are recognised, in this order:
///   - the engine host's own typed envelope
///     (`{"error":"context_window_exceeded","requestedTokens":…,"effectiveTokens":…}`), and
///   - llama-server's native `exceed_context_size_error`, for a deployment
///     whose backing engine answers this door directly.
/// Anything else is None, so a genuine infrastructure fault is never relabelled
/// as user error.
pub(crate) struct ContextWindowExceeded {
    pub requested_tokens: Option<u64>,
    pub effective_tokens: Option<u64>,
}

impl ContextWindowExceeded {
    pub(crate) fn messages_api_text(&self) -> String {
        match (self.requested_tokens, self.effective_tokens) {
            (Some(requested), Some(effective)) => format!(
                "prompt is too long: {requested} tokens > {effective} maximum. {}",
                self.message()
            ),
            _ => format!("prompt is too long. {}", self.message()),
        }
    }
    /// The one sentence every facade repeats, with whatever the engine measured.
    pub(crate) fn message(&self) -> String {
        match (self.requested_tokens, self.effective_tokens) {
            (Some(requested), Some(effective)) => format!(
                "The prompt is {requested} tokens, which does not fit this model's effective context window of {effective} tokens. Shorten the prompt or load the model with a larger context.",
            ),
            (None, Some(effective)) => format!(
                "The prompt does not fit this model's effective context window of {effective} tokens. Shorten the prompt or load the model with a larger context.",
            ),
            _ => "The prompt does not fit this model's effective context window. Shorten the prompt or load the model with a larger context.".to_string(),
        }
    }
}

pub(crate) fn read_context_window_exceeded(
    failure: &UpstreamFailure,
) -> Option<ContextWindowExceeded> {
    // Only an upstream that ANSWERED can have refused for this reason. A
    // transport failure has no document behind it, and reading one out of an
    // empty body would be an invention.
    failure.status?;
    read_context_window_exceeded_body(&failure.body)
}

pub(crate) fn read_context_window_exceeded_body(body: &str) -> Option<ContextWindowExceeded> {
    let parsed: Value = serde_json::from_str(body).ok()?;
    let error = parsed.get("error")?;
    // The engine host's envelope: `error` is the typed name, the counts sit
    // beside it on the envelope itself.
    if error.as_str() == Some(crate::CONTEXT_WINDOW_EXCEEDED_CODE) {
        return Some(ContextWindowExceeded {
            requested_tokens: parsed.get("requestedTokens").and_then(Value::as_u64),
            effective_tokens: parsed.get("effectiveTokens").and_then(Value::as_u64),
        });
    }
    // llama-server's native shape.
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
    Some(ContextWindowExceeded {
        requested_tokens: error.get("n_prompt_tokens").and_then(Value::as_u64),
        effective_tokens: error.get("n_ctx").and_then(Value::as_u64),
    })
}

/// What the backing engine SAID when it refused, for a reader and for a
/// journal.
///
/// `UpstreamFailure` has carried the status and the body since F-5, but only
/// `read_context_window_exceeded` ever looked at them: every other refusal
/// became an anonymous `upstream_error` and the engine's own sentence was
/// dropped. Measured 2026-09-20: four `/v1/responses` turns failed in 6-7 ms
/// each and the journal recorded nothing but `upstream_error`, so the reason a
/// 24-tool Codex request could not be served had to be reproduced by hand.
///
/// The excerpt is an ERROR document from a loopback engine — not conversation
/// text — bounded and redacted by `facade_log::clamp_upstream_body`.
pub(crate) fn describe_upstream_refusal(failure: &UpstreamFailure) -> String {
    match failure.status {
        Some(status) if !failure.body.is_empty() => format!(
            "{} (upstream HTTP {status}: {})",
            failure.detail,
            crate::facade_log::clamp_upstream_body(&failure.body),
        ),
        Some(status) => format!("{} (upstream HTTP {status}, empty body)", failure.detail),
        None => failure.detail.clone(),
    }
}

/// M8.3b: the TRANSIENT refusal hidden inside an upstream failure — the engine
/// host is busy and said so, typed.
///
/// The host already answers `429 slot_queue_full` when the bounded FIFO is
/// full, and `503 slot_wait_timeout` after `SLOT_WAIT_TIMEOUT = 120 s`
/// (`codevalanche-engine-host/src/main.rs:278, 3667`). Both facades then
/// collapsed everything except a context-window overflow into an anonymous
/// `502 upstream_error`, so a person who had waited two minutes was told only
/// that "something upstream failed" — the one fact they needed, that the engine
/// is busy and this is worth retrying, was thrown away at the last hop.
///
/// Retryability is read from the HOST's own envelope, never inferred from the
/// status code: `retryable:true` REQUIRES a positive `retryAfterMs` by the
/// host's contract (`retryable_envelope`), so a document that does not conform
/// is NOT recognised here and keeps the anonymous 502 rather than being
/// relabelled as transient.
pub(crate) struct RetryableRefusal {
    /// The status the host chose, carried through unchanged.
    pub status: u16,
    /// The host's typed name (`slot_queue_full`, `slot_wait_timeout`, …).
    pub code: String,
    /// The delay the host published. Positive by its own contract.
    pub retry_after_ms: u64,
}

impl RetryableRefusal {
    /// The one sentence every facade repeats. It states only what the host
    /// stated: an unknown typed name is reported BY NAME rather than given an
    /// invented cause.
    pub(crate) fn message(&self) -> String {
        let cause = match self.code.as_str() {
            "slot_queue_full" => {
                "The local engine is already busy and this request could not be queued."
            }
            "slot_wait_timeout" => {
                "The local engine did not free a slot for this request before the host stopped waiting."
            }
            _ => "The local engine refused this request as temporarily unavailable.",
        };
        format!(
            "{cause} The engine reported `{}`; retry after {} ms.",
            self.code, self.retry_after_ms,
        )
    }

    /// Whole seconds for the `Retry-After` header, rounded UP and never below
    /// 1: the header has no sub-second spelling, and rounding a 250 ms delay
    /// down to 0 would tell a client to retry immediately into the same busy
    /// engine.
    pub(crate) fn retry_after_seconds(&self) -> u64 {
        self.retry_after_ms.div_ceil(1000).max(1)
    }
}

pub(crate) fn read_retryable_refusal(failure: &UpstreamFailure) -> Option<RetryableRefusal> {
    // Only an upstream that ANSWERED can have declared itself retryable. A
    // transport failure has no document behind it.
    let status = failure.status?;
    read_retryable_refusal_body(status, &failure.body)
}

pub(crate) fn read_retryable_refusal_body(status: u16, body: &str) -> Option<RetryableRefusal> {
    let parsed: Value = serde_json::from_str(body).ok()?;
    // All three fields, exactly as the host's `retryable_envelope` writes them.
    // A partial match is not a near miss to be repaired here: it is a document
    // this facade does not recognise.
    if parsed.get("retryable").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    let code = parsed
        .get("error")
        .and_then(Value::as_str)
        .filter(|code| !code.is_empty())?;
    let retry_after_ms = parsed
        .get("retryAfterMs")
        .and_then(Value::as_u64)
        .filter(|delay| *delay > 0)?;
    Some(RetryableRefusal {
        status,
        code: code.to_string(),
        retry_after_ms,
    })
}

/// One transient refusal on the wire, in the calling facade's own error shape,
/// with the two headers a CLI reads before deciding to wait.
///
/// `x-should-retry` comes from `is_permanent_refusal`, the SAME authority every
/// other refusal on this control plane goes through — there is exactly one
/// retry rule and this is not a second one. (It was carved to let `429` through
/// as transient precisely because of this door: every other 4xx is a statement
/// about the request, and a 429 is a statement about the engine's clock.)
///
/// The only reason this is not a call to `respond_json_error` is `Retry-After`,
/// which that function has no parameter for. The retry decision is computed by
/// the same call, so the two can never disagree.
pub(crate) fn respond_retryable_refusal(
    request: tiny_http::Request,
    refusal: &RetryableRefusal,
    body: &Value,
) {
    let retry = if crate::is_permanent_refusal(refusal.status, &refusal.code) {
        "false"
    } else {
        "true"
    };
    let response = tiny_http::Response::from_string(body.to_string())
        .with_status_code(refusal.status)
        .with_header(
            tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                .expect("static header"),
        )
        .with_header(
            tiny_http::Header::from_bytes(crate::SHOULD_RETRY_HEADER.as_bytes(), retry.as_bytes())
                .expect("static header"),
        )
        .with_header(
            tiny_http::Header::from_bytes(
                &b"Retry-After"[..],
                refusal.retry_after_seconds().to_string().as_bytes(),
            )
            .expect("header from a decimal integer"),
        );
    let _ = request.respond(response);
}

pub(crate) fn read_host_request_refusal(failure: &UpstreamFailure) -> Option<String> {
    let status = failure.status?;
    if !(400..500).contains(&status) || status == 429 {
        return None;
    }
    let body: Value = serde_json::from_str(&failure.body).ok()?;
    body.get("error")?
        .as_str()
        .filter(|code| !code.is_empty())
        .map(str::to_string)
}
