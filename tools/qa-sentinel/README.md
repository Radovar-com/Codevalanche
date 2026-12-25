# Codevalanche QA Sentinel (`tools/qa-sentinel`)

Autonomous post-run & live-CDP verifier for Codevalanche Desktop release candidates (zero external dependencies beyond Node 24's built-in `node:sqlite` and workspace `playwright`).

## What it catches automatically
- **A1 (Recap):** any model/CLI call spawned for sidebar recap (`recap_model_call_detected`).
- **A2 (Coordinator wakes & Case 560):** duplicate wake runs for the same inbox event (`duplicate_wake_delivery`) and wake storms (`coordinator_wake_storm`).
- **A3 (4 parallel Claude agents):** `claude_cli_not_signed_in` race failures (`claude_auth_race_failure`).
- **A11 / Token Shield:** oversized event/SSE errors (`oversized_event_error`), bloated cross-model handoff prompts >14k chars (`handoff_context_too_large`), and `"hi"` token burn >25k (`hi_token_budget_exceeded`).
- **B3 / A6 (Idle CPU):** Windows process-tree CPU% sampling including WebView2 (`idle_cpu_exceeded`).
- **UI Geometry (CDP):** composer visibility, overlap with Send, and `[inert]` lock checks + PNG screenshot evidence.

## Usage

```powershell
# 1) Audit an isolated Windows profile after a live mission / Claude run:
node tools/qa-sentinel/sentinel.mjs --profile E:\work\fixtures\profil-test --out E:\work\build\sentinel-out

# 2) Also check a running --test-mode WebView2 CDP window and idle CPU:
node tools/qa-sentinel/sentinel.mjs --profile E:\work\fixtures\profil-test --cdp-url http://127.0.0.1:9222 --pid 12345 --idle-seconds 15 --out E:\work\build\sentinel-out

# 3) How long one probe project waits while another one makes agents' copies (probe projects only):
node tools/qa-sentinel/two-projects.mjs --cdp-url http://127.0.0.1:9222 --slow <project A> --other <project B> --agent <finished agent of B> --version 1.1.90.2 --out E:\work\build\two-projects

# 4) Run the Sentinel self-test suite:
node --test tools/qa-sentinel/sentinel.test.mts
```
