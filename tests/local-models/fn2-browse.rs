use super::*;

#[test]
fn browse_search_sends_original_explicit_order_and_caches_with_stale_recovery() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    struct Hub {
        calls: AtomicUsize,
    }
    impl HttpTransport for Hub {
        fn execute(&self, r: HttpRequest) -> Result<HttpResponse, TransportError> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            assert_eq!(r.url,"https://huggingface.co/api/models?filter=gguf&limit=12&search=test&sort=trendingScore&direction=-1");
            assert_eq!(r.purpose, "remote_api");
            if n > 0 {
                return Err(TransportError::Upstream);
            }
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: br#"[{"id":"owner/test","downloads":1.5}]"#.to_vec(),
            })
        }
    }
    let (_d, mut c) = fixture();
    let hub = Arc::new(Hub {
        calls: AtomicUsize::new(0),
    });
    c.transport = hub.clone();
    let mut r = Request::new(
        "GET",
        "/api/codevalanche-desktop/local-ai/browse",
        Value::Null,
    );
    r.query = BTreeMap::from([
        ("op".into(), "search".into()),
        ("q".into(), " test ".into()),
        ("limit".into(), "12tail".into()),
    ]);
    let first = browse::handle(&c, &r, Default::default());
    assert_eq!(first.status, 200);
    let first = body(first);
    assert_eq!(first["rows"][0]["downloads"], 1.5);
    assert_eq!(body(browse::handle(&c, &r, Default::default())), first);
    assert_eq!(hub.calls.load(Ordering::SeqCst), 1);
    c.now_ms += 60_001;
    assert_eq!(body(browse::handle(&c, &r, Default::default())), first);
    assert_eq!(hub.calls.load(Ordering::SeqCst), 2);
}
