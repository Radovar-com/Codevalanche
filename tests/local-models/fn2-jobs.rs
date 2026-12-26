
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

/// Wi-Fi dropping, the PC sleeping or the origin closing early ends the body, not the request. The download used to
/// stop at "Download failed"; it goes on from the bytes it has, however many times the line drops on a big file.
#[test]
fn a_connection_lost_during_the_file_goes_on_from_the_bytes_it_has() {
    use crate::HttpStreamResponse;
    use sha2::{Digest, Sha256};
    use std::io::{Cursor, Error, ErrorKind, Read};
    use std::time::{Duration, Instant};
    struct Dropping {
        bytes: Cursor<Vec<u8>>,
        end: Option<(ErrorKind, &'static str)>,
    }
    impl Read for Dropping {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            match (self.bytes.read(out)?, self.end) {
                (0, Some((kind, words))) => Err(Error::new(kind, words)),
                (count, _) => Ok(count),
            }
        }
    }
    struct Origin {
        bytes: Vec<u8>,
        starts: Mutex<Vec<usize>>,
        dead: bool,
    }
    impl HttpTransport for Origin {
        fn execute(&self, _: HttpRequest) -> Result<HttpResponse, TransportError> {
            panic!("stream only")
        }
        fn stream(&self, request: HttpRequest) -> Result<HttpStreamResponse, TransportError> {
            let start: usize = request.headers.get("range").map_or(0, |r| r["bytes=".len()..r.len() - 1].parse().unwrap());
            let mut starts = self.starts.lock().unwrap();
            starts.push(start);
            let total = self.bytes.len();
            let (sent, end) = match (self.dead, starts.len()) {
                (true, 1) => (5, Some((ErrorKind::UnexpectedEof, "response body closed before all bytes were read"))),
                (true, _) => (0, Some((ErrorKind::UnexpectedEof, "response body closed before all bytes were read"))),
                (_, 1) => (5, Some((ErrorKind::UnexpectedEof, "response body closed before all bytes were read"))),
                (_, 2) => (5, Some((ErrorKind::ConnectionReset, "O conexiune existentă a fost închisă forțat de gazda la distanță. (os error 10054)"))),
                (_, 3) => (3, None),
                _ => (total - start, None),
            };
            Ok(HttpStreamResponse {
                status: if start == 0 { 200 } else { 206 },
                headers: if start == 0 { BTreeMap::new() } else { BTreeMap::from([("content-range".into(), format!("bytes {start}-{}/{total}", total - 1))]) },
                reader: Box::new(Dropping { bytes: Cursor::new(self.bytes[start..start + sent].to_vec()), end }),
            })
        }
    }
    for (dead, status, starts) in [(false, "succeeded", vec![0, 5, 10, 13]), (true, "failed", vec![0, 5])] {
        let bytes = b"a model fixture that arrives in pieces".to_vec();
        let (_d, mut c) = fixture();
        let origin = Arc::new(Origin { bytes: bytes.clone(), starts: Mutex::new(vec![]), dead });
        c.transport = origin.clone();
        let mut entry = load_catalog().unwrap().remove(0);
        entry.id = "dropping".into();
        entry.tag = "dropping:1".into();
        entry.model_id = "creator-local:dropping".into();
        entry.file = "dropping.gguf".into();
        entry.size_bytes = bytes.len() as u64;
        entry.sha256 = format!("{:x}", Sha256::digest(&bytes));
        entry.download_url = "https://example.test/dropping".into();
        entry.extra_parts.clear();
        let owner = engine::EngineRuntime::with_retry_delays(vec![Duration::ZERO]);
        owner.execute(&c, "pull", Some(&entry), &json!({"modelId":entry.model_id})).unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !["succeeded", "failed"].contains(&owner.jobs(&c)[0]["status"].as_str().unwrap_or("")) {
            assert!(Instant::now() < deadline);
            std::thread::yield_now();
        }
        assert_eq!((owner.jobs(&c)[0]["status"].as_str().unwrap(), origin.starts.lock().unwrap().clone()), (status, starts), "{:?}", owner.jobs(&c));
    }
}
