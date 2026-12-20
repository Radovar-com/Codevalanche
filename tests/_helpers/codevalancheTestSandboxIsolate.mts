/**
 * Gives THIS test process its own disposable home for Codevalanche's user state, as
 * its first side effect.
 *
 * IMPORT IT FIRST. ESM evaluates imports in source order, so this must be the
 * first import in the file; a locator set in the test body runs after every
 * product module has already been evaluated, and any module that captured a
 * path at import time has already captured the real one.
 *
 * WHY. On 2026-08-05 a test run wrote to a production database and overwrote the
 * configuration of an agent that was live on a mission. The cause was not a
 * dangerous path in a test. It was an isolation locator being UNSET, product
 * code falling back to the user's real data directory, and a test writing there
 * without its source ever naming the destination.
 *
 * WHAT IT SETS. Only Codevalanche's OWN locators — the variables product code checks
 * BEFORE it falls back to an ambient user location:
 *
 *   CODEVALANCHE_DESKTOP_USER_DATA_DIR     the umbrella locator, honoured by the
 *                                     settings loader, the Codex and Claude
 *                                     thread stores, the managed local engine
 *                                     config, the studio permission policy
 *                                     store and the orchestration arbiter.
 *   CODEVALANCHE_DESKTOP_USAGE_STORE_PATH  the usage ledger, which does NOT honour
 *                                     the umbrella locator — it goes straight
 *                                     from LOCALAPPDATA to a real usage.json.
 *                                     Setting the umbrella alone leaves the
 *                                     developer's real ledger writable by tests.
 *   CODEVALANCHE_WORKSPACE_ROOT             the workspace registry. Without this it
 *                                     falls back to `.creator-workspaces` under
 *                                     process.cwd(), leaving invisible residue.
 *
 * WHAT IT MUST NEVER SET. APPDATA, LOCALAPPDATA, USERPROFILE or HOME. Redirecting
 * those would make every leak land somewhere harmless AND INVISIBLE, which would
 * disarm the detector in codevalancheTestSandboxAmbientPoison.mjs for every test that
 * imported this. The detector's whole method is that a correctly isolated test
 * never reaches the ambient variables, so a leak that survives this helper is a
 * resolver that ignores Codevalanche's own locators — and that is a finding, not
 * something to be papered over here.
 *
 * `??=` throughout: a test that deliberately chooses its own location, or a
 * child process handed one by its parent, keeps what it was given. ONE EXCEPTION:
 * a locator that names the real profile was not chosen by any test. It was
 * inherited from the app (a terminal or an agent started inside Codevalanche gets
 * the sidecar's own locators), so it is replaced here, and the other profile
 * locators the sidecar sets (event log, audit chain, settings, model store, the
 * `CREATOR_*` spellings) are unset when they name it — see
 * `isolateCodevalancheTestLaneProfileEnvironment`.
 */
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { isolateCodevalancheTestLaneProfileEnvironment } from "../../scripts/codevalanche-e2e-profile-isolation.mjs"

const sandboxRoot = mkdtempSync(path.join(os.tmpdir(), "codevalanche-test-isolated-"))

const env = process.env as Record<string, string | undefined>
isolateCodevalancheTestLaneProfileEnvironment(env, { isolatedRoot: sandboxRoot })

process.on("exit", () => {
  try {
    rmSync(sandboxRoot, { recursive: true, force: true })
  } catch {
    // A sandbox that outlives the process is litter in the OS temp directory,
    // not a correctness problem. Never let cleanup fail a test run.
  }
})

/** The disposable root, for a test that wants to place its own fixtures inside it. */
export const CODEVALANCHE_TEST_ISOLATED_ROOT = sandboxRoot

/**
 * The locators actually in force, for a test that hands product code an env
 * object of its OWN rather than letting it read `process.env`.
 *
 * Importing this module protects everything that reads `process.env`. It does
 * nothing for a call site written as `env: { PATH: "" }`, because that object
 * has never heard of the sandbox: the resolver walks past three unset locators
 * and lands on `os.homedir()`, which on a developer's machine is the developer.
 * Measured 2026-09-04 in
 * `tests/local-models/codevalanche-desktop-local-engine-death-watch.test.mts`, whose provider
 * fixtures did exactly that and wrote `~/.creator-desktop/claude-threads.json`
 * and `~/AppData/Local/CodevalancheDesktop/usage.json` on every run.
 *
 * Spread this into such an object and the constructed env carries the sandbox
 * with it:
 *
 *   env: { ...CODEVALANCHE_TEST_ISOLATED_LOCATORS, PATH: "" }
 *
 * The values are read back out of `process.env` rather than recomputed, so a
 * process that arrived with its own locators — a child of the sweep, or a test
 * that chose its own — exports the ones that are really in force.
 */
export const CODEVALANCHE_TEST_ISOLATED_LOCATORS: Readonly<Record<string, string>> = Object.freeze({
  CODEVALANCHE_DESKTOP_USER_DATA_DIR: env.CODEVALANCHE_DESKTOP_USER_DATA_DIR as string,
  CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: env.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH as string,
  CODEVALANCHE_WORKSPACE_ROOT: env.CODEVALANCHE_WORKSPACE_ROOT as string,
})
