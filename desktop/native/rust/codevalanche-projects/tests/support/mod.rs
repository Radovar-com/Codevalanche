//! Test-only helpers shared by the integration tests that consult live Node.
use std::path::{Path, PathBuf};

/// The pinned Node used as the live oracle. The worktree launcher
/// `.fn1-tools/node.exe` (audit/FN-1.md reproduction, Windows and macOS) wins
/// whenever it exists, so those runs are unchanged. Without it (a Linux or CI
/// checkout), the pinned runtime named by `CODEVALANCHE_TEST_NODE` is used.
#[allow(dead_code)]
pub fn pinned_node(repo: &Path) -> PathBuf {
    let launcher = repo.join(".fn1-tools/node.exe");
    if launcher.is_file() {
        return launcher;
    }
    std::env::var_os("CODEVALANCHE_TEST_NODE")
        .map(PathBuf::from)
        .filter(|node| node.is_file())
        .unwrap_or(launcher)
}
