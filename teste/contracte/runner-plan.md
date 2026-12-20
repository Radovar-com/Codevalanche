# Playlist runner implementation plan

> Execute inline in the existing main checkout. No test execution until the coordinator confirms the compiler/build has ended. No application launch, installation or compilation by D.

**Goal:** One installed-EXE playlist entry point, isolated test profile, inspectable evidence and honest Romanian results.

**Architecture:** PowerShell owns the execution lease, safe profile reset, staging/export and desktop/scheduler helpers. One Playwright worker consumes the root-owned InstalledApp CDP client. Standard Playwright HTML is delivered beside a small Romanian summary and machine-readable result.

**Tech stack:** PowerShell, Node built-ins, existing Playwright package; no new dependencies.

**Spec:** C:\Users\dev\Desktop\SampleApp\_mandate-sol\MANDAT-SOL-TESTE-PLAYLIST.md and coordinator's explicit ownership/API.

## Constraints
- Existing checkout only; do not revert other agents' edits.
- Root owns PLAYLIST.md, lib/playlist.mjs and lib/installed-app.ts; E owns specs/UI.
- No port3000/webServer, real profile, credentials in fixtures/reports, or deletion outside creator-desktop-test.
- Final default report: outer Creator/_teste/rapoarte/YYYY-MM-DD_HHmm; staging only APPDATA/creator-desktop-test.
- T002/T011 awaiting-data, never failed/passed; incomplete results exit1.

## Tasks
1. Write contract tests for report counts/statuses, privacy/path checks, missing/duplicate IDs and incomplete exit. Implement report adapter/reporter only after allowed RED run.
2. Write PowerShell contracts for execution/app leases, safe live-only reset and reparse refusal. Implement Profil-Test.psm1 and run.ps1 with explicit validation.
3. Implement one-worker Playwright config and InstalledApp fixture, native screencast + trace + screenshots + sanitized app journal; keep cleanup bounded to the owned app.
4. Add declarative guest blueprint (two projects/conversations), desktop launcher and 03:00 GTB/InteractiveToken scheduler helpers. Never synthesize authentication.
5. Run only allowed small contracts after build clearance, review, commit owned files, send exact APIs/results/limits to coordinator. Installed EXE demonstration remains coordinator's.

## Review focus
- Build/test lease collision must fail before reset or launch.
- Existing app/reparse chain must prevent reset, retaining all control/artifact directories.
- Awaiting credentials, missing specs, interrupted execution and evidence failures must not look green.
- Report export must preserve standard HTML links and avoid raw credentials/personal content.
- Restart/close may replace/disconnect a CDP target; collect bounded evidence without stopping unrelated processes.
