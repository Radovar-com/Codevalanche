//! Offline test harness. Only the test binary has the disposable trust and
//! write fault. The harness never executes the downloaded installer.
use crate::{FeedAuthority, NativeHttpsTransport, NativeUpdateService, UpdateConfig};
use serde_json::Value;
use std::{
    cell::Cell,
    fs,
    io::{self, ErrorKind},
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

thread_local! {
    static FULL: Cell<bool> = const { Cell::new(false) };
    static LIMITED: std::cell::RefCell<Option<std::path::PathBuf>> = const { std::cell::RefCell::new(None) };
}

pub(super) fn before_write() -> io::Result<()> {
    if LIMITED.with(|path| path.borrow().as_ref().is_some_and(|p| p.exists())) {
        return Err(ErrorKind::StorageFull.into());
    }
    if FULL.with(|full| full.replace(false)) {
        eprintln!("STORAGE_FULL_INJECTED");
        return Err(ErrorKind::StorageFull.into());
    }
    Ok(())
}

#[test]
fn a_full_volume_aborts_the_assembly_write() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
    let mut read_only = fs::File::open(path).unwrap();
    FULL.with(|full| full.set(true));
    let failure = super::write_part(&mut read_only, b"").unwrap_err();
    assert_eq!(failure.kind(), ErrorKind::StorageFull);
    assert!(before_write().is_ok());
}

#[path = "../../tests/common/mod.rs"]
mod common;

#[test]
fn v2_persistent_pressure_must_be_relieved_before_the_full_request() {
    use crate::{HttpRequest, HttpResponse, HttpTransport};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use sha2::{Digest, Sha256, Sha512};
    use std::{collections::BTreeMap, io::Cursor, sync::atomic::AtomicUsize};

    struct Origin {
        feed: Vec<u8>,
        target: Vec<u8>,
        requests: AtomicUsize,
        blocked: AtomicUsize,
    }
    impl HttpTransport for Origin {
        fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
            let bytes = if request.url.contains("feed") {
                self.feed.clone()
            } else {
                assert!(!request.headers.contains_key("Range"));
                self.requests.fetch_add(1, Ordering::SeqCst);
                // The whole-file path cannot make progress on this volume
                // either. The fault lasts exactly as long as the extra copy.
                if before_write().is_err() {
                    self.blocked.fetch_add(1, Ordering::SeqCst);
                    return Err("update_transport_failed".into());
                }
                self.target.clone()
            };
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: Box::new(Cursor::new(bytes)),
            })
        }
    }
    let root = common::Root::new();
    let stage = root.0.join("updates");
    let base = stage.join("1.0.0/Old.exe");
    let record = stage.join("1.0.0/download.json");
    fs::create_dir_all(base.parent().unwrap()).unwrap();
    fs::write(&base, common::PAYLOAD).unwrap();
    let metadata = json!({"version":"1.0.0","phase":"ready_to_install","fileName":"Old.exe"});
    fs::write(&record, metadata.to_string()).unwrap();
    let target = common::PAYLOAD.repeat(2);
    let mut offer = common::body();
    offer["installer"]["sizeBytes"] = json!(target.len());
    offer["installer"]["sha512"] = json!(STANDARD.encode(Sha512::digest(&target)));
    let part = json!([
        common::PAYLOAD.len(),
        STANDARD.encode(Sha256::digest(common::PAYLOAD))
    ]);
    offer["installerFiles"] =
        json!({"schema":"codevalanche.installer-files@2","parts":[part,part]});
    let (doc, key) = common::sign(offer);
    let transport = Arc::new(Origin {
        feed: serde_json::to_vec(&doc).unwrap(),
        target,
        requests: AtomicUsize::new(0),
        blocked: AtomicUsize::new(0),
    });
    let mut config = UpdateConfig::new(stage.clone(), "1.0.0");
    config.feed = Some(FeedAuthority::new(
        "https://updates.example/feed-stable.json",
        "stable",
        None,
    ));
    config.small_updates = true;
    let service = NativeUpdateService::new_for_test(config, vec![key], transport.clone());
    let old = base.clone();
    let _subscription = service.subscribe(Arc::new(move |state| {
        if state["status"] == "downloading" && state["bytesDownloaded"] == common::PAYLOAD.len() {
            LIMITED.with(|path| *path.borrow_mut() = Some(old.clone()));
        }
    }));
    assert!(service.check().ok);
    for _ in 0..2 {
        assert!(service.download().ok);
        service.settle();
        if service.snapshot()["status"] == "ready_to_install" {
            break;
        }
    }
    assert_eq!(transport.blocked.load(Ordering::SeqCst), 0);
    assert_eq!(transport.requests.load(Ordering::SeqCst), 1);
    assert_eq!(service.snapshot()["status"], "ready_to_install");
    assert!(!base.exists());
    assert_eq!(fs::read_to_string(record).unwrap(), metadata.to_string());
    assert_eq!(
        fs::read(stage.join("1.2.0/Creator Setup.exe")).unwrap(),
        transport.target
    );
}

/// The whole-file path is reached for many reasons besides local pressure (no
/// part list, a refused range). It must not stay blocked by the cached copy.
#[test]
fn the_ordinary_transfer_releases_the_base_when_the_volume_is_full() {
    use crate::{HttpRequest, HttpResponse, HttpTransport};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use sha2::{Digest, Sha512};
    use std::{collections::BTreeMap, io::Cursor, path::PathBuf};

    struct Origin {
        feed: Vec<u8>,
        target: Vec<u8>,
        base: PathBuf,
    }
    impl HttpTransport for Origin {
        fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
            let bytes = if request.url.contains("feed") {
                self.feed.clone()
            } else {
                // From here on the volume is full for as long as the base exists.
                LIMITED.with(|path| *path.borrow_mut() = Some(self.base.clone()));
                self.target.clone()
            };
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: Box::new(Cursor::new(bytes)),
            })
        }
    }
    for enabled in [true, false] {
        let root = common::Root::new();
        let stage = root.0.join("updates");
        // With the option off the service owns no base and must not touch one:
        // this copy sits outside the staging area, so the sweep keeps it too.
        let base = if enabled {
            stage.join("1.0.0/Old.exe")
        } else {
            root.0.join("elsewhere/Old.exe")
        };
        fs::create_dir_all(base.parent().unwrap()).unwrap();
        fs::write(&base, common::PAYLOAD).unwrap();
        let metadata = json!({"version":"1.0.0","phase":"ready_to_install","fileName":"Old.exe"});
        fs::write(base.with_file_name("download.json"), metadata.to_string()).unwrap();
        let target = common::PAYLOAD.repeat(2);
        let mut offer = common::body();
        offer["installer"]["sizeBytes"] = json!(target.len());
        offer["installer"]["sha512"] = json!(STANDARD.encode(Sha512::digest(&target)));
        let (doc, key) = common::sign(offer);
        let mut config = UpdateConfig::new(stage.clone(), "1.0.0");
        config.feed = Some(FeedAuthority::new(
            "https://updates.example/feed-stable.json",
            "stable",
            None,
        ));
        config.small_updates = enabled;
        let service = NativeUpdateService::new_for_test(
            config,
            vec![key],
            Arc::new(Origin {
                feed: serde_json::to_vec(&doc).unwrap(),
                target: target.clone(),
                base: base.clone(),
            }),
        );
        assert!(service.check().ok);
        assert!(service.download().ok);
        service.settle();
        assert_eq!(base.exists(), !enabled);
        if enabled {
            assert_eq!(service.snapshot()["status"], "ready_to_install");
            assert_eq!(
                fs::read(stage.join("1.2.0/Creator Setup.exe")).unwrap(),
                target
            );
        } else {
            assert_eq!(service.snapshot()["status"], "failed");
        }
    }
}

thread_local! {
    static MARKER_FAILURE: Cell<Option<ErrorKind>> = const { Cell::new(None) };
}

pub(super) fn before_retry_marker() -> io::Result<()> {
    match MARKER_FAILURE.with(Cell::take) {
        Some(kind) => Err(kind.into()),
        None => Ok(()),
    }
}

#[test]
fn v2_only_local_retry_marker_pressure_releases_the_base_before_fallback() {
    check_retry_marker(Some(ErrorKind::StorageFull), 1, false);
    check_retry_marker(Some(ErrorKind::QuotaExceeded), 1, false);
    check_retry_marker(Some(ErrorKind::PermissionDenied), 1, true);
    check_retry_marker(None, 2, true);
}

fn check_retry_marker(failure: Option<ErrorKind>, expected_ranges: usize, keep_base: bool) {
    use crate::{HttpRequest, HttpResponse, HttpTransport};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use serde_json::json;
    use sha2::{Digest, Sha256, Sha512};
    use std::{collections::BTreeMap, io::Cursor, path::PathBuf, sync::Mutex};

    // Even the same error kind from the response body must never authorize
    // removing a local copy. Only the marker operation below may do that.
    struct BrokenBody(bool);
    impl io::Read for BrokenBody {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            if self.0 {
                Err(ErrorKind::StorageFull.into())
            } else {
                Ok(0)
            }
        }
    }

    struct Origin {
        feed: Vec<u8>,
        target: Vec<u8>,
        base: PathBuf,
        failure: Option<ErrorKind>,
        ranges: Mutex<Vec<String>>,
        base_at_full_request: Mutex<Vec<bool>>,
    }
    impl HttpTransport for Origin {
        fn get(&self, request: HttpRequest) -> Result<HttpResponse, String> {
            let bytes = if request.url.contains("feed") {
                self.feed.clone()
            } else if let Some(range) = request.headers.get("Range") {
                self.ranges.lock().unwrap().push(range.clone());
                MARKER_FAILURE.with(|slot| slot.set(self.failure));
                let start = common::PAYLOAD.len();
                let total = self.target.len();
                let end = total - 1;
                return Ok(HttpResponse {
                    status: 206,
                    headers: BTreeMap::from([
                        (
                            "content-range".into(),
                            format!("bytes {start}-{end}/{total}"),
                        ),
                        ("content-length".into(), (total - start).to_string()),
                    ]),
                    body: Box::new(BrokenBody(self.failure.is_none())),
                });
            } else {
                self.base_at_full_request
                    .lock()
                    .unwrap()
                    .push(self.base.exists());
                self.target.clone()
            };
            Ok(HttpResponse {
                status: 200,
                headers: BTreeMap::new(),
                body: Box::new(Cursor::new(bytes)),
            })
        }
    }

    let root = common::Root::new();
    let stage = root.0.join("updates");
    let base = stage.join("1.0.0/Old.exe");
    let record = base.with_file_name("download.json");
    fs::create_dir_all(base.parent().unwrap()).unwrap();
    fs::write(&base, common::PAYLOAD).unwrap();
    let metadata = json!({"version":"1.0.0","phase":"ready_to_install","fileName":"Old.exe"});
    fs::write(&record, metadata.to_string()).unwrap();

    let fresh = b"new bytes";
    let target = [common::PAYLOAD, &fresh[..]].concat();
    let mut offer = common::body();
    offer["installer"]["sizeBytes"] = json!(target.len());
    offer["installer"]["sha512"] = json!(STANDARD.encode(Sha512::digest(&target)));
    let part = |bytes: &[u8]| json!([bytes.len(), STANDARD.encode(Sha256::digest(bytes))]);
    offer["installerFiles"] = json!({
        "schema":"codevalanche.installer-files@2",
        "parts":[part(common::PAYLOAD), part(fresh)]
    });
    let (doc, key) = common::sign(offer);
    let transport = Arc::new(Origin {
        feed: serde_json::to_vec(&doc).unwrap(),
        target,
        base: base.clone(),
        failure,
        ranges: Mutex::new(Vec::new()),
        base_at_full_request: Mutex::new(Vec::new()),
    });
    let mut config = UpdateConfig::new(stage.clone(), "1.0.0");
    config.feed = Some(FeedAuthority::new(
        "https://updates.example/feed-stable.json",
        "stable",
        None,
    ));
    config.small_updates = true;
    let service = NativeUpdateService::new_for_test(config, vec![key], transport.clone());
    assert!(service.check().ok);
    assert!(service.download().ok);
    service.settle();
    let interval = format!(
        "bytes={}-{}",
        common::PAYLOAD.len(),
        transport.target.len() - 1
    );
    assert_eq!(
        *transport.ranges.lock().unwrap(),
        vec![interval; expected_ranges]
    );
    assert_eq!(
        *transport.base_at_full_request.lock().unwrap(),
        vec![keep_base]
    );
    assert_eq!(service.snapshot()["status"], "ready_to_install");
    assert_eq!(base.exists(), keep_base);
    assert_eq!(fs::read_to_string(record).unwrap(), metadata.to_string());
    assert!(!stage.join("1.2.0/.installer-files-v2").exists());
    assert_eq!(
        fs::read(stage.join("1.2.0/Creator Setup.exe")).unwrap(),
        transport.target
    );
}

#[test]
fn v2_opening_assembly_retains_the_local_cause_without_changing_the_error() {
    let root = common::Root::new();
    let path = root.0.join("assembled");
    for (kind, pressure) in [
        (ErrorKind::PermissionDenied, false),
        (ErrorKind::StorageFull, true),
        (ErrorKind::QuotaExceeded, true),
    ] {
        let no_space = Cell::new(false);
        crate::storage::OPEN_FAILURE.with(|slot| slot.set(Some(kind)));
        let error = super::open_assembly(&path, &no_space).unwrap_err();
        assert_eq!(error, "update_staging_artifact_corrupt");
        assert!(!path.exists());
        assert_eq!(no_space.get(), pressure, "{kind:?}");
    }
    let no_space = Cell::new(false);
    drop(super::open_assembly(&path, &no_space).unwrap());
    assert!(path.is_file());
    assert!(!no_space.get());
}

/// Stdin supplies the UUID of an isolated fixture directory, its local
/// origin port, public test material and a scenario. Run in a child test
/// process so termination exercises the same files on the next launch.
#[test]
#[ignore = "requires a disposable HTTPS origin and two local installers"]
fn loopback_transfer() {
    let input: Value = serde_json::from_reader(io::stdin().lock()).unwrap();
    let id = uuid::Uuid::parse_str(input["id"].as_str().unwrap()).unwrap();
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join(".test-tmp")
        .join(id.to_string());
    crate::storage::validate_ancestors(&root).unwrap();
    assert!(root.is_dir());
    let mode = input["mode"].as_str().unwrap().to_owned();
    let port = u16::try_from(input["port"].as_u64().unwrap()).unwrap();
    let url = format!("https://127.0.0.1:{port}/feed");
    let mut config = UpdateConfig::new(root.join("updates"), "1.1.89");
    config.feed = Some(FeedAuthority::new(url, "stable", None));
    config.small_updates = mode != "full";
    let transport =
        NativeHttpsTransport::for_test_loopback(input["cert"].as_str().unwrap().as_bytes())
            .unwrap();
    let service = NativeUpdateService::new_for_test(
        config,
        vec![input["pem"].as_str().unwrap().into()],
        transport,
    );
    let checked = service.check();
    assert!(checked.ok, "{checked:?}");
    let state = service.snapshot();
    let total = state["totalBytes"].as_u64().unwrap();
    if mode == "restart" {
        assert_eq!(state["status"], "paused");
        assert_eq!(state["downloadInterrupted"], true);
    } else {
        assert_eq!(state["status"], "available");
    }
    let disk = mode == "disk";
    let kill = mode == "kill";
    let acted = Arc::new(AtomicBool::new(false));
    let observed = acted.clone();
    let _subscription = service.subscribe(Arc::new(move |state| {
        let done = state["bytesDownloaded"].as_u64().unwrap_or_default();
        if (disk || kill)
            && state["status"] == "downloading"
            && done >= total / 2
            && done < total
            && root
                .join("updates/1.1.90/.installer-files-v2/assembled")
                .is_file()
            && !observed.swap(true, Ordering::SeqCst)
        {
            if disk {
                FULL.with(|full| full.set(true));
            } else {
                eprintln!("ASSEMBLY_WAITING {done}");
                // Nobody answers: the parent ends this process here.
                let (_parent, ended) = std::sync::mpsc::channel::<()>();
                let _ = ended.recv_timeout(Duration::from_secs(60));
            }
        }
    }));
    assert!(service.download().ok);
    service.settle();
    assert!(
        !kill,
        "parent should terminate this process at the midpoint"
    );
    assert_eq!(disk, acted.load(Ordering::SeqCst));
    let result = service.snapshot();
    assert_eq!(result["status"], "ready_to_install", "{result}");
    eprintln!("TRANSFER_VERIFIED {mode}");
}
