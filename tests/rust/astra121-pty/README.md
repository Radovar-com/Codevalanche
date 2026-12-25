# Portable PTY authority regressions

Run from the repository root with the pinned toolchain:

```sh
cargo +1.100.1 test --manifest-path tests/rust/astra121-pty/Cargo.toml --locked --no-fail-fast
cargo +1.100.1 clippy --manifest-path tests/rust/astra121-pty/Cargo.toml --locked --all-targets -- -D warnings
cargo +1.100.1 test --manifest-path desktop/native/rust/pty-host/Cargo.toml --locked --no-fail-fast
python3 audit/ASTRA-121/checks/harness-dependency-parity.py
```

The harness imports the production PTY authority, host process client, workspace
registry, environment builder, replay log, transcript store, and redactor through
`#[path]`. Its only shim is the shell logging macro. It requires `rustc` on PATH:
the production tests compile real subprocess fixtures and exercise OS pipes,
process termination, cancellation, and native environment strings.

The metadata check compares the resolved versions and package IDs of direct
dependencies shared with the native shell. It does not require identical full
feature closures or replace the native shell test suite.

The startup regression isolates ComSpec in a subprocess, pauses a real protocol
fixture at hello, and checks existing terminal controls, duplicate starts,
close/shutdown cancellation, and retry after a failed start. The environment
regression supplies an invalid Unix byte (or an unpaired Windows UTF-16 surrogate)
in native environment names and values; valid entries and literal secret
redaction remain covered.

The protocol fixture does not implement ConPTY. This harness proves the portable
authority lifecycle; real Windows Job/ConPTY execution remains the responsibility
of the native workspace's Windows integration tests. A Windows-gated target
running zero tests on Unix is not native execution evidence.
