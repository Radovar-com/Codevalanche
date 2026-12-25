//! Speed audit item 8 (2026-11-08): `checked_path` canonicalises its root
//! once instead of twice; what it answers is unchanged. The new error mapping
//! (a grant refused after the root passed its own checks) is reachable only
//! in a race, so these tests pin every answer a caller can see, through both
//! the absolute-root and the relative-root branch.
use codevalanche_projects::fs::checked_path;
use std::path::{Path, PathBuf};

fn base() -> tempfile::TempDir {
    let base = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(4).unwrap().join(".fn1-tmp");
    std::fs::create_dir_all(&base).unwrap();
    tempfile::tempdir_in(base).unwrap()
}

#[test]
fn a_root_spelled_another_way_resolves_to_the_same_contained_path() {
    let t = base();
    let root = t.path().join("project");
    std::fs::create_dir_all(root.join(".creator")).unwrap();
    std::fs::write(root.join(".creator/workspace.json"), b"{}").unwrap();
    let canonical = root.canonicalize().unwrap();
    let detour = root.join(".creator").join("..");
    for for_write in [false, true] {
        let direct = checked_path(&canonical, ".creator/workspace.json", for_write).unwrap();
        assert_eq!(direct, canonical.join(".creator").join("workspace.json"));
        assert_eq!(
            checked_path(&detour, ".creator/workspace.json", for_write).unwrap(),
            direct
        );
        assert_eq!(
            checked_path(&root, ".creator/new.json", for_write).unwrap(),
            canonical.join(".creator").join("new.json")
        );
    }
}

#[test]
fn a_missing_or_file_root_and_an_escape_fail_as_before() {
    let t = base();
    let missing = checked_path(&t.path().join("gone"), "a.json", false).unwrap_err();
    assert_eq!((missing.status, missing.code.as_str()), (404, "io_error"));
    let file = t.path().join("file");
    std::fs::write(&file, b"x").unwrap();
    let not_dir = checked_path(&file, "a.json", false).unwrap_err();
    assert_eq!(
        (not_dir.status, not_dir.code.as_str()),
        (404, "workspace_root_missing")
    );
    let escape = checked_path(t.path(), "../a.json", false).unwrap_err();
    assert_eq!((escape.status, escape.code.as_str()), (400, "path_invalid"));
}

#[test]
fn a_relative_root_keeps_resolving_from_the_working_directory() {
    // cargo runs integration tests in the crate directory.
    let absolute = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests");
    let expected = absolute
        .canonicalize()
        .unwrap()
        .join("viteza_checked_path.rs");
    for for_write in [false, true] {
        assert_eq!(
            checked_path(
                std::path::Path::new("tests"),
                "viteza_checked_path.rs",
                for_write
            )
            .unwrap(),
            expected
        );
        assert_eq!(
            checked_path(&absolute, "viteza_checked_path.rs", for_write).unwrap(),
            expected
        );
    }
}
