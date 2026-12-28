import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createCodevalancheSteerPickupTracker } from "../lib/agent/codevalancheAgentHarnessTelemetry.ts"

test("pickup tracker: a native echo picks up exactly the echoed steer", () => {
  const tracker = createCodevalancheSteerPickupTracker()
  tracker.noteDelivered({ messageId: "a", turnId: "t" })
  tracker.noteDelivered({ messageId: "b", turnId: "t" })
  const pickup = tracker.noteNativeEcho({ messageId: "b", turnId: "t" })
  assert.equal(pickup?.messageId, "b")
  assert.equal(pickup?.sameTurn, true)
  assert.equal(pickup?.evidenceKind, "native_user_message_replay")
  assert.equal(tracker.noteNativeEcho({ messageId: "b", turnId: "t" }), null)
  assert.equal(tracker.pendingCount(), 1)
})
