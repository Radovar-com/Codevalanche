mod common;
use base64::{engine::general_purpose::STANDARD, Engine};
use common::*;
use creator_native_updates::{
    HttpRequest, HttpResponse, HttpTransport, InstallerFilesConfig, NativeUpdateService,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256, Sha512};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::Cursor,
    sync::{Arc, Mutex},
};

#[test]
fn native_state_and_remote_feature_subscribers_receive_transitions_and_drop_unsubscribes() {
    let root = Root::new();
    let (service, transport) = service(&root, body());
    let events = Arc::new(Mutex::new(vec![]));
    let output = events.clone();
    let subscription = service.subscribe(Arc::new(move |state| {
        output.lock().unwrap().push(state);
    }));
    service.check();
    service.download();
    service.settle();
    assert!(events
        .lock()
        .unwrap()
        .iter()
        .any(|value: &Value| value["status"] == "ready_to_install"));
    drop(subscription);
    let count = events.lock().unwrap().len();
    service.clear();
    assert_eq!(events.lock().unwrap().len(), count);
    let changes = Arc::new(Mutex::new(vec![]));
    let output = changes.clone();
    let _remote = service.subscribe_remote_features(Arc::new(move |state| {
        output.lock().unwrap().push(state);
    }));
    let mut document = body();
    document["remoteFeatures"] =
        json!({"computerUse":"disabled","trayIcon":"disabled","issuedAt":"2026-10-28T11:00:00Z"});
    *transport.document.lock().unwrap() = sign(document).0;
    service.check();
    assert!(service.is_feature_disabled("computerUse"));
    assert!(service.is_feature_disabled("trayIcon"));
    assert!(!service.is_feature_disabled("notKnown"));
    assert_eq!(changes.lock().unwrap().len(), 1);
    assert_eq!(service.remote_features_json()["source"], "feed");
}

struct ChunkTransport {
    feed: Value,
    target: Vec<u8>,
    chunks: HashMap<String, Vec<u8>>,
    requests: Mutex<Vec<String>>,
    corrupt_chunk: bool,
}
impl HttpTransport for ChunkTransport {
    fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
        self.requests.lock().unwrap().push(request.url.clone());
        let mut bytes = if request.url.contains("feed") {
            serde_json::to_vec(&self.feed).unwrap()
        } else if let Some(hash) = request.url.split(".chunks/").nth(1) {
            self.chunks.get(hash).ok_or("missing chunk")?.clone()
        } else {
            self.target.clone()
        };
        if self.corrupt_chunk && request.url.contains(".chunks/") {
            bytes[0] ^= 1;
        }
        Ok(HttpResponse {
            status: 200,
            headers: BTreeMap::from([("content-length".into(), bytes.len().to_string())]),
            body: Box::new(Cursor::new(bytes)),
        })
    }
}
fn chunk_service(
    root: &Root,
    malformed: bool,
    corrupt_chunk: bool,
) -> (Arc<NativeUpdateService>, Arc<ChunkTransport>, Vec<u8>) {
    let first = vec![b'a'; 65536];
    let second = vec![b'b'; 65536];
    let third = vec![b'c'; 1024];
    let target = [first.clone(), second.clone(), third.clone()].concat();
    fs::write(root.0.join("base.exe"), &first).unwrap();
    let mut document = body();
    document["installer"]["sizeBytes"] = json!(target.len());
    document["installer"]["sha512"] = json!(STANDARD.encode(Sha512::digest(&target)));
    let parts = [first, second, third];
    let chunks: HashMap<String, Vec<u8>> = parts
        .iter()
        .map(|bytes| (format!("{:x}", Sha256::digest(bytes)), bytes.clone()))
        .collect();
    document["installerFiles"] = json!({"schema":"codevalanche.installer-files@1","chunkSize":65536,"files":parts.iter().map(|bytes|json!({"sha256":format!("{:x}",Sha256::digest(bytes)),"sizeBytes":bytes.len()})).collect::<Vec<_>>()});
    if malformed {
        document["installerFiles"]["files"][0]["sizeBytes"] = json!(65535);
    }
    let (feed, key) = sign(document);
    let transport = Arc::new(ChunkTransport {
        feed,
        target: target.clone(),
        chunks,
        requests: Mutex::new(vec![]),
        corrupt_chunk,
    });
    let mut configuration = config(root);
    configuration.experimental_installer_files = Some(InstallerFilesConfig {
        enabled: true,
        base_installer_path: root.0.join("base.exe"),
    });
    (
        NativeUpdateService::new_for_test(configuration, vec![key], transport.clone()),
        transport,
        target,
    )
}
#[test]
fn signed_installer_files_reuses_base_and_downloads_only_missing_chunks_before_sha512_publication()
{
    let root = Root::new();
    let (service, transport, target) = chunk_service(&root, false, false);
    assert!(service.check().ok);
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "ready_to_install");
    assert_eq!(
        fs::read(root.0.join("updates/1.2.0/Creator Setup.exe")).unwrap(),
        target
    );
    let requests = transport.requests.lock().unwrap();
    assert_eq!(
        requests
            .iter()
            .filter(|url| url.contains(".chunks/"))
            .count(),
        2
    );
    assert!(!requests
        .iter()
        .any(|url| url == "https://cdn.example/Creator.exe"));
}
#[test]
fn malformed_or_corrupt_installer_files_falls_back_to_verified_full_installer() {
    for (malformed, corrupt) in [(true, false), (false, true)] {
        let root = Root::new();
        let (service, transport, target) = chunk_service(&root, malformed, corrupt);
        assert!(service.check().ok);
        assert!(service.download().ok);
        service.settle();
        assert_eq!(service.snapshot()["status"], "ready_to_install");
        assert_eq!(
            fs::read(root.0.join("updates/1.2.0/Creator Setup.exe")).unwrap(),
            target
        );
        assert!(transport
            .requests
            .lock()
            .unwrap()
            .iter()
            .any(|url| url == "https://cdn.example/Creator.exe"));
    }
}

#[test]
fn pausing_during_reconstruction_never_starts_full_installer_fallback() {
    let root = Root::new();
    let (service, transport, _) = chunk_service(&root, false, false);
    let weak = Arc::downgrade(&service);
    let _subscription = service.subscribe(Arc::new(move |state| {
        if state["status"] == "downloading" && state["bytesDownloaded"].as_u64().unwrap_or(0) > 0 {
            if let Some(service) = weak.upgrade() {
                service.pause();
            }
        }
    }));
    assert!(service.check().ok);
    assert!(service.download().ok);
    service.settle();
    assert_eq!(service.snapshot()["status"], "paused");
    assert!(!transport
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|url| url == "https://cdn.example/Creator.exe"));
    let entries: Vec<_> = fs::read_dir(root.0.join("updates/1.2.0"))
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert!(!entries
        .iter()
        .any(|name| name.to_string_lossy().starts_with(".installer-files-")));
}

#[test]
fn native_remote_switch_stays_applied_when_compatible_state_file_cannot_be_written() {
    let root = Root::new();
    fs::create_dir(root.0.join("remote-kill-switch.json")).unwrap();
    let mut document = body();
    document["remoteFeatures"] = json!({"trayIcon":"disabled","issuedAt":"2026-10-28T11:00:00Z"});
    let (service, _) = service(&root, document);
    let changes = Arc::new(Mutex::new(0));
    let output = changes.clone();
    let _subscription =
        service.subscribe_remote_features(Arc::new(move |_| *output.lock().unwrap() += 1));
    assert!(service.is_feature_disabled("computerUse"));
    assert!(service.check().ok);
    assert!(service.is_feature_disabled("trayIcon"));
    assert_eq!(*changes.lock().unwrap(), 1);
    assert_eq!(service.remote_features_json()["source"], "feed");
}
