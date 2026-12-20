/**
 * Owner, 10 Oct 2026: a downloaded, verified update installs WHEN THE PERSON
 * QUITS — never during a run, with no relaunch and no elevation prompt — and
 * "Restart to update" stays as a quiet control for anyone who wants it now.
 *
 * The renderer only ARMS the install (`updates.installOnQuit`) from the quit
 * gate, after the close question was answered; the shell re-verifies
 * everything and launches the installer only after its own teardown finished
 * (desktop/src-tauri: `update_handoff.rs` `install_on_quit_with`,
 * `update.rs` `launch_install_on_quit_at`, `lib.rs` exit closure). This file
 * holds the renderer half and the contract the new verb crosses.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import { CODEVALANCHE_DESKTOP_HOST_CAPABILITIES } from "../lib/desktop/codevalancheDesktopHostContract.ts"
import * as stagedInstallClient from "../lib/desktop/codevalancheDesktopStagedInstallClient.ts"
import {
  buildCodevalancheDesktopUpdateTransferView,
  EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
} from "../lib/desktop/codevalancheDesktopUpdateUiContract.ts"
import * as updateSchemas from "../lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts"

const REPO_ROOT = process.cwd()
const MIGRATED = "default-on-2026-10-10"

type InstallOnQuitModule = typeof import("../lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts")
const installOnQuit: InstallOnQuitModule | null = await import(
  "../lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts"
).catch(() => null)

function readyState(latestVersion = "0.2.9100") {
  return { ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, status: "ready_to_install" as const, latestVersion, enabled: true }
}

function harness(input: {
  readonly state?: { readonly status: string; readonly latestVersion: string }
  readonly settings?: { readonly ok: boolean; readonly settings?: { readonly updates?: unknown } }
  readonly armAnswer?: { readonly ok: boolean; readonly error?: string }
  readonly quitConfirmed?: boolean
}) {
  const calls: string[] = []
  const armed: Array<{ version: string; quitConfirmed: boolean }> = []
  const run = () => installOnQuit!.armCodevalancheDesktopUpdateInstallOnQuitWhenReady({
    quitConfirmed: input.quitConfirmed === true,
    hasCompletedCountdown: () => true,
    readState: async () => { calls.push("state"); return input.state ?? readyState() },
    readSettings: async () => {
      calls.push("settings")
      return input.settings ?? { ok: true, settings: { updates: { automaticDownload: true, automaticDownloadMigration: MIGRATED } } }
    },
    publishActivity: async () => { calls.push("activity"); return true },
    arm: async (version, quitConfirmed) => {
      calls.push("arm")
      armed.push({ version, quitConfirmed })
      return input.armAnswer ?? { ok: true }
    },
  })
  return { calls, armed, run }
}

test("owner, 10 Oct 2026: a ready update with automatic updates on is armed to install at quit, after the activity is published", async () => {
  assert.ok(installOnQuit, "lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts is missing")
  if (!installOnQuit) return
  const quiet = harness({})
  assert.deepEqual(await quiet.run(), { outcome: "armed", version: "0.2.9100" })
  assert.deepEqual(quiet.calls, ["state", "settings", "activity", "arm"], "the shell judges a fresh activity snapshot")
  assert.deepEqual(quiet.armed, [{ version: "0.2.9100", quitConfirmed: false }])

  // The person chose Quit over running work: the shell is told so, and it
  // still installs only after its own teardown stopped that work.
  const confirmed = harness({ quitConfirmed: true })
  assert.deepEqual(await confirmed.run(), { outcome: "armed", version: "0.2.9100" })
  assert.deepEqual(confirmed.armed, [{ version: "0.2.9100", quitConfirmed: false }])

  // The legacy spelling of the same terminal state.
  const legacy = harness({ state: { status: "downloaded", latestVersion: "0.2.9100" } })
  assert.equal((await legacy.run()).outcome, "armed")
})

test("owner, 10 Oct 2026: nothing is armed when no update is ready, when automatic updates are off, or when settings cannot be read", async () => {
  assert.ok(installOnQuit, "lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts is missing")
  if (!installOnQuit) return
  for (const status of ["idle", "available", "downloading", "verifying", "installing", "failed", "recovery-required"]) {
    const notReady = harness({ state: { status, latestVersion: "0.2.9100" } })
    assert.deepEqual(await notReady.run(), { outcome: "skipped", reason: "not_ready" }, status)
    assert.deepEqual(notReady.armed, [], status)
  }
  const noVersion = harness({ state: { status: "ready_to_install", latestVersion: " " } })
  assert.deepEqual(await noVersion.run(), { outcome: "skipped", reason: "not_ready" })

  // The person's own off (a marked choice) is honoured at quit as well.
  const off = harness({ settings: { ok: true, settings: { updates: { automaticDownload: false, automaticDownloadMigration: MIGRATED } } } })
  assert.deepEqual(await off.run(), { outcome: "skipped", reason: "automatic_off" })
  assert.deepEqual(off.calls, ["state", "settings"])

  const unreadable = harness({ settings: { ok: false } })
  assert.deepEqual(await unreadable.run(), { outcome: "skipped", reason: "settings_unavailable" })
  assert.deepEqual(unreadable.armed, [])

  // A legacy profile that never chose is on (the one-time flip, L6a).
  const legacy = harness({ settings: { ok: true, settings: { updates: { automaticDownload: false } } } })
  assert.equal((await legacy.run()).outcome, "armed")
})

test("owner, 10 Oct 2026: a refusal from the shell is reported and nothing throws through the quit", async () => {
  assert.ok(installOnQuit, "lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts is missing")
  if (!installOnQuit) return
  const refused = harness({ armAnswer: { ok: false, error: "update_install_on_quit_elevation_required" } })
  assert.deepEqual(await refused.run(), { outcome: "refused", reason: "update_install_on_quit_elevation_required" })

  const broken = await installOnQuit.armCodevalancheDesktopUpdateInstallOnQuitWhenReady({
    quitConfirmed: false,
    readState: async () => { throw new Error("the update route is gone") },
    readSettings: async () => ({ ok: true }),
    publishActivity: async () => true,
    arm: async () => ({ ok: true }),
  })
  // Live bug #38: an unreadable state is not "no update" - it is reported.
  assert.deepEqual(broken, { outcome: "skipped", reason: "state_unavailable" })

  const armThrows = await installOnQuit.armCodevalancheDesktopUpdateInstallOnQuitWhenReady({
    quitConfirmed: false,
    readState: async () => readyState(),
    readSettings: async () => ({ ok: true, settings: { updates: { automaticDownload: true, automaticDownloadMigration: MIGRATED } } }),
    hasCompletedCountdown: () => true,
    publishActivity: async () => { throw new Error("publisher gone") },
    arm: async () => { throw new Error("bridge gone") },
  })
  assert.deepEqual(armThrows, { outcome: "refused", reason: "update_install_on_quit_failed" })
})

test("owner, 10 Oct 2026: the client sends only a version and the person's quit answer across the bridge", async () => {
  const arm = (stagedInstallClient as Record<string, unknown>).armCodevalancheDesktopUpdateInstallOnQuit as
    | ((version: string, quitConfirmed: boolean, globalLike: unknown) => Promise<{ ok: boolean; error?: string }>)
    | undefined
  assert.equal(typeof arm, "function", "armCodevalancheDesktopUpdateInstallOnQuit is missing from the staged install client")
  if (!arm) return
  const seen: unknown[][] = []
  const bridge = (answer: unknown) => ({
    codevalancheDesktop: { updates: { installOnQuit: async (...args: unknown[]) => { seen.push(args); return answer } } },
  })
  assert.deepEqual(await arm("0.2.9100", false, bridge({ ok: true, version: "0.2.9100", armed: true })), { ok: true })
  assert.deepEqual(await arm("0.2.9100", true, bridge({ ok: true, version: "0.2.9100", armed: true })), { ok: true })
  assert.deepEqual(seen, [["0.2.9100", false], ["0.2.9100", true]])
  assert.deepEqual(
    await arm("0.2.9100", false, bridge({ ok: false, error: "update_install_on_quit_activity_running" })),
    { ok: false, error: "update_install_on_quit_activity_running" },
  )
  // An answer that is not exactly an arm is not one.
  assert.deepEqual(await arm("0.2.9100", false, bridge({ ok: true })), { ok: false, error: "update_install_on_quit_failed" })
  assert.deepEqual(await arm("0.2.9100", false, {}), { ok: false, error: "staged_installer_bridge_unavailable" })
})

test("owner, 10 Oct 2026: a ready update says it installs when you quit, in a quiet tone, and keeps Restart to update", () => {
  const view = (buildCodevalancheDesktopUpdateTransferView as (state: unknown, options?: unknown) => ReturnType<typeof buildCodevalancheDesktopUpdateTransferView>)(
    readyState(),
    { installsOnQuit: true },
  )
  assert.equal(view.detail, "Installs when you quit.")
  assert.equal(view.tone, "neutral")
  assert.equal(view.primaryAction, "install-restart")
  assert.equal(view.primaryActionLabel, "Restart to update")

  // Automatic updates off: the button is the only way, and it says what it does.
  const manual = buildCodevalancheDesktopUpdateTransferView(readyState())
  assert.equal(manual.detail, "Codevalanche closes, installs the update silently, and reopens.")
  assert.equal(manual.tone, "neutral")
  assert.equal(manual.primaryActionLabel, "Restart to update")
})

test("owner, 10 Oct 2026: the sidebar's Restart to update is a quiet grey control, not a coloured primary button", () => {
  const source = readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx"), "utf8")
  const start = source.indexOf('view.primaryAction === "install-restart" ? (')
  const end = source.indexOf(') : view.primaryAction === "open-installer" ? (', start)
  assert.ok(start >= 0 && end > start, "the install-restart control is where it was")
  const control = source.slice(start, end)
  assert.match(control, /className=\{quietButtonClass\}/u)
  assert.doesNotMatch(control, /backgroundColor/u, "no accent fill behind Restart to update")
  assert.match(source, /buildCodevalancheDesktopUpdateTransferView\(state, \{ installsOnQuit \}\)/u)
  assert.match(source, /: "var\(--cv-border-strong\)"/u, "a neutral notice has a grey accent, not the info blue")
})

test("owner, 10 Oct 2026: updates.installOnQuit is an exact DesktopHost command that crosses only a version and the quit answer", () => {
  const capability = CODEVALANCHE_DESKTOP_HOST_CAPABILITIES.find((entry) => entry.path === "updates.installOnQuit")
  assert.ok(capability, "updates.installOnQuit is not a DesktopHost capability")
  if (!capability) return
  assert.equal(capability.kind, "command")
  assert.equal(capability.mutability, "external_side_effect")
  assert.equal(capability.requestSchema, "CodevalancheDesktopHostUpdateInstallOnQuitRequest")
  assert.equal(capability.responseSchema, "CodevalancheDesktopHostUpdateInstallOnQuitResult")

  const schemas = updateSchemas.CODEVALANCHE_DESKTOP_HOST_UPDATE_SCHEMAS as Record<string, { safeParse: (value: unknown) => { success: boolean } }>
  const request = schemas.CodevalancheDesktopHostUpdateInstallOnQuitRequest
  assert.ok(request, "the request schema is missing")
  if (!request) return
  assert.equal(request.safeParse({ version: "0.2.9100" }).success, true)
  assert.equal(request.safeParse({ version: "0.2.9100", quitConfirmed: true }).success, true)
  for (const hostile of [
    { version: "0.2.9100", quitConfirmed: false },
    { version: "0.2.9100", installerPath: "C:\\evil.exe" },
    { version: "../0.2.9100" },
    {},
  ]) assert.equal(request.safeParse(hostile).success, false, JSON.stringify(hostile))

  assert.equal(updateSchemas.isCodevalancheDesktopHostUpdateResponseForPath("updates.installOnQuit", { ok: true, version: "0.2.9100", armed: true }), true)
  assert.equal(updateSchemas.isCodevalancheDesktopHostUpdateResponseForPath("updates.installOnQuit", { ok: false, error: "update_install_on_quit_activity_running" }), true)
  for (const hostile of [
    { ok: true, version: "0.2.9100" },
    { ok: true, version: "0.2.9100", armed: false },
    { ok: true, version: "0.2.9100", armed: true, processId: 4242 },
  ]) assert.equal(updateSchemas.isCodevalancheDesktopHostUpdateResponseForPath("updates.installOnQuit", hostile), false, JSON.stringify(hostile))

  const assessment = updateSchemas.CODEVALANCHE_DESKTOP_HOST_UPDATE_METHOD_ASSESSMENTS.find((entry) => entry.path === ("updates.installOnQuit" as never))
  assert.equal(assessment?.status, "cutover_ready")
})

// Live bug #38 (10 Oct 2026): the arm's four requests ran one after another
// inside the preference save's 2 s bound, and a quit that armed nothing said
// nothing. The two reads now run together from the close request, and every
// reason except "no update is ready" reaches the shell for main.log.
test("live bug #38: the state and settings reads start together, before the answer, and the arm waits only for them", async () => {
  assert.ok(installOnQuit, "lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts is missing")
  if (!installOnQuit) return
  const started: string[] = []
  let finishState!: (value: { status: string; latestVersion: string }) => void
  const prepared = installOnQuit.prepareCodevalancheDesktopUpdateInstallOnQuit({
    readState: () => { started.push("state"); return new Promise((resolve) => { finishState = resolve }) },
    readSettings: async () => { started.push("settings"); return { ok: true, settings: { updates: { automaticDownload: true, automaticDownloadMigration: MIGRATED } } } },
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(started, ["state", "settings"], "the settings read does not wait for the state read")
  finishState(readyState())
  const calls: string[] = []
  const outcome = await installOnQuit.commitCodevalancheDesktopUpdateInstallOnQuit(prepared, {
    quitConfirmed: false,
    hasCompletedCountdown: () => true,
    publishActivity: async () => { calls.push("activity"); return true },
    arm: async (version) => { calls.push(`arm:${version}`); return { ok: true } },
    reportSkipped: async (reason) => { calls.push(`skipped:${reason}`) },
  })
  assert.deepEqual(outcome, { outcome: "armed", version: "0.2.9100" })
  assert.deepEqual(calls, ["activity", "arm:0.2.9100"])
})

test("live bug #38: every reason a quit armed nothing is reported to the shell, except that no update is ready", async () => {
  assert.ok(installOnQuit, "lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts is missing")
  if (!installOnQuit) return
  const reported: string[] = []
  const run = (
    state: () => Promise<{ status: string; latestVersion: string }>,
    settings: () => Promise<{ ok: boolean; settings?: { updates?: unknown } }>,
  ) => installOnQuit.armCodevalancheDesktopUpdateInstallOnQuitWhenReady({
    quitConfirmed: false,
    readState: state,
    readSettings: settings,
    publishActivity: async () => true,
    arm: async () => { throw new Error("never armed here") },
    reportSkipped: async (reason) => { reported.push(reason) },
  })
  const on = async () => ({ ok: true, settings: { updates: { automaticDownload: true, automaticDownloadMigration: MIGRATED } } })
  const off = async () => ({ ok: true, settings: { updates: { automaticDownload: false, automaticDownloadMigration: MIGRATED } } })
  assert.deepEqual(await run(async () => ({ status: "idle", latestVersion: "" }), on), { outcome: "skipped", reason: "not_ready" })
  assert.deepEqual(await run(async () => { throw new Error("route gone") }, on), { outcome: "skipped", reason: "state_unavailable" })
  assert.deepEqual(await run(async () => readyState(), async () => ({ ok: false })), { outcome: "skipped", reason: "settings_unavailable" })
  assert.deepEqual(await run(async () => readyState(), off), { outcome: "skipped", reason: "automatic_off" })
  assert.deepEqual(reported, ["state_unavailable", "settings_unavailable", "automatic_off"])
})

test("live bug #38 + residual: the client reports a skip and asks the install-at-quit check through the same exact door", async () => {
  const seen: unknown[][] = []
  const bridge = (answer: unknown) => ({
    codevalancheDesktop: { updates: { installOnQuit: async (...args: unknown[]) => { seen.push(args); return answer } } },
  })
  await stagedInstallClient.reportCodevalancheDesktopUpdateQuitArmSkipped("arm_timed_out", bridge({ ok: false, error: "update_install_on_quit_not_armed" }))
  await stagedInstallClient.reportCodevalancheDesktopUpdateQuitArmSkipped("Not A Code", bridge({}))
  const check = stagedInstallClient.checkCodevalancheDesktopUpdateInstallsAtQuit
  assert.equal(await check("0.2.9100", bridge({ ok: true, version: "0.2.9100", available: true })), true)
  assert.equal(await check("0.2.9100", bridge({ ok: false, error: "update_install_on_quit_elevation_required" })), false)
  assert.equal(await check("0.2.9100", bridge({ ok: true, version: "0.2.9101", available: true })), false, "an answer about another version is not one")
  assert.equal(await check("0.2.9100", {}), false)
  assert.deepEqual(seen, [
    [{ skipped: "arm_timed_out" }],
    [{ version: "0.2.9100", check: true }],
    [{ version: "0.2.9100", check: true }],
    [{ version: "0.2.9100", check: true }],
  ], "a skip that is not a code never crosses")

  const schemas = updateSchemas.CODEVALANCHE_DESKTOP_HOST_UPDATE_SCHEMAS as Record<string, { safeParse: (value: unknown) => { success: boolean } }>
  const request = schemas.CodevalancheDesktopHostUpdateInstallOnQuitRequest!
  for (const valid of [{ version: "0.2.9100", check: true }, { skipped: "arm_timed_out" }]) {
    assert.equal(request.safeParse(valid).success, true, JSON.stringify(valid))
  }
  for (const hostile of [
    { version: "0.2.9100", check: false },
    { version: "0.2.9100", check: true, quitConfirmed: true },
    { skipped: "Not A Code" },
    { skipped: "arm_timed_out", version: "0.2.9100" },
  ]) assert.equal(request.safeParse(hostile).success, false, JSON.stringify(hostile))
  const answers = (response: unknown) => updateSchemas.isCodevalancheDesktopHostUpdateResponseForPath("updates.installOnQuit", response)
  assert.equal(answers({ ok: true, version: "0.2.9100", available: true }), true)
  for (const hostile of [
    { ok: true, version: "0.2.9100", available: false },
    { ok: true, version: "0.2.9100", armed: true, available: true },
  ]) assert.equal(answers(hostile), false, JSON.stringify(hostile))

  // The bridge door maps both shapes exactly; an arm call is unchanged.
  const bridgeSource = readFileSync(path.join(REPO_ROOT, "desktop/src-tauri/src/desktop-host-bridge.js"), "utf8")
  assert.ok(bridgeSource.includes("typeof version.skipped === 'string' ? { skipped: version.skipped } : { version: version.version, check: true }"))
})

test("residual of 10 Oct: the sidebar promises install at quit only for a version the shell says can install at quit", () => {
  const source = readFileSync(path.join(REPO_ROOT, "app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx"), "utf8")
  assert.ok(source.includes("checkCodevalancheDesktopUpdateInstallsAtQuit(readyVersion)"))
  assert.ok(source.includes("const installsOnQuit = automaticInstallOnQuit && Boolean(readyVersion) && installableAtQuitVersion === readyVersion"))
})
