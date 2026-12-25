# FN-6 native web tests

Run with Rust 1.100.1 and Node 24.24.0 after `npm ci`. Set an absolute external
`CARGO_TARGET_DIR`; wrappers fail clearly when it is absent. On Windows check
at least 8 GiB free on C: before each compilation. Never build into this checkout.
An explicitly authorized low-space run may set `FN6_ALLOW_LOW_DISK=1` to bypass
only the space guard. Other values preserve the guard and all test assertions.

Set `FN6_TEST_ROOT`, `TEMP`, `TMP`, and `TMPDIR` to a generated directory inside
this worktree. Supply `FN6_NODE_EXECUTABLE` and `FN6_PREVIEW_NODE` explicitly;
the real Vite probe additionally needs `FN6_PREVIEW_VITE_FIXTURE`, a local fixture
with Vite 8.0.0 installed for the current platform. The retained FN6a detector
uses `FN6A_NODE_EXECUTABLE`. Do not reuse Windows dependencies on Linux/macOS.

```sh
cargo +1.100.1 test --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-workspace-web-core -p codevalanche-workspace-github -p codevalanche-workspace-preview -p codevalanche-workspace-publishing -p codevalanche-workspace-web --all-features --tests
cargo +1.100.1 test --locked --manifest-path tests/rust/astra131-ingress/Cargo.toml --test fn6-ingress-http
node --experimental-strip-types --test tests/git/fn6-route-ownership.test.mts tests/git/fn6-watch-ownership.test.mts tests/git/fn6-github-differential.test.mts
node --experimental-strip-types tests/git/fn6-publish-recordings.mts
node tests/git/fn6-preview-html-oracle.mjs
npm run test:zona -- git
```

The Rust test targets and helper examples are declared in the five workspace
crates. Build `fn6-process-fixture` before running the native process tests;
the differential wrappers build their own declared probes. Static preview
starts the FN6a Rust HTTP server without resolving Node. The real Vite test
uses the supplied human-provider Node, checks readiness and then owns shutdown.
Network calls in ordinary tests are loopback recordings/scripted transports;
no deployment, release or GitHub mutation is performed.

For the inherited Git zone under checkout-local temp, use the opt-in FN1
sandbox: `FN1_TEST_ROOT` under `.fn1-tmp`, preload
`scripts/fn1/node-test-sandbox.mjs`, explicit installed Chromium, complete
temporary HOME/USERPROFILE/APPDATA/LOCALAPPDATA, and the prepared external
`CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH`. Preserve the actual Cargo and rustup
cache locators before redirecting HOME. The supervisor helper reads the external
Cargo release directory. Do not use the person's profile or Git identity.

`fn6-live-pr-watch.rs` is an opt-in example, not an ordinary test. It refuses
without `FN6_RUN_LIVE_PR_WATCH=1`, explicit repository/PR, an approved absolute
gh executable, and a physical worktree-local GH profile containing the human's
new isolated login. Prepare an empty profile and let the human authenticate;
never copy existing credentials. The prepared local instructions describe
login and execution. The proof permits read/watch/suspend/restore/Stop only,
keeps its token in memory and prints non-sensitive result counters. It cannot
merge, comment, push, clone, fetch or start generation/agents.

The production shell registers the eleven FN6 routes under
`CODEVALANCHE_DESKTOP_RUST_WORKSPACE_WEB_ROUTES=1`, with the two 131 flags also
enabled. A native caller supplies a live `ingress::ContextProvider` and uses
`NativeWebRuntime::start_with_ingress`; retain the runtime and merge its
`sidecar_environment()` delta into that admitted context's sidecar environment.
The provider supplies FN1 workspace authorization and FN2/FN3/FN5/FN8 ports;
there is no permissive provider and no automatic credential lookup. A resolved
context must match the verifier's tenant/user and the table's physical profile.
No provider or a mismatched context relays before dispatch. Once the domain
acts, its response is terminal. Shutdown drops the mount; disabling either 131
flag or selecting the Node backend on refresh clears native ownership/READY.

The HTTP target compiles the production proxy, registration table and adapter
in the existing GUI-free harness. It tests positive static lifecycle, method
ownership, bodies/chunks, session fences and terminal errors after writes.
Its ordinary tests omit the ignored census. The formal census is explicitly
opt-in: set `FN6_RUN_CENSUS=1` and `FN6_CENSUS_NODE` to the explicit Node24.24.0 executable, then run the `fn6_ingress_census_600s_idle_and_600s_chat`
ignored test as named in its source. It measures 600 seconds of idle polls and
600 seconds of persisted synthetic chat through an explicit isolated Node
fixture. It proves headless HTTP ownership; it does not claim an installed
Tauri/WebView run or real model traffic. See `audit/FN-6.md` for receipts.
