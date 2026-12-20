/**
 * The scenario process's identity, written BEFORE any product module is
 * evaluated (P2: "the session secret is new, temporary, set before the
 * product's imports"). Import it first, through `_harness.mts`.
 *
 * - The session secret is minted here, per process, from the OS CSPRNG. It is
 *   never a fixture constant, never read from a profile, never written to disk.
 * - The identity adapter is the desktop's own (`desktop-cookie`): a request is
 *   admitted only with a cookie the product's verifier accepts.
 * - The journal root is a fresh directory inside this process's disposable
 *   sandbox (C:, never the owner's journal).
 */
import "../_helpers/declareTestRuntime.mts"
import { CODEVALANCHE_TEST_ISOLATED_ROOT } from "../_helpers/codevalancheTestSandboxIsolate.mts"
import { randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const SCENARIO_SESSION_SECRET = randomBytes(32).toString("hex")
export const SCENARIO_SANDBOX_ROOT = fs.realpathSync(CODEVALANCHE_TEST_ISOLATED_ROOT)
export const SCENARIO_JOURNAL_ROOT = path.join(SCENARIO_SANDBOX_ROOT, `scenario-journal-${randomUUID()}`)

const env = process.env as Record<string, string | undefined>

// Every location a scenario writes must be inside this process's disposable
// sandbox: user data (session revocations included), the workspace registry
// and the journal. Anything else refuses to start, before any product code runs.
for (const locator of ["CODEVALANCHE_DESKTOP_USER_DATA_DIR", "CODEVALANCHE_DESKTOP_USAGE_STORE_PATH", "CODEVALANCHE_WORKSPACE_ROOT"]) {
  const value = env[locator]
  const inside = value ? path.relative(path.resolve(os.tmpdir()), path.resolve(value)) : ".."
  if (!value || inside.startsWith("..") || path.isAbsolute(inside)) {
    throw new Error(`scenario_sandbox_locator_outside_temp:${locator}`)
  }
}

env.CODEVALANCHE_SESSION_SECRET = SCENARIO_SESSION_SECRET
env.CODEVALANCHE_IDENTITY_ADAPTER = "desktop-cookie"
env.CODEVALANCHE_ALLOW_LOCAL_DEV_IDENTITY = "1"
env.CODEVALANCHE_DESKTOP_ALLOW_NO_LAUNCH_TOKEN = "1"
env.CODEVALANCHE_AGENT_EVENT_LOG_ROOT = SCENARIO_JOURNAL_ROOT
for (const inherited of [
  "CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH",
  "CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET",
  "CODEVALANCHE_AGENT_EVENT_LOG_AUDIT_KEY_PATH",
  "CODEVALANCHE_ACCOUNTS_SERVICE_CLIENT_ID",
  "CODEVALANCHE_SERVICE_MODE",
  "CODEVALANCHE_DESKTOP_LAUNCH_TOKEN",
]) delete env[inherited]
