import "./_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"
import { createCodexSteerAckLedger } from "../lib/desktop/codexCliSteerDelivery.ts"
import { createCodevalancheSteerPickupTracker } from "../lib/agent/codevalancheAgentHarnessTelemetry.ts"

test("ledger: the echo resets a guessed answer, and a batch is continued once", () => {
  const ledger = createCodexSteerAckLedger()
  const handle = ledger.begin({ clientId: "c-1", messageId: "m-1", turnId: "t-1", text: "hi" })
  handle.accept()
  // A capable build: the turn's own input carries `clientId: null`.
  ledger.observeUserMessage({ type: "userMessage", clientId: null, content: [] }, "t-1")
  assert.equal(ledger.echoSupported(), true)
  ledger.observeModelOutput("agent_message_completed")
  assert.equal(ledger.mayOwe("t-1"), true, "an answer before the echo does not answer the steer")
  assert.deepEqual(ledger.observeUserMessage({ type: "userMessage", clientId: "c-1", content: [] }, "t-1"), { clientId: "c-1", messageId: "m-1", turnId: "t-1" })
  assert.equal(handle.echoed(), "t-1")
  assert.deepEqual(ledger.takeUnanswered("t-1").map((ack) => ack.messageId), ["m-1"])
  assert.deepEqual(ledger.takeUnanswered("t-1"), [], "never a second continuation for the same batch")
  assert.equal(ledger.mayOwe("t-1"), false)
})

test("ledger: a build without client ids matches the steer's own words, and refusals are forgotten", () => {
  const ledger = createCodexSteerAckLedger()
  ledger.begin({ clientId: "c-1", messageId: "m-1", turnId: "t-1", text: "  fix it  " }).accept()
  ledger.begin({ clientId: "c-2", messageId: "m-2", turnId: "t-1", text: "nope" }).refuse()
  assert.equal(ledger.observeUserMessage({ type: "userMessage", text: "fix it" }, "t-1")?.messageId, "m-1")
  assert.equal(ledger.echoSupported(), false)
  ledger.observeModelOutput("agent_message_completed")
  assert.equal(ledger.mayOwe("t-1"), false)
  assert.deepEqual(ledger.takeUnanswered("t-1"), [])
})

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

test("ledger: with no echo at all, an accepted steer starts no continuation (nothing says it went unanswered)", () => {
  const ledger = createCodexSteerAckLedger()
  ledger.begin({ clientId: "c-1", messageId: "m-1", turnId: "t-1", text: "hi" }).accept()
  assert.equal(ledger.mayOwe("t-1"), true, "still owed a decision")
  assert.deepEqual(ledger.takeUnanswered("t-1"), [])
})
