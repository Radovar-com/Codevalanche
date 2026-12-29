//! Native text-model behavior regression tests.
use super::*;
use crate::{HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Mutex;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/anthropic-text-node.json"));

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

/// One synthetic stream chunk per read.
struct Chunks(std::collections::VecDeque<Vec<u8>>);
impl std::io::Read for Chunks {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        let Some(mut chunk) = self.0.pop_front() else { return Ok(0) };
        let count = chunk.len().min(buffer.len());
        buffer[..count].copy_from_slice(&chunk[..count]);
        if count < chunk.len() {
            self.0.push_front(chunk.split_off(count));
        }
        Ok(count)
    }
}

/// Synthetic provider responses used by the model-limit cache test.
struct Served {
    row: Value,
    index: usize,
    incarnation: Value,
    authority: Arc<RuntimeAuthority>,
    cancel: Cancellation,
    seen: Mutex<Vec<Value>>,
}
impl HttpTransport for Served {
    fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
        unreachable!("the provider streams")
    }
    fn stream_cancellable(&self, request: HttpRequest, _: Cancellation) -> Result<HttpStreamResponse, TransportError> {
        assert_eq!(request.purpose, "remote_api");
        let served = if request.method == "POST" { &self.row["served"]["post"] } else { &self.row["served"]["models"] };
        if served.is_null() {
            // Unexpected requests fail the native request-count assertion.
            self.seen.lock().unwrap().push(json!({"unexpected": request.url}));
            return Err(TransportError::Upstream);
        }
        if served["fence"] == true {
            let live = self.row["options"]["connectionId"].as_str().unwrap();
            let frame = json!({"operation": "fence", "incarnationId": self.incarnation, "storeEpoch": "anthropic-owned", "connectionId": live, "mutationId": format!("revoke-{}", self.index), "expectedActivationId": "anthropic-activation-0001"});
            apply(&self.authority, &frame);
            // Reject dispatch after the native authority fence changes.
            return Err(TransportError::Upstream);
        }
        let headers: BTreeMap<String, String> = request.headers.clone();
        self.seen.lock().unwrap().push(json!({
            "url": request.url, "method": request.method, "headers": headers,
            "body": if request.body.is_empty() { Value::Null } else { crate::json_compat::from_slice(&request.body).unwrap() },
        }));
        if served["abort"] == true || served["throws"] == "abort" && self.row["options"]["signal"] == "aborted" {
            self.cancel.cancel();
            return Err(TransportError::Cancelled);
        }
        if let Some(thrown) = served["throws"].as_str() {
            return Err(match thrown {
                "abort" => TransportError::Cancelled,
                "outbound:address_forbidden" => TransportError::AddressForbidden,
                "outbound:response_body_too_large" => TransportError::TooLarge,
                "outbound:queue_full" => TransportError::Busy,
                "outbound:transport_failed" => TransportError::Upstream,
                other => {
                    assert!(matches!(other, "outbound:dns_resolution_failed" | "outbound:response_headers_timeout" | "outbound:response_total_timeout"), "{other}");
                    TransportError::Timeout
                }
            });
        }
        let headers = served["headers"].as_object().map(|headers| headers.iter().map(|(name, value)| (name.to_lowercase(), value.as_str().unwrap().to_owned())).collect()).unwrap_or_default();
        let reader: Box<dyn std::io::Read + Send> = match served["chunks"].as_array() {
            Some(chunks) => Box::new(Chunks(chunks.iter().map(|chunk| chunk.as_str().unwrap().as_bytes().to_vec()).collect())),
            None => Box::new(std::io::Cursor::new(served["body"].as_str().unwrap_or_default().as_bytes().to_vec())),
        };
        Ok(HttpStreamResponse { status: served["status"].as_u64().unwrap() as u16, headers, reader })
    }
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
    let dir = std::env::temp_dir().join(format!("anthropic-text-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    Context::new(dir.join("profile"), env.iter().map(|(name, value)| ((*name).to_owned(), value.clone())).collect(), 1_800_000_000_000, transport, Arc::new(NoCustody)).unwrap()
}

#[test]
fn a_model_with_a_stated_limit_is_never_looked_up_and_a_known_one_is_read_once() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let (authority, _) = setup(&fixture);
    let live = fixture["ids"]["live"].as_str().unwrap();
    let body = json!({"id": "m", "content": [{"type": "text", "text": "ok"}], "usage": {"input_tokens": 1, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}});
    let row = |models: Value| json!({"served": {"post": {"status": 200, "headers": null, "body": body.to_string(), "chunks": null, "throws": null, "fence": false, "abort": false}, "models": models}, "options": {"connectionId": live}});
    let models_row = json!({"status": 200, "headers": null, "body": "{\"max_tokens\": 2048}", "chunks": null, "throws": null, "fence": false, "abort": false});
    let options = json!({"modelId": "anthropic:claude-once-only", "prompt": "p", "connectionId": live});
    let mut counts = Vec::new();
    for _ in 0..2 {
        let served = Arc::new(Served { row: row(models_row.clone()), index: 0, incarnation: Value::Null, authority: authority.clone(), cancel: Cancellation::new(), seen: Mutex::new(Vec::new()) });
        let route = TextModels::new(context(&[], served.clone()), authority.clone());
        route.invoke_native_attempt(&options, None, &Cancellation::new()).expect("answered");
        let requests = served.seen.lock().unwrap().clone();
        // The second call needs no model record; the Messages call carries the limit the first one read.
        assert_eq!(requests.last().unwrap()["body"]["max_tokens"], 2048);
        counts.push(requests.len());
    }
    assert_eq!(counts, vec![2, 1]);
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
    let options = json!({"modelId": "anthropic:claude-opus-5", "prompt": "p", "maxOutputTokens": 64, "connectionId": live});
    let ok = json!({"id": "m", "content": [{"type": "text", "text": "fine"}], "usage": {"input_tokens": 1, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}).to_string();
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
    let broken = "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"id\":\"m\"}}\n\nevent: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"par\"}}\n\n".to_owned();
    let (result, calls, seen) = run(vec![(200, broken), (200, ok)], true);
    assert!(matches!(result, Err(RouteError::Text(TextError::Partial { .. }))));
    assert_eq!((calls, seen), (1, vec!["par".to_owned()]));
}

#[test]
fn every_frozen_exchange_is_answered_the_same() {
    text_replay::replay(FIXTURE, text_replay::single(FIXTURE, "ANTHROPIC_API_KEY"));
}
