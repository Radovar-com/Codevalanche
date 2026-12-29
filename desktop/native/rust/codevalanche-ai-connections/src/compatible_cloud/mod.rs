//! The text provider for `openai-compatible-cloud` managed connections
//! (`lib/ai/providers/compatibleCloud.ts`): one explicit chat-completions
//! dialect against the endpoint the connection was configured with, the key
//! from the run's lease, no retry, no JSON or tool fallback, no ambient
//! credential. The lease is captured once; a revocation stops the request and
//! the key never reaches a result, a delta or an error.
//!
//! Differences from the reference are listed in `CITESTE`: the transport has no
//! pre-dispatch hook, so the lease is checked before the request and when its
//! answer arrives (the reference also checks in between), and a redirect is the
//! transport's refusal (the reference asks fetch for `redirect: "error"`).
use crate::{
    cancellation::Cancellation,
    connections_runtime::{RunLease, RuntimeAuthority},
    Context, HttpRequest,
};
use serde_json::{json, Value};
use std::{
    io::Read,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
pub mod endpoint;
pub(crate) mod project;
pub mod sse;
pub(crate) mod stream;
use endpoint::js_trim;
use stream::{object, truthy, Frames};

pub const FAMILY: &str = "openai-compatible-cloud";
const SELECTION_REQUIRED: &str = "compatible_cloud_selection_required";

/// What a text call returns: the answer and the usage row (provider-reported
/// counts only; no cache or reasoning split).
#[derive(Debug)]
pub struct TextResult {
    pub text: String,
    pub usage: Value,
}
/// How a text call ended without an answer.
#[derive(Debug)]
pub enum TextError {
    /// Node's message: `compatible_cloud_*`, or a lease code (`connection_*`).
    Code(String),
    /// Text was published, then the stream failed (`TEXT_MODEL_PARTIAL_OUTPUT`).
    Partial { partial_text: String, usage: Option<Value>, aborted: bool },
    /// The caller cancelled before anything started.
    Aborted,
}

#[derive(Debug)]
pub(crate) enum Failure {
    Code(String),
    /// Any other thrown error; its message never reaches the caller.
    Other,
    Partial { text: String, usage: Option<Value>, aborted: bool },
}
fn code(reason: &str) -> Failure {
    Failure::Code(format!("compatible_cloud_{reason}"))
}

/// The signal of the run: the caller's cancellation or the lease's revocation.
pub(crate) struct Abort {
    revoked: Arc<AtomicBool>,
    cancel: Cancellation,
}
impl Abort {
    /// A signal that only the caller's cancellation can raise (a run whose lease does not bind the signal).
    pub(crate) fn caller(cancel: Cancellation) -> Self {
        Self { revoked: Arc::new(AtomicBool::new(false)), cancel }
    }
    pub(crate) fn aborted(&self) -> bool {
        self.revoked.load(Ordering::SeqCst) || self.cancel.is_cancelled()
    }
}

/// The identity of the answer: the model asked for, whether a frame named it,
/// and whether a choice finished.
pub(crate) struct State {
    model: String,
    observed: bool,
    finished: bool,
}
impl Frames for State {
    fn inspect(&mut self, payload: &Value) -> Result<(), Failure> {
        State::inspect(self, payload)
    }
    fn model(&mut self, reported: Option<&str>) -> Result<(), Failure> {
        self.selected(reported.map(|name| Value::String(name.to_owned())).as_ref())
    }
}
impl State {
    /// `selected(reported)`: the model that answered is the one selected. A provider that
    /// gives a name to a dated version answers with that version ("name-2026-08-06").
    pub(crate) fn selected(&mut self, reported: Option<&Value>) -> Result<(), Failure> {
        if !reported.and_then(Value::as_str).and_then(|name| name.strip_prefix(self.model.as_str())).is_some_and(|rest| rest.is_empty() || dated(rest)) {
            return Err(code("model_mismatch"));
        }
        self.observed = true;
        Ok(())
    }
    /// `inspect(payload)`: one choice, no tools, a `stop` finish.
    pub(crate) fn inspect(&mut self, payload: &Value) -> Result<(), Failure> {
        let row = object(Some(payload));
        if let Some(model) = row.get("model") {
            self.selected(Some(model))?;
        }
        let choices = match row.get("choices") {
            None => &[][..],
            Some(Value::Array(items)) => items.as_slice(),
            Some(_) => return Err(code("response_invalid")),
        };
        if choices.len() > 1 {
            return Err(code("response_invalid"));
        }
        for value in choices {
            let choice = object(Some(value));
            let (message, delta) = (object(choice.get("message")), object(choice.get("delta")));
            if !self.observed && (truthy(message.get("content")) || truthy(delta.get("content"))) {
                return Err(code("model_mismatch"));
            }
            let index_refused = choice.get("index").is_some_and(|index| index.as_f64() != Some(0.0));
            if index_refused || truthy(message.get("tool_calls")) || truthy(message.get("function_call")) || truthy(delta.get("tool_calls")) || truthy(delta.get("function_call")) {
                return Err(code("tools_unsupported"));
            }
            match choice.get("finish_reason") {
                None | Some(Value::Null) => {}
                Some(reason) => {
                    if reason.as_str() != Some("stop") {
                        return Err(code("turn_incomplete"));
                    }
                    self.finished = true;
                }
            }
        }
        Ok(())
    }
}

/// "-YYYY-MM-DD" or "-YYYYMMDD".
fn dated(suffix: &str) -> bool {
    let Some(date) = suffix.strip_prefix('-') else { return false };
    let format = if date.len() == 8 { "%Y%m%d" } else { "%Y-%m-%d" };
    matches!(date.len(), 8 | 10) && date.starts_with("20") && chrono::NaiveDate::parse_from_str(date, format).is_ok()
}

/// A count the endpoint reported: a safe, non-negative integer.
fn token(value: Option<&Value>) -> Option<u64> {
    let number = value?.as_f64()?;
    (number.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(&number)).then_some(number as u64)
}
/// `usage(value, options)`: the provider's own counts, `unavailable` when it
/// reported none.
pub(crate) fn usage_value(id: Option<&str>, usage: Option<&Value>, model_id: &str) -> Value {
    let counts = object(usage);
    let (input, output, total) = (token(counts.get("prompt_tokens")), token(counts.get("completion_tokens")), token(counts.get("total_tokens")));
    json!({
        "provider": FAMILY, "modelId": model_id, "providerRequestId": id,
        "inputTokens": input, "outputTokens": output, "totalTokens": total,
        "cacheReadInputTokens": null, "cacheCreationInputTokens": null, "reasoningOutputTokens": null,
        "source": if input.is_some() || output.is_some() || total.is_some() { "provider" } else { "unavailable" },
    })
}

fn has_control(model: &str) -> bool {
    model.encode_utf16().any(|unit| unit < 32 || unit == 127)
}
/// The request body: an exact model, a transcript of text, one dialect.
fn request(options: &Value, streaming: bool) -> Result<(String, Value), Failure> {
    let refuse = || Failure::Code(SELECTION_REQUIRED.into());
    let raw = options.get("modelId").and_then(Value::as_str).ok_or_else(refuse)?;
    let trimmed = js_trim(raw);
    // `classifyCodevalancheModelSelection`: the first colon splits the driver from the model.
    let (prefix, model) = match trimmed.split_once(':') {
        Some(parts) if !matches!(trimmed.to_lowercase().as_str(), "auto" | "codevalanche-auto") => parts,
        _ => return Err(refuse()),
    };
    let connected = options.get("connectionId").and_then(Value::as_str).is_some_and(|id| id.starts_with("cvconn_"));
    if js_trim(prefix).to_lowercase() != FAMILY
        || model.is_empty()
        || model.eq_ignore_ascii_case("auto")
        || model.eq_ignore_ascii_case("default")
        || model.encode_utf16().count() > 512
        || model != js_trim(model)
        || has_control(model)
        || !connected
    {
        return Err(refuse());
    }
    let defined = |name: &str| options.get(name).is_some();
    if (truthy(options.get("responseFormat")) && options["responseFormat"].as_str() != Some("text")) || truthy(options.get("jsonSchema")) {
        return Err(code("structured_output_unsupported"));
    }
    if defined("reasoningEffort") || defined("temperature") || defined("maxOutputTokens") {
        return Err(code("option_unsupported"));
    }
    let mut messages: Vec<Value> = Vec::new();
    if let Some(system) = options.get("systemInstruction").and_then(Value::as_str).filter(|text| !text.is_empty()) {
        messages.push(json!({"role": "system", "content": system}));
    }
    match options.get("prompt") {
        Some(Value::String(text)) if !js_trim(text).is_empty() => messages.push(json!({"role": "user", "content": text})),
        Some(Value::Array(turns)) if !turns.is_empty() => {
            // `isTextModelMessageArray`: every turn a record with string role and content;
            // a tool turn needs a tool name and is refused here either way.
            for turn in turns {
                let (role, content) = (object(Some(turn)).get("role").and_then(Value::as_str), object(Some(turn)).get("content").and_then(Value::as_str));
                match (role, content) {
                    (Some(role @ ("system" | "user" | "assistant")), Some(content)) if !js_trim(content).is_empty() => messages.push(json!({"role": role, "content": content})),
                    _ => return Err(code("text_input_required")),
                }
            }
        }
        _ => return Err(code("text_input_required")),
    }
    let mut body = json!({"model": model, "messages": messages});
    if streaming {
        body["stream"] = json!(true);
        body["stream_options"] = json!({"include_usage": true});
    }
    Ok((model.to_owned(), body))
}

fn header<'a>(headers: &'a std::collections::BTreeMap<String, String>, name: &str) -> Option<&'a str> {
    headers.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
}

pub struct Provider {
    context: Context,
    authority: Arc<RuntimeAuthority>,
}

impl Provider {
    pub fn new(context: Context, authority: Arc<RuntimeAuthority>) -> Self {
        Self { context, authority }
    }

    /// `invokeJsonSchema`: this dialect has no structured output.
    pub fn invoke_json_schema(&self) -> TextError {
        TextError::Code("compatible_cloud_structured_output_unsupported".into())
    }
    /// `invokeToolCalling`: this dialect has no tools.
    pub fn invoke_tool_calling(&self) -> TextError {
        TextError::Code("compatible_cloud_tools_unsupported".into())
    }
    /// The estimate every provider without a native counter answers with.
    pub fn count_tokens(&self, text: &str) -> u64 {
        (text.encode_utf16().count() as u64).div_ceil(4).max(1)
    }

    /// `invokeText`. `stream` is the observer of published text: when given,
    /// the answer is requested and read as a stream.
    pub fn invoke_text(&self, options: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation) -> Result<TextResult, TextError> {
        self.invoke_text_in(options, stream, cancel, None)
    }

    /// `invokeText` inside a connection scope the caller already opened: the
    /// text-model route captures the lease before it reaches the provider and
    /// the provider then runs under that same lease.
    pub fn invoke_text_in(&self, options: &Value, stream: Option<&mut dyn FnMut(&str)>, cancel: &Cancellation, scope: Option<RunLease>) -> Result<TextResult, TextError> {
        if cancel.is_cancelled() {
            return Err(TextError::Aborted);
        }
        let (model, body) = request(options, stream.is_some()).map_err(|failure| match failure {
            Failure::Code(code) => TextError::Code(code),
            _ => TextError::Code("compatible_cloud_request_failed".into()),
        })?;
        let connection = options["connectionId"].as_str().unwrap_or_default();
        // `withCodevalancheConnectionRunCredentials`: one lease for the whole call.
        let lease = match scope {
            Some(lease) => lease,
            None => match self.authority.capture(connection, FAMILY) {
                Ok(Some(lease)) => lease,
                Ok(None) => return Err(TextError::Code("connection_run_configuration_unavailable".into())),
                Err(code) => return Err(TextError::Code(code.into())),
            },
        };
        let revoked = Arc::new(AtomicBool::new(false));
        let flag = revoked.clone();
        let _watch = self.authority.on_revocation(Some(&lease), Arc::new(move || flag.store(true, Ordering::SeqCst)), Some(FAMILY));
        let abort = Abort { revoked, cancel: cancel.clone() };
        let model_id = options["modelId"].as_str().unwrap_or_default().to_owned();
        self.run(&lease, &abort, &model, &model_id, &body, stream)
    }

    fn run(&self, lease: &RunLease, abort: &Abort, model: &str, model_id: &str, body: &Value, stream: Option<&mut dyn FnMut(&str)>) -> Result<TextResult, TextError> {
        let lease_code = |code: &str| TextError::Code(code.to_owned());
        let current = || -> Result<(), Failure> {
            if abort.aborted() {
                return Err(code("cancelled"));
            }
            if self.authority.is_current(lease) {
                Ok(())
            } else {
                Err(Failure::Other)
            }
        };
        // Configuration and key come from the very same lease, before anything is sent.
        let config = self.authority.read_run_config(lease).map_err(lease_code)?;
        let Some(base) = endpoint::run_config(&crate::json_compat::from_host(&config)) else { return Err(TextError::Code("compatible_cloud_configuration_required".into())) };
        let key = self.authority.read_credential(lease).map_err(lease_code)?;
        if key.is_empty() {
            return Err(TextError::Code("compatible_cloud_credential_required".into()));
        }
        let mut state = State { model: model.to_owned(), observed: false, finished: false };
        let mut boundary = project::Boundary::new(&key);
        let mut answer = String::new();
        let mut publish = stream;
        let mut emit = |text: &str, current: &dyn Fn() -> Result<(), Failure>| -> Result<(), Failure> {
            if !text.is_empty() {
                current()?;
                if let Some(observer) = publish.as_mut() {
                    observer(text);
                }
            }
            Ok(())
        };
        let streaming = body.get("stream").is_some();
        let exchange = (|| -> Result<TextResult, Failure> {
            current()?;
            let request = HttpRequest {
                method: "POST".into(),
                url: format!("{base}/chat/completions"),
                headers: [("content-type".to_owned(), "application/json".to_owned()), ("authorization".to_owned(), format!("Bearer {key}"))].into(),
                body: crate::json_compat::to_vec(body).map_err(|_| Failure::Other)?,
                timeout_ms: 310_000,
                max_bytes: 64 * 1024 * 1024,
                purpose: "remote_api",
            };
            let response = self.context.transport.stream_cancellable(request, abort.cancel.clone()).map_err(|_| Failure::Other)?;
            current()?;
            if !(200..300).contains(&response.status) {
                return Err(code("http_failed"));
            }
            if streaming {
                if !header(&response.headers, "content-type").is_some_and(|value| value.starts_with("text/event-stream")) {
                    return Err(code("response_invalid"));
                }
                let streamed = stream::read(response.reader, abort, &mut state, &|id, usage| Ok(usage_value(id, usage, model_id)), &mut |delta: &str| {
                    current()?;
                    answer.push_str(delta);
                    let safe = boundary.push(delta);
                    emit(&safe, &current)
                })?;
                current()?;
                if !state.finished || streamed.text.is_empty() {
                    return Err(code("turn_incomplete"));
                }
                let rest = boundary.finish();
                emit(&rest, &current)?;
                return Ok(TextResult { text: streamed.text, usage: streamed.usage });
            }
            let mut raw = Vec::new();
            let mut reader = response.reader;
            reader.read_to_end(&mut raw).map_err(|_| Failure::Other)?;
            current()?;
            let text = String::from_utf8_lossy(&raw);
            let payload: Value = serde_json::from_str(text.strip_prefix('\u{feff}').unwrap_or(&text)).map_err(|_| Failure::Other)?;
            current()?;
            let row = object(Some(&payload));
            state.selected(row.get("model"))?;
            state.inspect(&payload)?;
            let choice = object(row.get("choices").and_then(Value::as_array).and_then(|items| items.first()));
            let content = object(choice.get("message")).get("content").and_then(Value::as_str);
            match content {
                Some(content) if state.finished && !content.is_empty() => {
                    let id = row.get("id").and_then(Value::as_str);
                    Ok(TextResult { text: content.to_owned(), usage: usage_value(id, row.get("usage"), model_id) })
                }
                _ => Err(code("response_invalid")),
            }
        })();
        let failure = match exchange {
            Ok(result) => return Ok(TextResult { text: project::lines(&result.text, &key), usage: project::structure(&result.usage, &key) }),
            Err(failure) => failure,
        };
        // The catch: what was safe to publish is flushed unless the run was aborted.
        if !abort.aborted() {
            let rest = boundary.finish();
            if emit(&rest, &current).is_err() {
                return Err(TextError::Code("connection_run_lease_stale".into()));
            }
        }
        Err(match failure {
            Failure::Partial { text, usage, aborted } => TextError::Partial { partial_text: project::plain(&text, &key), usage: usage.map(|value| project::structure(&value, &key)), aborted },
            _ if !answer.is_empty() => TextError::Partial { partial_text: project::plain(&answer, &key), usage: None, aborted: abort.aborted() },
            Failure::Code(message) => TextError::Code(message),
            Failure::Other => TextError::Code(if abort.aborted() { "compatible_cloud_cancelled" } else { "compatible_cloud_request_failed" }.into()),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dated_version_of_the_selected_model_is_that_model_and_nothing_else_is() {
        let answers = |reported: &str| State { model: "acme-large".into(), observed: false, finished: false }.selected(Some(&json!(reported))).is_ok();
        for reported in ["acme-large", "acme-large-2026-08-06", "acme-large-20260806"] {
            assert!(answers(reported), "{reported}");
        }
        for reported in ["acme", "acme-large-mini", "acme-large-2026-13-06", "acme-large-20260806-mini", "acme-large2026-08-06", "acme-large-40960000", "other-2026-08-06", ""] {
            assert!(!answers(reported), "{reported}");
        }
    }
}
