// H-L5-02: a stored Codex "rejected" status kept the composer's usage-limit banner up after the provider's OWN newer reading
// showed headroom in every window. The run gate that shared this rule was removed with the TypeScript provider: the native run
// lets Codex answer, and a typed refusal pauses it (desktop/native/rust/codevalanche-agent-runtime/tests/run_quota_cli.rs).
//
// The rows are what the app's own store leaves after each pair of writes: tests/limits/fn2-usage.rs,
// a_rejection_and_the_windows_beside_it_keep_their_own_dates. The banner is the real one.
import assert from "node:assert/strict"
import test from "node:test"
import { deriveCodevalancheStudioUsageLimitWarning } from "../../app/studio/_components/containers/codevalancheDesktopUsageLimitWarning.ts"

const NOW_MS = Date.parse("2026-10-02T12:00:00.000Z")
const nowSec = Math.floor(NOW_MS / 1000)
const FIVE_HOURS_LATER = nowSec + 5 * 3600
const NEXT_WEEK = nowSec + 5 * 24 * 3600

type Row = Parameters<typeof deriveCodevalancheStudioUsageLimitWarning>[0]["providers"][string]
const window = (windowName: string, windowMinutes: number, resetsAt: number, usedPercent: number, observedAt: number) =>
  ({ windowName, windowMinutes, resetsAt, usedPercent, observedAt })

/** What a rejected turn leaves, and what stays of it when a reading of the windows follows. */
function rejection(rejectedAtMs: number, measured?: { primary: number; secondary: number; atMs: number }): Row {
  return {
    providerId: "codex", updatedAt: new Date(NOW_MS).toISOString(), lastTurnInputTokens: null, lastTurnOutputTokens: null,
    fiveHourStatus: "rejected", fiveHourResetsAt: FIVE_HOURS_LATER, rateLimitType: "five_hour", limitStatusObservedAt: rejectedAtMs,
    rateLimitObservedAt: measured?.atMs ?? rejectedAtMs,
    rateLimitWindows: measured
      ? [window("primary", 300, FIVE_HOURS_LATER, measured.primary, measured.atMs), window("secondary", 10_080, NEXT_WEEK, measured.secondary, measured.atMs)]
      : [window("primary", 300, FIVE_HOURS_LATER, 100, rejectedAtMs)],
  } as Row
}

/** The composer's banner for a Codex model. */
function warning(entry: Row, nowMs = NOW_MS) {
  return deriveCodevalancheStudioUsageLimitWarning({ selectedModelId: "codex:gpt-6-luna", providers: { codex: entry }, dismissedWindowKeys: [], nowMs })
}

test("control: a fresh rejection with the window still exhausted refuses, and says when it resets", () => {
  const banner = warning(rejection(NOW_MS - 60_000, { primary: 100, secondary: 12, atMs: NOW_MS - 30_000 }))
  assert.equal(banner?.severity, "reached")
  assert.ok(banner?.windowKey.includes(String(FIVE_HOURS_LATER)), "the banner is about the window that resets then")
})

test("control: once the stored reset has passed the same row no longer refuses", () => {
  const afterReset = (FIVE_HOURS_LATER + 60) * 1000
  assert.equal(warning(rejection(NOW_MS - 60_000), afterReset), null)
})

test("newer measured windows retire an older app rejection without fabricating allowed", () => {
  const entry = rejection(NOW_MS - 10 * 60_000, { primary: 20, secondary: 5, atMs: NOW_MS - 5_000 })
  assert.equal(warning(entry), null, "the stored `rejected` status is never superseded by a newer window reading")
})

test("CONTROL H-L5-02: a rejection newer than every percentage still refuses", () => {
  assert.equal(warning(rejection(NOW_MS))?.severity, "reached")
})

test("CONTROL D-R12-2: credit-backed availability is an owner decision; existing 100-percent behavior is unchanged", () => {
  assert.equal(warning(rejection(NOW_MS - 600_000, { primary: 100, secondary: 100, atMs: NOW_MS - 5_000 }))?.severity, "reached")
})
