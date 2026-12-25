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
    let first = browse::handle(&c, &r, Default::default(), || 0);
    assert_eq!(first.status, 200);
    let first = body(first);
    assert_eq!(first["rows"][0]["downloads"], 1.5);
    assert_eq!(body(browse::handle(&c, &r, Default::default(), || 0)), first);
    assert_eq!(hub.calls.load(Ordering::SeqCst), 1);
    c.now_ms += 60_001;
    assert_eq!(body(browse::handle(&c, &r, Default::default(), || 0)), first);
    assert_eq!(hub.calls.load(Ordering::SeqCst), 2);
}

#[test]
fn projected_variants_round_trip_through_download_requests() {
    let sibling = |name: &str| json!({"rfilename":name,"lfs":{"sha256":"a".repeat(64),"size":512}});
    let raw = json!({
        "id":"fixture/model", "sha":"b".repeat(40), "gguf":{"architecture":"qwen4exp"},
        "siblings":[
            sibling("Some-Unknown-Model-With-A-Long-Name-NF4.gguf"),
            sibling("weights (experimental).gguf"),
            sibling("Something-With-A-Long-Unrecognized-Encoding-00001-of-00002.gguf"),
            sibling("Something-With-A-Long-Unrecognized-Encoding-00002-of-00002.gguf"),
            sibling("Normal-Q4_K_M.gguf")
        ]
    });
    let detail = browse::normalize_detail(&raw, &json!({}));
    let rows = detail["quants"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    assert!(rows.iter().any(|q| q["quant"] == "Q4_K_M"));
    for row in rows {
        let request = json!({
            "repoId":detail["repoId"], "revision":detail["revision"], "displayName":"Fixture",
            "architecture":detail["architecture"], "file":row["file"], "sizeBytes":row["sizeBytes"],
            "quant":row["quant"], "sha256":row["sha256"], "parts":row["parts"]
        });
        let spec = browse::artifact_spec(&request, 0).expect("a listed variant must resolve");
        assert_eq!(spec["file"], row["file"]);
        assert_eq!(spec["quant"], row["quant"]);
        let mut invalid = request;
        invalid["quant"] = json!("invalid label");
        assert!(browse::artifact_spec(&invalid, 0).is_err());
    }
}

#[test]
fn distinct_files_keep_independent_download_states() {
    use sha2::{Digest, Sha256};
    struct Detail(Value);
    impl HttpTransport for Detail {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Ok(HttpResponse { status: 200, headers: BTreeMap::new(), body: serde_json::to_vec(&self.0).unwrap() })
        }
    }
    let (_dir, mut ctx) = fixture();
    let bytes = fn2_discovery_gguf();
    let digest = format!("{:x}", Sha256::digest(&bytes));
    let sibling = |name: &str, hash: &str| json!({
        "rfilename":name, "lfs":{"sha256":hash,"size":bytes.len()}
    });
    let mut repo = json!({
        "id":"fixture/model", "sha":"c".repeat(40), "gguf":{"architecture":"qwen4exp"},
        "siblings":[
            sibling("gguf/A-Q4_K_M.gguf", &digest),
            sibling("gguf/B-Q4_K_M.gguf", &"b".repeat(64)),
            sibling("gguf/C-Q8_0.gguf", &"c".repeat(64))
        ]
    });
    let coordinates = |repo: &Value| {
        let detail = browse::normalize_detail(repo, &json!({}));
        let mut ids = std::collections::BTreeSet::new();
        let mut labels = BTreeMap::new();
        for row in detail["quants"].as_array().unwrap() {
            let spec = browse::artifact_spec(&json!({
                "repoId":detail["repoId"], "revision":detail["revision"], "displayName":"Fixture",
                "architecture":detail["architecture"], "file":row["file"], "sizeBytes":row["sizeBytes"],
                "quant":row["quant"], "sha256":row["sha256"]
            }), 0).unwrap();
            assert!(ids.insert(spec["id"].as_str().unwrap().to_owned()));
            labels.insert(row["file"].as_str().unwrap().to_owned(), spec["modelId"].clone());
        }
        assert_eq!(ids.len(), 3);
        labels
    };
    let before = coordinates(&repo);
    repo["siblings"].as_array_mut().unwrap().reverse();
    assert_eq!(coordinates(&repo), before);
    ctx.transport = Arc::new(Detail(repo));
    // A previous install used the folder label. Its receipt belongs only to A.
    let old = browse::tag("fixture/model", "GGUF");
    let root = model_store(&ctx).unwrap().join("hf-fixture-model-gguf");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("A-Q4_K_M.gguf"), &bytes).unwrap();
    crate::storage::write_json_atomic(&root.join("model.json"), &json!({
        "tag":old,"modelId":format!("creator-local:{old}"),"label":"Fixture","repo":"fixture/model",
        "file":"A-Q4_K_M.gguf","quant":"GGUF","sizeBytes":bytes.len(),"source":"discovery",
        "sha256":digest,"downloadedAt":"2026-10-28T00:00:00.000Z"
    })).unwrap();
    let mut req = Request::new("GET", "/api/codevalanche-desktop/local-ai/browse", Value::Null);
    req.query = BTreeMap::from([
        ("op".into(), "detail".into()), ("repo".into(), "fixture/model".into()), ("readme".into(), "0".into()),
    ]);
    let result = body(browse::handle(&ctx, &req, Default::default(), || 0));
    let states = result["quantStates"].as_array().unwrap();
    assert_eq!(states.len(), 3);
    let mut ids = std::collections::BTreeSet::new();
    for state in states {
        assert!(ids.insert(state["modelId"].as_str().unwrap()));
        assert_eq!(state["installed"], state["file"] == "gguf/A-Q4_K_M.gguf");
        if state["installed"] == true { assert_eq!(state["tag"], old); }
    }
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
