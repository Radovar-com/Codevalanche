// Maintainer, 14 Nov 2026: a message sent while a queued message still ran in the
// Coordinator was refused in red ("A queued message is still running in this
// conversation, so your message was not sent…") and put back in the box. He
// must be able to keep writing: such a message joins the queue behind the
// running one, in the order it was sent, with no error.
import assert from "node:assert/strict"
import test from "node:test"

import { planAgentChatFollowUpSubmit } from "../app/studio/_components/containers/agentChatFollowUpSubmitPlan.ts"
import {
  isAgentChatQueueClaimActiveRefusal,
  queueAgentChatRefusedStart,
  registerAgentChatLostFollowUpDoor,
  releaseAgentChatLostFollowUpDoor,
  type AgentChatLostFollowUpSend,
} from "../app/studio/_components/containers/agentChatLostFollowUps.ts"

const idle = { isRunning: false, followUpBehavior: "queue" as const, pendingQueuedPromptCount: 0, runnableQueuedPromptCount: 0, hasMessage: true }

test("two sends while a queued message runs (this view not following it) both join the queue", () => {
  for (const message of ["first while it runs", "second while it runs"]) {
    assert.deepEqual(planAgentChatFollowUpSubmit({ ...idle, message, queuedRunInFlight: true }), { kind: "queue", reason: "queue_not_empty" }, message)
  }
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...idle, message: "nothing runs" }), { kind: "run" }, "an idle conversation still runs it")
  assert.deepEqual(planAgentChatFollowUpSubmit({ ...idle, hasMessage: false, queuedRunInFlight: true }), { kind: "run" }, "files alone keep their path")
})

test("a start the route refused because a queued message runs goes to the queue, in order, with no error", () => {
  const key = "ws:conversation"
  const queued: string[] = []
  registerAgentChatLostFollowUpDoor(key, (send) => { queued.push(send.sentMessage) })
  try {
    const refusal = new Error("codevalanche_desktop_conversation_queue_claim_active")
    assert.equal(isAgentChatQueueClaimActiveRefusal(refusal), true)
    assert.equal(isAgentChatQueueClaimActiveRefusal(new Error("native_start_refused")), false)
    const send = (sentMessage: string): AgentChatLostFollowUpSend => ({ sentMessage, reason: "queue_not_empty", retryOf: null, fastModeSubmission: null, capturedAt: undefined, executionContext: undefined })
    assert.equal(queueAgentChatRefusedStart(key, send("A")), true)
    assert.equal(queueAgentChatRefusedStart(key, send("B")), true)
    assert.deepEqual(queued, ["A", "B"], "both queued, in the order they were sent")
  } finally {
    releaseAgentChatLostFollowUpDoor(key)
  }
  assert.equal(queueAgentChatRefusedStart(key, { sentMessage: "C", reason: "queue_not_empty", retryOf: null, fastModeSubmission: null, capturedAt: undefined, executionContext: undefined }), false,
    "no open conversation: the old refusal stands and the words go back to the box")
})
