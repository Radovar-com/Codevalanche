/**
 * #175 FOR NODE LANES: `node --test` NEVER WRITES INTO THE OWNER'S REAL PROFILE.
 *
 * A terminal or an agent started inside Codevalanche inherits the sidecar's own
 * locators (`build_sidecar_environment` in `desktop/src-tauri/src/sidecar.rs`), every
 * one of them inside the installed app's profile. The lane preload
 * (`scripts/prepare-contained-fs-test-probe.mjs`) and the per-file isolate
 * (`tests/_helpers/codevalancheTestSandboxIsolate.mts`) used `??=`, so an inherited
 * real-profile locator won and a lane run from such a shell wrote into the owner's
 * data. A location a caller chose on purpose must still be kept.
 *
 * Every child here runs on a temporary home whose own `creator-desktop` plays the
 * real profile, so nothing below ever names the owner's directories.
 */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  isolateCodevalancheTestLaneProfileEnvironment,
  unsetCodevalancheRealProfileLocators,
} from "../../scripts/codevalanche-e2e-profile-isolation.mjs"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const LANE_PRELOAD = pathToFileURL(path.join(REPO_ROOT, "scripts", "prepare-contained-fs-test-probe.mjs")).href
const FILE_ISOLATE = pathToFileURL(path.join(REPO_ROOT, "tests", "_helpers", "codevalancheTestSandboxIsolate.mts")).href
const WINDOWS = process.platform === "win32"
const REPORT = /^Codevalanche test lane: /mu

type Box = { root: string; home: string; appData: string; localAppData: string; realProfile: string; modelStore: string; throwaway: string; tmp: string }

function sandbox(t: { after: (callback: () => void) => void }): Box {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codevalanche-lane-profile-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, "home")
  const appData = path.join(home, "AppData", "Roaming")
  const localAppData = path.join(home, "AppData", "Local")
  // The installed app's profile, and the managed engine's last-resort root, as
  // `resolveCodevalancheRealProfileRoots` names them on this platform.
  const realProfile = WINDOWS ? path.join(appData, "creator-desktop") : path.join(home, ".creator-desktop")
  const modelStore = WINDOWS ? path.join(appData, "Codevalanche Desktop", "codevalanche-models") : path.join(realProfile, "codevalanche-models")
  const throwaway = path.join(root, "throwaway")
  const tmp = path.join(root, "tmp")
  for (const directory of [realProfile, localAppData, throwaway, tmp]) fs.mkdirSync(directory, { recursive: true })
  return { root, home, appData, localAppData, realProfile, modelStore, throwaway, tmp }
}

/** A shell on a machine whose home is the sandbox's, plus what it inherited from the app. */
function shellEnvironment(box: Box, inherited: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if (/^(CODEVALANCHE|CREATOR)_/iu.test(key)) continue
    if (/^(APPDATA|LOCALAPPDATA|USERPROFILE|HOME|TEMP|TMP|TMPDIR|NODE_TEST_CONTEXT)$/iu.test(key)) continue
    env[key] = value
  }
  Object.assign(env, {
    APPDATA: box.appData,
    LOCALAPPDATA: box.localAppData,
    USERPROFILE: box.home,
    HOME: box.home,
    TEMP: box.tmp,
    TMP: box.tmp,
    TMPDIR: box.tmp,
  }, inherited)
  return env as NodeJS.ProcessEnv
}

const PRINT_LOCATORS = "Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(CODEVALANCHE|CREATOR)_/iu.test(key)))"

/** Starts a lane the two ways a test process can be isolated and returns what it ended up with. */
function startLane(kind: "lane preload" | "file isolate", env: NodeJS.ProcessEnv) {
  const args = kind === "lane preload"
    ? ["--import", LANE_PRELOAD, "--input-type=module", "--eval", `process.stdout.write(JSON.stringify(${PRINT_LOCATORS}))`]
    : ["--experimental-strip-types", "--input-type=module", "--eval", `await import(${JSON.stringify(FILE_ISOLATE)}); process.stdout.write(JSON.stringify(${PRINT_LOCATORS}))`]
  const result = spawnSync(process.execPath, args, { cwd: REPO_ROOT, env, encoding: "utf8", windowsHide: true, timeout: 60_000 })
  assert.equal(result.status, 0, `${kind}: ${result.stderr}`)
  const locators = JSON.parse(result.stdout) as Record<string, string>
  const spellings = (name: string) => Object.keys(locators).filter((key) => WINDOWS ? key.toUpperCase() === name : key === name)
  return { locators, stderr: result.stderr, spellings }
}

for (const kind of ["lane preload", "file isolate"] as const) {
  test(`${kind}: every inherited locator that names the real profile is replaced or unset, under any spelling or alias`, (t) => {
    const box = sandbox(t)
    // A directory link to the profile is the profile.
    const alias = path.join(box.root, "profile-alias")
    fs.symlinkSync(box.realProfile, alias, WINDOWS ? "junction" : "dir")
    // The shape a terminal inside the app inherits from the sidecar, plus the other
    // locators a profile can be named by.
    const inherited: Record<string, string> = {
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: box.realProfile,
      // Windows names and paths are case-insensitive; a copied environment is not.
      [WINDOWS ? "codevalanche_workspace_root" : "CODEVALANCHE_WORKSPACE_ROOT"]:
        path.join(WINDOWS ? box.realProfile.toUpperCase() : box.realProfile, ".creator-workspaces"),
      CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(alias, "usage.json"),
      CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(box.realProfile, "agent-events-v2"),
      CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(box.realProfile, "audit-chain"),
      CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(box.realProfile, "settings.json"),
      CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE: box.modelStore,
      CREATOR_DESKTOP_USER_DATA_DIR: box.realProfile,
      CREATOR_AGENT_EVENT_LOG_ROOT: path.join(alias, "agent-events-v2"),
      // Not a locator: kept as it came.
      CODEVALANCHE_AUDIT_LOCAL_CHAIN: "1",
    }
    const lane = startLane(kind, shellEnvironment(box, inherited))

    const laneRoot = path.dirname(lane.locators.CODEVALANCHE_DESKTOP_USER_DATA_DIR)
    assert.equal(path.dirname(laneRoot), box.tmp, "the lane's own sandbox, in this process's temp directory")
    assert.match(path.basename(laneRoot), /^codevalanche-test-(?:lane|isolated)-/u)
    const replaced = { CODEVALANCHE_DESKTOP_USER_DATA_DIR: "user-data", CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: "usage.json", CODEVALANCHE_WORKSPACE_ROOT: "workspaces" }
    for (const [name, leaf] of Object.entries(replaced)) {
      assert.deepEqual(lane.spellings(name), [name], `${name}: one spelling, the lane's`)
      assert.equal(lane.locators[name], path.join(laneRoot, leaf), `${name} must point into the lane's sandbox`)
    }
    const unset = [
      "CODEVALANCHE_AGENT_EVENT_LOG_ROOT",
      "CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT",
      "CODEVALANCHE_DESKTOP_SETTINGS_PATH",
      "CODEVALANCHE_MANAGED_ENGINE_MODEL_STORE",
      "CREATOR_DESKTOP_USER_DATA_DIR",
      "CREATOR_AGENT_EVENT_LOG_ROOT",
    ]
    for (const name of unset) assert.deepEqual(lane.spellings(name), [], `${name} named the real profile and must be unset`)
    assert.equal(lane.locators.CODEVALANCHE_AUDIT_LOCAL_CHAIN, "1")
    for (const [name, value] of Object.entries(lane.locators)) {
      assert.ok(!value.toLowerCase().startsWith(box.home.toLowerCase()), `${name} still names the sandbox home: ${value}`)
    }

    // One line, naming the variables and never their values.
    const reports = lane.stderr.match(new RegExp(REPORT.source, "gmu")) ?? []
    assert.equal(reports.length, 1, lane.stderr)
    for (const name of [...Object.keys(replaced), ...unset]) assert.ok(lane.stderr.includes(name), `the report must name ${name}: ${lane.stderr}`)
    assert.ok(!lane.stderr.toLowerCase().includes(box.home.toLowerCase()), `the report must not print values: ${lane.stderr}`)
  })

  test(`${kind}: a location the caller chose is kept, beside a real-profile one that is unset`, (t) => {
    const box = sandbox(t)
    const inherited = {
      CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(box.throwaway, "user-data"),
      CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(box.throwaway, "agent-events"),
      CREATOR_WORKSPACE_ROOT: path.join(box.throwaway, "legacy-workspaces"),
      CODEVALANCHE_DESKTOP_SETTINGS_PATH: path.join(box.realProfile, "settings.json"),
    }
    const lane = startLane(kind, shellEnvironment(box, inherited))

    assert.equal(lane.locators.CODEVALANCHE_DESKTOP_USER_DATA_DIR, inherited.CODEVALANCHE_DESKTOP_USER_DATA_DIR)
    assert.equal(lane.locators.CODEVALANCHE_AGENT_EVENT_LOG_ROOT, inherited.CODEVALANCHE_AGENT_EVENT_LOG_ROOT)
    assert.equal(lane.locators.CREATOR_WORKSPACE_ROOT, inherited.CREATOR_WORKSPACE_ROOT)
    assert.deepEqual(lane.spellings("CODEVALANCHE_DESKTOP_SETTINGS_PATH"), [])
    // The two the caller left unset still get the lane's own sandbox.
    const laneRoot = path.dirname(lane.locators.CODEVALANCHE_WORKSPACE_ROOT)
    assert.equal(path.dirname(laneRoot), box.tmp)
    assert.equal(lane.locators.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH, path.join(laneRoot, "usage.json"))

    const reports = lane.stderr.match(new RegExp(REPORT.source, "gmu")) ?? []
    assert.equal(reports.length, 1, lane.stderr)
    assert.match(lane.stderr, /CODEVALANCHE_DESKTOP_SETTINGS_PATH/u)
    assert.doesNotMatch(lane.stderr, /CODEVALANCHE_DESKTOP_USER_DATA_DIR|CODEVALANCHE_AGENT_EVENT_LOG_ROOT|CREATOR_WORKSPACE_ROOT/u)
  })
}

test("a shell that inherited nothing from the app is isolated silently, exactly as before", (t) => {
  const box = sandbox(t)
  for (const kind of ["lane preload", "file isolate"] as const) {
    const lane = startLane(kind, shellEnvironment(box, {}))
    assert.doesNotMatch(lane.stderr, REPORT, `${kind}: nothing was overridden, so nothing is reported`)
    const laneRoot = path.dirname(lane.locators.CODEVALANCHE_DESKTOP_USER_DATA_DIR)
    assert.equal(path.dirname(laneRoot), box.tmp)
    assert.equal(lane.locators.CODEVALANCHE_WORKSPACE_ROOT, path.join(laneRoot, "workspaces"))
    assert.equal(lane.locators.CODEVALANCHE_DESKTOP_USAGE_STORE_PATH, path.join(laneRoot, "usage.json"))
  }
})

test("a probe child of the isolation pin still recognises the reference profile behind its poisoned ambient locations", (t) => {
  const box = sandbox(t)
  // `codevalancheTestSandboxAmbientPoison.mjs` redirects the four ambient locations
  // and keeps the originals beside them; the locator the child inherited was not moved.
  const poison = path.join(box.root, "ambient")
  const env: Record<string, string | undefined> = {
    APPDATA: path.join(poison, "APPDATA"),
    LOCALAPPDATA: path.join(poison, "LOCALAPPDATA"),
    USERPROFILE: path.join(poison, "USERPROFILE"),
    HOME: path.join(poison, "HOME"),
    CODEVALANCHE_TEST_SANDBOX_REAL_APPDATA: box.appData,
    CODEVALANCHE_TEST_SANDBOX_REAL_LOCALAPPDATA: box.localAppData,
    CODEVALANCHE_TEST_SANDBOX_REAL_USERPROFILE: box.home,
    CODEVALANCHE_TEST_SANDBOX_REAL_HOME: box.home,
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(box.realProfile, "agent-events-v2"),
    CODEVALANCHE_DESKTOP_USER_DATA_DIR: path.join(box.throwaway, "user-data"),
  }
  const reports: string[] = []
  const isolatedRoot = path.join(box.root, "lane")
  const overridden = isolateCodevalancheTestLaneProfileEnvironment(env, { isolatedRoot, report: (line: string) => reports.push(line) })

  assert.deepEqual(overridden, ["CODEVALANCHE_AGENT_EVENT_LOG_ROOT"])
  assert.equal(env.CODEVALANCHE_AGENT_EVENT_LOG_ROOT, undefined)
  assert.equal(env.CODEVALANCHE_DESKTOP_USER_DATA_DIR, path.join(box.throwaway, "user-data"))
  assert.equal(env.CODEVALANCHE_WORKSPACE_ROOT, path.join(isolatedRoot, "workspaces"))
  assert.equal(env.APPDATA, path.join(poison, "APPDATA"), "the ambient locations stay poisoned")
  assert.equal(reports.length, 1)
})

test("the isolation pin's probe drops real-profile locators without handing its children the lane's", (t) => {
  const box = sandbox(t)
  // `codevalancheTestSandboxProbe.mts` observes a file WITHOUT Codevalanche's locators.
  const env: Record<string, string | undefined> = {
    APPDATA: box.appData,
    LOCALAPPDATA: box.localAppData,
    USERPROFILE: box.home,
    HOME: box.home,
    CODEVALANCHE_AGENT_EVENT_LOG_ROOT: path.join(box.realProfile, "agent-events-v2"),
    CREATOR_DESKTOP_SETTINGS_PATH: path.join(box.realProfile, "settings.json"),
    CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT: path.join(box.throwaway, "audit-chain"),
  }
  assert.deepEqual(unsetCodevalancheRealProfileLocators(env), ["CODEVALANCHE_AGENT_EVENT_LOG_ROOT", "CREATOR_DESKTOP_SETTINGS_PATH"])
  assert.deepEqual(Object.keys(env).filter((key) => /^(CODEVALANCHE|CREATOR)_/u.test(key)), ["CODEVALANCHE_AUDIT_LOCAL_CHAIN_ROOT"])
})
