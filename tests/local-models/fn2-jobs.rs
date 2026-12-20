
#[test]
fn governed_model_network_failure_retries_then_installs_and_terminal_job_expires() {
    use crate::HttpStreamResponse;
    use sha2::{Digest, Sha256};
    use std::{
        io::Cursor,
        sync::atomic::{AtomicUsize, Ordering},
        time::{Duration, Instant},
    };
    let bytes = b"retry model fixture".to_vec();
    struct Origin {
        bytes: Vec<u8>,
        calls: AtomicUsize,
    }
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream only")
        }
        fn stream(&self, request: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            assert!(
                request.timeout_ms <= 45 * 60 * 1000,
                "model attempt lost the original 45 minute job deadline"
            );
            if self.calls.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err(TransportError::Upstream);
            }
            Ok(HttpStreamResponse {
                status: 200,
                headers: BTreeMap::new(),
                reader: Box::new(Cursor::new(self.bytes.clone())),
            })
        }
    }
    let (_d, mut c) = fixture();
    let origin = Arc::new(Origin {
        bytes: bytes.clone(),
        calls: AtomicUsize::new(0),
    });
    c.transport = origin.clone();
    let mut entry = load_catalog().unwrap().remove(0);
    entry.id = "fixture".into();
    entry.tag = "fixture:1".into();
    entry.model_id = "creator-local:fixture".into();
    entry.file = "fixture.gguf".into();
    entry.size_bytes = bytes.len() as u64;
    entry.sha256 = format!("{:x}", Sha256::digest(&bytes));
    entry.download_url = "https://example.test/fixture".into();
    let owner = engine::EngineRuntime::with_retry_delays(vec![Duration::ZERO]);
    owner
        .execute(&c, "pull", Some(&entry), &json!({"modelId":entry.model_id}))
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        let jobs = owner.jobs(&c);
        if jobs[0]["status"] == "succeeded" {
            assert_eq!(jobs[0]["percent"], 100);
            break;
        }
        assert!(Instant::now() < deadline, "jobs {jobs:?}");
        std::thread::yield_now()
    }
    assert_eq!(origin.calls.load(Ordering::SeqCst), 2);
    c.now_ms += 603001;
    assert!(owner.jobs(&c).is_empty());
}

#[test]
fn n10_r10_09_a_paused_download_is_offered_again_after_restart() {
    let (_d, c) = fixture();
    let entry = load_catalog().unwrap().remove(0);
    let partial = codevalanche_engine_control::transfer::staging_partial_path(&model_store(&c).unwrap(), &entry);
    std::fs::create_dir_all(partial.parent().unwrap()).unwrap();
    std::fs::write(&partial, vec![7u8; 4096]).unwrap();
    // A fresh owner is what the app has after a restart: no job in memory.
    let owner = engine::EngineRuntime::new();
    let jobs = owner.jobs(&c);
    let job = jobs.iter().find(|j| j["modelId"] == entry.model_id.as_str()).expect("paused job rebuilt from the partial");
    assert_eq!(job["status"], "paused");
    assert_eq!(job["completedBytes"], 4096);
    assert_eq!(job["resumable"], true);
    assert!(job["finishedAt"].is_null(), "a paused job stays listed");
    assert_eq!(owner.jobs(&c).len(), jobs.len(), "seeded once, not duplicated");
}
