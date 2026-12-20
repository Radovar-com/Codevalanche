// H-L5-02: a stored Codex "rejected" status keeps refusing runs (and keeps the composer banner up) after the provider's OWN newer
// reading shows headroom in every window. Nothing ever clears `fiveHourStatus: "rejected"` except its reset time passing.
//
//   writers   : a healthy turn (`codexCliRunNotificationOwner.ts:163-185`) and the zero-turn probe
//               (`codevalancheDesktopCodexRateLimitsProbe.ts:readAndPersist`) write ONLY `rateLimitWindows` + `rateLimitObservedAt` (+ plan);
//               the store merge (`codevalancheDesktopUsageStore.ts:352`) carries `fiveHourStatus` forward (`patch ?? previous`).
//   the gate  : `readCodevalancheDesktopCodexQuotaPreflight` (`codevalancheDesktopCodexCliQuota.ts:421-428`):
//               `if (rejection && (rejection.windowName !== null || !window)) return rejection` -> "no exhausted window" is read as
//               "nothing contradicts the stored rejection", although the windows are the NEWER and stronger evidence.
//   effect    : `codexCliExternalAgentProvider.ts:291-299` fails the run BEFORE the CLI is spawned ("Codevalanche did not start the run"),
//               for an account the harness itself would serve (early provider reset, credits/plan change).
//
// Uses the PRODUCT's real store writer + real preflight reader; no mocks.
//
// Run (worktree root, PowerShell, node v24.18.1):
//   node --experimental-strip-types --experimental-specifier-resolution=node --experimental-test-module-mocks --test --test-concurrency=1 tests/hunt/L5/H-L5-02.test.mts
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { readCodevalancheDesktopCodexQuotaPreflight } from "../../lib/desktop/limits/codevalancheDesktopCodexCliQuota.ts"
import { readCodevalancheDesktopUsageSnapshot, writeCodevalancheDesktopProviderUsage } from "../../lib/desktop/codevalancheDesktopUsageStore.ts"
import { deriveCodevalancheStudioUsageLimitWarning } from "../../app/studio/_components/containers/codevalancheDesktopUsageLimitWarning.ts"

const NOW_MS = Date.parse("2026-10-02T12:00:00.000Z")
const nowSec = Math.floor(NOW_MS / 1000)
const FIVE_HOURS_LATER = nowSec + 5 * 3600
const NEXT_WEEK = nowSec + 5 * 24 * 3600

function freshStore(t: test.TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "l5-quota-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { CODEVALANCHE_DESKTOP_USAGE_STORE_PATH: path.join(dir, "usage.json") } as Record<string, string>
}

/** What a rejected turn leaves (the writer of `throwIfCodevalancheDesktopCodexCliSubscriptionQuota` / `throwCodevalancheDesktopCodexCliUsageLimitPause`). */
function writeRejection(env: Record<string, string>, observedAtMs: number) {
  writeCodevalancheDesktopProviderUsage("codex", {
    fiveHourStatus: "rejected",
    fiveHourResetsAt: FIVE_HOURS_LATER,
    rateLimitType: "five_hour",
    rateLimitObservedAt: observedAtMs,
    rateLimitWindows: [{ windowName: "primary", windowMinutes: 300, resetsAt: FIVE_HOURS_LATER, usedPercent: 100, observedAt: observedAtMs }],
  }, env)
}

/** What the zero-turn probe / a healthy turn write afterwards: the provider's own windows, nothing about `rejected`. */
function writeWindows(env: Record<string, string>, usedPrimary: number, usedSecondary: number, observedAtMs: number) {
  writeCodevalancheDesktopProviderUsage("codex", {
    rateLimitWindows: [
      { windowName: "primary", windowMinutes: 300, resetsAt: FIVE_HOURS_LATER, usedPercent: usedPrimary, observedAt: observedAtMs },
      { windowName: "secondary", windowMinutes: 10_080, resetsAt: NEXT_WEEK, usedPercent: usedSecondary, observedAt: observedAtMs },
    ],
    rateLimitObservedAt: observedAtMs,
  }, env)
}

test("control: a fresh rejection with the window still exhausted refuses, and says when it resets", (t) => {
  const env = freshStore(t)
  writeRejection(env, NOW_MS - 60_000)
  writeWindows(env, 100, 12, NOW_MS - 30_000)
  const preflight = readCodevalancheDesktopCodexQuotaPreflight({ usageEntry: readCodevalancheDesktopUsageSnapshot(env).codex, nowMs: NOW_MS })
  assert.equal(preflight.exhausted, true)
  assert.equal(preflight.resetsAtUnixSeconds, FIVE_HOURS_LATER)
})

test("control: once the stored reset has passed the same row no longer refuses", (t) => {
  const env = freshStore(t)
  writeRejection(env, NOW_MS - 60_000)
  const afterReset = (FIVE_HOURS_LATER + 60) * 1000
  const preflight = readCodevalancheDesktopCodexQuotaPreflight({ usageEntry: readCodevalancheDesktopUsageSnapshot(env).codex, nowMs: afterReset })
  assert.equal(preflight.exhausted, false)
})

test("newer measured windows retire an older app rejection without fabricating allowed", (t) => {
  const env = freshStore(t)
  writeRejection(env, NOW_MS - 10 * 60_000)          // 10 minutes ago the account was rejected
  writeWindows(env, 20, 5, NOW_MS - 5_000)
  const entry = readCodevalancheDesktopUsageSnapshot(env).codex
  assert.ok(entry, "control: the row exists")
  assert.deepEqual(entry.rateLimitWindows.map((window) => window.usedPercent), [20, 5], "control: the newest windows are the ones on disk")
  const preflight = readCodevalancheDesktopCodexQuotaPreflight({ usageEntry: entry, nowMs: NOW_MS })
  assert.equal(
    preflight.exhausted,
    false,
    `the run gate still refuses (resets ${new Date((preflight.resetsAtUnixSeconds ?? 0) * 1000).toISOString()}) although the provider's own newer reading shows 20% / 5% used: `
      + "the stored `rejected` status is never superseded by a newer window reading",
  )
  assert.equal(deriveCodevalancheStudioUsageLimitWarning({ selectedModelId: "codex:gpt-6-luna", providers: { codex: entry }, dismissedWindowKeys: [], nowMs: NOW_MS }), null, "the composer shares the same supersession rule as admission")
})

test("CONTROL H-L5-02: older percentages do not revoke a newer typed rejection", (t) => {
  const env = freshStore(t)
  writeWindows(env, 20, 5, NOW_MS - 5_000)
  writeRejection(env, NOW_MS)
  assert.equal(readCodevalancheDesktopCodexQuotaPreflight({ usageEntry: readCodevalancheDesktopUsageSnapshot(env).codex, nowMs: NOW_MS }).exhausted, true)
})

test("CONTROL D-R12-2: credit-backed availability is an owner decision; existing 100-percent behavior is unchanged", (t) => {
  const env = freshStore(t)
  writeRejection(env, NOW_MS - 600_000)
  writeWindows(env, 100, 100, NOW_MS - 5_000)
  assert.equal(readCodevalancheDesktopCodexQuotaPreflight({ usageEntry: readCodevalancheDesktopUsageSnapshot(env).codex, nowMs: NOW_MS }).exhausted, true)
})

test("CONTROL H-L5-02: a new rejection dates its own status", (t) => {
  const env = freshStore(t)
  writeWindows(env, 20, 5, NOW_MS - 5_000)
  writeRejection(env, NOW_MS)
  assert.equal(readCodevalancheDesktopCodexQuotaPreflight({ usageEntry: readCodevalancheDesktopUsageSnapshot(env).codex, nowMs: NOW_MS }).exhausted, true)
})
