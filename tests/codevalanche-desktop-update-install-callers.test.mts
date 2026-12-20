import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { createCodevalancheDesktopAppUpdateLifecycle } from "../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts"
import { buildCodevalancheDesktopUpdateNoticeVisibility, EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE } from "../lib/desktop/codevalancheDesktopUpdateUiContract.ts"
import { createCodevalancheDesktopUpdateInstallOwner } from "../lib/desktop/updates/codevalancheDesktopUpdateInstallOwner.ts"
import { commitCodevalancheDesktopUpdateInstallOnQuit } from "../lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts"

// Wave 6 item 4 (owner, 16 Oct 2026): a ready update now installs when the app
// is closed. The idle countdown pinned in this file is the rule a verified feed
// restores remotely (`remoteFeatures.installOnClose: "disabled"`), which
// reaches the renderer as `restartPolicy: "when-idle"`; the new default is pinned
// in codevalanche-desktop-update-install-on-close.test.mts.
const ready = { ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, enabled: true, status: "ready_to_install" as const, latestVersion: "2", restartPolicy: "when-idle" as const }

test("a verified ready version with automatic preference on enters the shared install countdown", async () => {
  const versions: string[] = []
  const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => ready,
    sendCommand: async () => { throw Error("a ready version must not redownload") },
    scheduleReadyInstall: version => { versions.push(version) },
  })
  assert.equal((await lifecycle.tick()).outcome, "install_scheduled")
  assert.deepEqual(versions, ["2"])
})

test("automatic preference off or revoked before scheduling cannot begin an install", async () => {
  for (const initial of [false, true]) {
    let reads = 0
    const versions: string[] = []
    const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
      readSettings: async () => ({ ok: true, automaticDownload: initial && ++reads === 1 }),
      readState: async () => ready,
      sendCommand: async () => { throw Error("ready version must not download") },
      scheduleReadyInstall: version => { versions.push(version) },
    })
    await lifecycle.tick()
    assert.deepEqual(versions, [])
  }
})

test("settings invalidation withdraws a pending automatic install intent", async () => {
  let cancelled = false
  const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => ready,
    sendCommand: async () => ({ ok: true, state: ready }),
    cancelReadyInstall: () => { cancelled = true },
  })
  lifecycle.invalidateSettings()
  assert.equal(cancelled, true)
})

test("quit cannot arm an update from a staged version alone or an interruption confirmation", async () => {
  let armed = false
  const result = await commitCodevalancheDesktopUpdateInstallOnQuit(Promise.resolve({ ready: true, version: "2" }), {
    quitConfirmed: true,
    hasCompletedCountdown: () => false,
    publishActivity: async () => true,
    arm: async () => { armed = true; return { ok: true } },
  })
  assert.deepEqual(result, { outcome: "skipped", reason: "countdown_incomplete" })
  assert.equal(armed, false)
})

test("a current completed countdown may arm the native gate but never sends an interruption bypass", async () => {
  const argumentsSeen: unknown[][] = []
  const result = await commitCodevalancheDesktopUpdateInstallOnQuit(Promise.resolve({ ready: true, version: "2" }), {
    quitConfirmed: true,
    hasCompletedCountdown: version => version === "2",
    publishActivity: async () => true,
    arm: async (...args) => { argumentsSeen.push(args); return { ok: true } },
  })
  assert.equal(result.outcome, "armed")
  assert.deepEqual(argumentsSeen, [["2", false]])
})

test("quit checks countdown generation again after asynchronous activity publication", async () => {
  let valid = true
  let armed = false
  const result = await commitCodevalancheDesktopUpdateInstallOnQuit(Promise.resolve({ ready: true, version: "2" }), {
    quitConfirmed: false,
    hasCompletedCountdown: () => valid,
    publishActivity: async () => { valid = false; return true },
    arm: async () => { armed = true; return { ok: true } },
  })
  assert.equal(result.outcome, "skipped")
  assert.equal(armed, false)
})

test("quit does not arm on an unknown current activity publication even with an older countdown", async () => {
  let armed = false
  const result = await commitCodevalancheDesktopUpdateInstallOnQuit(Promise.resolve({ ready: true, version: "2" }), {
    quitConfirmed: false,
    hasCompletedCountdown: () => true,
    publishActivity: async () => { throw Error("publisher unavailable") },
    arm: async () => { armed = true; return { ok: true } },
  })
  assert.equal(result.outcome, "refused")
  assert.equal(armed, false)
})

test("quit refuses a rejected activity publication despite an older completed countdown", async () => {
  let armed = false
  const result = await commitCodevalancheDesktopUpdateInstallOnQuit(Promise.resolve({ ready: true, version: "2" }), {
    quitConfirmed: false,
    hasCompletedCountdown: () => true,
    publishActivity: async () => false,
    arm: async () => { armed = true; return { ok: true } },
  })
  assert.equal(result.outcome, "refused")
  assert.equal(armed, false)
})

test("Later from About hides the shared Sidebar notice and a manual intent makes its countdown visible again", async () => {
  const owner = createCodevalancheDesktopUpdateInstallOwner({
    publishActivity: async () => true,
    observeRestart: async () => ({ ok: false, error: "update_activity_running" }),
    launchInstall: async () => ({ ok: true }), launchOpen: async () => ({ ok: true }),
  })
  const visibleSnapshots: boolean[] = []
  const unsubscribe = owner.subscribe(() => {
    const snapshot = owner.snapshot()
    visibleSnapshots.push(buildCodevalancheDesktopUpdateNoticeVisibility({
      state: ready, busy: false, deferredVersion: snapshot.phase === "deferred" ? snapshot.version : "",
    }).visible)
  })
  owner.defer("2") // About and Sidebar receive the same synchronous publication.
  assert.deepEqual(visibleSnapshots, [false])
  assert.equal((await owner.request("2", "install", true)).outcome, "deferred")
  await owner.request("2", "install", false)
  assert.equal(visibleSnapshots[1], true)
  assert.equal(owner.snapshot().phase, "blocked")
  unsubscribe()
})

test("both actual update surfaces announce the shared countdown and send no active-work acknowledgement", () => {
  for (const file of ["app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx", "app/studio/settings/_components/CodevalancheDesktopSettingsSections.tsx"]) {
    const source = readFileSync(file, "utf8")
    assert.match(source, /useCodevalancheDesktopUpdateInstallCoordinator\(state\)/u)
    assert.match(source, /installCoordinator\.request\(state\.latestVersion, action\)/u)
    // The sidebar notice passes the coordinator snapshot down to its view as `installSnapshot` (522c2fdfa0).
    assert.match(source, /CodevalancheDesktopUpdateCountdown snapshot=\{(?:installCoordinator\.snapshot|installSnapshot)\}/u)
    if (file.includes("SidebarUpdateNotice")) assert.match(source, /installSnapshot=\{installCoordinator\.snapshot\}/u)
    assert.doesNotMatch(source, /restartGate\.|acknowledgement|installCodevalancheDesktopUpdateAndRestart|openCodevalancheDesktopStagedInstaller/u)
  }
  const sidebar = readFileSync("app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx", "utf8")
  assert.match(sidebar, /[sS]napshot\.phase === "deferred" \? (?:installCoordinator\.snapshot|installSnapshot)\.version/u)
  assert.doesNotMatch(sidebar, /setDeferredVersion/u)
})

// #137 (12 Oct 2026): the sidebar ticks every 5 s. A ready version blocked by a
// running task was handed to the install owner again on every tick, each time
// after a fresh settings read and a native activity probe.
test("a ready version blocked by running work waits quietly instead of asking on every tick", async () => {
  let clock = 0
  let settingsReads = 0
  const asked: string[] = []
  const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
    now: () => clock,
    readyInstallRetryMs: 15_000,
    readSettings: async () => { settingsReads++; return { ok: true, automaticDownload: true } },
    readState: async () => ready,
    sendCommand: async () => { throw Error("a ready version must not redownload") },
    scheduleReadyInstall: async version => { asked.push(version); return { outcome: "blocked" as const } },
  })
  assert.equal((await lifecycle.tick(ready)).outcome, "install_scheduled")
  const readsAfterFirstAsk = settingsReads
  for (clock = 5_000; clock < 15_000; clock += 5_000) {
    assert.equal((await lifecycle.tick(ready)).outcome, "install_waiting")
  }
  assert.deepEqual(asked, ["2"], "one ask per quiet wait")
  assert.equal(settingsReads, readsAfterFirstAsk, "a waiting version reads nothing")
  clock = 15_000
  assert.equal((await lifecycle.tick(ready)).outcome, "install_scheduled")
  assert.deepEqual(asked, ["2", "2"])
})

test("a ready version is not asked again after Later or a launch, and a settings change or new version re-arms it", async () => {
  for (const outcome of ["deferred", "launched"] as const) {
    let clock = 0
    const asked: string[] = []
    const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
      now: () => clock,
      readSettings: async () => ({ ok: true, automaticDownload: true }),
      readState: async () => ready,
      sendCommand: async () => { throw Error("a ready version must not redownload") },
      scheduleReadyInstall: async version => { asked.push(version); return { outcome } },
    })
    await lifecycle.tick(ready)
    for (clock = 5_000; clock <= 120_000; clock += 5_000) await lifecycle.tick(ready)
    assert.deepEqual(asked, ["2"], `${outcome}: asked once`)
    await lifecycle.tick({ ...ready, latestVersion: "3" })
    assert.deepEqual(asked, ["2", "3"], `${outcome}: a newer version asks for itself`)
    lifecycle.invalidateSettings()
    await lifecycle.tick({ ...ready, latestVersion: "3" })
    assert.deepEqual(asked, ["2", "3", "3"], `${outcome}: a settings change re-arms`)
  }
})

test("the shared owner keeps the sidebar's automatic install request quiet and paced by its answer", () => {
  const sidebar = readFileSync("app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx", "utf8")
  assert.match(sidebar, /scheduleReadyInstall: version => installCoordinator\.request\(version, "install", true\)/u)
})
