//! Native text-model behavior regression tests.
use super::*;
use crate::{HttpRequest, HttpResponse, HttpStreamResponse, HttpTransport, SecretCustody, TransportError};
use serde_json::json;
use std::collections::BTreeMap;

const FIXTURE: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../tests/fixtures/fn3-agent-runtime/chat-family-text-node.json"));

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
    let dir = std::env::temp_dir().join(format!("chat-family-text-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    Context::new(dir.join("profile"), env.iter().map(|(name, value)| ((*name).to_owned(), value.clone())).collect(), 1_800_000_000_000, transport, Arc::new(NoCustody)).unwrap()
}

#[test]
fn no_family_row_retries_and_the_rows_have_no_fallback() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Counting(AtomicUsize);
    impl HttpTransport for Counting {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            unreachable!("the provider streams")
        }
        fn stream_cancellable(&self, _: HttpRequest, _: Cancellation) -> Result<HttpStreamResponse, TransportError> {
            self.0.fetch_add(1, Ordering::SeqCst);
            Ok(HttpStreamResponse { status: 503, headers: BTreeMap::new(), reader: Box::new(std::io::Cursor::new(Vec::new())) })
        }
    }
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    let (authority, _) = setup(&fixture);
    for provider in ["deepseek", "moonshot", "meta"] {
        let ids = &fixture["ids"][provider];
        let options = json!({"modelId": ids["model"], "prompt": "p", "maxOutputTokens": 64, "connectionId": ids["live"]});
        let transport = Arc::new(Counting(AtomicUsize::new(0)));
        let models = TextModels::new(context(&[], transport.clone()), authority.clone());
        // A 503 and a 429 are the caller's to retry: one request each, through the whole route.
        let error = models.invoke(&options, None, &Cancellation::new()).unwrap_err();
        assert_eq!(transport.0.load(Ordering::SeqCst), 1, "{provider}");
        assert!(error.message().starts_with(&format!("{provider}_service_unavailable: ")), "{}", error.message());
    }
}

#[test]
fn every_frozen_exchange_is_answered_the_same() {
    let fixture: Value = serde_json::from_str(FIXTURE).unwrap();
    text_replay::replay(&text_replay::with_changes(FIXTURE, "chat-family-text-node.json"), |row| {
        let provider = row["provider"].as_str().unwrap();
        let text = |name: &str| fixture["ids"][provider][name].as_str().unwrap().to_owned();
        let variable = ["DEEPSEEK_API_KEY", "MOONSHOT_API_KEY", "META_API_KEY"].into_iter().find(|name| *name == text("env")).unwrap();
        (variable, text("ambient"), text("key"))
    });
}
