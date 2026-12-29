//! Native text-model behavior regression tests.
use super::*;
use crate::{HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Mutex;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/openai-text-node.json"));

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

/// Answers in order: each call takes the next scripted (status, body).
struct Sequence {
    answers: Mutex<std::collections::VecDeque<(u16, String)>>,
    calls: Mutex<usize>,
}
impl HttpTransport for Sequence {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        unreachable!("the provider streams")
    }
    fn stream_cancellable(&self, _: HttpRequest, _: Cancellation) -> Result<HttpStreamResponse, TransportError> {
        *self.calls.lock().unwrap() += 1;
        let (status, body) = self.answers.lock().unwrap().pop_front().expect("one more answer");
        Ok(HttpStreamResponse { status, headers: BTreeMap::new(), reader: Box::new(std::io::Cursor::new(body.into_bytes())) })
    }
}

#[test]
fn the_route_retries_by_failure_class_and_never_replays_published_text() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let (authority, _) = setup(&fixture);
    let live = fixture["ids"]["live"].as_str().unwrap();
    let options = json!({"modelId": "openai:gpt-5", "prompt": "p", "maxOutputTokens": 64, "connectionId": live});
    let ok = json!({"id": "c", "choices": [{"index": 0, "message": {"role": "assistant", "content": "fine"}}], "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}).to_string();
    let run = |answers: Vec<(u16, String)>, observe: bool| {
        let transport = Arc::new(Sequence { answers: Mutex::new(answers.into()), calls: Mutex::new(0) });
        let models = TextModels::new(context(&[], transport.clone()), authority.clone());
        let mut seen = Vec::new();
        let mut observer = |text: &str| seen.push(text.to_owned());
        let sink: Option<&mut dyn FnMut(&str)> = if observe { Some(&mut observer) } else { None };
        let result = models.invoke(&options, sink, &Cancellation::new());
        let calls = *transport.calls.lock().unwrap();
        (result, calls, seen)
    };
    // A server error is retried once.
    let (result, calls, _) = run(vec![(500, "boom".into()), (200, ok.clone())], false);
    assert_eq!((result.unwrap().text, calls), ("fine".to_owned(), 2));
    // An authentication failure is not retried.
    let (result, calls, _) = run(vec![(401, "{}".into())], false);
    assert!(result.is_err());
    assert_eq!(calls, 1);
    // A stream that failed after publishing text is not replayed: the caller keeps what it saw.
    let broken = "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"par\"}}]}\n\n".to_owned();
    let (result, calls, seen) = run(vec![(200, broken), (200, ok)], true);
    assert!(matches!(result, Err(RouteError::Text(TextError::Partial { .. }))));
    assert_eq!((calls, seen), (1, vec!["par".to_owned()]));
}

#[test]
fn every_frozen_exchange_is_answered_the_same() {
    text_replay::replay(FIXTURE, text_replay::single(FIXTURE, "OPENAI_API_KEY"));
}
