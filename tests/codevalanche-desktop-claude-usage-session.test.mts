import assert from "node:assert/strict"
import test from "node:test"

import {
  classifyCodevalancheDesktopRateLimitFreshness,
  describeCodevalancheDesktopRateLimitReset,
} from "../lib/desktop/limits/codevalancheDesktopRateLimitFreshness.ts"

// The rows are written by the app: tests/limits/fn2-usage.rs proves that a turn which
// observed no limit keeps the last one with its own date.

test("HONESTY: a limit observed six hours ago without a reset moment is expired, never current", () => {
  const observedAtMs = new Date(2026, 7, 5, 6, 0, 0, 0).getTime()
  const sixHoursLaterMs = observedAtMs + 6 * 60 * 60 * 1_000
  assert.equal(classifyCodevalancheDesktopRateLimitFreshness({
    resetsAtUnixSeconds: null,
    observedAtMs,
    nowMs: sixHoursLaterMs + 60_000,
  }), "expired", "a six-hour-old unanchored warning cannot be claimed to describe now")
})

test("HONESTY: a limit whose age cannot be established renders as unknown, never as current", () => {
  // The migration shape: a row written before the observation stamp existed,
  // by a provider that named no reset moment either. Nothing dates it, so the
  // only honest answers are "unknown now" and "last reported: unknown".
  const undatable = {
    providerId: "anthropic-cli",
    fiveHourStatus: "allowed_warning",
    fiveHourResetsAt: null,
    rateLimitType: "weekly",
    rateLimitObservedAt: null,
    lastTurnInputTokens: 4,
    lastTurnOutputTokens: 2,
    updatedAt: new Date().toISOString(),
  }
  const freshness = classifyCodevalancheDesktopRateLimitFreshness({
    resetsAtUnixSeconds: undatable.fiveHourResetsAt,
    observedAtMs: undatable.rateLimitObservedAt,
    nowMs: Date.now(),
  })
  assert.equal(freshness, "unknown")
  assert.equal(describeCodevalancheDesktopRateLimitReset({ resetsAtUnixSeconds: undatable.fiveHourResetsAt, nowMs: Date.now() }).kind, "unknown")
})
