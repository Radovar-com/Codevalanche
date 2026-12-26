use codevalanche_projects::{fs, ProjectsContext};
use std::path::{Path, PathBuf};

fn temporary() -> tempfile::TempDir {
    let parent =
        Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tools/test-profiles");
    std::fs::create_dir_all(&parent).unwrap();
    let parent = parent.canonicalize().unwrap();
    #[cfg(windows)]
    let parent = PathBuf::from(
        parent
            .to_string_lossy()
            .strip_prefix(r"\\?\")
            .unwrap_or(&parent.to_string_lossy()),
    );
    tempfile::tempdir_in(parent).unwrap()
}

fn context(root: &std::path::Path) -> ProjectsContext {
    ProjectsContext {
        storage_root: root.join("Projects"),
        profile_dir: root.join("profile"),
        home_dir: root.join("home"),
        tenant_id: "local-owner".into(),
        owner_id: "local-owner".into(),
        now: "2026-10-28T12:34:56+02:00".into(),
        authorization: None,
    }
}

#[test]
fn tenant_and_workspace_segments_do_not_select_other_directories() {
    let temp = temporary();
    let mut ctx = context(temp.path());
    for tenant in [
        "", ".", "..", "../other", "a/b", "a\\b", "C:drive", "CON", "com¹", "user.", " user",
    ] {
        ctx.tenant_id = tenant.into();
        assert!(ctx.tenant_root().is_err(), "{tenant}");
    }
    ctx.tenant_id = "local-owner".into();
    for id in [
        "../other", "A..B", "CON", "prn.txt", "a/b", "a.", "_leading",
    ] {
        assert!(ctx.workspace_dir(id).is_err(), "{id}");
    }
    assert_eq!(
        ctx.workspace_dir("workspace-1").unwrap(),
        ctx.storage_root.join("local-owner/workspace-1")
    );
    assert!(
        !ctx.storage_root.exists(),
        "resolving names must not create Projects"
    );
}

#[test]
fn tenant_scoped_storage_is_not_nested_again() {
    let temp = temporary();
    let mut ctx = context(temp.path());
    ctx.storage_root = temp.path().join("LOCAL-OWNER");
    assert_eq!(ctx.tenant_root().unwrap(), ctx.storage_root);
}

#[test]
fn chrono_normalizes_offsets_to_the_same_utc_instant() {
    let temp = temporary();
    let mut ctx = context(temp.path());
    assert_eq!(ctx.timestamp().unwrap(), "2026-10-28T10:34:56.000Z");
    ctx.now = "not-a-date".into();
    assert!(ctx.timestamp().is_err());
}

#[test]
fn paths_reject_windows_aliases_and_traversal_before_contact() {
    let temp = temporary();
    let root = temp.path().canonicalize().unwrap();
    for name in [
        "../outside",
        "C:\\outside",
        "//server/share",
        "a:stream",
        "CON",
        "x.",
        "x ",
        "a/../../outside",
    ] {
        assert!(fs::checked_path(&root, name, true).is_err(), "{name}");
    }
    let allowed = fs::checked_path(&root, "nested/file.txt", true);
    assert!(allowed.is_ok(), "{allowed:?}");
}

#[test]
fn missing_roots_are_not_recreated_by_path_resolution() {
    let temp = temporary();
    let root = temp.path().join("missing");
    assert!(fs::checked_path(&root, "file.txt", true).is_err());
    assert!(!root.exists());
}

#[test]
fn atomic_replacement_preserves_json_bytes_and_leaves_no_staging_files() {
    let temp = temporary();
    let target = temp.path().join("nested/document.json");
    fs::write_json(&target, &serde_json::json!({"value":1})).unwrap();
    fs::write_json(&target, &serde_json::json!({"value":2})).unwrap();
    assert_eq!(
        std::fs::read_to_string(&target).unwrap(),
        "{\n  \"value\": 2\n}\n"
    );
    assert_eq!(
        fs::read_json(&target).unwrap(),
        serde_json::json!({"value":2})
    );
    assert_eq!(
        std::fs::read_dir(target.parent().unwrap()).unwrap().count(),
        1
    );
}

#[test]
fn persisted_json_preserves_node_number_and_numeric_property_ordering() {
    let temp = temporary();
    let cases: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1-projects/json-node.json"
    ))
    .unwrap();
    for case in cases.as_array().unwrap() {
        let value: serde_json::Value =
            serde_json::from_str(case["source"].as_str().unwrap()).unwrap();
        let target = temp.path().join("opaque.json");
        fs::write_json(&target, &value).unwrap();
        assert_eq!(
            std::fs::read_to_string(&target).unwrap(),
            case["pretty"].as_str().unwrap()
        );
    }
}

#[test]
fn snapshot_and_session_checksums_keep_node_opaque_number_semantics() {
    use sha2::{Digest, Sha256};
    let cases: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/fixtures/fn1-projects/json-node.json"
    ))
    .unwrap();
    for case in cases.as_array().unwrap() {
        let value: serde_json::Value =
            serde_json::from_str(case["source"].as_str().unwrap()).unwrap();
        let expected = case["canonical"].as_str().unwrap();
        assert_eq!(
            codevalanche_projects::recovery::canonical_json(&value),
            expected
        );
        assert_eq!(
            codevalanche_projects::snapshots::detail_hash(&value),
            format!("{:x}", Sha256::digest(expected.as_bytes()))
        );
    }
}

#[cfg(windows)]
#[test]
fn windows_junction_cannot_redirect_project_file_writes() {
    let temp = temporary();
    let root = temp.path().join("root");
    let outside = temp.path().join("outside");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&outside).unwrap();
    let junction = root.join("redirect");
    let status = std::process::Command::new("cmd.exe")
        .args(["/D", "/C", "mklink", "/J"])
        .arg(&junction)
        .arg(&outside)
        .status()
        .unwrap();
    assert!(status.success());
    assert!(fs::checked_path(&root, "redirect/escaped.txt", true).is_err());
    assert!(!outside.join("escaped.txt").exists());
    std::fs::remove_dir(&junction).unwrap();
}
