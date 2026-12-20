import "./scripts/prepare-test-tmpdir.mjs"

import { defineConfig, devices } from "@playwright/test"

import {
  CODEVALANCHE_E2E_RUN_ROOT_ENV,
  prepareCodevalancheE2eServerEnvironment,
} from "./scripts/codevalanche-e2e-profile-isolation.mjs"

// ---------------------------------------------------------------------------
// Wave 12 — minimal Playwright config for the WYSIWYG smoke suite.
//
// Scope:
//   - Chromium only (no Firefox / WebKit / Mobile devices).
//   - One test file under `tests/e2e/`.
//   - No screenshot baselines, no trace harvesting on every run, no
//     visual snapshot infra.
//   - The dev server is spawned by Playwright's webServer so the smoke
//     script is fully self-contained: a single `npx playwright test`
//     starts Next.js + runs the smoke + tears down. Re-uses an
//     already-running dev server on :3000 when present so a local BA
//     workflow (npm run dev in one terminal, smoke in another) stays
//     fast.
//
// Hard constraints from Wave 12's brief:
//   - Do NOT add Puppeteer.
//   - Do NOT add screenshot baselines.
//   - Do NOT broaden the test matrix.
//   - Keep selectors aligned with `data-testid` patterns from prior waves.
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT ?? 3000)
const BASE_URL = process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${PORT}`

// #175: the server's profile locators are set here, never inherited from a
// shell or taken from `.env.local`, and a locator that names the owner's real
// profile stops the run before anything starts. See the module for the incident.
const E2E_SERVER = prepareCodevalancheE2eServerEnvironment(process.env, { port: PORT })
// Workers evaluate this file again; they reuse the main process's run root.
if (E2E_SERVER.runRoot) process.env[CODEVALANCHE_E2E_RUN_ROOT_ENV] = E2E_SERVER.runRoot

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: /.*\.spec\.ts$/,
  // Wave 12.1: globalSetup snapshots the spec-mobile-foundations
  // sidecars + next-env.d.ts so the matching globalTeardown can
  // restore them. The autosave smoke writes a probe paragraph through
  // to the local workspace filesystem and `next dev` flips the
  // import path in next-env.d.ts on startup; both are reverted after
  // the session so repeated runs leave the working tree byte-clean.
  globalSetup: "./tests/e2e/_global-setup.ts",
  globalTeardown: "./tests/e2e/_global-teardown.ts",
  // Smoke is a single small file; one worker keeps Next.js dev server
  // load predictable. Parallelism is not the value driver here.
  workers: 1,
  // Next.js dev compiles routes lazily on first hit. Allow generous
  // per-test timeout so a cold-compile hit on /projects/.../specs/...
  // does not flake the first assertion.
  timeout: 90_000,
  expect: {
    timeout: 15_000,
  },
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? "line" : "list",
  use: {
    baseURL: BASE_URL,
    // Capture trace only on first retry to keep noise low; this suite
    // has retries=0 so traces only land on a manual `--retries=1` run.
    trace: "retain-on-failure",
    // Smoke tests assert visibility / interaction, not pixel fidelity.
    // Disable screenshot capture by default.
    screenshot: "off",
    video: "off",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
      },
    },
  ],
  webServer: {
    // Reuse Next.js's existing dev script so the smoke does not invent
    // a parallel startup path. The script already handles its own
    // Windows env-var setup (NEXT_PRIVATE_OUTPUT_TRACE_ROOT) so we let
    // npm run dev own that contract.
    command: "npm run dev",
    url: BASE_URL,
    // First-compile of the Next.js dev server can take 60-90s on a
    // cold start. webServer waits until it sees a 2xx/3xx on the URL.
    timeout: 180_000,
    // A server that is already running was started with an environment this
    // file cannot see, so it may be the real profile (#175). Reusing one is an
    // explicit choice of whoever started it, never the default.
    reuseExistingServer: !process.env.CI && process.env.CODEVALANCHE_E2E_REUSE_EXISTING_SERVER === "1",
    stdout: "ignore",
    stderr: "pipe",
    env: {
      ...E2E_SERVER.env,
      // Desktop routes are launch-token protected even under local-dev. The
      // browser E2E server has no Electron session to inject that header, so
      // opt in explicitly to the guard's development-only escape hatch.
      // Production ignores this value and remains fail-closed.
      CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN: "1",
      // The trust spec signs its own `codevalanche_session` cookie with
      // source="local-dev" claims (the only source LocalDevEntitlementsProvider
      // accepts). Pinning the session secret lets the spec and the dev server
      // agree on the signature; without it the server generates a random
      // per-process dev secret. Dev/test only — never a production value.
      CODEVALANCHE_SESSION_SECRET:
        process.env.CODEVALANCHE_SESSION_SECRET || "codevalanche-e2e-session-secret-dev-only",
      // Preview annotation journey (codevalanche-studio-preview-annotation.spec.ts):
      // the annotate control and the overlay injection are both gated on this
      // flag, which the packaged desktop app sets for its own sidecar. Without
      // it the rendered acceptance would assert against a hidden feature.
      CODEVALANCHE_PREVIEW_INSPECTOR: "1",
      // O12B delegation journey: the composer's "Use subagents" control reads
      // this server switch through the orchestration route; the journey stays
      // provider-free (consent is declined or seeded, never executed live).
      CODEVALANCHE_MULTI_AGENT_EXECUTION_ENABLED: "1",
      // The canonical conversation-turn ledger requires an absolute user-data
      // root before any agent-loop submit (CODEVALANCHE_DESKTOP_USER_DATA_DIR),
      // and the O10B terminal reattach journey needs the durable event log
      // (CODEVALANCHE_AGENT_EVENT_LOG_ROOT): terminal.exec is a mutating
      // capability the desktop agent API rejects without it. Both, and the
      // workspace registry, come from E2E_SERVER above: the caller's own
      // directory when it gave one, this run's disposable directory otherwise.
      // With CODEVALANCHE_E2E_REUSE_EXISTING_SERVER, a manually started
      // `npm run dev` must export them itself.
    },
  },
})
