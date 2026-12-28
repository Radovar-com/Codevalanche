//! Native text-model behavior regression tests.
use super::*;
use crate::{HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Mutex;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/grok-text-node.json"));

struct NoCustody;
impl SecretCustody for NoCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("none".into())
    }
    fn decrypt(&self, _: &[u8]) -> Result<String, String> {
        Err("none".into())
    }
}
fn apply(authority: &RuntimeAuthority, frame: &Value) -> Value {
    crate::json_compat::from_host(&authority.apply(&crate::json_compat::to_host(frame)))
}

fn setup(fixture: &Value) -> (Arc<RuntimeAuthority>, Value) {
    let authority = Arc::new(RuntimeAuthority::new());
    let incarnation = apply(&authority, &json!({"operation": "challenge"}))["incarnationId"].clone();
    for frame in fixture["frames"].as_array().unwrap() {
        let mut frame = frame.clone();
        frame["incarnationId"] = incarnation.clone();
        assert_eq!(apply(&authority, &frame)["ok"], true, "setup {frame}");
    }
    (authority, incarnation)
}
fn context(env: &[(&str, String)], transport: Arc<dyn HttpTransport>) -> Context {
    let dir = std::env::temp_dir().join(format!("openai-text-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    Context::new(dir.join("profile"), env.iter().map(|(name, value)| ((*name).to_owned(), value.clone())).collect(), 1_800_000_000_000, transport, Arc::new(NoCustody)).unwrap()
}

/// Answers in order: each call takes the next scripted outcome.
struct Sequence {
    answers: Mutex<std::collections::VecDeque<Result<(u16, String), TransportError>>>,
    calls: Mutex<usize>,
}
impl HttpTransport for Sequence {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        unreachable!("the provider streams")
    }
    fn stream_cancellable(&self, _: HttpRequest, _: Cancellation) -> Result<HttpStreamResponse, TransportError> {
        *self.calls.lock().unwrap() += 1;
        let (status, body) = self.answers.lock().unwrap().pop_front().expect("one more answer")?;
        Ok(HttpStreamResponse { status, headers: BTreeMap::new(), reader: Box::new(std::io::Cursor::new(body.into_bytes())) })
    }
}

#[test]
fn the_route_does_not_retry_a_grok_call_and_names_a_total_deadline() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let (authority, _) = setup(&fixture);
    let live = fixture["ids"]["live"].as_str().unwrap();
    let options = json!({"modelId": "grok:grok-4.5", "prompt": "p", "maxOutputTokens": 64, "connectionId": live});
    let ok = json!({"id": "r", "model": "grok-4.5", "output_text": "fine"}).to_string();
    let run = |answers: Vec<Result<(u16, String), TransportError>>| {
        let transport = Arc::new(Sequence { answers: Mutex::new(answers.into()), calls: Mutex::new(0) });
        let models = TextModels::new(context(&[], transport.clone()), authority.clone());
        let result = models.invoke(&options, None, &Cancellation::new());
        let calls = *transport.calls.lock().unwrap();
        (result, calls)
    };
    let failure_of = |result: Result<TextResult, RouteError>| match result {
        Err(RouteError::Provider(failure)) => failure,
        other => panic!("{other:?}"),
    };
    // A server error is the answer: the reference's row bypasses the retry policy.
    let (result, calls) = run(vec![Ok((500, "boom".into())), Ok((200, ok.clone()))]);
    let failure = failure_of(result);
    assert_eq!(failure.message, "grok_http_error: Responses request failed with status 500.");
    assert_eq!((failure.code, failure.status, failure.failure_class, failure.retryable), ("grok_http_error", Some(500), "provider_5xx", true));
    assert_eq!(calls, 1);
    // The total deadline before the headers reads as the reference's own timeout.
    let (result, _) = run(vec![Err(TransportError::Timeout)]);
    let failure = failure_of(result);
    assert_eq!(failure.message, "grok_timeout: Responses response headers deadline exceeded.");
    assert_eq!((failure.code, failure.failure_class, failure.retryable), ("grok_timeout", "network_timeout", true));
    // A key that the provider repeats is not shown.
    let key = fixture["keys"]["live"].as_str().unwrap();
    let (result, _) = run(vec![Ok((200, json!({"model": key, "output_text": "fine"}).to_string()))]);
    assert_eq!(failure_of(result).message, "grok_terminal_model_mismatch: Terminal model \"[redacted]\" differs from selected model \"grok:grok-4.5\".");
    // And a call that goes through answers once.
    let (result, calls) = run(vec![Ok((200, ok))]);
    assert_eq!((result.unwrap().text, calls), ("fine".to_owned(), 1));
}

#[test]
fn every_frozen_exchange_is_answered_the_same() {
    text_replay::replay(FIXTURE, text_replay::single(FIXTURE, "XAI_API_KEY"));
}
