//! Windows integration of the core directory walk with project registry identity.
use crate::fs::verified_directory;
use std::{fs, process::Command};

#[test]
fn live_local_directory_checks_follow_no_junction_and_keep_recovery_errors() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path();
    let dir = base.join("proiect ă");
    let nested = dir.join("child");
    fs::create_dir_all(&nested).unwrap();
    let doc = nested.join("workspace.json");
    fs::write(&doc, b"{}").unwrap();
    assert!(verified_directory(&nested));
    assert!(verified_directory(&nested.canonicalize().unwrap()));
    assert!(!verified_directory(&doc));
    assert!(!verified_directory(&nested.join("missing")));
    crate::fs::read_json(&doc).unwrap();
    crate::registry::capture_folder_identity(&nested).unwrap();
    let moved = base.join("saved");
    fs::rename(&dir, &moved).unwrap();
    let status = Command::new("cmd")
        .args(["/d", "/c", "mklink", "/J"])
        .arg(&dir)
        .arg(&moved)
        .output()
        .unwrap();
    assert!(status.status.success());
    assert!(!verified_directory(&dir));
    assert!(!verified_directory(&nested));
    assert!(!verified_directory(
        &base.canonicalize().unwrap().join(r"proiect ă\child")
    ));
    assert!(crate::registry::capture_folder_identity(&nested).is_none());
    assert_eq!(
        crate::fs::assert_physical_directory(&nested)
            .unwrap_err()
            .code,
        "path_reparse_point"
    );
    assert_eq!(
        crate::fs::read_json(&doc).unwrap_err().code,
        "path_reparse_point"
    );
    assert_eq!(
        crate::fs::checked_path(&nested, "workspace.json", false)
            .unwrap_err()
            .code,
        "path_reparse_point"
    );
    assert_eq!(
        crate::fs::checked_path(base, "proiect ă/child/workspace.json", false)
            .unwrap_err()
            .code,
        "path_invalid"
    );
}
