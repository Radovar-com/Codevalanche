import { formatCodevalancheRunStatusCopy } from "../../../../lib/localization/codevalancheRunStatusCopy.ts"
/**
 * A reached limit, retained in the conversation rather than only a toast. A
 * limit that is merely close stops nothing, so it never becomes a message: the
 * dismissible card above the composer says it.
 * Reached notices describe the historical stop, not a claim about current
 * headroom. Their canonical English lines are localized when the reader opens
 * the transcript; reset instants are formatted in that reader's presentation.
 * Live recovery choices use the separately freshness-gated usage warning.
 */

import type { StudioChatLocalEntry } from "../../_state/studioReducer.ts"
import type { ApplicationErrorInfo } from "../../../../lib/errors/applicationError.ts"
import { RATE_LIMIT_EXCEEDED_ERROR_INFO } from "../../../../lib/security/rateLimitError.ts"
import { readCodevalancheLimitErrorTranslator } from "./codevalancheDesktopLimitErrorPresentation.ts"
import { getCodevalancheDesktopAiProviderDefinition } from "../../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { codevalancheProviderDisplayLabel } from "../../../../lib/ui/codevalancheProviderDisplayLabel.ts"
import { classifyCodevalancheModelSelection } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import {
  resolveCodevalancheDesktopRateLimitWindowName,
} from "../../../../lib/desktop/limits/index.ts"

export type CodevalancheDesktopRateLimitConversationNoticeInput = {
  /** Catalog driver id, e.g. "anthropic-cli". */
  providerId: string | null
  /** Qualified model id, used only to recover the provider when providerId fails. */
  modelId: string | null
  /** ISO instant from the quota checkpoint, or null. */
  resetAtIso: string | null
  /** Unix seconds, when the caller already has the parsed form. */
  resetsAtUnixSeconds: number | null
  rateLimitType: string | null
  nowMs: number
  /**
   * The run is parked on a `paused_quota` checkpoint, which the background
   * resumer re-drives at the reset with the same request and model (an
   * ambiguous pause is never `paused_quota`). Only then may the notice say so;
   * without it the person reads "wait" and believes they must come back.
   */
  resumesAutomatically?: boolean
}

export type CodevalancheDesktopRateLimitConversationNotice = {
  providerLabel: string
  /** The transcript body a user reads. */
  body: string
  /** Badge copy on the transcript entry. */
  statusLabel: string
  errorInfo?: ApplicationErrorInfo
}

/**
 * Resolves the human name for a provider. Prefers the catalog row for the
 * driver id; falls back to classifying the qualified model id. Returns null
 * rather than leaking an internal id into transcript copy.
 */
export function resolveCodevalancheDesktopRateLimitProviderLabel(input: {
  providerId: string | null
  modelId: string | null
}): string | null {
  if (input.providerId) {
    const definition = getCodevalancheDesktopAiProviderDefinition(input.providerId)
    if (definition) return codevalancheProviderDisplayLabel(input.providerId, definition.label)
  }
  if (input.modelId) {
    const selection = classifyCodevalancheModelSelection(input.modelId)
    if (selection.kind === "qualified") {
      const definition = getCodevalancheDesktopAiProviderDefinition(selection.driverId)
      if (definition) return codevalancheProviderDisplayLabel(selection.driverId, definition.label)
    }
  }
  return null
}

/**
 * ISO instant -> unix seconds, or null when unusable.
 *
 * Both inputs are validated by `typeof` rather than trusted from the declared
 * types, because both arrive from a JSON body no compiler has seen. A reset
 * moment we cannot read is an unknown reset - which the copy builders render
 * as "no reset sentence" - and never a coerced guess: `Date.parse` on a
 * non-string coerces first, so a stray number would silently become a
 * plausible-looking clock reading in the year 123.
 */
function readCodevalancheDesktopRateLimitResetSeconds(input: {
  resetAtIso: string | null
  resetsAtUnixSeconds: number | null
}): number | null {
  if (typeof input.resetsAtUnixSeconds === "number" && Number.isFinite(input.resetsAtUnixSeconds)) {
    return input.resetsAtUnixSeconds
  }
  if (typeof input.resetAtIso !== "string" || input.resetAtIso.length === 0) return null
  const parsed = Date.parse(input.resetAtIso)
  if (!Number.isFinite(parsed)) return null
  return Math.floor(parsed / 1_000)
}

/**
 * Builds the transcript notice. Returns null when the provider cannot be
 * named, because "a limit was reached" without saying whose limit is not
 * actionable, and naming it with a driver id is worse than not naming it.
 */
export function buildCodevalancheDesktopRateLimitConversationNotice(
  input: CodevalancheDesktopRateLimitConversationNoticeInput,
): CodevalancheDesktopRateLimitConversationNotice | null {
  const providerLabel = resolveCodevalancheDesktopRateLimitProviderLabel({
    providerId: input.providerId,
    modelId: input.modelId,
  })
  if (!providerLabel) return null

  const resetsAtUnixSeconds = readCodevalancheDesktopRateLimitResetSeconds({
    resetAtIso: input.resetAtIso,
    resetsAtUnixSeconds: input.resetsAtUnixSeconds,
  })
  const name = resolveCodevalancheDesktopRateLimitWindowName({ windowName: input.rateLimitType })
  const limit = formatCodevalancheRunStatusCopy(name === "weekly" ? "studio.conversationAdvisory.weekly"
    : name === "five_hour" ? "studio.conversationAdvisory.session" : "studio.conversationAdvisory.limit")
  const resetAhead = resetsAtUnixSeconds !== null && resetsAtUnixSeconds * 1000 > input.nowMs
    && Number.isFinite(new Date(resetsAtUnixSeconds * 1000).getTime())
  const reset = resetAhead
    ? formatCodevalancheRunStatusCopy("studio.conversationAdvisory.reset", { time: new Date(resetsAtUnixSeconds * 1000).toISOString() })
    : formatCodevalancheRunStatusCopy(resetsAtUnixSeconds !== null && resetsAtUnixSeconds * 1000 <= input.nowMs ? "studio.conversationAdvisory.resetPassed" : "studio.conversationAdvisory.resetUnknown")
  return {
    providerLabel, errorInfo: RATE_LIMIT_EXCEEDED_ERROR_INFO,
    body: [formatCodevalancheRunStatusCopy("studio.conversationAdvisory.stopped", { provider: providerLabel, limit }), reset,
      formatCodevalancheRunStatusCopy(resetAhead && input.resumesAutomatically === true
        ? "studio.conversationAdvisory.resumesAutomatically"
        : "studio.conversationAdvisory.wait")].join("\n"),
    statusLabel: readCodevalancheLimitErrorTranslator().t("studio.limits.reachedLabel"),
  }
}

/**
 * The transcript entry itself. `role: "assistant"` because the chat entry type
 * has no notice role and inventing one would ripple through every projection,
 * dedupe key and persistence path in the transcript; `statusLabel` is what
 * distinguishes it visually from a model answer, and the timeline renders an
 * explicit label in preference to a derived one.
 */
export function buildCodevalancheDesktopRateLimitConversationEntry(input: {
  notice: CodevalancheDesktopRateLimitConversationNotice
  entryId: string
  modelId: string
  createdAt: string
}): StudioChatLocalEntry {
  return {
    id: input.entryId,
    role: "assistant",
    title: input.notice.providerLabel,
    body: input.notice.body,
    createdAt: input.createdAt,
    modelId: input.modelId,
    // Deliberately NOT carrying the run id.
    //
    // `codevalancheStudioConversationProjection.ts` gives every local entry the
    // identity `run:<runId>:<role>` in addition to its own id, and dedupes
    // server-persisted turns against it. A notice tagged with the run it rode
    // along with would therefore share an identity with that run's own
    // assistant turn, and one would suppress the other.
    //
    // A notice is an annotation about the conversation, not a turn of the run,
    // so it carries only its own stable id and can never collide.
    runId: null,
    status: "error",
    statusLabel: input.notice.statusLabel,
  }
}

/** Stable, collision-free id so a re-render never duplicates the notice. */
export function buildCodevalancheDesktopRateLimitConversationEntryId(input: {
  draftId: string
}): string {
  return `desktop-rate-limit-reached-${input.draftId}`
}
