/**
 * A message queued after the person's Codevalanche session ended (DISCIPLINA-26n,
 * erori-conturi-sesiune): the native wakeup refused with
 * `authenticated_session_expired` and wrote nothing, so the row sat in the
 * queue with no explanation whenever the screen still believed it was signed
 * in. The queue authority now pauses it with `dispatchPauseReason:
 * "session_expired"` (and lifts that pause itself after sign-in); these tests
 * pin the screen's reading: the app's existing sign-in sentence, Sign in as the
 * way out, and the message still editable.
 */
import assert from "node:assert/strict"
import test from "node:test"

import "../helpers/codevalancheLocalizationTestBundles.mts"
import { CODEVALANCHE_STUDIO_MESSAGES_EN as EN } from "../../lib/localization/bundles/enStudio.ts"
import { CODEVALANCHE_STUDIO_MESSAGES_RO as RO } from "../../lib/localization/bundles/roStudio.ts"
import {
  describeCodevalancheStudioQueuePausedLine,
  presentCodevalancheStudioMidRunQueuedRow,
} from "../../app/studio/_components/codevalancheStudioMidRunMessageModel.ts"
import { resolveCodevalancheStudioComposerQueuedFollowUpNotice } from "../../app/studio/_components/codevalancheStudioComposerFollowUpNoticeModel.ts"
import {
  readQueueWaitingDelivery,
  resolveAgentChatQueuePauseReason,
} from "../../app/studio/_components/containers/agentChatQueueClientModel.ts"

test("q_expired: the queue's session_expired reason reaches the row", () => {
  assert.deepEqual(
    readQueueWaitingDelivery({ dispatchPaused: true, dispatchPauseReason: "session_expired" }),
    { state: "paused", pauseReason: "session_expired" },
  )
  assert.equal(resolveAgentChatQueuePauseReason([{ queueDelivery: { state: "paused", pauseReason: "session_expired" } }]), "session_expired")
})

test("q_expired: the row says why with the existing sign-in sentence and offers Sign in, even if the screen thinks it is signed in", () => {
  assert.equal(describeCodevalancheStudioQueuePausedLine("session_expired"), EN["studio.queue.waitingSignIn"])
  for (const firstHeld of [true, false]) {
    const row = presentCodevalancheStudioMidRunQueuedRow({ state: "paused", pauseReason: "session_expired", firstHeld, canRetry: true })
    assert.equal(row.line, EN["studio.queue.waitingSignIn"])
    assert.equal(row.action, "sign_in")
    assert.equal(row.canEdit, true, "it has not left, so it can still be changed")
  }
  assert.notEqual(RO["studio.queue.waitingSignIn"], EN["studio.queue.waitingSignIn"])
})

test("q_expired: the sentence after a send names the sign-in, not a Retry", () => {
  const notice = resolveCodevalancheStudioComposerQueuedFollowUpNotice({
    reason: "busy" as never, hold: "paused", hasEarlierMessages: true, pauseReason: "session_expired",
  })
  assert.equal(notice, EN["studio.queue.waitingSignIn"])
})
