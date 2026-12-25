# Static workspace preview

`StaticPreviewServer` serves an existing directory from an owned, in-process
IPv4 loopback listener. The default build contains a library only. It does not
launch Node or another process, change the working directory or environment,
create files, or use an external network.

```rust,no_run
use codevalanche_static_preview::StaticPreviewServer;

let mut preview = StaticPreviewServer::start("/existing/synthetic-site", 0, "launch-id")?;
let actual_port = preview.port();
let readiness = preview.readiness_path();
preview.shutdown()?;
# Ok::<(), std::io::Error>(())
```

The root must exist and be a directory. Port zero requests an available port;
an occupied explicit port returns an error. Shutdown is idempotent, closes the
listener and active sockets, and joins owned threads. Drop performs shutdown.
The listener uses nonblocking accept; accepted sockets explicitly use blocking
I/O on Windows, Linux, and macOS. Incomplete reads and blocked writes time out
after five seconds, with cancellation checked between short socket waits so
shutdown does not wait for the full I/O timeout. Up to 64 client workers run at
once; excess connections wait in the listener backlog for capacity.

Application behavior follows the retired Node static preview server: readiness
encoding, GET/HEAD, method and Host refusals, WHATWG URL normalization, strict
percent/UTF-8 decoding, hidden and blocked file names, directory indexes, MIME
types, no-store responses, and canonical path containment. Windows lookups retain
the reference's strict treatment of trailing dots/spaces and invalid names.
Internal links are
allowed; escaping links and escaping directory indexes are refused. The
existing relative-path prefix refusal also applies to an alias into a root
entry beginning with `..`. Canonicalization and file opening are separate
operations, as in the reference server; this does not add an atomic filesystem
snapshot or protect against concurrent modification of the served tree.

The Rust adapter closes each HTTP connection. The opt-in `probe-cli` feature
provides `codevalanche-static-preview-probe ROOT PORT LAUNCH_ID`, which prints the
actual bound loopback port and shuts down on stdin input or EOF. Production
callers use the library directly.

Verification:

- `cargo +1.100.1 test --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-static-preview --all-features`
- `cargo +1.100.1 check --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-static-preview --all-features --all-targets --target x86_64-unknown-linux-gnu`

Tests only create synthetic temporary fixture trees.
