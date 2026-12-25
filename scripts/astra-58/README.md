# Studio endurance

Requires Linux `/proc`, a full clone, Node 24.24.0, npm 11.21.3 and the pinned Playwright Chromium. Uses a fresh temporary profile and repository; never uses the installed desktop profile. The source workspace and `main` are not mutated by the runner.

```sh
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
npx playwright install --with-deps chromium
cargo build --manifest-path desktop/native/rust/Cargo.toml --locked --release --features codevalanche-contained-fs/probe-cli -p codevalanche-contained-fs -p codevalanche-native-host
npm run build
npm run verifica:schimbarea -- --suita test:astra-58
npm run verifica:schimbarea -- --suita test:soak
node scripts/astra-58/analyze-snapshots.mjs test-results/astra-58-short
```

`test:soak` runs 100 long user messages and 100 deterministic streamed answers, code and decoded images, real file/Git panels, browser tab creation/closure, xterm creation/input/closure, conversation switches and appearance changes. It lasts **at least ten real minutes**. `test:soak:8h` runs the full 200-message workload without the pacing delay. Both advance the **renderer** clock through eight logical hours using Playwright `fastForward`; interval callbacks fire once per jump. Server clocks stay real. This exercises idle/resume transitions, not every periodic callback of a physical eight-hour day. `--profile=smoke` is a four-message harness check, never endurance evidence. The short profile keeps the conservative memory envelope measured on the full 200-message workload. The initial profiler snapshot precedes the memory reference to avoid treating profiler warmup as application growth.

`run.mts --record --label=before` records failures without accepting the budget, for calibration only. Normal runs fail on incomplete operations, JS errors/recovery screens, reloads, missing readings, open SSE bodies/readers or fake terminals or a final memory/counter delta over `thresholds.json`. Tests prove each budget boundary and an over-limit reading. Do not recalibrate the budget from the run being judged; investigate a failure first.

The deterministic agent uses the production run owner at the HTTP boundary; no real provider or model runs. The model catalog and permissions are fixture responses only. The terminal bridge is deterministic: xterm is real, OS PTY/ConPTY is **not**. The Browser pane creates/closes blank tabs; Tauri/WebView2 browsing is **not** covered. Files and Git use actual temporary files and native file authorities. No Projects/AI Connections/Local Models implementation is changed.

Evidence lives under `test-results/astra-58-<label>/`: memory JSON, server log, three Chromium and three Node heap snapshots (gzip, uncompressed SHA-256 recorded), plus optional detached-node summaries. The process sampler records the server and Chromium descendants, RSS, private bytes and fd counts. Node heap, RSS, external and array-buffer deltas are gated separately. Native file workers can be short-lived; this is sampled residency, not a guarantee about peaks. The harness process is excluded from the application total. Raw snapshots can be large and are CI artifacts, not Git blobs.

See `audit/ASTRA-58.md` for measured thresholds, before/after results, confirmed regressions and limitations. The **Studio endurance (production Chromium)** workflow runs for pull requests changing these files and also supports manual dispatch; it runs the short profile to retain evidence for seven days.

To rebuild the committed figure from audit JSON, run `python scripts/astra-58/plot.py` with Matplotlib installed. The endurance runner itself needs no Python.
