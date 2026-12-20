# Studio boot evidence

Build the production app and its native filesystem authorities first. Chromium
must be installed (`npx playwright install chromium`). If the native hosts were
built outside their default release location, export the normal product locator
`CODEVALANCHE_DESKTOP_KERNEL_HOST_PATH` before running the harness.

```sh
node --test tests/shared/astra129-boot-evidence.test.mjs
node scripts/astra129/boot-evidence.mjs --output audit/ASTRA-129/before --runs 3
node scripts/astra129/boot-evidence.mjs --output audit/ASTRA-129/after --runs 3 --baseline audit/ASTRA-129/before/report.json
```

For the static frontend, use the fixture host built from the production Rust
static-serving, admission, proxy, supervisor and containment modules:

```sh
node scripts/astra129/boot-evidence.mjs --output audit/ASTRA-129/after --runs 3 --baseline audit/ASTRA-129/before/report.json --host tests/rust/astra129-demand/target/debug/astra129-browser-host --static-root desktop/studio-static/out --server-root .next/standalone
```

This mode starts the real Rust listener with Node absent. The listener wakes a
fresh standalone Node backend on the first request that needs it. Setup still
uses a separate production Node process and the real APIs. Private host
capabilities and fixture cookies remain in a temporary control file and never
enter the audit output. Safe lifecycle state records the host becoming ready
with `nodePid: 0`, the document response and subsequent backend wake. Static
HTML, its manifest, the fixture binary and the backend build carry SHA-256
identifiers in the report. This is a headless production-module integration
fixture; it is explicitly **not** the native Tauri executable.

The script creates an isolated temporary profile through the production APIs,
then starts a fresh production server and an empty Chromium context for each
navigation. It covers durable restoration, explicit URL precedence,
archived read-only conversations, project-scoped drafts, deleted conversation
and project links, stale restoration, and another tenant's snapshot partition.
The kept project and conversation are deliberately different from both implicit
fallbacks. Setup uses only disposable fixture data and never a personal profile.

Each case retains PNGs from `Page.screencastFrame` with `everyNthFrame=1`, their
original CDP metadata, the actual `PerformancePaintTiming` FCP, navigation
responses, page exceptions, console errors, and separate semantic observations
from every animation frame. Semantic observations survive full navigations.
Every changed state is retained; an opaque boot cover is distinguished from a
fading cover. These observations detect a wrong header or transcript exposed for
even one observed animation frame. Open the generated `index.html` to inspect
all captured compositor images and raw JSON.

CDP emits changed compositor frames, not identical refreshes of the monitor.
The images are real production browser output; this instrument does **not**
measure native Tauri startup, WebView2, IPC, native account re-establishment, or
the installed app's FCP. The report says so. Disk cache and OS scheduling are
uncontrolled. Compare both revisions on the same machine and keep other build
jobs idle. The comparison uses three or more restoration FCP samples per
revision and allows zero increase in the median. All raw samples are retained.

`--cases restore --runs 1` is useful for checking the instrument, but it cannot
satisfy the three-sample comparison. `--timeout 60000` controls each case's
bounded wait. A failure still writes its screenshots, measurements and server
log before returning a nonzero exit status.
