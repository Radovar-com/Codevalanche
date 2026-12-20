mod common;
use common::*;
use creator_native_updates::{HttpRequest, HttpResponse, HttpTransport, NativeUpdateService};
use std::{
    fs,
    io::{self, Cursor, Read},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};

struct GateReader {
    bytes: Cursor<Vec<u8>>,
    entered: Option<mpsc::Sender<()>>,
    release: mpsc::Receiver<()>,
}
impl Read for GateReader {
    fn read(&mut self, output: &mut [u8]) -> io::Result<usize> {
        if self.bytes.position() >= 8 {
            if let Some(entered) = self.entered.take() {
                entered.send(()).unwrap();
                self.release.recv_timeout(Duration::from_secs(10)).unwrap();
            }
        }
        let count = output.len().min(8);
        self.bytes.read(&mut output[..count])
    }
}
struct GateTransport {
    base: Arc<MemoryTransport>,
    entered: Mutex<Option<mpsc::Sender<()>>>,
    release: Mutex<Option<mpsc::Receiver<()>>>,
}
impl HttpTransport for GateTransport {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        let artifact = !request.url.contains("feed");
        let mut response = self.base.get(request)?;
        if artifact {
            if let Some(entered) = self.entered.lock().unwrap().take() {
                response.body = Box::new(GateReader {
                    bytes: Cursor::new(PAYLOAD.to_vec()),
                    entered: Some(entered),
                    release: self.release.lock().unwrap().take().unwrap(),
                });
            }
        }
        Ok(response)
    }
}
fn gated(
    root: &Root,
) -> (
    Arc<NativeUpdateService>,
    mpsc::Receiver<()>,
    mpsc::Sender<()>,
) {
    let (doc, key) = sign(body());
    let (entered_tx, entered_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let transport = Arc::new(GateTransport {
        base: MemoryTransport::new(doc),
        entered: Mutex::new(Some(entered_tx)),
        release: Mutex::new(Some(release_rx)),
    });
    (
        NativeUpdateService::new_for_test(config(root), vec![key], transport),
        entered_rx,
        release_tx,
    )
}

#[test]
fn pause_keeps_real_prefix_resume_verifies_complete_bytes_and_controls_share_one_job() {
    let root = Root::new();
    let (service, entered, release) = gated(&root);
    assert!(service.check().ok);
    assert!(service.download().ok);
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(
        service.download().error.as_deref(),
        Some("update_download_already_running")
    );
    assert_eq!(
        service.check().error.as_deref(),
        Some("update_download_already_running")
    );
    assert_eq!(
        service.clear().error.as_deref(),
        Some("update_download_already_running")
    );
    assert!(service.pause().ok);
    release.send(()).unwrap();
    service.settle();
    assert_eq!(service.snapshot()["status"], "paused");
    let partial = root.0.join("updates/1.2.0/installer.part");
    let bytes = fs::read(&partial).unwrap();
    assert!(!bytes.is_empty() && bytes.len() < PAYLOAD.len());
    assert!(PAYLOAD.starts_with(&bytes));
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install");
    assert_eq!(service.snapshot()["resumed"], true);
    assert_eq!(
        fs::read(root.0.join("updates/1.2.0/Creator Setup.exe")).unwrap(),
        PAYLOAD
    );
}

#[test]
fn cancel_waits_for_writer_before_removing_partial_then_same_instance_can_restart() {
    let root = Root::new();
    let (service, entered, release) = gated(&root);
    assert!(service.check().ok);
    assert!(service.download().ok);
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let cancel = service.clone();
    let waiter = std::thread::spawn(move || cancel.cancel());
    release.send(()).unwrap();
    assert!(waiter.join().unwrap().ok);
    assert_eq!(service.snapshot()["status"], "available");
    assert!(!root.0.join("updates/1.2.0/installer.part").exists());
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install");
}

#[test]
fn wrong_bytes_with_correct_size_never_publish_installer() {
    let root = Root::new();
    let (doc, key) = sign(body());
    let mut transport = MemoryTransport {
        document: Mutex::new(doc),
        requests: Mutex::new(vec![]),
        payload: PAYLOAD.to_vec(),
    };
    transport.payload[0] ^= 1;
    let service = NativeUpdateService::new_for_test(config(&root), vec![key], Arc::new(transport));
    assert!(service.check().ok);
    assert!(service.download().ok);
    service.settle();
    assert_eq!(
        service.snapshot()["failureCode"],
        "update_checksum_mismatch"
    );
    assert_eq!(service.snapshot()["status"], "recovery-required");
    assert!(!root.0.join("updates/1.2.0/Creator Setup.exe").exists());
}

/// What a real server answers a range past the end: 416.
struct RangeEnd(Arc<MemoryTransport>);
impl HttpTransport for RangeEnd {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        let past_end = request.headers.get("Range").is_some_and(|r| r == &format!("bytes={}-", PAYLOAD.len()));
        if past_end {
            self.0.requests.lock().unwrap().push(request);
            return Ok(HttpResponse { status: 416, headers: Default::default(), body: Box::new(Cursor::new(vec![])) });
        }
        self.0.get(request)
    }
}

/// 1.1.70 Astra #16: resuming a download whose bytes are all already kept
/// checks them and finishes, instead of failing on the server's 416.
#[test]
fn n10_r9_16_a_fully_downloaded_partial_finishes_without_a_range_past_the_end() {
    let root = Root::new();
    let (doc, key) = sign(body());
    let base = MemoryTransport::new(doc);
    let service = NativeUpdateService::new_for_test(config(&root), vec![key], Arc::new(RangeEnd(base.clone())));
    assert!(service.check().ok);
    let dir = root.0.join("updates/1.2.0");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("installer.part"), PAYLOAD).unwrap();
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install", "{}", service.snapshot());
    assert_eq!(fs::read(dir.join("Creator Setup.exe")).unwrap(), PAYLOAD);
    assert!(base.requests.lock().unwrap().iter().all(|r| r.headers.get("Range").is_none()), "no range past the end was asked");
}
