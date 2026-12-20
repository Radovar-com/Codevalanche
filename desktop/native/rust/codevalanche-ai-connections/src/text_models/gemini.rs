//! The `gemini` row of the text route (`invokeGeminiNativeTextModel` over the
//! `createProvider` wrapper): the native Gemini Developer API client
//! ([`crate::gemini::GeminiClient::invoke_text`]) driven with the call's own
//! key. The client reads its key from a context's `GEMINI_API_KEY`; the key of
//! the lease (or, for the legacy connection, the environment's) is handed to it
//! through a context derived for the call, never through the process
//! environment and never into a string that leaves.
//!
//! The lease binds the call's signal (`bindLeaseAbortSignal`): a revocation
//! aborts the request, and an abort that nothing had published is reported as
//! the lease's own refusal. The row is a `createProvider` row: every attempt
//! runs under the retry policy, and a call that already published text is
//! never replayed.
use super::{chat_family::hide, retry, ProviderFailure, RouteError, Scope};
use crate::{
    cancellation::Cancellation,
    compatible_cloud::{TextError, TextResult},
    connections_runtime::RuntimeAuthority,
    gemini::{GeminiClient, GeminiError, GeminiObservers},
    trim_ecma, Context,
};
use serde_json::Value;
use std::cell::Cell;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::time::Duration;

fn plain(message: impl Into<String>) -> RouteError {
    RouteError::Text(TextError::Code(message.into()))
}

/// `TextModelProviderError` for a cause the client names.
fn response_error(cause: &str, retryable: bool) -> RouteError {
    let cause = match cause {
        "malformed_json" => "malformed_json",
        "empty_response" => "empty_response",
        "reasoning_only_response" => "reasoning_only_response",
        _ => "invalid_response",
    };
    RouteError::Provider(ProviderFailure::response_for("gemini", cause, retryable))
}

/// What a client's error is to the route: a partial answer, an abort, a typed response error, or its message.
fn failure(error: GeminiError, current: &dyn Fn() -> bool) -> RouteError {
    if error.aborted {
        // An abort outranks the partial text it cut short: the route reports the abort alone. The lease's own refusal outranks it.
        return if current() { RouteError::Text(TextError::Aborted) } else { plain("connection_run_lease_stale") };
    }
    if let Some(partial_text) = error.partial_text {
        return RouteError::Text(TextError::Partial { partial_text, usage: error.usage, aborted: error.aborted });
    }
    if error.code == "text_model_provider_response_invalid" {
        return response_error(error.cause_code.as_deref().unwrap_or_default(), error.retryable);
    }
    // The client's own sentence for a transport that failed is what Node's `fetch` calls it.
    if error.code == "gemini_request_failed" && error.status.is_none() && error.message == "Gemini request failed." {
        return plain("fetch failed");
    }
    plain(error.message)
}

/// One attempt: the key of the call, the client, `invokeGeminiTextModelWithClient`.
fn attempt(
    context: &Context,
    authority: &RuntimeAuthority,
    options: &Value,
    stream: Option<&mut dyn FnMut(&str)>,
    cancel: &Cancellation,
    scope: &Scope,
) -> Result<TextResult, RouteError> {
    let current = || match scope {
        Scope::Lease(lease) => authority.is_current(lease),
        Scope::Ambient => authority.is_ambient_current(Some("gemini")),
        Scope::Detached => true,
    };
    // `readCodevalancheConnectionRunCredential`: the lease's key, or the legacy environment key.
    let read_key = || -> Result<String, &'static str> {
        match scope {
            Scope::Lease(lease) => authority.read_credential(lease),
            _ if !current() => Err("connection_run_lease_stale"),
            _ => Ok(context.env("GEMINI_API_KEY").map(trim_ecma).unwrap_or_default().to_owned()),
        }
    };
    // The run keeps its key up front for the redaction of whatever fails.
    let captured = read_key().map_err(plain)?;
    let outcome = (|| -> Result<TextResult, RouteError> {
        // `buildGeminiClient`: the key is read before the call's signal is looked at.
        let key = read_key().map_err(plain)?;
        if key.is_empty() {
            return Err(plain("GEMINI_API_KEY is missing."));
        }
        if cancel.is_cancelled() {
            return Err(RouteError::Text(TextError::Aborted));
        }
        let mut derived = context.clone();
        derived.env.insert("GEMINI_API_KEY".into(), key);
        let client = GeminiClient::new(&derived).map_err(|error| failure(error, &current))?.with_redaction("[redacted]");
        // The lease binds the signal: a revocation and the caller's cancellation both abort the request.
        let signal = Cancellation::new();
        let revoked = Arc::new(AtomicBool::new(false));
        let flag = revoked.clone();
        let tripped = signal.clone();
        let lease = match scope {
            Scope::Lease(lease) => Some(lease),
            _ => None,
        };
        let _watch = authority.on_revocation(lease, Arc::new(move || {
            flag.store(true, Ordering::SeqCst);
            tripped.cancel();
        }), Some("gemini"));
        let finished = AtomicBool::new(false);
        let result = std::thread::scope(|threads| {
            threads.spawn(|| {
                while !finished.load(Ordering::SeqCst) {
                    if cancel.is_cancelled() {
                        signal.cancel();
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
            });
            let json = options.get("responseFormat").and_then(Value::as_str) == Some("json");
            // A caller that aborts from its observer stops the very next read, as an abort signal does.
            let promptly = signal.clone();
            let mut text_sink = stream.map(|sink| move |delta: &str| -> Result<(), String> {
                sink(delta);
                if cancel.is_cancelled() {
                    promptly.cancel();
                }
                Ok(())
            });
            let mut hidden = |_: &str| -> Result<(), String> { Ok(()) };
            let observers = match (&mut text_sink, json) {
                // A call that streams its structured output publishes nothing to a text observer (but does publish).
                (Some(_), true) => GeminiObservers { on_text_delta: None, on_structured_text_delta: Some(&mut hidden) },
                (Some(sink), false) => GeminiObservers { on_text_delta: Some(sink), on_structured_text_delta: None },
                (None, _) => GeminiObservers::default(),
            };
            let result = client.invoke_text(options, &signal, observers);
            finished.store(true, Ordering::SeqCst);
            result
        });
        match result {
            Ok(answer) => Ok(TextResult { text: answer["text"].as_str().unwrap_or_default().to_owned(), usage: answer["usage"].clone() }),
            Err(error) => Err(failure(error, &|| current() && !revoked.load(Ordering::SeqCst))),
        }
    })();
    outcome.map_err(|error| hide(error, &captured))
}

/// `invokeGeminiNativeTextModel` as the provider row runs it: attempts under the retry policy,
/// none replayed after published text. `sleep` waits between attempts.
pub(super) fn call(
    context: &Context,
    authority: &RuntimeAuthority,
    options: &Value,
    mut stream: Option<&mut dyn FnMut(&str)>,
    cancel: &Cancellation,
    scope: Scope,
    sleep: &dyn Fn(Duration, &Cancellation) -> bool,
) -> Result<TextResult, RouteError> {
    let committed = Cell::new(false);
    let observed = stream.is_some();
    retry::with_retry(cancel, &|| !committed.get(), sleep, || {
        let mut forward = |delta: &str| {
            if !delta.is_empty() {
                committed.set(true);
                if let Some(sink) = stream.as_mut() {
                    sink(delta);
                }
            }
        };
        let sink: Option<&mut dyn FnMut(&str)> = if observed { Some(&mut forward) } else { None };
        attempt(context, authority, options, sink, cancel, &scope)
    })
}
