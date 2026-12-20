use super::*;
use crate::{HttpRequest, HttpResponse, SecretCustody, TransportError};

struct DummyTransport;
impl crate::HttpTransport for DummyTransport {
    fn execute(&self, _request: HttpRequest) -> Result<HttpResponse, TransportError> {
        Err(TransportError::Upstream)
    }
}
struct DummyCustody;
impl SecretCustody for DummyCustody {
    fn available(&self) -> bool {
        false
    }
    fn encrypt(&self, _plaintext: &str) -> Result<Vec<u8>, String> {
        Err("unavailable".into())
    }
    fn decrypt(&self, _ciphertext: &[u8]) -> Result<String, String> {
        Err("unavailable".into())
    }
}

#[test]
fn seed_paused_resumes_discover_staging_cleans_orphans_and_remove_clears_browse_ghost() {
    let root = std::env::temp_dir().join(format!(
        "codevalanche-p12-staging-{}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&root);
    fs::create_dir_all(&root).unwrap();
    let ctx = Context::new(
        root.clone(),
        BTreeMap::new(),
        1_700_000_000_000,
        Arc::new(DummyTransport),
        Arc::new(DummyCustody),
    )
    .unwrap();
    let sha = "a".repeat(64);
    let spec = browse::artifact_spec(
        &json!({
            "repoId": "ggml-org/Qwen4-35B-A3B-GGUF",
            "file": "Qwen4-35B-A3B-Q4_K_M.gguf",
            "quant": "Q4_K_M",
            "sha256": sha,
            "sizeBytes": 1000,
            "revision": "0123456789abcdef0123456789abcdef01234567",
            "displayName": "Qwen4-35B-A3B Q4_K_M",
            "architecture": "qwen4exp",
            "capabilities": ["tools", "reasoning"]
        }),
        1_700_000_000_000,
    )
    .unwrap();
    let model_id = spec["modelId"].as_str().unwrap().to_string();
    let id = spec["id"].as_str().unwrap().to_string();
    let register_path = root.join(browse_installs::FILE);
    storage::write_json_atomic(
        &register_path,
        &json!({"format": browse_installs::FORMAT, "installs": [spec]}),
    )
    .unwrap();

    let store = model_store(&ctx).unwrap();
    let hf_staging = store.join(".staging").join(&id);
    fs::create_dir_all(&hf_staging).unwrap();
    fs::write(hf_staging.join(format!("{sha}.part")), vec![0u8; 250]).unwrap();

    let orphan_staging = store.join(".staging").join("hf-abandoned-orphan");
    fs::create_dir_all(&orphan_staging).unwrap();
    fs::write(orphan_staging.join("deadbeef.part"), vec![0u8; 64]).unwrap();

    let mut jobs = BTreeMap::new();
    seed_paused_from_partials(&ctx, &mut jobs);

    let key = (root.clone(), model_id.clone());
    let seeded = jobs.get(&key).expect("Discover hf-* partial must seed a paused job");
    let val = seeded.value.lock().unwrap();
    assert_eq!(val["status"], json!("paused"));
    assert_eq!(val["completedBytes"], json!(250));
    assert_eq!(val["totalBytes"], json!(1000));
    assert!(!orphan_staging.exists(), "orphaned staging dir and .part must be cleaned");

    remove_from_browse_register(&ctx, &model_id).unwrap();
    assert!(
        browse_installs::find(&root, &model_id).is_none(),
        "removed Discover model must not remain as a ghost in browse-installs.json"
    );
    let _ = fs::remove_dir_all(&root);
}
