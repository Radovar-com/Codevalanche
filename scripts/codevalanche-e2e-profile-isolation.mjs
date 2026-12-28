import { mkdtempSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"

// A browser-test server never writes into the owner's real profile (#175).
//
// On 2026-09-09 the E2E specs registered their temporary projects in the REAL
// `%APPDATA%\creator-desktop\.creator-workspaces`: `playwright.config.ts` set no
// workspace root, so `next dev` took the one in `.env.local`, which pointed at the
// installed app's profile. Those registrations are still there, dead, a month
// later. The same thing happens from any shell that inherited the sidecar's own
// locators (a terminal or an agent started from inside the app): the config used
// to spread `process.env` into the server and keep what it found.
//
// So the server's profile locators are always set explicitly (an inherited value
// is kept only when it is NOT the real profile; an absent one gets a fresh
// directory for this run), and a locator that names the real profile is a refusal,
// not a warning. Next never overrides a variable that is already set
// (`@next/env` `processEnv`), so `.env.local` cannot win against the explicit
// value; `scripts/codevalanche-dev.mjs` repeats the check against the environment
// AFTER the `.env` files, so the guarantee does not rest on that precedence alone.
//
// Node test lanes take the same road (`node --test` started from such a shell) and
// are made safe by `isolateCodevalancheTestLaneProfileEnvironment` below.

/** Set on the browser-test server only; `codevalanche-dev.mjs` refuses to start a real-profile server under it. */
export const CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV = "CODEVALANCHE_E2E_PROFILE_ISOLATION"

/** The run's disposable root, kept in the environment so Playwright's workers reuse the main process's. */
export const CODEVALANCHE_E2E_RUN_ROOT_ENV = "CODEVALANCHE_E2E_RUN_ROOT"

/** Locators the server always receives. The leaf is the run-root subdirectory used when none was given. */
export const CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS = Object.freeze([
  Object.freeze({ name: "CODEVALANCHE_WORKSPACE_ROOT", legacy: "CREATOR_WORKSPACE_ROOT", leaf: "workspaces" }),
  Object.freeze({ name: "CODEVALANCHE_DESKTOP_USER_DATA_DIR", legacy: "CREATOR_DESKTOP_USER_DATA_DIR", leaf: "user-data" }),
  Object.freeze({ name: "CODEVALANCHE_AGENT_EVENT_LOG_ROOT", legacy: "CREATOR_AGENT_EVENT_LOG_ROOT", leaf: "agent-events" }),
])

/** Locators the server reads only when set; they are refused when they name the real profile, never invented. */
export const CODEVALANCHE_E2E_CHECKED_PROFILE_LOCATORS = Object.freeze([
  Object.freeze({ name: "CODEVALANCHE_DESKTOP_SETTINGS_PATH", legacy: "CREATOR_DESKTOP_SETTINGS_PATH" }),
  Object.freeze({ name: "CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT", legacy: "CREATOR_AUDIT_LOCAL_CHAIN_ROOT" }),
  Object.freeze({ name: "CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE", legacy: "CREATOR_MANAGED_ENGINE_MODEL_STORE" }),
  Object.freeze({ name: "CODEVALANCHE_DESKTOP_USAGE_STORE_PATH", legacy: "CREATOR_DESKTOP_USAGE_STORE_PATH" }),
])

/**
 * Every directory that holds the owner's real state.
 *
 * The first is the installed app's profile, the same answer as
 * `resolve_codevalanche_user_data_path` in `desktop/src-tauri/src/sidecar.rs`.
 * The others are the last-resort roots product code writes when no locator is
 * set (`tools/runtime-packs/codevalancheDesktopUserDataRoot.ts`): reaching them from a
 * test server is the same incident by another road.
 */
export function resolveCodevalancheRealProfileRoots(input = {}) {
  const env = input.env ?? process.env
  const platform = input.platform ?? process.platform
  // Windows answers `os.homedir()` from USERPROFILE; a POSIX shell's HOME comes second there.
  const homeVariables = platform === "win32" ? [env.USERPROFILE, env.HOME] : [env.HOME, env.USERPROFILE]
  const home = homeVariables.find((value) => value?.trim())?.trim() || (input.homedir ?? os.homedir)()
  const pathApi = platform === "win32" ? path.win32 : path.posix
  const roots = []
  const add = (...segments) => {
    if (segments.every((segment) => typeof segment === "string" && segment.trim())) roots.push(pathApi.resolve(...segments))
  }
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || pathApi.join(home, "AppData", "Roaming")
    const localAppData = env.LOCALAPPDATA?.trim() || pathApi.join(home, "AppData", "Local")
    add(appData, "creator-desktop")
    add(appData, "Codevalanche Desktop")
    add(localAppData, "CodevalancheDesktop")
    add(home, ".creator-desktop")
  } else if (platform === "darwin") {
    add(home, "Library", "Application Support", "creator-desktop")
    add(home, "Library", "Application Support", "Codevalanche Desktop")
    add(home, ".creator-desktop")
  } else {
    add(home, ".creator-desktop")
  }
  return [...new Set(roots)]
}

/**
 * The locators in `env` that name a real-profile directory or anything inside one,
 * under either spelling. A path is also compared through the physical location of
 * its nearest existing ancestor, so a junction or symlink to the profile is caught.
 */
export function findCodevalancheE2eRealProfileLocators(env, input = {}) {
  const platform = input.platform ?? process.platform
  const realRoots = input.realRoots ?? resolveCodevalancheRealProfileRoots({ env, platform, homedir: input.homedir })
  const physical = input.physicalPath ?? physicalPathOfNearestAncestor
  const comparable = (value) => comparablePath(value, platform)
  const roots = realRoots.flatMap((root) => [comparable(root), comparable(physical(root, platform))])
  const violations = []
  for (const locator of [...CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS, ...CODEVALANCHE_E2E_CHECKED_PROFILE_LOCATORS]) {
    for (const name of [locator.name, locator.legacy]) {
      const value = readEnv(env, name, platform)?.trim()
      if (!value) continue
      const candidates = [comparable(value), comparable(physical(value, platform))]
      if (candidates.some((candidate) => roots.some((root) => isSameOrInside(candidate, root)))) {
        violations.push({ name, value })
      }
    }
  }
  return violations
}

/**
 * The browser-test server's environment: `env` plus every profile locator set
 * explicitly, under both spellings. Throws, naming the variables, when any of them
 * would put the server in the real profile.
 */
export function prepareCodevalancheE2eServerEnvironment(env = process.env, input = {}) {
  const platform = input.platform ?? process.platform
  const refuse = (violations) => {
    throw new Error([
      "Refusing to start the browser-test server against the real Codevalanche profile.",
      ...violations.map((violation) => `  ${violation.name}=${violation.value}`),
      "Unset these variables (a disposable directory is created for the run) or point them at a throwaway directory.",
    ].join("\n"))
  }
  const inherited = findCodevalancheE2eRealProfileLocators(env, input)
  if (inherited.length > 0) refuse(inherited)

  const server = { ...env }
  setEnv(server, CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV, "1", platform)
  let runRoot = readEnv(env, CODEVALANCHE_E2E_RUN_ROOT_ENV, platform)?.trim() || ""
  const ensureRunRoot = () => {
    if (!runRoot) {
      runRoot = (input.createRunRoot ?? ((prefix) => mkdtempSync(path.join(os.tmpdir(), prefix))))(
        `codevalanche-e2e-${input.port ?? "server"}-`,
      )
    }
    return runRoot
  }
  for (const locator of CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS) {
    const value = readEnv(env, locator.name, platform)?.trim() || readEnv(env, locator.legacy, platform)?.trim()
      || path.join(ensureRunRoot(), locator.leaf)
    setEnv(server, locator.name, value, platform)
    setEnv(server, locator.legacy, value, platform)
  }
  if (runRoot) setEnv(server, CODEVALANCHE_E2E_RUN_ROOT_ENV, runRoot, platform)
  const prepared = findCodevalancheE2eRealProfileLocators(server, input)
  if (prepared.length > 0) refuse(prepared)
  return { env: server, runRoot: runRoot || null }
}

/**
 * The same refusal for a server that is about to start under the isolation marker:
 * `env` is the environment after the `.env` files were applied. A defaulted locator
 * that is missing there would fall back to a product default, so it is refused too.
 */
export function checkCodevalancheE2eServerIsolation(env, input = {}) {
  const platform = input.platform ?? process.platform
  if (readEnv(env, CODEVALANCHE_E2E_PROFILE_ISOLATION_ENV, platform) !== "1") return { ok: true, reasons: [] }
  const reasons = findCodevalancheE2eRealProfileLocators(env, input)
    .map((violation) => `${violation.name} names the real profile: ${violation.value}`)
  for (const locator of CODEVALANCHE_E2E_DEFAULTED_PROFILE_LOCATORS) {
    if (!readEnv(env, locator.name, platform)?.trim()) reasons.push(`${locator.name} is not set; the server would use a product default`)
  }
  return { ok: reasons.length === 0, reasons }
}

/**
 * Locators a Node test lane points at its own disposable root
 * (`scripts/prepare-contained-fs-test-probe.mjs`, `tests/_helpers/codevalancheTestSandboxIsolate.mts`).
 * The leaf is the path under that root.
 */
export const CODEVALANCHE_TEST_LANE_PROFILE_LOCATORS = Object.freeze([
  Object.freeze({ name: "CODEVALANCHE_DESKTOP_USER_DATA_DIR", leaf: "user-data" }),
  Object.freeze({ name: "CODEVALANCHE_DESKTOP_USAGE_STORE_PATH", leaf: "usage.json" }),
  Object.freeze({ name: "CODEVALANCHE_WORKSPACE_ROOT", leaf: "workspaces" }),
])

/**
 * A Node test lane's profile locators, made safe in place.
 *
 * A terminal or an agent started inside the app inherits the sidecar's locators
 * (`build_sidecar_environment` in `desktop/src-tauri/src/sidecar.rs`), and the lane
 * preloads used to keep whatever they found (`??=`), so a lane started there wrote
 * into the reference profile. A locator that names a throwaway location is still kept:
 * tests and parent processes choose their own on purpose. One that names the real
 * profile, under either spelling and in any case, is dropped. The three lane
 * locators then get the lane's own path; every other one stays unset, because its
 * product default sits under the user-data or workspace root the lane has just
 * pointed into its sandbox (settings, agent event log, audit chain, model store),
 * and a `CREATOR_*` spelling is read only when the current name is absent.
 *
 * Names what it overrode on one stderr line (never the values) and returns the names.
 */
export function isolateCodevalancheTestLaneProfileEnvironment(env, input) {
  const platform = input.platform ?? process.platform
  const overridden = unsetCodevalancheRealProfileLocators(env, { ...input, platform })
  for (const locator of CODEVALANCHE_TEST_LANE_PROFILE_LOCATORS) {
    if (readEnv(env, locator.name, platform) === undefined) setEnv(env, locator.name, path.join(input.isolatedRoot, locator.leaf), platform)
  }
  if (overridden.length > 0) {
    const pointed = new Set(CODEVALANCHE_TEST_LANE_PROFILE_LOCATORS.map((locator) => locator.name))
    const described = overridden.map((name) => `${name} (${pointed.has(name) ? "lane sandbox" : "unset"})`)
    ;(input.report ?? ((line) => process.stderr.write(`${line}\n`)))(
      `Codevalanche test lane: ignored inherited locators that name the real profile: ${described.join(", ")}`,
    )
  }
  return overridden
}

/**
 * Unsets, in place, every profile locator in `env` that names the real profile, under
 * either spelling and in any case, and returns the names. The isolation pin's probe
 * (`tests/_helpers/codevalancheTestSandboxProbe.mts`) uses it alone: its children
 * must run without Codevalanche's locators, not with the lane's.
 */
export function unsetCodevalancheRealProfileLocators(env, input = {}) {
  const platform = input.platform ?? process.platform
  const realRoots = input.realRoots ?? resolveCodevalancheTestLaneRealProfileRoots(env, { platform, homedir: input.homedir })
  const names = findCodevalancheE2eRealProfileLocators(env, { ...input, platform, realRoots }).map((violation) => violation.name)
  for (const name of names) deleteEnv(env, name, platform)
  return names
}

/**
 * The real-profile roots, also as they were before the isolation pin poisoned the
 * ambient locations: its probe children run with APPDATA, LOCALAPPDATA, USERPROFILE
 * and HOME redirected and keep the originals in `CODEVALANCHE_TEST_SANDBOX_REAL_<name>`
 * (`tests/_helpers/codevalancheTestSandboxAmbientPoison.mjs`), while a locator they
 * inherited still names the owner's real directories.
 */
function resolveCodevalancheTestLaneRealProfileRoots(env, input) {
  const roots = resolveCodevalancheRealProfileRoots({ env, ...input })
  const preserved = {}
  for (const name of ["APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME"]) {
    const real = readEnv(env, `CODEVALANCHE_TEST_SANDBOX_REAL_${name}`, input.platform)?.trim()
    if (real) preserved[name] = real
  }
  if (Object.keys(preserved).length > 0) roots.push(...resolveCodevalancheRealProfileRoots({ env: { ...env, ...preserved }, ...input }))
  return [...new Set(roots)]
}

function readEnv(env, name, platform) {
  if (platform !== "win32" || Object.prototype.hasOwnProperty.call(env, name)) return env[name]
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase())
  return key === undefined ? undefined : env[key]
}

/** Windows names are case-insensitive: one spelling per name, or the child sees whichever won. */
function setEnv(env, name, value, platform) {
  if (platform === "win32") {
    for (const key of Object.keys(env)) if (key !== name && key.toUpperCase() === name.toUpperCase()) delete env[key]
  }
  env[name] = value
}

function deleteEnv(env, name, platform) {
  for (const key of Object.keys(env)) if (key === name || (platform === "win32" && key.toUpperCase() === name.toUpperCase())) delete env[key]
}

function comparablePath(value, platform) {
  const pathApi = platform === "win32" ? path.win32 : path.posix
  const resolved = pathApi.resolve(value).replace(/[\\/]+$/u, "")
  return platform === "win32" ? resolved.replace(/\//gu, "\\").toLowerCase() : resolved
}

function isSameOrInside(candidate, root) {
  if (candidate === root) return true
  const separator = candidate.includes("\\") || root.includes("\\") ? "\\" : "/"
  return candidate.startsWith(root.endsWith(separator) ? root : `${root}${separator}`)
}

function physicalPathOfNearestAncestor(value, platform) {
  const pathApi = platform === "win32" ? path.win32 : path.posix
  let current = pathApi.resolve(value)
  const rest = []
  while (true) {
    try {
      return pathApi.join(realpathSync.native(current), ...rest)
    } catch {
      const parent = pathApi.dirname(current)
      if (parent === current) return pathApi.resolve(value)
      rest.unshift(pathApi.basename(current))
      current = parent
    }
  }
}
