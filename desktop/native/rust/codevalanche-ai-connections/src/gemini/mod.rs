//! Native Gemini Developer API client and the existing generic-text contracts.
//! Credentials, governed transport and streaming remain in-process. Agent/tool
//! execution is owned by the caller; function calls and responses are data.
use crate::{Cancellation, Context, HttpRequest, HttpResponse, HttpStreamResponse, TransportError};
use serde_json::{json, Value};
use std::{collections::BTreeMap, io::Read};
mod request;
mod schema;
mod usage;
mod ordered;
pub use request::{build_text_request, thinking_config};
pub use schema::normalize_response_schema;
pub use usage::{extract_usage, function_calls, read_text};

pub struct GeminiError {
    pub code: String,
    pub message: String,
    pub cause_code: Option<String>,
    pub status: Option<u16>,
    pub partial_text: Option<String>,
    pub usage: Option<Value>,
    pub aborted: bool,
    pub retryable: bool,
}
impl std::fmt::Debug for GeminiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GeminiError")
            .field("code", &self.code)
            .field("status", &self.status)
            .field(
                "partial_chars",
                &self.partial_text.as_ref().map(|s| s.chars().count()),
            )
            .field("aborted", &self.aborted)
            .finish()
    }
}
impl std::fmt::Display for GeminiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for GeminiError {}
impl GeminiError {
    pub(crate) fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            cause_code: None,
            status: None,
            partial_text: None,
            usage: None,
            aborted: false,
            retryable: false,
        }
    }
    fn response(cause: &str) -> Self {
        let mut e = Self::new(
            "text_model_provider_response_invalid",
            format!(
                "gemini provider returned {}.",
                match cause {
                    "empty_response" => "an empty response",
                    "malformed_json" => "malformed JSON",
                    _ => "an invalid response",
                }
            ),
        );
        e.cause_code = Some(cause.into());
        e.retryable = true;
        e
    }
    fn aborted() -> Self {
        let mut e = Self::new("ABORT_ERR", "The operation was aborted.");
        e.aborted = true;
        e
    }
}
pub type DeltaObserver<'a> = &'a mut dyn FnMut(&str) -> Result<(), String>;
#[derive(Default)]
pub struct GeminiObservers<'a> {
    pub on_text_delta: Option<DeltaObserver<'a>>,
    pub on_structured_text_delta: Option<DeltaObserver<'a>>,
}

pub struct GeminiClient {
    context: Context,
    key: String,
    base_url: String,
    vertex: bool,
    /// What replaces the key in an error text.
    redaction: &'static str,
}
impl std::fmt::Debug for GeminiClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GeminiClient { credential: <redacted> }")
    }
}
impl GeminiClient {
    pub fn new(c: &Context) -> Result<Self, GeminiError> {
        let key = c
            .env("GEMINI_API_KEY")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| GeminiError::new("gemini_key_missing", "GEMINI_API_KEY is missing."))?;
        if !c.secret_authority_current() {
            return Err(GeminiError::new(
                "secret_authority_changed",
                "Secret authority changed.",
            ));
        }
        let vertex = c
            .env("GOOGLE_GENAI_USE_ENTERPRISE")
            .or_else(|| c.env("GOOGLE_GENAI_USE_VERTEXAI"))
            .is_some_and(|value| value.trim().eq_ignore_ascii_case("true"));
        Ok(Self {
            context: Context {
                user_data: c.user_data.clone(),
                env: c.env.clone(),
                now_ms: c.now_ms,
                transport: c.transport.clone(),
                custody: c.custody.clone(),
            },
            key: key.into(),
            vertex,
            redaction: "[REDACTED]",
            base_url: c
                .env(if vertex {
                    "GOOGLE_VERTEX_BASE_URL"
                } else {
                    "GOOGLE_GEMINI_BASE_URL"
                })
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(if vertex {
                    "https://aiplatform.googleapis.com"
                } else {
                    "https://generativelanguage.googleapis.com"
                })
                .trim_end_matches('/')
                .into(),
        })
    }
    /// The text that stands for the key in an error (`[REDACTED]` unless a caller's own
    /// convention differs: the text route's credential scope writes `[redacted]`).
    pub fn with_redaction(mut self, marker: &'static str) -> Self {
        self.redaction = marker;
        self
    }
    /// SDK-compatible trusted base URL configuration. Admission remains with
    /// the dedicated native Gemini transport purpose, preserving legacy proxies.
    pub fn with_base_url(mut self, base: &str) -> Result<Self, GeminiError> {
        let u = url::Url::parse(base).map_err(|_| {
            GeminiError::new("gemini_endpoint_invalid", "Gemini endpoint is invalid.")
        })?;
        if !["http", "https"].contains(&u.scheme())
            || !u.username().is_empty()
            || u.password().is_some()
            || u.query().is_some()
            || u.fragment().is_some()
        {
            return Err(GeminiError::new(
                "gemini_endpoint_invalid",
                "Gemini endpoint is invalid.",
            ));
        }
        self.base_url = base.trim_end_matches('/').into();
        Ok(self)
    }
    fn check(&self, cancel: &Cancellation) -> Result<(), GeminiError> {
        if cancel.is_cancelled() {
            return Err(GeminiError::aborted());
        }
        if !self.context.secret_authority_current() {
            return Err(GeminiError::new(
                "secret_authority_changed",
                "Secret authority changed.",
            ));
        }
        Ok(())
    }
    fn http_request(
        &self,
        input: &Value,
        method: &str,
        stream: bool,
    ) -> Result<HttpRequest, GeminiError> {
        if self.key.starts_with("auth_tokens/") {
            return Err(GeminiError::new(
                "gemini_request_invalid",
                "Ephemeral tokens are only supported by the live API.",
            ));
        }
        let (model, mut body) = request::wire_request(input, method == "countTokens", self.vertex)?;
        let options = &input["config"]["httpOptions"];
        let base = options["baseUrl"]
            .as_str()
            .unwrap_or(&self.base_url)
            .trim_end_matches('/');
        let version = options["apiVersion"].as_str().unwrap_or(if self.vertex {
            "v1beta1"
        } else {
            "v1beta"
        });
        let mut url = format!(
            "{}{}/{}:{method}",
            base,
            if version.is_empty() {
                String::new()
            } else {
                format!("/{version}")
            },
            model
        );
        if stream {
            url.push_str("?alt=sse")
        }
        let parsed = url::Url::parse(&url).map_err(|_| {
            GeminiError::new("gemini_endpoint_invalid", "Gemini endpoint is invalid.")
        })?;
        if !["http", "https"].contains(&parsed.scheme())
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err(GeminiError::new(
                "gemini_endpoint_invalid",
                "Gemini endpoint is invalid.",
            ));
        }
        if let Some(extra) = options.get("extraBody").filter(|v| !v.is_null()) {
            merge_extra_body(&mut body, extra)
        }
        let timeout = options["timeout"]
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0.0)
            .map(|n| n.max(1.0).floor() as u64)
            .unwrap_or(0);
        let mut headers = BTreeMap::from([("content-type".into(), "application/json".into())]);
        if let Some(values) = options["headers"].as_object() {
            for (key, value) in values {
                if let Some(value) = value.as_str() {
                    headers.insert(key.to_ascii_lowercase(), value.into());
                }
            }
        }
        headers.insert("x-goog-api-key".into(), self.key.clone());
        if timeout > 0 {
            headers.insert(
                "x-server-timeout".into(),
                ((timeout + 999) / 1000).to_string(),
            );
        }
        Ok(HttpRequest {
            method: "POST".into(),
            url,
            headers,
            body: crate::json_compat::to_vec(&body).map_err(|_| {
                GeminiError::new("gemini_request_failed", "Gemini request JSON is invalid.")
            })?,
            timeout_ms: timeout,
            max_bytes: usize::MAX,
            purpose: "gemini_native",
        })
    }
    fn open_following(
        &self,
        mut request: HttpRequest,
        cancel: &Cancellation,
    ) -> Result<HttpStreamResponse, GeminiError> {
        let started = std::time::Instant::now();
        let timeout = request.timeout_ms;
        for redirects in 0..=20 {
            self.check(cancel)?;
            if timeout > 0 {
                let elapsed = started.elapsed().as_millis();
                if elapsed >= u128::from(timeout) {
                    return Err(Self::transport_error(TransportError::Timeout));
                }
                request.timeout_ms = (u128::from(timeout) - elapsed) as u64;
            }
            let outgoing = HttpRequest {
                method: request.method.clone(),
                url: request.url.clone(),
                headers: request.headers.clone(),
                body: request.body.clone(),
                timeout_ms: request.timeout_ms,
                max_bytes: request.max_bytes,
                purpose: request.purpose,
            };
            let response = self
                .context
                .transport
                .stream_cancellable(outgoing, cancel.clone())
                .map_err(Self::transport_error)?;
            self.check(cancel)?;
            let location = response
                .headers
                .iter()
                .find(|(key, _)| key.eq_ignore_ascii_case("location"))
                .map(|(_, value)| value.clone());
            if ![301, 302, 303, 307, 308].contains(&response.status) || location.is_none() {
                return Ok(response);
            }
            if redirects == 20 {
                return Err(GeminiError::new("gemini_request_failed", "fetch failed"));
            }
            let current = url::Url::parse(&request.url).map_err(|_| {
                GeminiError::new("gemini_endpoint_invalid", "Gemini endpoint is invalid.")
            })?;
            let mut next = current
                .join(location.as_deref().unwrap())
                .map_err(|_| GeminiError::new("gemini_request_failed", "fetch failed"))?;
            if !["http", "https"].contains(&next.scheme())
                || !next.username().is_empty()
                || next.password().is_some()
            {
                return Err(GeminiError::new("gemini_request_failed", "fetch failed"));
            }
            next.set_fragment(None);
            if current.origin() != next.origin() {
                request.headers.retain(|key, _| {
                    !["authorization", "proxy-authorization", "cookie", "host"]
                        .iter()
                        .any(|name| key.eq_ignore_ascii_case(name))
                });
            }
            if [301, 302].contains(&response.status) && request.method == "POST"
                || response.status == 303 && !["GET", "HEAD"].contains(&request.method.as_str())
            {
                request.method = "GET".into();
                request.body.clear();
                request.headers.retain(|key, _| {
                    ![
                        "content-encoding",
                        "content-language",
                        "content-location",
                        "content-type",
                        "content-length",
                    ]
                    .iter()
                    .any(|name| key.eq_ignore_ascii_case(name))
                });
            }
            request.url = next.into();
        }
        Err(GeminiError::new("gemini_request_failed", "fetch failed"))
    }

    fn transport_error(error: TransportError) -> GeminiError {
        if matches!(error, TransportError::Cancelled | TransportError::Timeout) {
            return GeminiError::aborted();
        }
        GeminiError::new(
            match error {
                TransportError::TooLarge => "gemini_response_too_large",
                TransportError::Timeout => "gemini_request_timeout",
                TransportError::AddressForbidden => "gemini_endpoint_forbidden",
                TransportError::Busy => "gemini_request_busy",
                TransportError::Upstream => "gemini_request_failed",
                TransportError::Cancelled => unreachable!(),
            },
            "Gemini request failed.",
        )
    }
    fn read_error(error: &std::io::Error, cancel: &Cancellation) -> GeminiError {
        if cancel.is_cancelled()
            || matches!(
                error.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::Interrupted
            )
        {
            GeminiError::aborted()
        } else {
            GeminiError::new("gemini_request_failed", "Gemini request failed.")
        }
    }
    fn parse(&self, response: HttpResponse) -> Result<Value, GeminiError> {
        if !(200..300).contains(&response.status) {
            return Err(self.api_error(response.status, &response.headers, &response.body)?);
        }
        parse_json(&response.body)
    }
    fn api_error(
        &self,
        status: u16,
        headers: &BTreeMap<String, String>,
        bytes: &[u8],
    ) -> Result<GeminiError, GeminiError> {
        let json = headers
            .iter()
            .any(|(k, v)| k.eq_ignore_ascii_case("content-type") && v.contains("application/json"));
        let text = if json {
            let body = parse_json(bytes)?;
            ordered::restringify(bytes).unwrap_or_else(|| body.to_string())
        } else {
            let name = match status {
                400 => "Bad Request",
                401 => "Unauthorized",
                403 => "Forbidden",
                404 => "Not Found",
                408 => "Request Timeout",
                429 => "Too Many Requests",
                500 => "Internal Server Error",
                502 => "Bad Gateway",
                503 => "Service Unavailable",
                504 => "Gateway Timeout",
                _ => "",
            };
            ordered::plain_error(&String::from_utf8_lossy(bytes), status, name)
        };
        let mut error = GeminiError::new(
            "gemini_request_failed",
            text.replace(&self.key, self.redaction),
        );
        error.status = Some(status);
        Ok(error)
    }
    pub fn generate_content(
        &self,
        input: &Value,
        cancel: &Cancellation,
    ) -> Result<Value, GeminiError> {
        self.check(cancel)?;
        let request = self.http_request(input, "generateContent", false)?;
        let mut response = self.open_following(request, cancel)?;
        let mut body = Vec::new();
        response
            .reader
            .read_to_end(&mut body)
            .map_err(|error| Self::read_error(&error, cancel))?;
        self.check(cancel)?;
        let parsed = self.parse(HttpResponse {
            status: response.status,
            headers: response.headers,
            body,
        })?;
        // The reference SDK stamps its HTTP metadata onto the parsed body and fails on a JSON `null`.
        if parsed.is_null() {
            return Err(GeminiError::new(
                "gemini_response_unreadable",
                "Cannot set properties of null (setting 'sdkHttpResponse')",
            ));
        }
        Ok(parsed)
    }
    pub fn generate_content_stream(
        &self,
        input: &Value,
        cancel: &Cancellation,
        on_chunk: &mut dyn FnMut(&Value) -> Result<(), GeminiError>,
    ) -> Result<(), GeminiError> {
        self.check(cancel)?;
        let request = self.http_request(input, "streamGenerateContent", true)?;
        let mut stream = self.open_following(request, cancel)?;
        if !(200..300).contains(&stream.status) {
            let mut body = Vec::new();
            stream
                .reader
                .read_to_end(&mut body)
                .map_err(|error| Self::read_error(&error, cancel))?;
            return Err(self.api_error(stream.status, &stream.headers, &body)?);
        }
        let mut decoder = SseDecoder::default();
        let mut buffer = [0; 8192];
        loop {
            self.check(cancel)?;
            let n = stream
                .reader
                .read(&mut buffer)
                .map_err(|error| Self::read_error(&error, cancel))?;
            if n == 0 {
                break;
            }
            self.check(cancel)?;
            // The SDK recognizes a provider JSON error delivered as its own
            // stream chunk, including after earlier SSE text was committed.
            if let Ok(value) = crate::json_compat::from_slice(&buffer[..n]) {
                if let Some(code) = value["error"]["code"]
                    .as_u64()
                    .filter(|code| (400..600).contains(code))
                {
                    let message = format!(
                        "got status: {}. {}",
                        value["error"]["status"].as_str().unwrap_or("undefined"),
                        ordered::restringify(&buffer[..n]).unwrap_or_else(|| value.to_string())
                    )
                    .replace(&self.key, self.redaction);
                    let mut error = GeminiError::new("gemini_request_failed", message);
                    error.status = Some(code as u16);
                    return Err(error);
                }
            }
            decoder.feed(&buffer[..n], &mut |value| {
                self.check(cancel)?;
                on_chunk(value)?;
                self.check(cancel)
            })?;
        }
        decoder.finish(&mut |value| {
            self.check(cancel)?;
            on_chunk(value)?;
            self.check(cancel)
        })?;
        self.check(cancel)
    }
    pub fn count_tokens(
        &self,
        model: &str,
        text: &str,
        cancel: &Cancellation,
    ) -> Result<u64, GeminiError> {
        self.check(cancel)?;
        let request = self.http_request(
            &json!({"model":request::strip_prefix(model),"contents":text}),
            "countTokens",
            false,
        )?;
        let mut response = self.open_following(request, cancel)?;
        let mut body = Vec::new();
        response
            .reader
            .read_to_end(&mut body)
            .map_err(|error| Self::read_error(&error, cancel))?;
        self.check(cancel)?;
        let value = self.parse(HttpResponse {
            status: response.status,
            headers: response.headers,
            body,
        })?;
        usage::count(&value["totalTokens"])
            .or_else(|| usage::count(&value["totalTokenCount"]))
            .ok_or_else(|| GeminiError::response("invalid_response"))
    }
    pub fn invoke_text(
        &self,
        options: &Value,
        cancel: &Cancellation,
        mut observers: GeminiObservers<'_>,
    ) -> Result<Value, GeminiError> {
        self.check(cancel)?;
        let request = build_text_request(options)?;
        let model = options["modelId"].as_str().unwrap_or("");
        let observer = if options["responseFormat"] == "json" {
            observers.on_structured_text_delta.take()
        } else {
            observers.on_text_delta.take()
        };
        if let Some(observer) = observer {
            let mut text = String::new();
            let mut snapshot = json!({});
            let result = self.generate_content_stream(&request, cancel, &mut |chunk| {
                usage::update_snapshot(&mut snapshot, chunk);
                let delta = read_text(chunk);
                if !delta.is_empty() {
                    text.push_str(&delta);
                    observer(&delta).map_err(|_| {
                        GeminiError::new(
                            "gemini_output_observer_failed",
                            "Gemini output observer failed.",
                        )
                    })?;
                }
                Ok(())
            });
            if let Err(mut error) = result {
                if !text.is_empty() {
                    let aborted = error.aborted || cancel.is_cancelled();
                    error.code = if aborted {
                        "ABORT_ERR"
                    } else {
                        "TEXT_MODEL_PARTIAL_OUTPUT"
                    }
                    .into();
                    error.message = if aborted {
                        "Text model stream was aborted after partial output."
                    } else {
                        "Text model stream ended after partial output."
                    }
                    .into();
                    error.aborted = aborted;
                    error.retryable = false;
                    error.partial_text = Some(text);
                    error.usage = Some(extract_usage(&snapshot, model)?);
                }
                return Err(error);
            }
            if text.trim().is_empty() {
                return Err(GeminiError::response("empty_response"));
            }
            Ok(json!({"text":text,"usage":extract_usage(&snapshot,model)?}))
        } else {
            let result = self.generate_content(&request, cancel)?;
            let text = read_text(&result);
            if text.trim().is_empty() {
                return Err(GeminiError::response("empty_response"));
            }
            Ok(json!({"text":text,"usage":extract_usage(&result,model)?}))
        }
    }
}
pub fn count_gemini_tokens(c: &Context, text: &str, model: &str) -> u64 {
    GeminiClient::new(c)
        .and_then(|client| client.count_tokens(model, text, &Cancellation::new()))
        .unwrap_or_else(|_| ((text.encode_utf16().count() as u64 + 3) / 4).max(1))
}
fn merge_extra_body(target: &mut Value, extra: &Value) {
    if let (Some(target), Some(extra)) = (target.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            if let Some(prior) = target.get_mut(key) {
                if prior.is_object() && value.is_object() {
                    merge_extra_body(prior, value);
                    continue;
                }
            }
            target.insert(key.clone(), value.clone());
        }
    }
}
fn parse_json(bytes: &[u8]) -> Result<Value, GeminiError> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Err(GeminiError::response("empty_response"));
    }
    crate::json_compat::from_slice(bytes).map_err(|e| {
        GeminiError::response(if e.is_eof() {
            "empty_response"
        } else {
            "malformed_json"
        })
    })
}
/// The SDK's own reader of a streamed body (`processStreamResponse`): events end at
/// `\n\n`, `\r\r` or `\r\n\r\n` (whichever comes first), an event counts only when its
/// trimmed text starts with `data:`, and what is left at the end must be blank.
#[derive(Default)]
struct SseDecoder {
    buffer: Vec<u8>,
}
impl SseDecoder {
    fn feed(
        &mut self,
        bytes: &[u8],
        emit: &mut dyn FnMut(&Value) -> Result<(), GeminiError>,
    ) -> Result<(), GeminiError> {
        // The previous feed consumed every complete event. Only the last
        // three bytes can start a four-byte separator spanning two reads.
        let mut cursor = self.buffer.len().saturating_sub(3);
        self.buffer.extend_from_slice(bytes);
        let mut start = 0;
        while cursor + 1 < self.buffer.len() {
            let length = match &self.buffer[cursor..] {
                [b'\n', b'\n', ..] | [b'\r', b'\r', ..] => 2,
                [b'\r', b'\n', b'\r', b'\n', ..] => 4,
                _ => {
                    cursor += 1;
                    continue;
                }
            };
            let event = String::from_utf8_lossy(&self.buffer[start..cursor]);
            if let Some(rest) = crate::trim_ecma(&event).strip_prefix("data:") {
                emit(&parse_json(crate::trim_ecma(rest).as_bytes())?)?;
            }
            cursor += length;
            start = cursor;
        }
        if start > 0 {
            self.buffer.drain(..start);
        }
        Ok(())
    }
    fn finish(
        &mut self,
        _emit: &mut dyn FnMut(&Value) -> Result<(), GeminiError>,
    ) -> Result<(), GeminiError> {
        if !crate::trim_ecma(&String::from_utf8_lossy(&self.buffer)).is_empty() {
            return Err(GeminiError::new(
                "gemini_request_failed",
                "Incomplete JSON segment at the end",
            ));
        }
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/adapters/fn2-gemini.rs"
    ));
}
