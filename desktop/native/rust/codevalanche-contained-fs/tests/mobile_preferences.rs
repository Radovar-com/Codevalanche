// The shell's module names the journal; this crate links the part of it that writes files.
extern crate codevalanche_fs_atomic as codevalanche_fs_journal;

#[path = "../../../../src-tauri/src/commands/authorities/mobile_bridge_document.rs"]
mod mobile_bridge_document;

mod support;
use support::Sandbox;

#[test]
fn a_failed_fsync_never_publishes_or_changes_the_previous_access_decision() {
    let sandbox = Sandbox::new("mobile-fsync");
    let path = sandbox.root.join("settings.json");
    let original = br#"{"version":2,"mobileAccessEnabled":true,"futureField":"kept"}"#;
    std::fs::write(&path, original).expect("seed");
    let next = serde_json::from_slice::<serde_json::Value>(
        br#"{"version":2,"mobileAccessEnabled":false}"#,
    )
    .unwrap();
    let error =
        mobile_bridge_document::write_document_with_sync(&path, next.as_object().unwrap(), |_| {
            Err(std::io::Error::other("injected fsync failure"))
        })
        .expect_err("durability failure must refuse publication");
    assert_eq!(error.to_string(), "injected fsync failure");
    assert_eq!(std::fs::read(&path).unwrap(), original);
    assert_eq!(std::fs::read_dir(&sandbox.root).unwrap().count(), 1);
}

#[test]
fn corrupt_content_is_quarantined_only_when_preparing_mutation() {
    for original in [
        b"".as_slice(),
        b"\0\0\0".as_slice(),
        b"{\"version\":2,".as_slice(),
        &[0xff, 0xfe],
    ] {
        let sandbox = Sandbox::new("mobile-corrupt");
        let path = sandbox.root.join("settings.json");
        std::fs::write(&path, original).expect("seed");
        assert!(mobile_bridge_document::read_document_for_update(&path)
            .expect("prepare mutation")
            .is_empty());
        assert!(!path.exists());
        let files: Vec<_> = std::fs::read_dir(&sandbox.root)
            .expect("list")
            .map(|f| f.unwrap().path())
            .collect();
        assert_eq!(files.len(), 1);
        assert_eq!(std::fs::read(&files[0]).expect("quarantine"), original);
    }
}

#[test]
fn a_bom_document_keeps_valid_flags_and_unknown_fields_in_its_quarantined_rewrite() {
    let sandbox = Sandbox::new("mobile-bom");
    let path = sandbox.root.join("settings.json");
    let original =
        b"\xef\xbb\xbf{\"version\":2,\"mobileAccessEnabled\":true,\"futureField\":\"kept\"}";
    std::fs::write(&path, original).expect("seed");
    let document = mobile_bridge_document::read_document_for_update(&path).expect("prepare");
    assert_eq!(document["mobileAccessEnabled"], true);
    assert_eq!(document["futureField"], "kept");
    mobile_bridge_document::write_document_atomic(&path, &document).expect("persist");
    let saved: Vec<_> = std::fs::read_dir(&sandbox.root)
        .unwrap()
        .map(|f| f.unwrap().path())
        .filter(|p| p != &path)
        .collect();
    assert_eq!(saved.len(), 1);
    assert_eq!(std::fs::read(&saved[0]).unwrap(), original);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&std::fs::read(&path).unwrap()).unwrap()
            ["mobileAccessEnabled"],
        true
    );
}

#[test]
fn a_missing_document_is_the_only_io_error_that_starts_empty() {
    let sandbox = Sandbox::new("mobile-absent");
    assert!(
        mobile_bridge_document::read_document_for_update(&sandbox.root.join("settings.json"))
            .expect("absent")
            .is_empty()
    );
}

#[test]
fn existing_access_and_unknown_fields_survive_a_read() {
    let sandbox = Sandbox::new("mobile-existing");
    let path = sandbox.root.join("settings.json");
    std::fs::write(
        &path,
        br#"{"version":2,"mobileAccessEnabled":true,"futureBuildField":"kept"}"#,
    )
    .expect("seed");
    let document = mobile_bridge_document::read_document_for_update(&path).expect("read");
    assert_eq!(document["mobileAccessEnabled"], true);
    assert_eq!(document["futureBuildField"], "kept");
}

#[cfg(windows)]
#[test]
fn h_l14_05_a_sharing_read_failure_never_becomes_empty_preferences() {
    use std::os::windows::fs::OpenOptionsExt;
    let sandbox = Sandbox::new("mobile-read-busy");
    let path = sandbox.root.join("settings.json");
    let original = br#"{"version":2,"mobileAccessEnabled":true,"futureBuildField":"kept"}"#;
    std::fs::write(&path, original).expect("seed");
    let _held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(0x0000_0002 | 0x0000_0004)
        .open(&path)
        .expect("hold without sharing read");
    mobile_bridge_document::read_document_for_update(&path)
        .expect_err("H-L14-05: read failure must refuse mutation, not create empty defaults");
    drop(_held);
    assert_eq!(std::fs::read(&path).expect("read after release"), original);
}
