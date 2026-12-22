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

#[test]
fn browse_auxiliary_files_never_masquerade_as_downloads() {
    let name = "Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf";
    let sibling = |file: &str, size: u64| json!({"rfilename":file,"size":size,"lfs":{"sha256":"a".repeat(64),"size":size}});
    let mut siblings = vec![
        sibling(name, 16_000_000_000),
        sibling("mmproj-BF16.gguf", 3_000_000_000),
        sibling("mmproj-F16.gguf", 2_000_000_000),
    ];
    for prefix in ["dflash", "mtp", "draft", "LiLiCorr"] {
        siblings.push(sibling(&format!("{prefix}-{name}"), 1_000_000_000));
    }
    let mut repo = json!({"id":"lmstudio-community/Muse-Glimmer-1.5-30B-GGUF","sha":"b".repeat(40),
        "gguf":{"architecture":"muse-glimmer"},"siblings":siblings});
    let detail = browse::normalize_detail(&repo, &json!({}));
    assert_eq!(detail["architectureRunnable"], true);
    assert_eq!(detail["quants"].as_array().unwrap().len(), 1);
    assert_eq!(detail["quants"][0]["downloadBytes"], 18_000_000_000_u64);
    assert_eq!(detail["quants"][0]["sizeBytes"], 16_000_000_000_u64);
    repo["gguf"]["architecture"] = json!("unreleased");
    let future = browse::normalize_detail(&repo, &json!({}));
    assert_eq!(future["architectureRunnable"], false);
    assert_eq!(future["quants"][0]["recommended"], false);
    repo["siblings"] = json!([sibling("NemoChonk-Nano-95B-A7B-Preview-MXFP4_MOE.gguf", 1_000)]);
    assert_eq!(browse::normalize_detail(&repo, &json!({}))["quants"][0]["quant"], "MXFP4_MOE");
}
