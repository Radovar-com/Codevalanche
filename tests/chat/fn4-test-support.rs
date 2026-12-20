#![allow(dead_code)]
use std::path::PathBuf;

pub fn required_path(name: &str) -> PathBuf {
    let path =
        PathBuf::from(std::env::var_os(name).unwrap_or_else(|| {
            panic!("Set {name} explicitly for the isolated FN4 test environment")
        }));
    assert!(path.is_absolute(), "{name} must be an absolute test path");
    path
}
pub fn node() -> PathBuf {
    // The shared test Node (CODEVALANCHE_TEST_NODE) serves when the lot variable is unset.
    let name = if std::env::var_os("FN4_NODE_EXECUTABLE").is_some() { "FN4_NODE_EXECUTABLE" } else { "CODEVALANCHE_TEST_NODE" };
    let path = required_path(name);
    assert!(
        path.is_file(),
        "FN4_NODE_EXECUTABLE must name the prepared Node24.18.1 runtime"
    );
    path
}
pub fn target_dir() -> PathBuf {
    required_path("CARGO_TARGET_DIR")
}
pub fn repository() -> PathBuf {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .canonicalize()
        .unwrap();
    let root = manifest
        .ancestors()
        .find(|path| path.join("tests/chat/fn4-route-inventory.json").is_file())
        .expect("FN4 tests must run from their own repository")
        .to_path_buf();
    #[cfg(windows)]
    {
        let text = root.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    root
}
pub fn profile(label: &str) -> tempfile::TempDir {
    // Generated profiles default to the ignored tools folder of this worktree.
    let parent = std::env::var_os("FN4_TEST_ROOT")
        .map(|_| required_path("FN4_TEST_ROOT"))
        .unwrap_or_else(|| repository().join(".fn4-tools").join("profiles"));
    std::fs::create_dir_all(&parent).expect("create generated test root");
    let root = repository();
    assert!(
        parent
            .canonicalize()
            .unwrap()
            .starts_with(root.canonicalize().unwrap()),
        "FN4_TEST_ROOT must remain inside this worktree; tests may not remove external data"
    );
    tempfile::Builder::new()
        .prefix(&format!("{label}-"))
        .tempdir_in(parent)
        .unwrap()
}
