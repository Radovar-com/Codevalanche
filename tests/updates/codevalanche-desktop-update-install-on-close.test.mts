import { localizedFiles, localizedTexts } from "../helpers/localizedTexts.mts"
// Wave 6 item 4 (owner, 16 Oct 2026): a downloaded update installs when the
// person closes the app. While the app stays open it is re-checked on the
// ordinary interval (no tight polling) and the notice offers "Restart to
// update" quietly. The idle countdown is what a verified feed restores remotely
// (`remoteFeatures.installOnClose: "disabled"`). The signed minimumVersion
// floor reads as a REQUIRED update in plain words.

import assert from "node:assert/strict"
import test from "node:test"

import { createCodevalancheDesktopAppUpdateLifecycle, CODEVALANCHE_DESKTOP_AUTOMATIC_UPDATE_CHECK_INTERVAL_MS } from "../../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts"
import {
  commitCodevalancheDesktopUpdateInstallOnQuit,
  prepareCodevalancheDesktopUpdateInstallOnQuit,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts"
import { fetchCodevalancheDesktopUpdateCandidate } from "../../lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts"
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

const SHA512 = `${"A".repeat(86)}==`

// What the Rust service puts in its answer, and when it leaves it out:
// desktop/domains/updates/tests/legacy_parity.rs.
test("the required-update floor and the remote restart policy survive the reading of the service's answer", () => {
  const read = (extra: Record<string, unknown>) => normalizeCodevalancheDesktopUpdateState(JSON.parse(JSON.stringify({ ...ready, ...extra })))
  const state = read({ updateRequired: true, restartPolicy: "when-idle" })
  assert.equal(state.updateRequired, true)
  assert.equal(state.restartPolicy, "when-idle")
  assert.equal("updateRequired" in read({}), false)
  assert.equal("restartPolicy" in read({}), false)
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
  const files = localizedFiles("Studio")
  assert.ok(files.length >= 18)
  const read = (name: string, key: string): string => (localizedTexts(name) as Record<string, string>)[key] ?? ""
  const english = read("enStudio", "studio.update.required.detail")
  for (const name of files) {
    assert.match(read(name, "studio.update.required.status"), /\{version\}/u, name)
    const detail = read(name, "studio.update.required.detail")
    assert.ok(detail.length > 10, name)
    if (name !== "enStudio") assert.notEqual(detail, english, `${name} is translated`)
  }
})
