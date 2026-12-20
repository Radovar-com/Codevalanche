// A failed update CHECK must retry itself on a bounded backoff, and the notice
// must disappear the moment a later check succeeds.
//
// Measured 2026-09-04 (COMPUTER-USE-TEST-20260904.md, Round 7, D28): the app
// launched into the window in which a release existed but its assets did not,
// the feed answered HTTP 404, and the notice stayed for the WHOLE session with
// the feed answering 200 the entire time. Two mechanisms, opposite failures:
//
//   * automatic download OFF — the lifecycle returned `disabled` for every
//     status other than idle/up-to-date, so once the state was `failed` no
//     further check ever ran and nothing could clear the notice;
//   * automatic download ON — a refused check left the settle timestamp
//     untouched, so the sidebar's 5 s poll re-checked the feed every 5 s for as
//     long as it stayed down.

import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS,
  createCodevalancheDesktopAppUpdateLifecycle,
} from "../../lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts"
import {
  buildCodevalancheDesktopUpdateNoticeVisibility,
  CODEVALANCHE_DESKTOP_UPDATE_CHECK_FAILURE_SURFACE_STREAK,
  isCodevalancheDesktopUpdateCheckFailure,
  presentCodevalancheDesktopUpdateCheckQuietly,
  readCodevalancheDesktopUpdateCheckFailureStreak,
  type CodevalancheDesktopUpdateState,
} from "../../lib/desktop/codevalancheDesktopUpdateUiContract.ts"

function state(patch: Partial<CodevalancheDesktopUpdateState> = {}): CodevalancheDesktopUpdateState {
  return {
    status: "idle",
    currentVersion: "0.2.0",
    latestVersion: "",
    bytesDownloaded: 0,
    totalBytes: null,
    resumed: false,
    failureCode: "",
    enabled: true,
    fromVersion: "0.2.0",
    rolloutStage: "general",
    ...patch,
  }
}

const CHECK_FAILED = state({ status: "failed", failureCode: "update_feed_unreachable" })
const UP_TO_DATE = state({ status: "up-to-date", latestVersion: "0.2.0" })

test("the retry schedule is bounded and starts inside the first minute", () => {
  assert.ok(CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS.length >= 2)
  assert.ok(CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[0]! <= 60_000)
  const total = CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0)
  assert.ok(total <= 10 * 60_000, `the fast-retry window must stay inside the first minutes, got ${total} ms`)
  for (let index = 1; index < CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS.length; index += 1) {
    assert.ok(
      CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[index]!
        > CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[index - 1]!,
      "the backoff must grow",
    )
  }
})

test("a check that failed on launch is retried, and the notice clears itself when a later one succeeds", async () => {
  const clock = { now: 0 }
  const checks: number[] = []
  let observed = state()
  let answer: { ok: boolean; error?: string; state: CodevalancheDesktopUpdateState } = {
    ok: false,
    error: "update_feed_unreachable",
    state: CHECK_FAILED,
  }
  const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: false }),
    readState: async () => observed,
    sendCommand: async (action) => {
      assert.equal(action, "check", "consent covers the download only")
      checks.push(clock.now)
      observed = answer.state
      return answer
    },
    now: () => clock.now,
  })

  // Launch: the feed is 404 because the release is mid-publish.
  await lifecycle.tick(observed)
  assert.deepEqual(checks, [0])
  assert.equal(isCodevalancheDesktopUpdateCheckFailure(observed), true)
  assert.equal(
    buildCodevalancheDesktopUpdateNoticeVisibility({ state: observed, busy: false, deferredVersion: "" }).visible,
    false,
    "ui-1141: a failed check is retried quietly; it never takes the sidebar",
  )

  // The sidebar keeps polling every 5 s. Nothing is re-checked before the
  // first backoff step elapses.
  for (const at of [5_000, 10_000]) {
    clock.now = at
    await lifecycle.tick(observed)
  }
  assert.deepEqual(checks, [0], "the feed must not be hammered while it is down")

  // The feed is up by the time the first retry fires.
  clock.now = CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[0]! + 1
  answer = { ok: true, state: UP_TO_DATE }
  await lifecycle.tick(observed)
  assert.deepEqual(checks, [0, CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[0]! + 1])
  assert.equal(
    buildCodevalancheDesktopUpdateNoticeVisibility({ state: observed, busy: false, deferredVersion: "" }).visible,
    false,
    "a check that succeeded clears the notice without the user touching anything",
  )

  // And the ordinary cadence is back: no third check a second later.
  clock.now += 1_000
  await lifecycle.tick(observed)
  assert.equal(checks.length, 2)
})

test("a feed that stays down is checked a bounded number of times, not once per poll", async () => {
  const clock = { now: 0 }
  const checks: number[] = []
  const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: true }),
    readState: async () => CHECK_FAILED,
    sendCommand: async (action) => {
      checks.push(clock.now)
      assert.equal(action, "check", "a failed check never reaches the download command")
      return { ok: false, error: "update_feed_unreachable", state: CHECK_FAILED }
    },
    now: () => clock.now,
  })

  // Five minutes of the sidebar's 5 s poll: 61 ticks.
  for (let at = 0; at <= 300_000; at += 5_000) {
    clock.now = at
    await lifecycle.tick(CHECK_FAILED)
  }
  const expected = [0]
  let cursor = 0
  for (const delay of CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS) {
    cursor += delay
    if (cursor <= 300_000) expected.push(cursor)
  }
  assert.deepEqual(checks, expected, "the retries follow the bounded backoff exactly")

  // Past the fast window the ordinary cadence takes over: no further check for
  // a quarter of an hour.
  clock.now = 300_000 + 15 * 60_000
  await lifecycle.tick(CHECK_FAILED)
  assert.deepEqual(checks, expected, "the exhausted backoff falls back to the ordinary interval")
})

// ui-1141 (9 Nov 2026): "Update check failed - The update feed could not be
// reached" was the first thing on screen after a restart. A transient failure
// is retried silently; only a feed still down after every fast retry is said,
// and then as a line in Settings > Updates, never in the sidebar.
test("a failed check is quiet until every fast retry failed too, then a line in Settings only", async () => {
  assert.equal(CODEVALANCHE_DESKTOP_UPDATE_CHECK_FAILURE_SURFACE_STREAK, CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS.length + 1,
    "surfaced on the first failed check after the last fast retry")
  const clock = { now: 0 }
  const lifecycle = createCodevalancheDesktopAppUpdateLifecycle({
    readSettings: async () => ({ ok: true, automaticDownload: false }),
    readState: async () => CHECK_FAILED,
    sendCommand: async () => ({ ok: false, error: "update_feed_unreachable", state: CHECK_FAILED }),
    now: () => clock.now,
  })
  const settingsShows = () => presentCodevalancheDesktopUpdateCheckQuietly(CHECK_FAILED,
    { streak: readCodevalancheDesktopUpdateCheckFailureStreak(), askedByPerson: false }).status
  let at = 0
  for (let check = 1; check <= CODEVALANCHE_DESKTOP_UPDATE_CHECK_FAILURE_SURFACE_STREAK; check += 1) {
    clock.now = at
    await lifecycle.tick(CHECK_FAILED)
    assert.equal(readCodevalancheDesktopUpdateCheckFailureStreak(), check)
    assert.equal(buildCodevalancheDesktopUpdateNoticeVisibility({ state: CHECK_FAILED, busy: false, deferredVersion: "" }).visible, false,
      `check ${check}: never the sidebar`)
    assert.equal(settingsShows(), check < CODEVALANCHE_DESKTOP_UPDATE_CHECK_FAILURE_SURFACE_STREAK ? "idle" : "failed",
      `check ${check}: Settings ${check < CODEVALANCHE_DESKTOP_UPDATE_CHECK_FAILURE_SURFACE_STREAK ? "stays quiet" : "now says it"}`)
    at += (CODEVALANCHE_DESKTOP_UPDATE_CHECK_RETRY_DELAYS_MS[check - 1] ?? 0) + 1
  }
  assert.ok(at - 1 >= 3 * 60_000, "said only after minutes of failures")
})

test("a check the person asked for in Settings answers at once; a download failure is never hidden", () => {
  assert.equal(presentCodevalancheDesktopUpdateCheckQuietly(CHECK_FAILED, { streak: 1, askedByPerson: true }).status, "failed")
  const download = state({ status: "failed", failureCode: "update_download_failed", bytesDownloaded: 10, latestVersion: "0.3.0" })
  assert.equal(presentCodevalancheDesktopUpdateCheckQuietly(download, { streak: 0, askedByPerson: false }), download)
  assert.equal(buildCodevalancheDesktopUpdateNoticeVisibility({ state: download, busy: false, deferredVersion: "" }).visible, true)
})
