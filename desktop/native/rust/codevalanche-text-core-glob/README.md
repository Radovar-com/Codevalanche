# codevalanche-text-core-glob

`compile_glob` builds a bounded path matcher using `GlobOptions` and
`TextLimits`. The workspace snapshot code and text search share one matcher
and one set of typed errors. Pattern limits and diagnostic offsets use UTF-8
bytes. A question mark matches one character within a path component.

`src/lib.rs` compiles the existing glob, error and limit modules at their
reviewed paths under `../kernel/codevalanche-text-core/src`. The text kernel
re-exports them through its existing API. Run the matcher and its consumers
from the repository root.

```sh
cargo test --manifest-path desktop/native/rust/Cargo.toml --offline --locked -p codevalanche-text-core-glob -p codevalanche-text-core -p codevalanche-fs-journal
```

The `glob_contract` integration test covers the length boundary, Unicode
characters, hidden path components and the byte offset of a malformed class.
