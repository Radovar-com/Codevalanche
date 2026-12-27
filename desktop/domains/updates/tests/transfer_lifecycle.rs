mod common;
use common::*;
use creator_native_updates::{HttpRequest, HttpResponse, HttpTransport, NativeUpdateService};
use serde_json::json;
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

/// Eight bytes, then the connection drops.
struct DroppedConnection(Arc<MemoryTransport>);
impl HttpTransport for DroppedConnection {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        struct Reset;
        impl Read for Reset {
            fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
                Err(io::ErrorKind::ConnectionReset.into())
            }
        }
        let artifact = !request.url.contains("feed");
        let mut response = self.0.get(request)?;
        if artifact {
            response.body = Box::new(response.body.take(8).chain(Reset));
        }
        Ok(response)
    }
}

/// Both leave a partial and read "paused" at the next check. Only one of them
/// was asked for: the automatic download may finish the other.
#[test]
fn a_pause_the_person_asked_for_is_told_apart_from_an_interrupted_download() {
    let root = Root::new();
    let (doc, key) = sign(body());
    let restarted = |transport: Arc<dyn HttpTransport>| {
        NativeUpdateService::new_for_test(config(&root), vec![key.clone()], transport)
    };
    let (service, entered, release) = gated(&root);
    assert!(service.check().ok);
    assert!(service.download().ok);
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(service.pause().ok);
    assert!(service.snapshot().get("downloadInterrupted").is_none());
    // The connection is stalled, so the transfer has not seen the pause yet,
    // and the app may be closed right now.
    let after_quitting = || {
        let service = restarted(MemoryTransport::new(doc.clone()));
        assert!(service.check().ok);
        service.snapshot()
    };
    let snapshot = after_quitting();
    assert_eq!(snapshot["status"], "paused");
    assert!(
        snapshot.get("downloadInterrupted").is_none(),
        "a pause counts from the moment it is pressed"
    );
    release.send(()).unwrap();
    service.settle();
    assert!(
        after_quitting().get("downloadInterrupted").is_none(),
        "a late step of the transfer must not erase the pause"
    );
    drop(service);

    let base = MemoryTransport::new(doc.clone());
    let service = restarted(base.clone());
    assert!(service.check().ok);
    assert_eq!(service.snapshot()["status"], "paused");
    assert!(
        service.snapshot().get("downloadInterrupted").is_none(),
        "the pause outlives the app"
    );
    drop(service);

    // Resumed by the person, then the connection drops and the app is closed.
    let service = restarted(Arc::new(DroppedConnection(base.clone())));
    assert!(service.check().ok);
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "failed");
    drop(service);

    let service = restarted(base.clone());
    assert!(service.check().ok);
    assert_eq!(service.snapshot()["status"], "paused");
    assert_eq!(
        service.snapshot()["downloadInterrupted"], true,
        "an interrupted download was not paused by anyone"
    );

    // Pressed before the transfer took its first step: still a pause.
    assert!(service.download().ok);
    let paused = service.pause().ok;
    service.settle();
    drop(service);
    let service = restarted(base);
    assert!(service.check().ok);
    assert!(!paused || service.snapshot().get("downloadInterrupted").is_none());
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install");
}

#[test]
fn a_pause_is_recorded_when_it_is_pressed_not_when_the_transfer_notices() {
    let root = Root::new();
    let (service, entered, release) = gated(&root);
    assert!(service.check().ok);
    assert!(service.download().ok);
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(service.pause().ok);
    let record = fs::read(root.0.join("updates/update-person-stop.json"))
        .expect("the pause is on disk while the connection is still stalled");
    let record: serde_json::Value = serde_json::from_slice(&record).unwrap();
    assert_eq!(record, serde_json::json!({"version":"1.2.0","stop":"paused"}));
    release.send(()).unwrap();
    service.settle();
    assert_eq!(service.snapshot()["status"], "paused");
}

/// Versions before the record kept only the phase beside the partial.
#[test]
fn a_pause_made_by_an_earlier_version_of_the_app_is_kept() {
    let root = Root::new();
    let (doc, key) = sign(body());
    let dir = root.0.join("updates/1.2.0");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("installer.part"), &PAYLOAD[..8]).unwrap();
    fs::write(dir.join("download.json"), r#"{"phase":"paused"}"#).unwrap();
    let service =
        NativeUpdateService::new_for_test(config(&root), vec![key], MemoryTransport::new(doc));
    assert!(service.check().ok);
    assert_eq!(service.snapshot()["status"], "paused");
    assert!(service.snapshot().get("downloadInterrupted").is_none());
}

#[test]
fn a_cancelled_version_stays_cancelled_until_the_person_asks_or_a_newer_one_appears() {
    let root = Root::new();
    let (doc, key) = sign(body());
    let restarted = |doc: &serde_json::Value| {
        let transport = MemoryTransport::new(doc.clone());
        let service = NativeUpdateService::new_for_test(config(&root), vec![key.clone()], transport);
        assert!(service.check().ok);
        service
    };
    let (service, entered, release) = gated(&root);
    assert!(service.check().ok);
    assert!(service.download().ok);
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    let cancel = service.clone();
    let waiter = std::thread::spawn(move || cancel.cancel());
    release.send(()).unwrap();
    assert!(waiter.join().unwrap().ok);
    assert_eq!(service.snapshot()["status"], "available");
    assert_eq!(service.snapshot()["downloadCancelled"], true);
    drop(service);

    let service = restarted(&doc);
    assert_eq!(service.snapshot()["status"], "available");
    assert_eq!(service.snapshot()["downloadCancelled"], true, "after a restart");

    let mut newer = body();
    newer["version"] = serde_json::json!("1.3.0");
    newer["issuedAt"] = serde_json::json!("2026-10-29T10:00:00Z");
    let other = Root::new();
    fs::create_dir_all(other.0.join("updates")).unwrap();
    let record = "updates/update-person-stop.json";
    fs::copy(root.0.join(record), other.0.join(record)).unwrap();
    let next = NativeUpdateService::new_for_test(
        config(&other),
        vec![key.clone()],
        MemoryTransport::new(sign(newer).0),
    );
    assert!(next.check().ok);
    assert_eq!(next.snapshot()["latestVersion"], "1.3.0");
    assert!(next.snapshot().get("downloadCancelled").is_none(), "a newer version");

    // The person asks for it.
    assert!(service.download().ok);
    assert!(service.snapshot().get("downloadCancelled").is_none());
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install");
    drop(service);
    assert!(restarted(&doc).snapshot().get("downloadCancelled").is_none());
}

/// L43: the automatic download had decided to go on before the person pressed Pause or Cancel, and asked after it.
#[test]
fn an_automatic_download_decided_before_a_pause_or_a_cancel_does_not_undo_it() {
    for (cancelled, status) in [(false, "paused"), (true, "available")] {
        let root = Root::new();
        let (service, entered, release) = gated(&root);
        assert!(service.check().ok);
        let automatic = json!({"action":"download","automatic":true});
        assert_eq!(service.handle_download("POST", &automatic).0, 202, "nobody stopped it");
        entered.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(service.pause().ok);
        release.send(()).unwrap();
        service.settle();
        if cancelled {
            assert!(service.cancel().ok);
        }
        assert_eq!(service.snapshot()["status"], status);

        let (code, late) = service.handle_download("POST", &automatic);
        assert_eq!((code, &late["error"]), (409, &json!("no_update_candidate")), "{status}");
        service.settle();
        assert_eq!(service.snapshot()["status"], status);

        // The person's own click still starts it.
        assert_eq!(service.handle_download("POST", &json!({"action":"download"})).0, 202, "{status}");
        service.settle();
        assert_eq!(service.snapshot()["status"], "ready_to_install", "{status}");
    }
}
