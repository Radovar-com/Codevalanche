use base64::{engine::general_purpose::STANDARD, Engine};
use codevalanche_ai_connections::{
    image_proxy::{normalize_url, sniff_type, ImageProxy},
    Request,
};
use serde_json::{json, Value};
use std::sync::Arc;
#[path = "fn2-image-oracle-support.rs"]
mod support;
mod original {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../../tests/chat/fn2-image-oracle-data.rs"
    ));
}

fn frozen() -> Value {
    serde_json::from_str(original::ORIGINAL_IMAGE_JSON).unwrap()
}

#[test]
fn addresses_and_magic_bytes_are_read_as_the_frozen_answers_say() {
    let frozen = frozen();
    for case in frozen["normalize"].as_array().unwrap() {
        let read = normalize_url(case["raw"].as_str().unwrap_or(""));
        assert_eq!(json!(read), case["expected"], "{}", case["raw"]);
    }
    for case in frozen["sniff"].as_array().unwrap() {
        let bytes = STANDARD.decode(case["body"].as_str().unwrap()).unwrap();
        assert_eq!(json!(sniff_type(&bytes)), case["expected"], "{}", case["id"]);
    }
}

#[test]
fn every_image_answer_and_refusal_matches_the_frozen_one() {
    for case in frozen()["fetch"].as_array().unwrap() {
        let transport = Arc::new(support::FixtureTransport::new(case.clone()));
        let (_root, ctx) = support::context(transport.clone());
        let proxy = ImageProxy::new();
        let request = Request {
            method: "GET".into(),
            path: "/api/codevalanche-desktop/image-proxy".into(),
            query: [("url".into(), case["raw"].as_str().unwrap().into())].into(),
            headers: Default::default(),
            body: Value::Null,
        };
        let mut expected = case["expected"].clone();
        let answer = support::snapshot(proxy.handle(&ctx, &request).unwrap());
        for key in ["status", "headers", "json", "sha256"] {
            assert_eq!(answer.get(key), expected.get_mut(key).as_deref(), "{} {key}", case["id"]);
        }
        // Only a picture is kept; a refusal is asked for again.
        let kept = usize::from(answer["status"] == 200);
        assert_eq!(proxy.read_cache_stats().0, kept, "{}", case["id"]);
        if case["id"] == "redirect_limit" {
            assert_eq!(transport.calls.load(std::sync::atomic::Ordering::SeqCst), 4);
        }
    }
}

#[test]
fn a_full_eight_mebibyte_image_is_kept_once_and_the_cache_stays_under_its_bytes() {
    let size = codevalanche_ai_connections::image_proxy::MAX_BYTES;
    let transport = Arc::new(support::FixtureTransport::new(
        json!({"steps":[{"headers":{"content-type":"image/png"},"body":{"pngSize":size}}]}),
    ));
    let (_root, ctx) = support::context(transport.clone());
    let proxy = ImageProxy::new();
    let calls = || transport.calls.load(std::sync::atomic::Ordering::SeqCst);
    assert_eq!(proxy.fetch(&ctx, "https://image.example.test/0").body.len(), size);
    assert_eq!(proxy.fetch(&ctx, "http://image.example.test/0#again").body.len(), size);
    assert_eq!(calls(), 1);
    for image in 1..5 {
        assert_eq!(proxy.fetch(&ctx, &format!("https://image.example.test/{image}")).status, 200);
    }
    assert_eq!(proxy.read_cache_stats(), (4, 4 * size));
    proxy.fetch(&ctx, "https://image.example.test/0");
    assert_eq!(calls(), 6, "the least recently used picture went first");
}

#[test]
fn two_asks_for_one_address_in_flight_share_one_request() {
    use codevalanche_ai_connections::{HttpRequest, HttpResponse, HttpTransport, TransportError};
    use std::sync::{mpsc, Mutex};
    struct Held {
        fixture: support::FixtureTransport,
        started: mpsc::Sender<()>,
        release: Mutex<mpsc::Receiver<()>>,
    }
    impl HttpTransport for Held {
        fn execute(&self, request: HttpRequest) -> Result<HttpResponse, TransportError> {
            self.started.send(()).unwrap();
            self.release.lock().unwrap().recv().unwrap();
            self.fixture.execute(request)
        }
    }
    let ((started, begun), (release, held)) = (mpsc::channel(), mpsc::channel());
    let transport = Arc::new(Held {
        fixture: support::FixtureTransport::new(json!({})),
        started,
        release: Mutex::new(held),
    });
    let (_root, ctx) = support::context(transport.clone());
    let proxy = ImageProxy::new();
    let ask = || proxy.fetch(&ctx, "https://image.example.test/same").status;
    std::thread::scope(|scope| {
        let first = scope.spawn(ask);
        begun.recv().unwrap();
        let second = scope.spawn(ask);
        release.send(()).unwrap();
        assert_eq!((first.join().unwrap(), second.join().unwrap()), (200, 200));
    });
    assert_eq!(transport.fixture.calls.load(std::sync::atomic::Ordering::SeqCst), 1);
}
