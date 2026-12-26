import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

type LifecycleModule = typeof import("../../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts")
const lifecycleModule = await import("../../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts")
  .catch(() => null) as LifecycleModule | null

function state(patch: Record<string, unknown> = {}) {
  return {
    status: "idle",
    currentVersion: "1.0.0",
    latestVersion: "",
    bytesDownloaded: 0,
    totalBytes: null,
    resumed: false,
    failureCode: "",
    enabled: true,
    fromVersion: "1.0.0",
    rolloutStage: "general" as const,
    ...patch,
  }
}

test("enabled consent checks and downloads on the app lifecycle without opening Settings", async () => {
  assert.ok(lifecycleModule, "the app update lifecycle owner is missing")
  if (!lifecycleModule) return
  const actions: string[] = []
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => state(),
    sendCommand: async (action) => {
      actions.push(action)
      return action === "check"
        ? { ok: true, state: state({ status: "available", latestVersion: "1.1.0" }) }
        : { ok: true, state: state({ status: "downloading", latestVersion: "1.1.0" }) }
    },
    now: () => 1_000,
  })
  assert.deepEqual(await lifecycle.tick(), { outcome: "download_started", version: "1.1.0" })
  assert.deepEqual(actions, ["check", "download"])
})

test("disabled consent still checks the feed once per interval but never downloads; unavailable delivery does nothing", async () => {
  assert.ok(lifecycleModule, "the app update lifecycle owner is missing")
  if (!lifecycleModule) return
  for (const fixture of [
    // Consent covers the download only: the feed is read so a new build is
    // noticed without the owner pressing "Check for updates" (2026-09-02).
    { automaticDownload: false, updateState: state(), expectedActions: ["check"], expectedOutcome: "checked" },
    { automaticDownload: true, updateState: state({ enabled: false }), expectedActions: [], expectedOutcome: "unavailable" },
  ]) {
    const actions: string[] = []
    const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
      readSettings: async () => ({ ok: true, automaticDownload: fixture.automaticDownload }),
      readState: async () => fixture.updateState,
      sendCommand: async (action) => {
        actions.push(action)
        return { ok: true, state: fixture.updateState }
      },
      now: () => 1_000,
    })
    const result = await lifecycle.tick()
    assert.equal(result.outcome, fixture.expectedOutcome)
    assert.deepEqual(actions, fixture.expectedActions)
    // A second tick inside the interval reads nothing again.
    const again = await lifecycle.tick()
    assert.ok(again.outcome === "unchanged" || again.outcome === "unavailable")
    assert.deepEqual(actions, fixture.expectedActions)
  }
})

test("one lifecycle owner permits exactly one in-flight automatic runner", async () => {
  assert.ok(lifecycleModule, "the app update lifecycle owner is missing")
  if (!lifecycleModule) return
  let release: (() => void) | null = null
  let settingsReads = 0
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: () => new Promise((resolve) => {
      settingsReads += 1
      release = () => resolve({ ok: true, automaticDownload: false })
    }),
    readState: async () => state(),
    sendCommand: async () => ({ ok: true, state: state() }),
    now: () => 1_000,
  })
  const first = lifecycle.tick()
  const second = lifecycle.tick()
  assert.equal(first, second)
  assert.equal(settingsReads, 1)
  release?.()
  assert.deepEqual(await first, { outcome: "checked", status: "idle" })
})

test("the same observed release and status are idempotent until the bounded later check cadence", async () => {
  assert.ok(lifecycleModule, "the app update lifecycle owner is missing")
  if (!lifecycleModule) return
  let nowMs = 1_000
  const actions: string[] = []
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => state({ status: "up-to-date", latestVersion: "1.0.0" }),
    sendCommand: async (action) => {
      actions.push(action)
      return { ok: true, state: state({ status: "up-to-date", latestVersion: "1.0.0" }) }
    },
    now: () => nowMs,
    checkIntervalMs: 60_000,
  })
  assert.deepEqual(await lifecycle.tick(), { outcome: "no_update" })
  assert.deepEqual(await lifecycle.tick(), { outcome: "unchanged" })
  assert.deepEqual(actions, ["check"])
  nowMs += 60_000
  assert.deepEqual(await lifecycle.tick(), { outcome: "no_update" })
  assert.deepEqual(actions, ["check", "check"])
})

test("a refusal is not retried inside one tick, and its later retry waits for the backoff", async () => {
  assert.ok(lifecycleModule, "the app update lifecycle owner is missing")
  if (!lifecycleModule) return
  const actions: string[] = []
  const clock = { now: 1_000 }
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => state(),
    sendCommand: async (action) => {
      actions.push(action)
      return { ok: false, error: "update_feed_unreachable", state: state({ status: "failed" }) }
    },
    now: () => clock.now,
  })
  assert.deepEqual(await lifecycle.tick(), { outcome: "refused", reason: "update_feed_unreachable" })
  assert.deepEqual(actions, ["check"])
  // A refusal used to leave the settle timestamp untouched, so the sidebar's
  // 5 s poll re-read a feed that was down on every single tick (D28).
  await lifecycle.tick()
  assert.deepEqual(actions, ["check"])
  // It is a delay, not a latch: the retry does fire once its step elapses.
  clock.now += lifecycleModule.CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[0]!
  assert.deepEqual(await lifecycle.tick(), { outcome: "refused", reason: "update_feed_unreachable" })
  assert.deepEqual(actions, ["check", "check"])
})

test("revoking consent while check is in flight prevents the available release from downloading", async () => {
  assert.ok(lifecycleModule, "the app update lifecycle owner is missing")
  if (!lifecycleModule) return
  let automaticDownload = true
  let resolveCheck: ((value: ReturnType<typeof state> extends infer T ? { ok: true; state: T } : never) => void) | null = null
  const actions: string[] = []
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload }),
    readState: async () => state(),
    sendCommand: async (action) => {
      actions.push(action)
      if (action === "download") return { ok: true, state: state({ status: "downloading", latestVersion: "1.1.0" }) }
      return new Promise((resolve) => {
        resolveCheck = resolve as typeof resolveCheck
      })
    },
    now: () => 1_000,
  })
  const first = lifecycle.tick()
  const coalesced = lifecycle.tick()
  assert.equal(first, coalesced)
  while (!resolveCheck) await new Promise<void>((resolve) => setImmediate(resolve))
  automaticDownload = false
  lifecycle.invalidateSettings()
  resolveCheck?.({ ok: true, state: state({ status: "available", latestVersion: "1.1.0" }) })
  assert.deepEqual(await first, { outcome: "consent_revoked", reason: "consent_off" })
  assert.deepEqual(await coalesced, { outcome: "consent_revoked", reason: "consent_off" })
  assert.deepEqual(actions, ["check"])
})

test("About is presentation-only and the always-mounted sidebar owns lifecycle ticks", () => {
  const root = path.join(import.meta.dirname, "../..")
  const about = readFileSync(path.join(root, "app/studio/settings/_components/CodevalancheDesktopSettingsUpdatesSection.tsx"), "utf8")
  const sidebar = readFileSync(path.join(root, "app/studio/_components/CodevalancheStudioSidebarUpdateNotice.tsx"), "utf8")
  const account = readFileSync(path.join(root, "app/studio/_components/CodevalancheStudioSidebarAccountMenu.tsx"), "utf8")
  assert.doesNotMatch(about, /runCodevalancheDesktopAutomaticUpdateDownload|sendCodevalancheDesktopUpdateDownloadCommand/u)
  assert.match(sidebar, /createCodevalancheDesktopAppUpdateLifecycle/u)
  // Since H26 the sidebar does not poll; it consumes the one owner's snapshots.
  // The invariant is unchanged - the always-mounted surface ticks the lifecycle
  // with the state that was just OBSERVED, not with one it inferred - so what
  // the tick is handed is now `snapshot.state` rather than the local `next`.
  assert.match(sidebar, /lifecycleRef\.current\?\.tick\(snapshot\.state\)/u)
  assert.match(account, /<CodevalancheStudioSidebarUpdateNotice\s*\/>/u)
})

// An interrupted download (app closed, connection dropped) keeps its partial,
// and the next check reads "paused". Nobody paused it, so automatic updates
// finish it; before this it waited for a click on Resume for good.
function pausedFeed(patch: Record<string, unknown> = {}) {
  return state({ status: "paused", latestVersion: "1.1.0", bytesDownloaded: 40, totalBytes: 100, resumed: true, downloadInterrupted: true, ...patch })
}

test("an automatic download interrupted by closing the app resumes after the next check", async () => {
  assert.ok(lifecycleModule)
  const actions: string[] = []
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => state(),
    sendCommand: async (action) => {
      actions.push(action)
      return { ok: true, state: action === "check" ? pausedFeed() : pausedFeed({ status: "downloading" }) }
    },
    now: () => 1_000,
  })
  assert.deepEqual(await lifecycle.tick(), { outcome: "download_started", version: "1.1.0" })
  assert.deepEqual(actions, ["check", "download"])
})

test("an interrupted download already read as paused resumes too", async () => {
  assert.ok(lifecycleModule)
  const actions: string[] = []
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => pausedFeed(),
    sendCommand: async (action) => {
      actions.push(action)
      return { ok: true, state: pausedFeed({ status: "downloading" }) }
    },
    now: () => 1_000,
  })
  assert.deepEqual(await lifecycle.tick(), { outcome: "download_started", version: "1.1.0" })
  assert.deepEqual(actions, ["download"])
})

test("a download the person paused stays paused, also after a restart", async () => {
  assert.ok(lifecycleModule)
  for (const observed of [state(), pausedFeed({ downloadInterrupted: undefined })]) {
    const actions: string[] = []
    const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
      readSettings: async () => ({ ok: true, automaticDownload: true }),
      readState: async () => observed,
      sendCommand: async (action) => {
        actions.push(action)
        return { ok: true, state: pausedFeed({ downloadInterrupted: undefined }) }
      },
      now: () => 1_000,
    })
    await lifecycle.tick()
    assert.ok(!actions.includes("download"), `resumed a person's pause from ${observed.status}`)
  }
})

test("a version whose download the person cancelled is not started again; a newer one is", async () => {
  assert.ok(lifecycleModule)
  const { normalizeCodevalancheDesktopUpdateState } = await import("../../lib/desktop/codevalancheDesktopUpdateUiContract.ts")
  const clock = { now: 0 }
  const downloads: string[] = []
  let observed = normalizeCodevalancheDesktopUpdateState(state({ status: "available", latestVersion: "1.1.0", downloadCancelled: true }))
  const createLifecycle = () => lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => observed,
    sendCommand: async (action) => {
      if (action === "download") downloads.push(observed.latestVersion)
      return { ok: true, state: observed }
    },
    now: () => clock.now,
  })
  // Twice: the second one is the app after a restart.
  for (const lifecycle of [createLifecycle(), createLifecycle()]) {
    for (const end = clock.now + 2 * 60 * 60_000; clock.now < end; clock.now += 5_000) await lifecycle.tick()
  }
  assert.deepEqual(downloads, [])
  observed = normalizeCodevalancheDesktopUpdateState(state({ status: "available", latestVersion: "1.2.0" }))
  await createLifecycle().tick()
  assert.deepEqual(downloads, ["1.2.0"])
})

test("a server that ignores Range and drops at uneven points does not reset the backoff", async () => {
  assert.ok(lifecycleModule)
  const { CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS: delays, CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS: interval } = lifecycleModule
  const clock = { now: 0 }
  let downloads = 0
  let observed: ReturnType<typeof state> = state()
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => observed,
    sendCommand: async (action) => {
      if (action === "check") return { ok: true, state: observed = pausedFeed({ bytesDownloaded: observed.bytesDownloaded }) }
      downloads += 1
      observed = state({ status: "failed", failureCode: "update_transport_failed", latestVersion: "1.1.0", bytesDownloaded: downloads % 2 ? 60 : 40, totalBytes: 100 })
      return { ok: true, state: pausedFeed({ status: "downloading" }) }
    },
    now: () => clock.now,
  })
  const hours = 4 * 60 * 60_000
  for (; clock.now < hours; clock.now += 5_000) await lifecycle.tick()
  // The first try, the short retries, then one for each ordinary interval.
  const most = 1 + delays.length + hours / interval
  assert.ok(downloads > delays.length && downloads <= most, `${downloads} downloads in 4 hours, at most ${most} expected`)
})

test("a download that keeps failing is retried on the bounded backoff, not on every tick", async () => {
  assert.ok(lifecycleModule)
  const { CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS: delays } = lifecycleModule
  const clock = { now: 0 }
  const downloads: number[] = []
  let observed: ReturnType<typeof state> = state()
  let received = 0
  const lifecycle = lifecycleModule.createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => observed,
    sendCommand: async (action) => {
      if (action === "check") return { ok: true, state: observed = pausedFeed({ bytesDownloaded: received }) }
      downloads.push(clock.now)
      observed = state({ status: "failed", failureCode: "update_transport_failed", latestVersion: "1.1.0", bytesDownloaded: received, totalBytes: 100 })
      return { ok: true, state: pausedFeed({ status: "downloading" }) }
    },
    now: () => clock.now,
  })
  const tickFor = async (ms: number) => {
    for (const end = clock.now + ms; clock.now < end; clock.now += 5_000) await lifecycle.tick()
  }
  await tickFor(300_000)
  assert.equal(downloads.length, 1 + delays.length, `downloads at ${downloads.join(", ")}`)
  for (const [index, delay] of delays.entries()) {
    const waited = downloads[index + 1]! - downloads[index]!
    assert.ok(waited >= delay && waited <= delay + 10_000, `retry ${index + 1} waited ${waited} ms`)
  }
  // Bytes arrived since the last failure: the line works, so start over quickly.
  await tickFor(lifecycleModule.CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS)
  const before = downloads.length
  received = 60
  await tickFor(lifecycleModule.CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS + 60_000)
  assert.ok(downloads.length >= before + 2, "progress puts the short retries back")
})
