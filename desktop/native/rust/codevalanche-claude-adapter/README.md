# Claude Code adapter

Library for the official Claude Code CLI's `stream-json` transport. No desktop
routes are connected to it yet. Admission, account selection and publication
remain the caller's responsibility. The library never reads credential files.

`build_args` preserves the TS helper's launch ordering. `Collector` ingests
arbitrary stdout chunks and projects ordered JSON events; `snapshot` returns
answer, identity, usage, context, rate limit and question state. `run_turn`
launches via `codevalanche-agent-process`, streams both pipes, accepts explicit
caller control responses, closes stdin on a terminal result and confirms owned
process closure. Supply a complete approved child environment; it is not merged
with the parent environment. No automatic deadline applies unless the caller
sets one.

Native background tasks, foreground command watches, launch receipts versus
completion notifications, hold/release and inherited task state are projected by
the collector. `set_turn_result_policy` is the caller's turn-continuation hook;
its default finishes one turn. Compaction updates the activity and retained
context. Restricted tool inventories and identity mismatches are fatal and end
the owned process before any later permission callback can run.

The runtime's `timeoutMs` is an idle deadline, reset by either native pipe.
`maxDurationMs` supplies an explicit absolute cap. The 100ms text coalescer
re-arms when a held delta is flushed, preserving ordering around evidence.
Forced closure ingests the shared supervisor's transported tail before the
final answer projection.

Build and verify from the repository root, with the approved Rust toolchain,
Node 24.24.0, dependencies installed and `CARGO_TARGET_DIR` set to an external
build directory:

```powershell
cargo +1.100.1 build --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-agent-process --bin codevalanche-agent-process-host
cargo +1.100.1 build --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-claude-adapter --examples
node --experimental-strip-types --test tests/agents/fn3a-claude-parity.test.mts tests/agents/fn3a-claude-launch.test.mts
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-claude-adapter
```

The Node tests invoke Rust `replay`/`capture` example binaries and compare them
to the unchanged TS collector/helpers. They include all four existing real CLI
recordings, adversarial stream cases, and an unconditional sanitized recording
of a real authenticated turn launched through Rust. The recorded ingress and
timer boundaries let TS replay exactly the live text coalescing schedule.

An explicit live probe (not automatically launched by tests) refreshes the
sanitized native recording:

```powershell
node tests/agents/fn3a-claude-live.mts --prepare
# Maintainer only, in the separate empty profile:
node tests/agents/fn3a-claude-live.mts --login
node tests/agents/fn3a-claude-live.mts --probe
```

The probe finds the official `claude`/`claude.exe` on PATH or through
`FN3A_CLAUDE_EXE`. It imports no existing credentials or settings. Maintainer runs
`claude auth login` through the explicit login mode in the isolated HOME and
empty CLAUDE_CONFIG_DIR; probe mode requires its nonsecret completion receipt.
It runs in the disposable workspace with session persistence disabled and removes
only that test profile in `finally`. The original CLI profile is never selected.

`capture` is a verification example, not an application executable. Its immediate
allow/deny/interrupt callback is selected by probe input. A product host must
provide its actual approval decisions; the library does not infer them.

Hosts that keep background sessions across user turns own that session policy
and can pair `Collector` with the shared `AgentProcess` lifetime API. Account
selection, model capability policy, steer queues, learned-window persistence,
subscription usage publication and application journal publication belong to
the host and are not silently implemented by a collector option.
