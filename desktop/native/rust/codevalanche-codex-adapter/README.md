# Codex adapter

Rust library for the Codex app-server JSONL transport and deterministic event producer. It has no application routes, project admission logic or account selection side effects.

## Entrypoints

- `Session` launches the supplied CLI through `codevalanche-agent-process`, correlates JSON-RPC requests, surfaces notifications and interactive server requests, hashes stderr, and validates final output during disposal. Startup requests accept explicit deadlines and phase names; turns have no default deadline. Request-only expiry retains the request ID so a late response remains valid.
- `CodexEventAdapter` composes root-thread state, subagent forwarding, display redaction, timed output batches, safe assistant text, semantic evidence and deduplicated plan envelopes. Supply elapsed monotonic milliseconds to `push`/`advance`; schedule `deadline_ms` while input is quiet. `snapshot` finishes pending output and provides ordered emitted events, control actions, final state and raw/safe answers.
- `OutputProjector` exposes the output producer separately, including an injected `ImageStoreResult` callback. Unavailable storage retains the original image bytes, matching the reference; the library never selects an application data directory.
- `Protocol`, `NotificationProjector`, `OutputCoalescer`, `SubagentForwarder`, `StartupNoticeRegistry` and the pure usage/context/plan/activity/semantic functions support integration and replay. Supply a shared notice registry for per-conversation startup warning suppression.

The host owns credential provenance, executable trust, approval/user-question handlers, attachment materialization, account persistence and application journal writes. Control actions expose the notification callbacks for those owners. IDs and unconsumed native metadata retain their protocol values; consumed display text is redacted.

## Dependencies and tests

Depends on the shared process/streaming-redaction library plus workspace-managed `serde`, `serde_json`, `sha2`, `chrono`, `url` and `ryu-js`. Tests live in `tests/agents/fn3a-codex*` and execute the existing TypeScript functions with exact Node 24.24.0. Set `FN3A_NODE` or `FN3A_NODE_EXE`, use the local qualified runtime when present, or provide the exact Node version on PATH.

```powershell
cargo +1.100.1 test --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-codex-adapter
```

Set an external `CARGO_TARGET_DIR`. Tests compare existing recordings, actual offline CLI fixture output and a composed event stream against the TypeScript producer; they also cover malformed protocol, final-tail validation, scoped deadlines, late acknowledgements, output timing, subagents and redaction.

## Deferred authenticated qualification

Preparation creates a test-only home with file credential storage and no authentication. It never copies or reads the original CLI home. The human separately runs Login. Probe refuses without the test-home authentication file, excludes inherited API credentials, compares the complete composed snapshot against TypeScript, then removes only the verified test home/workspace.

```powershell
& .\tests\agents\fn3a-codex-live.ps1 -Mode Prepare
# Human only, when ready:
& .\tests\agents\fn3a-codex-live.ps1 -Mode Login
& .\tests\agents\fn3a-codex-live.ps1 -Mode Probe -TargetDir $env:CARGO_TARGET_DIR
```

Prepare, the unauthenticated refusal and the example build have been verified. The authenticated Codex turn remains **NERULAT** until the human performs the separate test login.
