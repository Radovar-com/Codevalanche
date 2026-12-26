# Shared agent process and text stream

`AgentProcess::spawn(Launch)` starts a private stdio relay inside the existing `codevalanche-process-supervisor::bounded_probe` containment authority. On Windows the supervisor creates a kill-on-close Job before the relay starts; the CLI inherits that Job. A random 32-byte capability authenticates one localhost connection. Frames and queues are bounded.

The process API is `write`, `close_stdin`, `recv_timeout`, `stop_and_drain` and `closure_confirmed`. `stop_and_drain` closes containment, preserves transported final output and drains the bounded receiver until its reader finishes before joining. `stop` explicitly discards that returned tail. Dropping the owner closes containment. Startup setup has a bound; the supervisor's mandatory administrative lifetime is separate from a productive-turn deadline.

The `codevalanche-agent-process-host` binary is a private relay helper. Callers supply trusted helper/CLI paths, argv, working directory and exact environment; the relay clears the CLI environment before applying that map. It does not discover accounts, choose application data paths, or launch shells implicitly.

## Text projection

`redaction` contains shared owner/provider/diagnostic policies. Owner helpers expose UTF-16 assignment/JSON edit coordinates for the streaming recognizer. Matcher-budget failure hides the candidate instead of passing secret bytes through.

`secret_stream` ports the incremental TypeScript state machine. `SecretStreamReader` provides canonical raw text with UTF-16 `len`, `read` and `origin`; `SecretStreamSource` is a convenience source. Append to the source before calling `SecretTextStream::push(start, units)`. Stages retain indexed views plus public generated markers rather than re-redacting a growing prefix. `push` yields each safe delta, `finish` yields the remainder, and `edits` provides raw-source spans/public replacement text for safe terminal projection. Each native text context has its own stream. `release` frees matcher/view metadata after the owner keeps its final edits.

## Dependencies and verification

Dependencies are the existing process-supervisor and workspace-managed `serde`, `serde_json`, `rand`, `sha2`, `regex` and `fancy-regex`. Tests and probes live in the agents test zone.

```powershell
cargo +1.100.1 test --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-agent-process
cargo +1.100.1 build --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-agent-process --example fn3a-secret-stream-probe
node --experimental-strip-types --test tests/agents/fn3a-secret-stream.test.mts
```

Set an external `CARGO_TARGET_DIR`. Differential tests require exact Node 24.24.0 (`FN3A_NODE`/`FN3A_NODE_EXE`, local runtime, or PATH). Coverage includes actual contained stdio, final-answer tail preservation, full-output-queue cancellation, owner policy, and exact streaming output/edit coordinates against the repository TypeScript implementation.
