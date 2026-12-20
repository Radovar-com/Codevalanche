import {
  resolveStudioQueuedSteerNotice,
  type StudioQueuedSteerResult,
} from "./agentChatQueueAuthorityClient.ts"
import type { CodevalancheStudioLocaleKey } from "../../../../lib/localization/codevalancheStudioLocaleKeys.ts"

/**
 * WHAT A STEER ON A QUEUED ROW TELLS THE PERSON (Q66, lot D · D2, 25 Sep 2026).
 *
 * On the installed 0.2.7820 a delivered Steer drew the toast "Queued follow-up
 * sent to the running agent" at the bottom of the conversation column, over
 * the composer's permission picker. The confirmation is already on screen
 * where the change happened: the row leaves the queue and the message appears
 * in the conversation. So a success is SAID to assistive technology and not
 * drawn, exactly as lane QA1 did for "Follow-up queued" (`presentation:
 * "announcement"`, rendered by `SonnerToastHost` as a polite status region).
 *
 * A discard the person chose on the row is the same: the row going away is the
 * proof. A Steer that did not land, or whose outcome is unknown, still draws a
 * toast, because nothing else on screen explains it.
 *
 * Both Steer paths (the row's Steer, and Send again / Discard on a delivery
 * that can no longer be confirmed) go through this one function, so they say
 * the same thing in the same language.
 */

export type StudioQueuedSteerFeedback = {
  readonly kind: "success" | "error"
  readonly message: string
  readonly presentation?: "announcement"
}

export function resolveStudioQueuedSteerFeedback(
  result: StudioQueuedSteerResult,
  translate: (key: CodevalancheStudioLocaleKey) => string,
): StudioQueuedSteerFeedback {
  if (result.status === "delivered") {
    return {
      kind: "success",
      message: translate("studio.core.queuedFollowUpSentToTheRunningAgent"),
      presentation: "announcement",
    }
  }
  if (result.status === "discarded") {
    return {
      kind: "success",
      message: translate("studio.core.queuedFollowUpDiscarded"),
      presentation: "announcement",
    }
  }
  // An unknown outcome is NOT "it stays queued": the row is held out of the
  // queue until the provider's evidence resolves it, and the sentence has to
  // say so rather than invite a second send.
  if (result.status === "uncertain" || result.status === "needs_decision") {
    return { kind: "error", message: resolveStudioQueuedSteerNotice(result).message }
  }
  // The authority's own refusal for a row with files (`_queuedSteerAuthority.ts`,
  // CODEVALANCHE_QUEUED_STEER_ROW_HAS_ATTACHMENTS): the row stays queued with
  // its files, and the sentence says why rather than a generic one.
  if (result.status === "refused" && result.reason === "steer_row_has_attachments") {
    return { kind: "error", message: translate("studio.core.steerQueuedFollowUpHasAttachments") }
  }
  return { kind: "error", message: translate("studio.core.queuedFollowUpCouldNotBeSteeredItStaysQueued") }
}
