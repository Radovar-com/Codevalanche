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
}

pub(super) fn before_write() -> io::Result<()> {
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
                std::thread::sleep(Duration::from_secs(60));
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
