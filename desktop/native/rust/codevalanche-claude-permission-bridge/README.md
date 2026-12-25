# Claude MCP bridge

Native implementation of the run-owned MCP transport used by the desktop's Claude integration. Permission decisions use Claude's separate `can_use_tool` stdio control protocol.

The executable reads one JSON-RPC message per stdin line and writes MCP replies to stdout. The library exposes the same session plus a process-shared loopback HTTP host with per-run bearer tokens, cancellation and child leases.

Environment variables match the existing bridge: `CODEVALANCHE_PERMISSION_URL`, `CODEVALANCHE_PERMISSION_TOKEN`, and the `CODEVALANCHE_*_ENABLED` tool-family flags. `CODEVALANCHE_PROGRESSIVE_TOOLS=1` offers shortened descriptions with a local `read_tool_guide`. HTTP tool calls have no approval timeout.

For native callers, `BridgeHost::acquire()` obtains the shared listener. Prepare a `RunOptions` with a caller-owned private base directory and the bridge executable, enable the host families that the run actually offers, and provide a `ToolHandler`. The callback binds the run's existing tool authorities and returns the projected MCP result; its `Cancellation` combines run cleanup and per-call cancellation. `BridgePlan::cleanup()` removes the per-run configuration. A child lease can hold requests, route them to the next plan, or release its token.

Directories are hardened before writing bearer material: protected owner-only DACL on Windows, mode700 on POSIX, mode600 for POSIX configurations. `resolve_private_root` and `ensure_private_root` expose the configured profile's `harness-private` location without making profile discovery ambient in the API.

The native bridge embeds `src/catalog.json`. Run `node tests/agents/fn3a-permission-tools.mts --generate` to print the TypeScript reference as JSON for comparison. Keep this output separate from the embedded catalog. It lacks native groups including missions and pages. The differential test checks equality and compares replies to identical messages from the generated Node MCP server and the native bridge.

Verification from the repository root:

```powershell
cargo +1.100.1 test --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-claude-permission-bridge
node --test tests/agents/fn3a-permission-differential.test.mts
```

Set `CARGO_TARGET_DIR` for the desired native build location. The opt-in `tests/agents/fn3a-permission-live.mts` probe needs the built bridge, shared process host and Claude adapter capture example; it runs authenticated Claude against a disposable fixture, using temporary profile copies that are deleted in `finally`.
