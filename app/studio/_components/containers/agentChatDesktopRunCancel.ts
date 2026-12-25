"use client"

/**
 * The desktop run's cancellation, and what it is allowed to CLAIM (Lot D6, 18.1).
 *
 * This body lived inside `useCodevalancheDesktopAgentRunActions` and returned
 * `void`. Its `finally` dispatched `chat/setRunning isRunning:false` on every
 * path, including the one where the server REFUSED the cancellation — so a run
 * that was still executing tools left the chat idle, and the goal controller,
 * which clears the error before posting, then toasted "Goal paused" over it.
 *
 * It lives here, as a function over its readers, so the outcome the goal
 * controller must respect is a value rather than a side effect, and so the
 * refusal path can be exercised without mounting the container.
 */

import type { cancelCodevalancheAgentStudioRun } from "../../../../lib/agent/codevalancheAgentStudioClient.ts"
import { isCodevalancheStopTimeout } from "../../../../lib/agent/codevalancheAgentStopResult.ts"
import type { CodevalancheAgentStudioProjection } from "../../../../lib/agent/codevalancheAgentStudioProjection.ts"
import { createCodevalancheStudioMessage, translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { presentCodevalancheFailure, toCodevalancheFailureNotice } from "../../../../lib/agent/codevalancheUserFacingFailure.ts" // #191
import type { StudioAction } from "../../_state/studioReducer.ts"
import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioLifecycleStatus } from "../../../../lib/agent/codevalancheAgentRunStatusTable.ts"

/**
 * What a cancellation request is allowed to say about the run behind it.
 *
 *  - `not_required`: there was no cancellable desktop run in the first place.
 *  - `confirmed`: the server answered with a state that ends the run for the
 *    conversation. Only this outcome may re-enable the composer.
 *  - `pending`: cancellation is acknowledged or still unresolved (or the answer
 *    arrived under stale authority), and the run has NOT been observed terminal.
 *  - `failed`: the server refused, or the request never reached it.
 */
export type CodevalancheDesktopAgentRunCancelOutcome =
  | { readonly status: "not_required" }
  | { readonly status: "confirmed" }
  | { readonly status: "pending"; readonly error?: CodevalancheStudioDisplayMessage }
  | { readonly status: "failed"; readonly error?: CodevalancheStudioDisplayMessage }

/**
 * The run's answer confirms the Stop when the run is over for the conversation
 * (`endedForConversation` in `lib/agent/codevalancheAgentRunStatusTable.ts`):
 * the three terminal statuses, an interrupted run, and a native turn that
 * changed files (`external_diff_*`, which never projects `finished`, Lot
 * fidelity F-C). This list used to leave `external_diff_*` out, so a Stop
 * answered by such a turn kept the goal waiting on a run that no longer held
 * the composer. A cancellation that is only acknowledged (`cancel_requested`)
 * stays pending.
 */
function isCodevalancheDesktopAgentRunCancelConfirmed(status: string | null | undefined): boolean {
  return hasCodevalancheAgentRunStatusCapability(status, "endedForConversation")
}

type CancelClientResult = Pick<Awaited<ReturnType<typeof cancelCodevalancheAgentStudioRun>>,
  "ok" | "error" | "projection" | "queuePause" | "answerKept">

export type CancelCodevalancheDesktopAgentRunInput = {
  projection: CodevalancheAgentStudioProjection | null
  conversationKey: string
  /** False once the model authority moved on: this answer is no longer ours to apply. */
  isAuthorityCurrent: () => boolean
  readRunningElapsedMs: () => number
  cancelRun: (projection: CodevalancheAgentStudioProjection) => Promise<CancelClientResult>
  setDesktopAgentProjection: (projection: CodevalancheAgentStudioProjection) => void
  refreshRunHistory: () => void
  setError: (message: CodevalancheStudioDisplayMessage | null) => void
  dispatchChatActionForConversation: (conversationKey: string, action: StudioAction) => void
}

export async function cancelCodevalancheDesktopAgentRun(
  input: CancelCodevalancheDesktopAgentRunInput,
): Promise<CodevalancheDesktopAgentRunCancelOutcome> {
  const projection = input.projection
  if (!projection?.runId) return { status: "not_required" }
  if (!input.isAuthorityCurrent()) return { status: "pending" }
  if (isCodevalancheDesktopAgentRunCancelConfirmed(readCodevalancheAgentStudioLifecycleStatus(projection))) {
    return { status: "confirmed" }
  }
  input.dispatchChatActionForConversation(input.conversationKey, {
    type: "chat/setRunningProgress",
    elapsedMs: input.readRunningElapsedMs(),
    label: "Cancelling native harness run...",
  })
  input.setError(null)
  let outcome: CodevalancheDesktopAgentRunCancelOutcome = { status: "pending" }
  try {
    const result = await input.cancelRun(projection)
    if (!input.isAuthorityCurrent()) return { status: "pending" }
    input.setDesktopAgentProjection(result.projection)
    input.refreshRunHistory()
    if (!result.ok) {
      // #191: the engine's own words (often a code) sit in the fold; the sentence is ours.
      const error = toCodevalancheFailureNotice(presentCodevalancheFailure(result.error, studioT("studio.runRefusal.cancelFailed")))
      input.setError(error)
      outcome = { status: "failed", error }
    } else {
      if (result.queuePause?.attempted && !result.queuePause.paused) {
        input.setError(createCodevalancheStudioMessage("studio.runRefusal.queuePauseFailed"))
      }
      outcome = !result.answerKept && isCodevalancheDesktopAgentRunCancelConfirmed(readCodevalancheAgentStudioLifecycleStatus(result.projection))
        ? { status: "confirmed" }
        : { status: "pending" }
    }
  } catch (error) {
    if (!input.isAuthorityCurrent()) return { status: "pending" }
    if (isCodevalancheStopTimeout(error)) {
      const message = createCodevalancheStudioMessage("studio.core.agentBackgroundWorkStoppedUnconfirmed")
      input.setError(message)
      return { status: "pending", error: message }
    }
    const message = toCodevalancheFailureNotice(presentCodevalancheFailure(error, studioT("studio.runRefusal.cancelFailed")))
    input.setError(message)
    outcome = { status: "failed", error: message }
  } finally {
    if (input.isAuthorityCurrent()) {
      input.dispatchChatActionForConversation(input.conversationKey, { type: "chat/resetRunningProgress" })
      // ONLY a confirmed cancellation may say the chat is idle. A refusal, a
      // transport failure or an accepted-but-unobserved cancel all leave a run
      // that may still be executing tools, and an idle composer over it is the
      // exact false state 18.1 describes. The progress label is reset either
      // way: "Cancelling native harness run..." is over in all three cases.
      if (outcome.status === "confirmed") {
        input.dispatchChatActionForConversation(input.conversationKey, { type: "chat/setRunning", isRunning: false })
      }
    }
  }
  return outcome
}
