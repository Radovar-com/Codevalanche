fn fn2_remove_entry(bytes: &[u8]) -> codevalanche_engine_control::catalog::CatalogEntry {
    use sha2::{Digest, Sha256};
    let mut entry = load_catalog().unwrap().remove(0);
    entry.id = "remove-fixture".into();
    entry.tag = "remove-fixture:1".into();
    entry.model_id = "creator-local:remove-fixture".into();
    entry.file = "model.gguf".into();
    entry.size_bytes = bytes.len() as u64;
    entry.sha256 = format!("{:x}", Sha256::digest(bytes));
    entry.download_url = "https://example.test/model".into();
    entry
}
fn fn2_old_remove_file(
    c: &Context,
    entry: &codevalanche_engine_control::catalog::CatalogEntry,
) -> std::path::PathBuf {
    let file = model_store(c).unwrap().join(&entry.id).join(&entry.file);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(&file, b"previous installed artifact").unwrap();
    file
}
#[test]
fn remove_refuses_a_queued_native_download_before_any_worker_io() {
    use crate::HttpStreamResponse;
    use std::{
        io::Cursor,
        sync::{Condvar, Mutex},
    };
    struct Origin(Vec<u8>);
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream only")
        }
        fn stream(&self, _: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            Ok(HttpStreamResponse {
                status: 200,
                headers: BTreeMap::new(),
                reader: Box::new(Cursor::new(self.0.clone())),
            })
        }
    }
    let (_d, mut c) = fixture();
    let bytes = fn2_discovery_gguf();
    let entry = fn2_remove_entry(&bytes);
    let old = fn2_old_remove_file(&c, &entry);
    c.transport = Arc::new(Origin(bytes));
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let owner = engine::EngineRuntime::with_queued_start_gate(gate.clone());
    owner
        .execute(&c, "pull", Some(&entry), &json!({"modelId":entry.model_id}))
        .unwrap();
    assert_eq!(owner.jobs(&c)[0]["status"], "queued");
    let result = owner.execute(
        &c,
        "remove",
        Some(&entry),
        &json!({"modelId":entry.model_id}),
    );
    let preserved = old.exists();
    *gate.0.lock().unwrap() = true;
    gate.1.notify_all();
    fn2_wait_job(&owner, &c, "succeeded");
    assert_eq!(result.unwrap_err().code, "model_download_in_progress");
    assert!(preserved);
}
#[test]
fn remove_refuses_a_running_native_update_until_verified_publication() {
    use crate::HttpStreamResponse;
    use std::{
        io::Cursor,
        sync::{mpsc, Mutex},
        time::Duration,
    };
    struct Origin {
        bytes: Vec<u8>,
        started: mpsc::Sender<()>,
        release: Mutex<mpsc::Receiver<()>>,
    }
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream only")
        }
        fn stream(&self, _: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            self.started.send(()).unwrap();
            self.release
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(3))
                .unwrap();
            Ok(HttpStreamResponse {
                status: 200,
                headers: BTreeMap::new(),
                reader: Box::new(Cursor::new(self.bytes.clone())),
            })
        }
    }
    let (_d, mut c) = fixture();
    let bytes = fn2_discovery_gguf();
    let entry = fn2_remove_entry(&bytes);
    let old = fn2_old_remove_file(&c, &entry);
    let (tx, rx) = mpsc::channel();
    let (release, wait) = mpsc::channel();
    c.transport = Arc::new(Origin {
        bytes,
        started: tx,
        release: Mutex::new(wait),
    });
    let owner = engine::EngineRuntime::new();
    owner
        .execute(
            &c,
            "update",
            Some(&entry),
            &json!({"modelId":entry.model_id}),
        )
        .unwrap();
    rx.recv_timeout(Duration::from_secs(3)).unwrap();
    let result = owner.execute(
        &c,
        "remove",
        Some(&entry),
        &json!({"modelId":entry.model_id}),
    );
    let preserved = old.exists();
    release.send(()).unwrap();
    fn2_wait_job(&owner, &c, "succeeded");
    assert_eq!(result.unwrap_err().code, "model_download_in_progress");
    assert!(preserved);
}
#[test]
fn remove_refuses_native_retry_wait_and_releases_only_after_cancelled_worker_settles() {
    use std::time::{Duration, Instant};
    struct Offline;
    impl HttpTransport for Offline {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            Err(TransportError::Upstream)
        }
    }
    let (_d, mut c) = fixture();
    c.transport = Arc::new(Offline);
    let entry = fn2_remove_entry(&fn2_discovery_gguf());
    let old = fn2_old_remove_file(&c, &entry);
    let owner = engine::EngineRuntime::with_retry_delays(vec![Duration::from_secs(60)]);
    owner
        .execute(&c, "pull", Some(&entry), &json!({"modelId":entry.model_id}))
        .unwrap();
    let until = Instant::now() + Duration::from_secs(3);
    loop {
        let jobs = owner.jobs(&c);
        if jobs[0]["status"] == "queued"
            && jobs[0]["message"].as_str().unwrap().contains("retrying")
        {
            break;
        }
        assert!(Instant::now() < until);
        std::thread::yield_now()
    }
    let result = owner.execute(
        &c,
        "remove",
        Some(&entry),
        &json!({"modelId":entry.model_id}),
    );
    let preserved = old.exists();
    owner
        .execute(
            &c,
            "cancel",
            Some(&entry),
            &json!({"modelId":entry.model_id}),
        )
        .unwrap();
    while owner.download_in_progress(&c, &entry.model_id) {
        assert!(Instant::now() < until);
        std::thread::yield_now()
    }
    assert_eq!(result.unwrap_err().code, "model_download_in_progress");
    assert!(preserved);
    assert!(owner
        .execute(
            &c,
            "remove",
            Some(&entry),
            &json!({"modelId":entry.model_id})
        )
        .is_ok());
    assert!(!old.exists());
}
