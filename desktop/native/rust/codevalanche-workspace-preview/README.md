# Native workspace preview

`PreviewService` exports the conserved preview, logs, and visual-proof routes.
The native ingress admits each request; the domain repeats Projects and root
authorization. Install a `PreviewAuthority` for human-control epoch changes and
browser-session disposal. Its default start-approval check is the existing
workspace-bound Studio v2 grant. A missing human authority fails closed.

Internal agent tools call `start`, `stop`, `session`, `logs`, and `diagnostic`
directly. `stop(expected_launch)` retires only its own launch and waits for any
in-flight boot to relinquish its resources. `dispose_tenant`, `dispose_workspace`,
and `shutdown` dispose each removed workspace's browser session exactly once
before releasing its listeners/processes, including a runtime still owned by
an in-flight boot. Cleanup retains the original admitted actor/profile scope
with unrelated credentials and environment removed; it does not reopen a root
or require its admission to remain live. No process-name matching or ambient
profile discovery is used.

The accepted isolation policy remains `local_child_process` for local/internal
use. Either trusted `CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH=1` or
`CODEVALANCHE_REQUIRE_PREVIEW_HARD_SANDBOX=1` blocks start. The process service
owns process trees; this does not claim a filesystem or network sandbox.

Static preview reuses `codevalanche-static-preview` without Node. Framework
launches resolve a human/managed runtime through the shared typed Node port and
invoke the contained local CLI directly, preserving Vite, Next, and Angular
policy while avoiding a shell. Dependency installs disable lifecycle scripts.
Windows additionally passes supplied SystemRoot/WINDIR so Node crypto works,
and converts canonical extended paths only after containment checks.

The loopback proxy strips credentials/authentication/cookie response state,
enforces methods/Host, supplies the incumbent CSP and sandbox response headers,
decodes gzip/deflate/Brotli HTML, streams bodies and HMR upgrades without an idle
deadline after headers, and embeds the unchanged page inspector. The classic
script CORS transformer is a native streaming port with TS oracle coverage.
Both runtime and API use authoritative FN1 external metadata locations.

Validation entry point: `node --test tests/git/fn6-preview.test.mjs`, with
`CARGO_TARGET_DIR` explicitly pointing to the authorized external target,
`FN6_PREVIEW_NODE` to Node 24.24.0, and `FN6_PREVIEW_VITE_FIXTURE` to a synthetic
Vite 8.0.0 project whose dependencies were installed without lifecycle scripts.
The runner checks free C: space and places all temporary profiles in the
worktree's `.fn6-tools/tmp`. The inspector drift check runs with Node at build
time only: `fn6-preview-inspector-asset.mjs`. The HTML answers are frozen in
`tests/git/fn6-preview-html-oracle.json`.

### Preview inspector

Studio owns the overlay in workspacePreviewInspector.ts. Regenerate the three
versioned inspector*.js assets with the existing FN6 generator
(`node tests/git/fn6-preview-inspector-asset.mjs --write`). The static Studio
build checks the assembled bytes against the TypeScript builder before staging.
Cargo embeds those assets and the shared diagnostics runtime in OUT_DIR using
only Rust. The proxy includes the resulting tag directly. No JavaScript engine
or child process is needed to compile or inject the native inspector.
