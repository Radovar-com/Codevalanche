use codevalanche_projects_core::fs::{checked_path, climbs, verified_file_revision};

#[test]
fn a_hidden_name_is_not_a_parent_component() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let path = root.join(".env");
    std::fs::write(&path, "fixture\n").unwrap();
    assert!(!climbs(".env"));
    assert_eq!(checked_path(&root, ".env", false).unwrap(), path);
    let before = verified_file_revision(&path).unwrap().unwrap();
    std::fs::write(&path, "another fixture\n").unwrap();
    assert_ne!(verified_file_revision(&path).unwrap().unwrap(), before);
    for escape in ["../other", "dir/.. /other", r"dir\..\other"] {
        assert!(climbs(escape));
        assert!(checked_path(&root, escape, false).is_err());
    }
}

#[cfg(unix)]
#[test]
fn a_renamed_script_keeps_its_execute_bits() {
    use codevalanche_projects_core::fs::{keep_permissions, permissions_for};
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let path = root.join("original");
    std::fs::write(&path, "fixture").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o751)).unwrap();
    let mode = permissions_for(&root, "original", true).unwrap();
    let new = root.join("renamed");
    std::fs::write(&new, "fixture").unwrap();
    keep_permissions(&root, "renamed", mode).unwrap();
    assert_eq!(std::fs::metadata(new).unwrap().permissions().mode() & 0o777, 0o751);
}
