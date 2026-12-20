/**
 * The walk's install progress is the installer's own phases and nothing else
 * (owner, 14 Nov 2026: nothing on screen that was not measured).
 */
import assert from "node:assert/strict"
import test from "node:test"

import { subscribeToCodevalancheOnboardingCliProgress } from "../../lib/desktop/onboarding/codevalancheOnboardingInstallProgress.ts"

const frame = (patch: Record<string, unknown> = {}) => ({
  schema: "codevalanche.desktop.cli-update-progress@2", cliId: "claude", operationId: "op_1", sequence: 1,
  phase: "updating", routeKind: null, beforeVersion: null, afterVersion: null, pendingRestart: false, error: null,
  updatedAt: 1794643200000, ...patch,
})

function bridge() {
  const listeners = new Set<(value: unknown) => void>()
  let unsubscribed = 0
  return {
    host: { codevalancheDesktop: { cliUpdates: { onProgress: (callback: (value: unknown) => void) => { listeners.add(callback); return () => { listeners.delete(callback); unsubscribed++ } } } } },
    emit: (value: unknown) => { for (const listener of [...listeners]) listener(value) },
    get unsubscribed() { return unsubscribed },
    get size() { return listeners.size },
  }
}

test("the phases the installer reports reach the walk in order, for this CLI only", () => {
  const b = bridge()
  const seen: string[] = []
  const stop = subscribeToCodevalancheOnboardingCliProgress("claude", (phase) => seen.push(phase), b.host)
  const first = frame({ phase: "validating" })
  // Guard the fixture itself: if the frame shape ever drifts from the host
  // contract, every frame would be ignored and the test would prove nothing.
  b.emit(first)
  assert.deepEqual(seen, ["validating"], "the fixture frame must be a valid host frame")
  b.emit(frame({ phase: "updating", sequence: 2 }))
  b.emit(frame({ phase: "updating", sequence: 3, cliId: "codex" }))
  b.emit(frame({ phase: "rechecking", sequence: 4 }))
  assert.deepEqual(seen, ["validating", "updating", "rechecking"])
  stop()
  assert.equal(b.size, 0)
  assert.equal(b.unsubscribed, 1)
  b.emit(frame({ phase: "updating", sequence: 5 }))
  assert.equal(seen.length, 3, "nothing arrives after the install ended")
})

test("terminal phases and malformed frames draw nothing: the install call's own answer reports the end", () => {
  const b = bridge()
  const seen: string[] = []
  subscribeToCodevalancheOnboardingCliProgress("claude", (phase) => seen.push(phase), b.host)
  for (const value of [frame({ phase: "complete" }), frame({ phase: "failed" }), frame({ schema: "other@1" }), { phase: "updating", cliId: "claude" }, null, "updating", frame({ phase: "downloading 62%" })]) b.emit(value)
  assert.deepEqual(seen, [])
})

test("with no desktop bridge (a browser tab) subscribing is a no-op that still returns an unsubscribe", () => {
  for (const host of [{}, { codevalancheDesktop: {} }, { codevalancheDesktop: { cliUpdates: {} } }]) {
    const stop = subscribeToCodevalancheOnboardingCliProgress("claude", () => assert.fail("no frame can arrive"), host as never)
    assert.doesNotThrow(stop)
  }
  // A bridge that returns nothing from onProgress must not break the caller's cleanup.
  const stop = subscribeToCodevalancheOnboardingCliProgress("claude", () => {}, { codevalancheDesktop: { cliUpdates: { onProgress: () => {} } } })
  assert.doesNotThrow(stop)
})
