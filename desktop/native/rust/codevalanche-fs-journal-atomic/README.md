# codevalanche-fs-journal-atomic

Use this crate for a single durable replacement, a cross-process lock, a
validated relative path, or an observed file operation. For multi-file undo
and restart recovery, use `codevalanche-fs-journal`. It re-exports these types
and uses the same observer state as direct clients.

`src/lib.rs` owns the module tree. The reviewed implementation files remain
under `../kernel/codevalanche-fs-journal/src` so file-access policy and write
audits continue to inspect the actual writers. Only this crate compiles those
modules. Changes in those files need this crate's unit tests and the journal's
recovery and compatibility tests.

Run from the repository root with the project's Rust toolchain.

```sh
cargo test --manifest-path desktop/native/rust/Cargo.toml --offline --locked -p codevalanche-fs-journal-atomic -p codevalanche-fs-journal
```

The `atomic_contract` integration test checks the exact byte limit and the
original file after an over-limit append and a refused commit.
