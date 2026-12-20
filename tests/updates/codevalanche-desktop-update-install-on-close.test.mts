// Wave 6 item 4 (owner, 16 Oct 2026): a downloaded update installs when the
// person closes the app. While the app stays open it is re-checked on the
// ordinary interval (no tight polling) and the notice offers "Restart to
// update" quietly. The idle countdown is what a verified feed restores remotely
// (`remoteFeatures.installOnClose: "disabled"`). The signed minimumVersion
// floor reads as a REQUIRED update in plain words.

import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import { createCodevalancheDesktopAppUpdateLifecycle, CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS } from "../../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts"
import {
  commitCodevalancheDesktopUpdateInstallOnQuit,
  prepareCodevalancheDesktopUpdateInstallOnQuit,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts"
import {
  CodevalancheDesktopUpdateFeedError,
  fetchCodevalancheDesktopUpdateCandidate,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
import {
  createCodevalancheDesktopUpdateService,
  type CodevalancheDesktopUpdateCandidate,
  type CodevalancheDesktopUpdateServiceDependencies,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateService.ts"
import type { CodevalancheRustDownloaderOutcome } from "../../lib/desktop/codevalancheDesktopRustDownloaderClient.ts"
import {
  buildCodevalancheDesktopUpdateTransferView,
  EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE,
  normalizeCodevalancheDesktopUpdateState,
  type CodevalancheDesktopUpdateState,
} from "../../lib/desktop/codevalancheDesktopUpdateUiContract.ts"
import { TEST_FEED_TRUSTED_KEYS, signTestFeed } from "../_helpers/codevalancheDesktopUpdateFeedSigningFixture.mts"

const ready: CodevalancheDesktopUpdateState = { ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, enabled: true, status: "ready_to_install", currentVersion: "1", latestVersion: "2" }

function lifecycle(input: { clock: { now: number }; checks: string[]; asked?: string[]; checkResult?: () => { ok: boolean; error?: string; state: CodevalancheDesktopUpdateState } }) {
  return createCodevalancheDesktopAppUpdateLifecycle({
    now: () => input.clock.now,
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => ready,
    sendCommand: async (action) => {
      input.checks.push(action)
      if (action !== "check") throw new Error("a ready version must not redownload")
      return input.checkResult?.() ?? { ok: true, state: ready }
    },
    scheduleReadyInstall: (version) => { input.asked?.push(version) },
  })
}

test("a ready update waits for the close: nothing restarts the app on its own", async () => {
  const clock = { now: 0 }
  const checks: string[] = []
  const asked: string[] = []
  const owner = lifecycle({ clock, checks, asked })
  for (; clock.now < 10 * 60_000; clock.now += 5_000) {
    assert.equal((await owner.tick(ready)).outcome, "install_at_close")
  }
  assert.deepEqual(asked, [], "no idle countdown, no automatic restart")
})

test("while the app stays open a ready update is re-checked on the ordinary interval, never on the 5 s poll", async () => {
  const clock = { now: 0 }
  const checks: string[] = []
  const owner = lifecycle({ clock, checks })
  await owner.tick(ready) // first sight: one check (nothing was read yet this session)
  assert.deepEqual(checks, ["check"])
  for (clock.now = 5_000; clock.now < CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS; clock.now += 5_000) await owner.tick(ready)
  assert.deepEqual(checks, ["check"], "no feed read before the interval")
  clock.now = CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS
  await owner.tick(ready)
  assert.deepEqual(checks, ["check", "check"], "one read per interval")
  assert.ok(CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS >= 15 * 60_000, "a reasonable interval, not tight polling")
})

test("a failed re-check while ready backs off instead of reading the feed on every poll", async () => {
  const clock = { now: 0 }
  const checks: string[] = []
  const owner = lifecycle({ clock, checks, checkResult: () => ({ ok: false, error: "update_feed_unreachable", state: ready }) })
  await owner.tick(ready)
  for (clock.now = 5_000; clock.now < 15_000; clock.now += 5_000) await owner.tick(ready)
  assert.equal(checks.length, 1, "nothing before the first retry delay")
  clock.now = 15_000
  await owner.tick(ready)
  assert.equal(checks.length, 2)
})

test("the remote switch-off (restartPolicy when-idle) restores the idle countdown", async () => {
  const asked: string[] = []
  const owner = lifecycle({ clock: { now: 0 }, checks: [], asked })
  assert.equal((await owner.tick({ ...ready, restartPolicy: "when-idle" })).outcome, "install_scheduled")
  assert.deepEqual(asked, ["2"])
})

test("closing the app arms the install without a completed countdown; the native gate still decides", async () => {
  const prepared = prepareCodevalancheDesktopUpdateInstallOnQuit({
    readState: async () => ready,
    readSettings: async () => ({ ok: true, settings: { updates: { automaticDownload: true, automaticDownloadMigration: "default-on-2026-10-10" } } }),
  })
  assert.deepEqual(await prepared, { ready: true, version: "2", installOnClose: true })
  const armed: unknown[][] = []
  const outcome = await commitCodevalancheDesktopUpdateInstallOnQuit(prepared, {
    quitConfirmed: true,
    hasCompletedCountdown: () => false,
    publishActivity: async () => true,
    arm: async (...args) => { armed.push(args); return { ok: true } },
  })
  assert.deepEqual(outcome, { outcome: "armed", version: "2" })
  assert.deepEqual(armed, [["2", false]], "never an interruption bypass")
  // Automatic updates off: nothing is armed (the person's one switch).
  const off = await prepareCodevalancheDesktopUpdateInstallOnQuit({
    readState: async () => ready,
    readSettings: async () => ({ ok: true, settings: { updates: { automaticDownload: false, automaticDownloadMigration: "default-on-2026-10-10" } } }),
  })
  assert.deepEqual(off, { ready: false, reason: "automatic_off" })
})

test("with the remote switch-off, closing still needs the completed countdown", async () => {
  const prepared = prepareCodevalancheDesktopUpdateInstallOnQuit({
    readState: async () => ({ ...ready, restartPolicy: "when-idle" }),
    readSettings: async () => ({ ok: true, settings: { updates: { automaticDownload: true, automaticDownloadMigration: "default-on-2026-10-10" } } }),
  })
  assert.deepEqual(await prepared, { ready: true, version: "2", installOnClose: false })
  let armed = false
  const outcome = await commitCodevalancheDesktopUpdateInstallOnQuit(prepared, {
    quitConfirmed: false,
    hasCompletedCountdown: () => false,
    publishActivity: async () => true,
    arm: async () => { armed = true; return { ok: true } },
  })
  assert.deepEqual(outcome, { outcome: "skipped", reason: "countdown_incomplete" })
  assert.equal(armed, false)
})

const SIZE = 4096
const SHA512 = `${"A".repeat(86)}==`
function candidate(overrides: Partial<CodevalancheDesktopUpdateCandidate> = {}): CodevalancheDesktopUpdateCandidate {
  return {
    version: "0.1.99", channel: "stable", commit: "0123456789abcdef0123456789abcdef01234567",
    artifactUrl: "https://releases.example.test/Codevalanche-Setup.exe", fileName: "Codevalanche Setup.exe",
    expectedTotalBytes: SIZE, sha512: SHA512, fromVersion: "0.1.98", rolloutStage: "general",
    signerPins: { subjectSha256: "a".repeat(64), thumbprintSha256: "b".repeat(64) },
    ...overrides,
  }
}

async function readyService(checkForUpdate: () => Promise<CodevalancheDesktopUpdateCandidate | null>) {
  const root = await mkdtemp(path.join(tmpdir(), "cv-install-on-close-"))
  const counters = { inspections: 0 }
  const dependencies: CodevalancheDesktopUpdateServiceDependencies = {
    inspectRustStaging: async (request) => {
      counters.inspections += 1
      return existsSync(request.destinationPath)
        ? { kind: "inspected", state: "published", bytes: SIZE }
        : { kind: "inspected", state: "absent", bytes: 0 }
    },
    clearRustStaging: async (request) => { await rm(request.destinationPath, { force: true }); return { kind: "cleared", staging: "removed" } },
    sweepRustStaging: async () => ({ kind: "swept", removedVersions: [], reclaimedBytes: 0, skippedEntries: [] }) as never,
    runRustDownload: async (request) => {
      await mkdir(path.dirname(request.destinationPath), { recursive: true })
      await writeFile(request.destinationPath, Buffer.alloc(SIZE, 0x5a))
      return { kind: "published", path: "installer.part", sha256: "c".repeat(64), bytes: SIZE, resumed: false } as CodevalancheRustDownloaderOutcome as never
    },
    withRelay: async (_remote, run) => await run("http://127.0.0.1:1/artifact"),
    now: () => new Date("2026-10-16T10:00:00.000Z"),
  }
  const service = createCodevalancheDesktopUpdateService({ stagingRoot: root, currentVersion: "0.1.98", checkForUpdate, dependencies })
  assert.deepEqual(await service.check(), { ok: true })
  assert.deepEqual(await service.download(), { ok: true })
  await service.settle()
  assert.equal(service.getState().status, "ready_to_install")
  return { service, counters, close: () => rm(root, { recursive: true, force: true }) }
}

test("a re-check while ready keeps the ready notice: no 'checking' flash, and an unreachable feed does not take it away", async () => {
  let answer: () => Promise<CodevalancheDesktopUpdateCandidate | null> = async () => candidate()
  const f = await readyService(() => answer())
  try {
    const seen: string[] = []
    f.service.subscribe((state) => seen.push(state.status))
    assert.deepEqual(await f.service.check(), { ok: true })
    assert.equal(f.service.getState().status, "ready_to_install")
    assert.ok(seen.every((status) => status === "ready_to_install"), `published ${seen.join(",")}`)
    answer = async () => { throw new CodevalancheDesktopUpdateFeedError("update_feed_unreachable") }
    assert.deepEqual(await f.service.check(), { ok: false, error: "update_feed_unreachable" })
    assert.equal(f.service.getState().status, "ready_to_install", "the verified installer still installs at close")
    // The signed kill switch is the one answer that withdraws it.
    answer = async () => { throw new CodevalancheDesktopUpdateFeedError("update_halted_by_publisher") }
    await f.service.check()
    assert.equal(f.service.getState().status, "failed")
    assert.equal(f.service.getState().failureCode, "update_halted_by_publisher")
  } finally { await f.close() }
})

test("the periodic re-check of the SAME ready release does not re-hash the verified installer", async () => {
  // W6-FIX review S1: the 30-minute re-check while ready used to run the full
  // native SHA-512 inspection (and a metadata write) of an installer already
  // verified. Same version, same signed hash/size/name = nothing to re-verify.
  let answer = candidate()
  const f = await readyService(async () => answer)
  try {
    const before = f.counters.inspections
    assert.deepEqual(await f.service.check(), { ok: true })
    assert.deepEqual(await f.service.check(), { ok: true })
    assert.equal(f.counters.inspections, before, "no native inspection for an unchanged ready release")
    assert.equal(f.service.getState().status, "ready_to_install")
    // A re-signed release with a different installer hash IS re-verified.
    answer = candidate({ sha512: `${"B".repeat(86)}==` })
    assert.deepEqual(await f.service.check(), { ok: true })
    assert.ok(f.counters.inspections > before, "a changed signed hash is inspected again")
  } finally { await f.close() }
})

test("a newer release found by the re-check replaces the staged one", async () => {
  let version = "0.1.99"
  const f = await readyService(async () => candidate({ version }))
  try {
    version = "0.1.100"
    assert.deepEqual(await f.service.check(), { ok: true })
    assert.equal(f.service.getState().status, "available")
    assert.equal(f.service.getState().latestVersion, "0.1.100")
  } finally { await f.close() }
})

test("the service carries the required-update floor and the remote restart policy to the renderer", async () => {
  const f = await readyService(async () => candidate({ updateRequired: true, restartPolicy: "when-idle" }))
  try {
    const state = normalizeCodevalancheDesktopUpdateState(JSON.parse(JSON.stringify(f.service.getState())))
    assert.equal(state.updateRequired, true)
    assert.equal(state.restartPolicy, "when-idle")
  } finally { await f.close() }
  const plain = await readyService(async () => candidate())
  try {
    const state = plain.service.getState()
    assert.equal("updateRequired" in state, false)
    assert.equal("restartPolicy" in state, false)
  } finally { await plain.close() }
})

test("the feed's remote switch reaches the candidate; absent means install on close", async () => {
  const feed = (extra: Record<string, unknown>) => signTestFeed({
    appName: "Codevalanche", version: "0.2.9500-dev-abc", commit: "0123456789abcdef0123456789abcdef01234567", channel: "dev",
    generatedAt: "2026-10-15T00:00:00.000Z", updateSource: "public-github-releases", releasesUrl: "https://updates.example.test/releases",
    autoUpdateReady: true, rolloutStage: "general",
    installer: { url: "https://updates.example.test/Setup.exe", fileName: "Setup.exe", sizeBytes: 1024, sha512: SHA512 },
    ...extra,
  })
  const read = (document: unknown) => fetchCodevalancheDesktopUpdateCandidate({
    feedUrl: "https://updates.example.test/codevalanche-desktop-update-feed-dev.json",
    currentVersion: "0.2.9426-dev-old", expectedChannel: "dev", cohort: "general", signerPins: null,
    feedFetch: async () => Response.json(document), trustedFeedKeys: TEST_FEED_TRUSTED_KEYS,
  })
  assert.equal("restartPolicy" in (await read(feed({})))!, false)
  assert.equal((await read(feed({ remoteFeatures: { installOnClose: "disabled" } })))?.restartPolicy, "when-idle")
  assert.equal("restartPolicy" in (await read(feed({ remoteFeatures: { installOnClose: "enabled" } })))!, false)
})

test("below minimumVersion the notice says the update is REQUIRED, in every language", () => {
  const available = buildCodevalancheDesktopUpdateTransferView({ ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, enabled: true, status: "available", latestVersion: "0.2.9500", updateRequired: true })
  assert.match(available.statusLabel, /Required update: 0\.2\.9500/u)
  assert.match(available.detail, /no longer supported/u)
  const readyRequired = buildCodevalancheDesktopUpdateTransferView({ ...ready, latestVersion: "0.2.9500", updateRequired: true }, { installsOnQuit: true })
  assert.match(readyRequired.statusLabel, /Required update/u)
  assert.equal(readyRequired.primaryAction, "install-restart")
  assert.match(readyRequired.detail, /Installs when you quit/u)
  const ordinary = buildCodevalancheDesktopUpdateTransferView({ ...EMPTY_CODEVALANCHE_DESKTOP_UPDATE_STATE, enabled: true, status: "available", latestVersion: "0.2.9500" })
  assert.doesNotMatch(ordinary.statusLabel, /Required/u)
  const dir = path.join(process.cwd(), "lib", "localization", "bundles")
  const files = readdirSync(dir).filter((name) => name.endsWith("Studio.ts"))
  assert.equal(files.length, 17)
  const read = (name: string, key: string) => {
    const match = new RegExp(`"${key.replaceAll(".", "\\.")}": ("(?:[^"\\\\]|\\\\.)*")`, "u").exec(readFileSync(path.join(dir, name), "utf8"))
    return match ? JSON.parse(match[1]) as string : ""
  }
  const english = read("enStudio.ts", "studio.update.required.detail")
  for (const name of files) {
    assert.match(read(name, "studio.update.required.status"), /\{version\}/u, name)
    const detail = read(name, "studio.update.required.detail")
    assert.ok(detail.length > 10, name)
    if (name !== "enStudio.ts") assert.notEqual(detail, english, `${name} is translated`)
  }
})
