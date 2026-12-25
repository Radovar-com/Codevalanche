/**
 * #175: A BROWSER-TEST SERVER NEVER WRITES INTO THE OWNER'S REAL PROFILE.
 *
 * On 2026-09-09 the E2E specs registered their temporary projects in the real
 * `%APPDATA%\creator-desktop\.creator-workspaces`: `playwright.config.ts` set no
 * workspace root, so `next dev` took the one `.env.local` named. The same road is
 * open from any shell that inherited the app's own locators (a terminal or an
 * agent started inside Codevalanche), and through a reused dev server whose
 * environment the config cannot see.
 *
 * Every test here builds its own "real profile" under a temporary home, so the
 * refusals are proven without ever naming the owner's directories.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS,
  CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV,
  CODEVALANCHE_E2E_RUN_ROOT_ENV,
  checkCodevalancheE2eServerIsolation,
  prepareCodevalancheE2eServerEnvironment,
  resolveCodevalancheRealProfileRoots,
} from "../../scripts/codevalanche-e2e-profile-isolation.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const ISOLATION_MODULE = path.join(REPO_ROOT, "scripts", "codevalanche-e2e-profile-isolation.mjs")
const REFUSAL = "Refusing to start the browser-test server"

type Sandbox = { root: string; home: string; appData: string; realProfile: string; throwaway: string; tmp: string }

/** Where the installed app keeps its profile on this platform: `profile` in `codevalanche-platform/src/paths.rs`. */
function installedProfile(home: string, appData: string): string {
  if (process.platform === "win32") return path.join(appData, "creator-desktop")
  if (process.platform === "darwin") return path.join(home, "Library", "Application Support", "creator-desktop")
  return path.join(home, ".creator-desktop")
}

function sandbox(t: { after: (callback: () => void) => void }): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-e2e-isolation-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, "home")
  const appData = path.join(home, "AppData", "Roaming")
  const realProfile = installedProfile(home, appData)
  const throwaway = path.join(root, "throwaway")
  const tmp = path.join(root, "tmp")
  for (const directory of [realProfile, path.join(home, "AppData", "Local"), throwaway, tmp]) fs.mkdirSync(directory, { recursive: true })
  return { root, home, appData, realProfile, throwaway, tmp }
}

/** The environment of a shell on a machine whose home is the sandbox's: no locator of any spelling. */
function shellEnvironment(box: Sandbox, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/^(CODEVALANCHE|CREATOR)_/iu.test(key)) continue
    // NODE_ENV=test would make `@next/env` skip `.env.local`, the file under test.
    if (/^(CI|NODE_ENV|PORT|PLAYWRIGHT_BASE_URL|APPDATA|LOCALAPPDATA|USERPROFILE|HOME|TEMP|TMP|TMPDIR)$/iu.test(key)) continue
    env[key] = value
  }
  Object.assign(env, {
    APPDATA: box.appData,
    LOCALAPPDATA: path.join(box.home, "AppData", "Local"),
    USERPROFILE: box.home,
    HOME: box.home,
    TEMP: box.tmp,
    TMP: box.tmp,
    TMPDIR: box.tmp,
  }, extra)
  return env as NodeJS.ProcessEnv
}

const neverCreate = () => {
  throw new Error("a refused server must not get a run directory")
}

test("the real profile is the installed app's own directory, the name the shell pins", () => {
  const roots = resolveCodevalancheRealProfileRoots({
    platform: "win32",
    env: { APPDATA: "C:\\Users\\owner\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\owner\\AppData\\Local", USERPROFILE: "C:\\Users\\owner" },
  })
  assert.equal(roots[0], "C:\\Users\\owner\\AppData\\Roaming\\creator-desktop")
  assert.ok(roots.includes("C:\\Users\\owner\\AppData\\Local\\CodevalancheDesktop"), "and the product's last-resort state root")
  // The Tauri shell is what decides the directory; a rename there must fail here.
  const shellSource = path.join(REPO_ROOT, "desktop", "src-tauri", "src")
  const sidecar = fs.readFileSync(path.join(shellSource, "sidecar.rs"), "utf8")
  const installIdentity = fs.readFileSync(path.join(shellSource, "install_identity.rs"), "utf8")
  assert.match(sidecar, /pub const CODEVALANCHE_USER_DATA_DIR_NAME: &str = crate::install_identity::USER_DATA_DIR_NAME;/u)
  assert.match(installIdentity, /pub const USER_DATA_DIR_NAME: &str = if REHEARSAL \{ "creator-desktop-rehearsal" \} else \{ "creator-desktop" \};/u)
})

test("an inherited locator that names the real profile is a refusal, under any spelling or alias", (t) => {
  const box = sandbox(t)
  const base = shellEnvironment(box)
  const refused = (extra: Record<string, string>, name: string) => {
    assert.throws(
      () => prepareCodevalancheE2eServerEnvironment({ ...base, ...extra }, { createRunRoot: neverCreate }),
      (error: Error) => error.message.includes(REFUSAL) && error.message.includes(name),
      `${name} pointing into the real profile must stop the run`,
    )
  }
  // The shape a terminal inside the app inherits from the sidecar.
  refused({ CODEVALANCHE_WORKSPACE_ROOT: path.join(box.realProfile, ".creator-workspaces") }, "CODEVALANCHE_WORKSPACE_ROOT")
  refused({ CREATOR_DESKTOP_USER_DATA_DIR: box.realProfile }, "CREATOR_DESKTOP_USER_DATA_DIR")
  refused({ CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(box.realProfile, "settings.json") }, "CODEVALANCHE_DESKTOP_SETTINGS_PATH")

  // A directory link to the profile is the profile.
  const alias = path.join(box.root, "profile-alias")
  fs.symlinkSync(box.realProfile, alias, process.platform === "win32" ? "junction" : "dir")
  refused({ CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(alias, "agent-events") }, "CODEVALANCHE_AGENT_EVENT_LOG_ROOT")

  if (process.platform === "win32") {
    // Windows names and paths are case-insensitive; a copied environment is not.
    refused({ codevalanche_workspace_root: path.join(box.realProfile.toUpperCase(), ".creator-workspaces") }, "CODEVALANCHE_WORKSPACE_ROOT")
  }
})

test("with no locator given, the server gets one fresh directory for the run, under both spellings", (t) => {
  const box = sandbox(t)
  const runRoot = path.join(box.throwaway, "run")
  const prefixes: string[] = []
  const prepared = prepareCodevalancheE2eServerEnvironment(shellEnvironment(box), {
    port: 3979,
    createRunRoot: (prefix: string) => {
      prefixes.push(prefix)
      fs.mkdirSync(runRoot)
      return runRoot
    },
  })
  assert.deepEqual(prefixes, ["codevalanche-e2e-3979-"], "one directory per run, named after its port")
  assert.equal(prepared.runRoot, runRoot)
  assert.equal(prepared.env[CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV], "1")
  assert.equal(prepared.env[CODEVALANCHE_E2E_RUN_ROOT_ENV], runRoot)
  for (const locator of CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS) {
    assert.equal(prepared.env[locator.name], path.join(runRoot, locator.leaf))
    assert.equal(prepared.env[locator.legacy], path.join(runRoot, locator.leaf), `${locator.legacy} cannot disagree with ${locator.name}`)
  }
})

test("a caller's own throwaway directory is kept, and a Playwright worker reuses the main process's run", (t) => {
  const box = sandbox(t)
  const mine = path.join(box.throwaway, "mine")
  const runRoot = path.join(box.throwaway, "run")
  const prepared = prepareCodevalancheE2eServerEnvironment(
    shellEnvironment(box, { CREATOR_WORKSPACE_ROOT: mine, [CODEVALANCHE_E2E_RUN_ROOT_ENV]: runRoot }),
    { createRunRoot: () => assert.fail("a worker must not create a second run directory") },
  )
  assert.equal(prepared.env.CODEVALANCHE_WORKSPACE_ROOT, mine)
  assert.equal(prepared.env.CREATOR_WORKSPACE_ROOT, mine)
  assert.equal(prepared.env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, path.join(runRoot, "user-data"))
  if (process.platform === "win32") {
    const lowercase = prepareCodevalancheE2eServerEnvironment(
      shellEnvironment(box, { codevalanche_workspace_root: mine, [CODEVALANCHE_E2E_RUN_ROOT_ENV]: runRoot }),
      { createRunRoot: neverCreate },
    )
    const spellings = Object.keys(lowercase.env).filter((key) => key.toUpperCase() === "CODEVALANCHE_WORKSPACE_ROOT")
    assert.deepEqual(spellings, ["CODEVALANCHE_WORKSPACE_ROOT"], "one key per name, or the child sees whichever won")
  }
})

test("a marked server is held to the same rule after the `.env` files; an unmarked one is not", (t) => {
  const box = sandbox(t)
  const safe = Object.fromEntries(CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS.map((locator) => [locator.name, path.join(box.throwaway, locator.leaf)]))
  const marked = { ...shellEnvironment(box), [CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV]: "1" }

  assert.deepEqual(checkCodevalancheE2eServerIsolation({ ...marked, ...safe }), { ok: true, reasons: [] })

  const missing = checkCodevalancheE2eServerIsolation(marked)
  assert.equal(missing.ok, false)
  assert.equal(missing.reasons.length, CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS.length, "a missing locator falls back to a product default")

  const real = checkCodevalancheE2eServerIsolation({ ...marked, ...safe, CODEVALANCHE_WORKSPACE_ROOT: path.join(box.realProfile, ".creator-workspaces") })
  assert.equal(real.ok, false)
  assert.match(real.reasons.join("\n"), /CODEVALANCHE_WORKSPACE_ROOT names the real profile/u)

  // Plain `npm run dev` is unchanged: refusing a developer's own server is an owner decision.
  assert.equal(checkCodevalancheE2eServerIsolation({ ...shellEnvironment(box), CODEVALANCHE_WORKSPACE_ROOT: path.join(box.realProfile, ".creator-workspaces") }).ok, true)
})

test("`.env.local` never overrides an explicit locator, and a marked server whose only locator is in it is refused", (t) => {
  const box = sandbox(t)
  const app = path.join(box.root, "app")
  fs.mkdirSync(app)
  fs.writeFileSync(path.join(app, ".env.local"), `CODEVALANCHE_WORKSPACE_ROOT=${path.join(box.realProfile, ".creator-workspaces")}\n`)
  // The same loader, the same call and the same throwaway object `scripts/codevalanche-dev.mjs` uses.
  const probe = (extra: Record<string, string>) => {
    const result = spawnSync(process.execPath, [
      "--input-type=module",
      "--eval",
      [
        `import { createRequire } from "node:module"`,
        `const { loadEnvConfig } = createRequire(${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, "package.json")).href)})("@next/env")`,
        `const { checkCodevalancheE2eServerIsolation } = await import(${JSON.stringify(pathToFileURL(ISOLATION_MODULE).href)})`,
        `const probeEnv = { ...process.env }`,
        `const realEnv = process.env`,
        `process.env = probeEnv`,
        `loadEnvConfig(${JSON.stringify(app)}, true, { info() {}, error() {} })`,
        `process.env = realEnv`,
        `process.stdout.write(JSON.stringify({ root: probeEnv.CODEVALANCHE_WORKSPACE_ROOT, verdict: checkCodevalancheE2eServerIsolation(probeEnv) }))`,
      ].join("\n"),
    ], { cwd: REPO_ROOT, env: shellEnvironment(box, { [CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV]: "1", ...extra }), encoding: "utf8", windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout) as { root: string; verdict: { ok: boolean; reasons: string[] } }
  }
  const others = {
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(box.throwaway, "user-data"),
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(box.throwaway, "agent-events"),
  }
  const explicit = probe({ ...others, CODEVALANCHE_WORKSPACE_ROOT: path.join(box.throwaway, "workspaces") })
  assert.equal(explicit.root, path.join(box.throwaway, "workspaces"), "the explicit value is what the server reads")
  assert.equal(explicit.verdict.ok, true)

  const fromFile = probe(others)
  assert.equal(fromFile.root, path.join(box.realProfile, ".creator-workspaces"), "the precondition: the file did supply it")
  assert.equal(fromFile.verdict.ok, false)
  assert.match(fromFile.verdict.reasons.join("\n"), /CODEVALANCHE_WORKSPACE_ROOT names the real profile/u)
})

function loadPlaywrightConfig(box: Sandbox, extra: Record<string, string> = {}) {
  return spawnSync(process.execPath, [
    "--experimental-strip-types",
    "--input-type=module",
    "--eval",
    [
      `const config = (await import("./playwright.config.ts")).default`,
      `const env = config.webServer.env`,
      `const names = Object.keys(env).filter((key) => /^(CODEVALANCHE|CREATOR)_(WORKSPACE_ROOT|DESKTOP_USER_DATA_DIR|AGENT_EVENT_LOG_ROOT|E2E_)/u.test(key))`,
      `process.stdout.write(JSON.stringify({ env: Object.fromEntries(names.map((key) => [key, env[key]])), reuse: config.webServer.reuseExistingServer }))`,
    ].join("\n"),
  ], { cwd: REPO_ROOT, env: shellEnvironment(box, extra), encoding: "utf8", windowsHide: true })
}

test("playwright.config.ts gives a clean shell's server a disposable profile and never reuses a server by default", (t) => {
  const box = sandbox(t)
  const loaded = loadPlaywrightConfig(box)
  assert.equal(loaded.status, 0, loaded.stderr)
  const { env, reuse } = JSON.parse(loaded.stdout) as { env: Record<string, string>; reuse: boolean }
  const runRoot = env[CODEVALANCHE_E2E_RUN_ROOT_ENV]
  assert.ok(runRoot && path.dirname(runRoot) === box.tmp, `the run directory is a fresh temporary one: ${runRoot}`)
  assert.equal(env[CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV], "1")
  for (const locator of CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS) {
    assert.equal(env[locator.name], path.join(runRoot, locator.leaf))
    assert.equal(env[locator.legacy], path.join(runRoot, locator.leaf))
  }
  assert.equal(reuse, false, "a server already listening was started with an environment nobody here checked")

  const optedIn = loadPlaywrightConfig(box, { CODEVALANCHE_E2E_REUSE_EXISTING_SERVER: "1" })
  assert.equal(optedIn.status, 0, optedIn.stderr)
  assert.equal((JSON.parse(optedIn.stdout) as { reuse: boolean }).reuse, true, "reuse stays available as an explicit choice")
})

test("playwright.config.ts stops a run started from a shell that inherited the app's real profile", (t) => {
  const box = sandbox(t)
  const loaded = loadPlaywrightConfig(box, {
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: box.realProfile,
    CODEVALANCHE_WORKSPACE_ROOT: path.join(box.realProfile, ".creator-workspaces"),
  })
  assert.notEqual(loaded.status, 0, "the run must not start")
  assert.match(loaded.stderr, new RegExp(REFUSAL, "u"))
  assert.match(loaded.stderr, /CODEVALANCHE_WORKSPACE_ROOT=/u)
  assert.deepEqual(fs.readdirSync(box.tmp), [], "and nothing was created for it")
})

test("`npm run dev` under the marker stops before building or spawning anything", (t) => {
  const box = sandbox(t)
  // Every step after the guard goes through these two; reaching one is the observable.
  const stub = path.join(box.root, "stub-dev-steps.mjs")
  fs.writeFileSync(stub, [
    `import childProcess from "node:child_process"`,
    `import { syncBuiltinESMExports } from "node:module"`,
    `const reached = (step) => () => { process.stderr.write("DEV_STEP_REACHED:" + step + "\\n"); process.exit(97) }`,
    `childProcess.execFileSync = reached("execFileSync")`,
    `childProcess.spawn = reached("spawn")`,
    `syncBuiltinESMExports()`,
  ].join("\n"))
  const runDev = (extra: Record<string, string>) => spawnSync(
    process.execPath,
    ["--import", pathToFileURL(stub).href, path.join(REPO_ROOT, "scripts", "codevalanche-dev.mjs")],
    { cwd: REPO_ROOT, env: shellEnvironment(box, extra), encoding: "utf8", windowsHide: true, timeout: 120_000 },
  )
  const safe = Object.fromEntries(CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS.map((locator) => [locator.name, path.join(box.throwaway, locator.leaf)]))
  const marker = { [CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV]: "1" }

  const unset = runDev(marker)
  assert.equal(unset.status, 1, unset.stderr)
  assert.match(unset.stderr, new RegExp(REFUSAL, "u"))
  assert.match(unset.stderr, /CODEVALANCHE_WORKSPACE_ROOT is not set/u)
  assert.doesNotMatch(unset.stderr, /DEV_STEP_REACHED/u)

  const real = runDev({ ...marker, ...safe, CODEVALANCHE_WORKSPACE_ROOT: path.join(box.realProfile, ".creator-workspaces") })
  assert.equal(real.status, 1, real.stderr)
  assert.match(real.stderr, /CODEVALANCHE_WORKSPACE_ROOT names the real profile/u)
  assert.doesNotMatch(real.stderr, /DEV_STEP_REACHED/u)

  const isolated = runDev({ ...marker, ...safe })
  assert.equal(isolated.status, 97, isolated.stderr)
  assert.match(isolated.stderr, /DEV_STEP_REACHED:execFileSync/u, "an isolated server goes on to start")
})
