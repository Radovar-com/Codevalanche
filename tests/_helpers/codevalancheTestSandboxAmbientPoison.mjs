/**
 * Poisons the ambient user locations, as this process's FIRST side effect.
 *
 * WHY THIS EXISTS. On 2026-08-05 a test run wrote to a PRODUCTION database and
 * overwrote the configuration of an agent that was live on a mission; fixtures
 * then deleted the database, and there was no backup. The causal chain was not
 * "a test named a dangerous path". It was: an isolation locator was UNSET, so
 * production code fell back to the user's real data directory, and the test
 * wrote there without ever mentioning it. Nothing in the test's SOURCE named
 * the location, so no amount of grepping test sources could have seen it.
 *
 * The same fall-back is live in this repository today. With
 * CODEVALANCHE_DESKTOP_USER_DATA_DIR unset, resolveCodevalancheManagedLocalEnginePaths()
 * in lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts resolves to
 * %APPDATA%\Codevalanche Desktop — which on this machine holds codevalanche-session-secret,
 * creator-desktop-secret-authority.json, the provider auth store and a real
 * downloaded GGUF model.
 *
 * WHAT THIS MODULE DOES. It does NOT set CODEVALANCHE_DESKTOP_USER_DATA_DIR. Setting
 * it would REPAIR the leak instead of REVEALING it: every resolver would quietly
 * return a sandbox path and the defective test would look clean. Instead it
 * redirects the ambient fall-backs — APPDATA, LOCALAPPDATA, USERPROFILE, HOME —
 * into four empty, disposable directories inside a caller-supplied sandbox.
 *
 * The consequence is the whole point:
 *
 *   - A test that isolates itself properly (sets its own locator, or mkdtemp's a
 *     root) never resolves through the ambient variables, so the four poison
 *     directories stay EMPTY.
 *   - A test carrying the 2026-08-05 shape resolves through the ambient
 *     fall-back, and every byte it would have written to the user's real data
 *     directory lands inside a poison directory instead — harmlessly, and
 *     VISIBLY. The residue names the defect.
 *
 * Detection is therefore by filesystem residue, not by patching node:fs. That is
 * deliberate and was measured: a monkeypatch on the fs module object is a
 * FALSE-GREEN machine here, because `import { writeFileSync } from "node:fs"`
 * binds the original function at instantiation and never sees the patch. That
 * was measured on this machine (Node v24.18.0) before this module was written,
 * and it is why no fs patch appears anywhere below. Residue
 * has no such blind spot: it is observed after the fact and is agnostic to how
 * the write was performed — named import, namespace import, fs/promises, a
 * stream, a spawned child process, or native code.
 *
 * ABSENCE IS A HARD FAILURE. If CODEVALANCHE_TEST_SANDBOX_ROOT is missing this module
 * THROWS. It never invents a sandbox and never falls back to a real location,
 * because "fell back to a real location when a variable was unset" is the exact
 * defect it exists to catch. A guard that fails open is the bug it is guarding.
 */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

/** The variables production code consults when the isolation locator is unset. */
export const CODEVALANCHE_TEST_AMBIENT_LOCATORS = ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME"]

const sandboxRoot = process.env.CODEVALANCHE_TEST_SANDBOX_ROOT?.trim()
if (!sandboxRoot) {
  throw new Error(
    "codevalancheTestSandboxAmbientPoison: CODEVALANCHE_TEST_SANDBOX_ROOT is unset, so there is no sandbox to " +
      "redirect the ambient user locations into. Refusing to continue: falling back to a real location " +
      "when a locator is unset is the 2026-08-05 defect this module exists to catch.",
  )
}
if (!path.isAbsolute(sandboxRoot)) {
  throw new Error(
    `codevalancheTestSandboxAmbientPoison: CODEVALANCHE_TEST_SANDBOX_ROOT must be absolute, got ${sandboxRoot}.`,
  )
}

const ambientRoot = path.join(sandboxRoot, "ambient")
for (const locator of CODEVALANCHE_TEST_AMBIENT_LOCATORS) {
  const poisoned = path.join(ambientRoot, locator)
  fs.mkdirSync(poisoned, { recursive: true })
  // Preserved so a residue report can state what the real destination would have
  // been on this machine. Read by the pin; never read by production code.
  const real = process.env[locator]
  if (real !== undefined) process.env[`CODEVALANCHE_TEST_SANDBOX_REAL_${locator}`] = real
  process.env[locator] = poisoned
}

// os.homedir() is not an env read on its face, but on Windows it answers from
// USERPROFILE and on POSIX from HOME, so it is already redirected by the loop
// above. This assertion pins that: if a future Node stops honouring the
// variables, os.homedir() would silently point back at the real home and every
// verdict below it would be vacuous.
const observedHome = os.homedir()
const expectedHome = path.join(ambientRoot, process.platform === "win32" ? "USERPROFILE" : "HOME")
if (path.resolve(observedHome) !== path.resolve(expectedHome)) {
  throw new Error(
    `codevalancheTestSandboxAmbientPoison: os.homedir() answered ${observedHome} rather than the poisoned ` +
      `${expectedHome}. The redirect is not in force, so nothing below it can be trusted.`,
  )
}

export const CODEVALANCHE_TEST_SANDBOX_AMBIENT_ROOT = ambientRoot
