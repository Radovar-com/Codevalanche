// Puntea de compatibilitate CREATOR_* <-> CODEVALANCHE_* trebuie sa ruleze inainte
// de orice modul care citeste process.env la incarcare.
import { createRequire } from 'node:module'
// The bridge moved to lib/desktop/runtime-shared with the 2026-08-30 Electron
// deletion — it aliases env for the PRODUCT, not for a shell.
createRequire(import.meta.url)('../lib/desktop/runtime-shared/legacy-env-bridge.cjs').applyLegacyEnvAliases()

// `next dev` with the trace root pinned to the repository, on any OS.
//
// The npm script was `set NEXT_PRIVATE_OUTPUT_TRACE_ROOT=%cd%&& next dev`, which
// is cmd.exe syntax. npm runs scripts through cmd on Windows and sh elsewhere,
// so on macOS and Linux the shell read `set` as the POSIX builtin that prints
// the environment, the assignment never happened, and the whole command was a
// syntax error before `next dev` was ever reached. Setting the variable here
// means one spelling that behaves identically on both hosts.
//
// Every argument is forwarded, so `npm run dev -- -p 3799` still works.

import { spawn, execFileSync } from "node:child_process"
import path from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))
const nextBin = path.join(
  repoRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "next.cmd" : "next",
)

// ---------------------------------------------------------------- F-01 guard
//
// Dev must never address the INSTALLED engine port (11540) or the INSTALLED
// model store. A dev process on 11540 issues authenticated start/stop/pull
// commands to the engine the owner is actually using; a dev process on the
// installed store can publish, quarantine or reclaim tens of gigabytes of real
// model artifacts.
//
// The check loads `.env.local` through the SAME loader `next dev` uses, into a
// throwaway environment object, because that file is where these locators
// actually live and it loads strictly after the alias bridge above. Nothing is
// written back into `process.env`: Next loads the file itself, and mutating it
// here would change what the child inherits.
//
// It warns rather than refuses, because choosing to fail a developer's server is
// an owner decision. Set CODEVALANCHE_DEV_REQUIRE_ISOLATION=1 to make it fatal.
function readDevProbeEnv() {
  const probeEnv = { ...process.env }
  const realEnv = process.env
  try {
    process.env = probeEnv
    const { loadEnvConfig } = createRequire(import.meta.url)("@next/env")
    loadEnvConfig(repoRoot, true, { info: () => {}, error: () => {} })
  } catch {
    // A missing/unreadable .env.local is not this guard's business; the check
    // below still runs against the shell environment, which is the other way
    // the owner supplies these locators.
  } finally {
    process.env = realEnv
  }
  return probeEnv
}

async function assertDevIsolation(probeEnv) {
  const { assertCodevalancheDevManagedLocalEngineIsolation } = await import(
    new URL("../lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts", import.meta.url).href
  )
  const verdict = assertCodevalancheDevManagedLocalEngineIsolation(probeEnv)
  if (verdict.ok) return

  const lines = [
    "",
    "  Local AI dev isolation is NOT configured.",
    ...verdict.reasons.map((reason) => `    - ${reason}`),
    `    resolved engine port: ${verdict.port}`,
    `    resolved model store: ${verdict.modelStoreRoot}`,
    "  Both CODEVALANCHE_* and the legacy CREATOR_* spellings are accepted.",
    "",
  ]
  if (probeEnv.CODEVALANCHE_DEV_REQUIRE_ISOLATION === "1") {
    console.error(lines.join("\n"))
    process.exit(1)
  }
  console.warn(lines.join("\n"))
}

// Read once: `@next/env` keeps its first load and answers every later call
// from that cache without applying the files to the object it is given.
const devProbeEnv = readDevProbeEnv()

// TypeScript source cannot be imported by a plain `node scripts/*.mjs` run, so
// the guard is best-effort: a resolution failure must never block `npm run dev`.
try {
  await assertDevIsolation(devProbeEnv)
} catch (error) {
  console.warn(`  Local AI dev isolation check skipped: ${error?.message ?? error}`)
}

// #175: a browser-test server (playwright.config.ts sets the marker) never
// starts against the owner's real profile. Unlike the warning above this is not
// best-effort: it checks the environment AFTER the `.env` files, which is the
// road the 2026-09-09 E2E registrations took into the real profile.
{
  const { checkCodevalancheE2eServerIsolation } = await import("./codevalanche-e2e-profile-isolation.mjs")
  const verdict = checkCodevalancheE2eServerIsolation(devProbeEnv)
  if (!verdict.ok) {
    console.error([
      "",
      "  Refusing to start the browser-test server: it is not isolated from the real profile.",
      ...verdict.reasons.map((reason) => `    - ${reason}`),
      "",
    ].join("\n"))
    process.exit(1)
  }
}

// Never serve an old copy of the app (owner, 17 Oct 2026).
{
  const { checkCodevalancheDevCheckout, CODEVALANCHE_DEV_ALLOW_OLD_COPY_ENV } = await import("./codevalanche-dev-stale-copy-guard.mjs")
  const verdict = checkCodevalancheDevCheckout(repoRoot)
  if (!verdict.ok) {
    console.error([
      "",
      `  Refusing to start: this copy (${repoRoot}) is an OLD copy of Codevalanche.`,
      `    main has ${verdict.behindBy ?? "some"} change(s) it does not have, so it would show an outdated app.`,
      "    Start the dev server from the main checkout, or merge main into this branch first.",
      `    To run it anyway, set ${CODEVALANCHE_DEV_ALLOW_OLD_COPY_ENV}=1.`,
      "",
    ].join("\n"))
    process.exit(1)
  }
}

execFileSync(process.execPath, [path.join(repoRoot, "scripts/build-codevalanche-journal-worker.mjs")], {
  cwd: repoRoot, stdio: "inherit", windowsHide: true,
})
const child = spawn(nextBin, ["dev", ...process.argv.slice(2)], {
  cwd: repoRoot,
  stdio: "inherit",
  // Next resolves the standalone output trace root from this. Without it the
  // trace can climb above the repository and pull in unrelated workspaces.
  env: { ...process.env, NEXT_PRIVATE_OUTPUT_TRACE_ROOT: repoRoot },
  // .cmd is not directly executable by CreateProcess; it needs the shell.
  shell: process.platform === "win32",
})

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
    return
  }
  process.exit(code ?? 0)
})
