/// The user's home directory — the one root outside the profile a safe reset may
/// consider, matching `allowedExternalRoots: [app.getPath('home')]`.
pub(super) fn home_dir() -> Option<std::path::PathBuf> {
    ["USERPROFILE", "HOME"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(std::path::PathBuf::from)
        .find(|candidate| candidate.is_absolute() && candidate.is_dir())
}

/// The `process.platform` value Electron would report for this build, so the
/// `boot.main.start` line carries the same vocabulary on both shells.
pub(super) fn electron_platform_name() -> &'static str {
    codevalanche_platform::node_platform()
}
