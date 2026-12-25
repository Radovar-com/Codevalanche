# Native run-domain conservation

The run-domain tests live with `codevalanche-agent-runtime` under
`desktop/native/rust/codevalanche-agent-runtime/tests/run_*.rs`.
`run_lifecycle.rs` is the separate FN1 integration suite.

The checked-in oracles come from the retained TypeScript implementations:

- `scripts/fn3/run-domain-oracle.mts`: admission IDs and native reservation ID
  replacement, cancellation order, operation envelopes, signed steer receipts,
  recovery choices, deferred question resumes, native permission offers, and
  native diff settlement. The private pure diff-decision function is extracted
  unchanged from its TypeScript source, with the source hash recorded.
- `scripts/fn3/run-policy-oracle.mts`: command risk decisions, capability
  actions, UTF-16 terminal risk hashes, one-time policy grants, and explicit
  deadline derivation. Command strings in this script are data; they are never
  executed.

Use the pinned Node 24.24.0 development runtime to capture these oracles, after
setting `FN3_TEST_ROOT` to an absolute, explicitly owned temporary directory.
The captures do not invoke model providers or use personal authentication.

For Rust tests, set `CARGO_TARGET_DIR` to the agreed shared target directory.
The native protocol tests additionally require absolute `FN3_AGENT_HELPER` and
`FN3_ACTOR_FIXTURE` paths. On Windows, supply `FN3_SYSTEM_ROOT` explicitly; the
DeepSeek actor test also needs `FN3_NODE`.

```powershell
$env:FN3_TEST_ROOT = Join-Path (Get-Location) '.fn3-tools/tests'
New-Item -ItemType Directory -Force $env:FN3_TEST_ROOT | Out-Null
$env:FN3_AGENT_HELPER = Join-Path $env:CARGO_TARGET_DIR 'debug/codevalanche-agent-process-host.exe'
$env:FN3_ACTOR_FIXTURE = Join-Path $env:CARGO_TARGET_DIR 'debug/examples/fn3_actor_probe.exe'
$env:FN3_SYSTEM_ROOT = $env:SystemRoot
$env:FN3_NODE = Join-Path (Get-Location) '.fn3-tools/node.exe'
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-agent-runtime --locked --offline
```

Build the helper and protocol fixture separately if they are absent. On other
platforms use the corresponding executable paths without the Windows suffix.

`run_native_process` exercises `NativeRuntime` with the actual native Codex and
Claude actors, native containment helper, durable store, human-control replies,
and transcript persistence. Its executable is a provider-free protocol fixture;
this does not qualify the desktop host's custody adapter or authenticated live
Codex/Claude conversations. `run_stream_scaling` measures allocation on the
actual sink caller and catches history-dependent work on streamed appends.

The test owner ports are explicitly simulated. Production requires concrete
native admission, current authority, model, conversation, workspace artifact,
effect, and queue owners; passing these tests is not a complete FN3 release gate.
