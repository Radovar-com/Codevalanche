//! Private synthetic fixture paths, never ambient app/account directories.
use std::path::{Component, Path, PathBuf};

fn owned_root() -> PathBuf {
    let root = PathBuf::from(
        std::env::var_os("FN3_TEST_ROOT").expect("explicit owned FN3_TEST_ROOT is required"),
    );
    assert!(root.is_absolute());
    assert!(codevalanche_ai_connections::configured::fsx::real_directory(&root));
    root
}

pub fn temporary() -> tempfile::TempDir {
    let root = owned_root();
    let directory = tempfile::Builder::new()
        .prefix("private-fixture-")
        .tempdir_in(root)
        .unwrap();
    permissions(directory.path(), 0o700);
    directory
}

pub fn permissions(path: &Path, mode: u32) {
    let root = owned_root();
    assert!(
        path != root && path.starts_with(&root),
        "fixture hardening stays in its owned root"
    );
    assert!(!path
        .components()
        .any(|part| matches!(part, Component::ParentDir)));
    let directory = match mode {
        0o700 => true,
        0o600 => false,
        _ => panic!("fixture permissions must be private directory or file semantics"),
    };
    // The existing custody primitive applies AND verifies owner-only 0700/0600
    // on POSIX, or the current user's protected non-inherited DACL on Windows.
    // No chmod no-op or inherited/ambient account permissions are substituted.
    codevalanche_ai_connections::native_custody::private_acl::secure_private_path(path, directory)
        .expect("apply and verify private fixture permissions");
}
