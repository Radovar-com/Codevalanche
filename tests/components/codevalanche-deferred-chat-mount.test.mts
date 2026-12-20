import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import test from "node:test"

import {
  applyCodevalancheDeferredChatMountInteraction,
  clampCodevalancheDeferredChatMountDelayMs,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_ACTIVE_RUN_MAX_DELAY_MS,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_MIN_DELAY_MS,
  normalizeCodevalancheDeferredChatMountTranscriptSize,
  resolveCodevalancheDeferredChatMountDecision,
  resolveCodevalancheDeferredChatMountMaxDelayMs,
  shouldMountCodevalancheDeferredChatTranscriptImmediately,
} from "../../app/studio/_components/codevalancheDeferredChatMount.ts"

/**
 * What the deferred-mount policy buys.
 *
 * The donor shipped this deferral and then had to BOUND it: an unbounded wait
 * leaves the composer on its loader while the user types. So the properties
 * under test are not "does it defer" but:
 *
 *  - TOTALITY — every combination of size, run state and interaction produces
 *    exactly one decision with a finite, non-negative delay;
 *  - the BOUND — no input, however extreme or corrupt, produces a wait above
 *    the declared maximum;
 *  - CANCELLATION — a user interaction collapses the wait to zero, whatever the
 *    heuristic decided a moment earlier.
 */

const REPO_ROOT = path.join(import.meta.dirname, "..", "..")
const POLICY_PATH = path.join(REPO_ROOT, "app/studio/_components/codevalancheDeferredChatMount.ts")

/** Deliberately includes the sizes a real `messages.length + activities.length` can go wrong by. */
const TRANSCRIPT_SIZES = [
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -1e9,
  -1,
  -0,
  0,
  1,
  3.7,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES - 1,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES,
  CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES + 1,
  1_000,
  100_000,
  Number.MAX_SAFE_INTEGER,
  1e308,
  Number.MAX_VALUE,
]

const BOOLEANS = [false, true]

function everyInputCombination(): Array<{
  transcriptSize: number
  runActive: boolean
  userInteracted: boolean
}> {
  const combinations = []
  for (const transcriptSize of TRANSCRIPT_SIZES) {
    for (const runActive of BOOLEANS) {
      for (const userInteracted of BOOLEANS) {
        combinations.push({ transcriptSize, runActive, userInteracted })
      }
    }
  }
  return combinations
}

test("every input combination yields exactly one finite, bounded decision", () => {
  const combinations = everyInputCombination()
  assert.equal(combinations.length, TRANSCRIPT_SIZES.length * 4)

  for (const input of combinations) {
    const decision = resolveCodevalancheDeferredChatMountDecision(input)
    const label = JSON.stringify(input)

    assert.ok(
      decision.mount === "now" || decision.mount === "deferred",
      `no decision for ${label}`,
    )
    assert.equal(typeof decision.delayMs, "number", `non-numeric delay for ${label}`)
    assert.ok(Number.isFinite(decision.delayMs), `non-finite delay for ${label}`)
    assert.ok(decision.delayMs >= 0, `negative delay for ${label}`)
    assert.ok(
      typeof decision.reasonCode === "string" && decision.reasonCode.length > 0,
      `unnamed reason for ${label}`,
    )
    if (decision.mount === "now") assert.equal(decision.delayMs, 0, `a "now" wait for ${label}`)
  }
})

test("the deferral never exceeds its declared bound, at either extreme", () => {
  for (const input of everyInputCombination()) {
    const decision = resolveCodevalancheDeferredChatMountDecision(input)
    const bound = resolveCodevalancheDeferredChatMountMaxDelayMs(input.runActive)
    assert.ok(
      decision.delayMs <= bound,
      `${JSON.stringify(input)} waited ${decision.delayMs}ms past its ${bound}ms bound`,
    )
    assert.ok(
      decision.delayMs <= CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS,
      `${JSON.stringify(input)} waited past the declared maximum`,
    )
    assert.equal(decision.maxDelayMs, bound)
  }

  // The extremes explicitly: an enormous transcript saturates the bound rather
  // than scaling past it, which is the whole point of the donor's second fix.
  assert.equal(
    resolveCodevalancheDeferredChatMountDecision({
      transcriptSize: Number.MAX_SAFE_INTEGER,
      runActive: false,
      userInteracted: false,
    }).delayMs,
    CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS,
  )
})

test("any interaction cancels the deferral, whatever the heuristic decided", () => {
  for (const transcriptSize of TRANSCRIPT_SIZES) {
    for (const runActive of BOOLEANS) {
      const decision = resolveCodevalancheDeferredChatMountDecision({
        transcriptSize,
        runActive,
        userInteracted: true,
      })
      assert.equal(decision.mount, "now", `size ${transcriptSize} kept waiting after interaction`)
      assert.equal(decision.delayMs, 0)
      assert.equal(decision.reasonCode, "user_interacted")
    }
  }
})

test("an interaction cancels a deferral that was already armed", () => {
  const armed = resolveCodevalancheDeferredChatMountDecision({
    transcriptSize: 100_000,
    runActive: false,
    userInteracted: false,
  })
  assert.equal(armed.mount, "deferred")
  assert.ok(armed.delayMs > 0)

  const cancelled = applyCodevalancheDeferredChatMountInteraction(armed)
  assert.equal(cancelled.mount, "now")
  assert.equal(cancelled.delayMs, 0)
  assert.equal(cancelled.reasonCode, "user_interacted")
  // The bound travels with the decision so a caller re-arming later still knows it.
  assert.equal(cancelled.maxDelayMs, armed.maxDelayMs)
})

test("a nonsense transcript size mounts now instead of arming an unbounded wait", () => {
  for (const transcriptSize of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 0]) {
    assert.equal(normalizeCodevalancheDeferredChatMountTranscriptSize(transcriptSize), 0)
    const decision = resolveCodevalancheDeferredChatMountDecision({
      transcriptSize,
      runActive: false,
      userInteracted: false,
    })
    assert.equal(decision.mount, "now", `size ${transcriptSize} armed a wait`)
    assert.equal(decision.delayMs, 0)
    assert.equal(decision.reasonCode, "transcript_below_defer_threshold")
  }
  assert.equal(normalizeCodevalancheDeferredChatMountTranscriptSize(3.7), 3)
})

test("a short transcript mounts now: the wait would cost more than the paint", () => {
  const decision = resolveCodevalancheDeferredChatMountDecision({
    transcriptSize: CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES - 1,
    runActive: false,
    userInteracted: false,
  })
  assert.equal(decision.mount, "now")
  assert.equal(decision.reasonCode, "transcript_below_defer_threshold")

  const atThreshold = resolveCodevalancheDeferredChatMountDecision({
    transcriptSize: CODEVALANCHE_DEFERRED_CHAT_MOUNT_DEFER_THRESHOLD_ENTRIES,
    runActive: false,
    userInteracted: false,
  })
  assert.equal(atThreshold.mount, "deferred")
  assert.equal(atThreshold.delayMs, CODEVALANCHE_DEFERRED_CHAT_MOUNT_MIN_DELAY_MS)
})

test("a live run keeps a re-armed deferral converging", () => {
  assert.ok(
    CODEVALANCHE_DEFERRED_CHAT_MOUNT_ACTIVE_RUN_MAX_DELAY_MS < CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS,
    "a streaming run re-arms the wait, so its ceiling must be the tighter one",
  )

  const streaming = resolveCodevalancheDeferredChatMountDecision({
    transcriptSize: 100_000,
    runActive: true,
    userInteracted: false,
  })
  const idle = resolveCodevalancheDeferredChatMountDecision({
    transcriptSize: 100_000,
    runActive: false,
    userInteracted: false,
  })
  assert.equal(streaming.delayMs, CODEVALANCHE_DEFERRED_CHAT_MOUNT_ACTIVE_RUN_MAX_DELAY_MS)
  assert.equal(idle.delayMs, CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS)
  assert.equal(streaming.reasonCode, "transcript_large_active_run")
  assert.equal(idle.reasonCode, "transcript_large_idle")
})

test("a live run starting during an idle deferral mounts the transcript immediately", () => {
  assert.equal(
    shouldMountCodevalancheDeferredChatTranscriptImmediately({ wasRunActive: false, runActive: true }),
    true,
    "a live response must not wait behind an idle-thread timer",
  )
  assert.equal(
    shouldMountCodevalancheDeferredChatTranscriptImmediately({ wasRunActive: false, runActive: false }),
    false,
  )
  assert.equal(
    shouldMountCodevalancheDeferredChatTranscriptImmediately({ wasRunActive: true, runActive: true }),
    false,
  )
})

test("a caller-supplied ceiling cannot raise the wait above the declared maximum", () => {
  assert.equal(
    clampCodevalancheDeferredChatMountDelayMs(60_000, 60_000),
    CODEVALANCHE_DEFERRED_CHAT_MOUNT_MAX_DELAY_MS,
  )
  assert.equal(
    clampCodevalancheDeferredChatMountDelayMs(10, Number.POSITIVE_INFINITY),
    10,
  )
  // A non-finite delay is the NaN path: it must land on the floor, not on NaN.
  assert.equal(
    clampCodevalancheDeferredChatMountDelayMs(Number.NaN, 500),
    CODEVALANCHE_DEFERRED_CHAT_MOUNT_MIN_DELAY_MS,
  )
  assert.equal(clampCodevalancheDeferredChatMountDelayMs(-5, 500), 0)
})

/**
 * FORWARD GUARD, not an adoption proof. This file is new, so the assertions
 * below could not have been RED before the change — nothing existed to match.
 * They exist to keep the policy pure once callers arrive: the moment a timer or
 * a React hook lands here, the bound stops being provable at the extremes,
 * because the extremes become wall-clock waits nobody will run.
 */
test("the policy stays a pure decision: no timers, no React, no clock", async () => {
  const source = await fs.readFile(POLICY_PATH, "utf8")

  // Call syntax, not prose: the module is allowed to NAME the timer it refuses
  // to own, and does, in the comment that explains the NaN path.
  assert.doesNotMatch(source, /\bsetTimeout\s*\(|\bsetInterval\s*\(|requestAnimationFrame\s*\(/)
  assert.doesNotMatch(source, /\bfrom "react"|\buseEffect\s*\(|\buseState\s*\(/)
  assert.doesNotMatch(source, /\bDate\.now\s*\(|\bperformance\.now\s*\(/)
  assert.doesNotMatch(source, /^import /m, "a scheduling policy needs no dependencies")
})
