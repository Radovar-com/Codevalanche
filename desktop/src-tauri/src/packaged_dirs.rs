//! Where the packaged native binaries and host runtimes live, or None in development.
use crate::bootstrap;

/// The packaged `native/` directory beside the shell, or `None` in development.
///
/// The PTY authority needs the shipped `codevalanche-pty-host` binary. In a
/// packaged install it sits next to the executable; in development there is no
/// packaged payload at all and the authority resolves the host by its own
/// fallback. Returning `None` rather than guessing a path keeps a dev run from
/// silently pointing at a stale binary.
///
/// The packaged layout is the bundler's decision, and it differs by platform:
/// on macOS the payload is in `Contents/Resources`, not beside the executable in
/// `Contents/MacOS`. `bootstrap::packaged_payload_root` owns that difference for
/// the whole shell; this function must not re-derive it.
pub(crate) fn packaged_native_dir() -> Option<std::path::PathBuf> {
    let executable = std::env::current_exe().ok()?;
    let directory = executable.parent()?;
    [
        directory.join("native"),
        bootstrap::packaged_payload_root(directory).join("native"),
    ]
    .into_iter()
    .find(|candidate| candidate.is_dir())
}

/// The packaged `resources/runtime/` directory, or `None` in development.
///
/// Every shipped host binary lives at `resources/runtime/<name>/<exe>` — the
/// layout `safe-reset.cjs`, `windows-power.cjs`, `cli-update.cjs` and
/// `account-credential-client.cjs` each resolve against `resourcesPath`, and the
/// same `resources/` anchor `bootstrap::packaged_app_root` uses for the Next
/// payload. One function so there is one answer.
///
/// The `resources/` anchor is `bootstrap::packaged_payload_root`, which knows
/// that a macOS .app keeps its payload in `Contents/Resources` while the
/// executable sits in `Contents/MacOS`. Joining `resources` to the executable's
/// own directory - what this did before 2026-09-05 - names a path the macOS
/// bundler never writes, so every shipped host binary (PTY host, cli-update,
/// safe-reset, the account credential client) was unreachable in a packaged
/// .app.
pub(crate) fn packaged_runtime_dir() -> Option<std::path::PathBuf> {
    let executable = std::env::current_exe().ok()?;
    let candidate = bootstrap::packaged_payload_root(executable.parent()?).join("runtime");
    candidate.is_dir().then_some(candidate)
}
