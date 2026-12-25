import { formatCodevalancheRunStatusCopy } from "../../../../lib/localization/codevalancheRunStatusCopy.ts"
/**
 * Parsed quota events, retained in the conversation rather than only a toast.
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
  classifyCodevalancheDesktopRateLimitFreshness,
  describeCodevalancheDesktopRateLimitReset,
  formatCodevalancheDesktopRateLimitWindow,
  resolveCodevalancheDesktopRateLimitWindowName,
  type CodevalancheDesktopRateLimitStatus,
} from "../../../../lib/desktop/limits/index.ts"

/**
 * How a limit reading may be presented, in descending order of what we are
 * entitled to claim:
 *
 *   "current"   - datable, and the evidence says it describes now.
 *   "stale"     - datable, and the evidence says it no longer describes now.
 *   "undatable" - a status exists but nothing dates it. Age unknown.
 *   "absent"    - no status and no reset moment. There is no reading at all.
 *
 * "stale" and "undatable" are deliberately distinct. Collapsing them into one
 * "not current" bucket would tell a user that a reading expired when in fact
 * we never knew when it was taken — a different, and differently actionable,
 * situation.
 */
type CodevalancheDesktopRateLimitReadingState = "current" | "stale" | "undatable" | "absent"

type CodevalancheDesktopRateLimitReadingPresentation = {
  state: CodevalancheDesktopRateLimitReadingState
  /** Names the window, e.g. "weekly limit". Never invented when unreported. */
  windowLabel: string
  /** The age disclosure. Empty ONLY when state is "current". */
  ageText: string
  /** An actionable reset phrase, or empty when the provider reported none. */
  resetText: string
}

export type CodevalancheDesktopRateLimitConversationNoticeKind = "reached" | "approaching"

export type CodevalancheDesktopRateLimitConversationNoticeInput = {
  /** Catalog driver id, e.g. "anthropic-cli". */
  providerId: string | null
  /** Qualified model id, used only to recover the provider when providerId fails. */
  modelId: string | null
  kind: CodevalancheDesktopRateLimitConversationNoticeKind
  status: CodevalancheDesktopRateLimitStatus | null
  /** ISO instant from the quota checkpoint, or null. */
  resetAtIso: string | null
  /** Unix seconds, when the caller already has the parsed form. */
  resetsAtUnixSeconds: number | null
  rateLimitType: string | null
  observedAtMs: number | null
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
  kind: CodevalancheDesktopRateLimitConversationNoticeKind
  providerLabel: string
  /** The transcript body a user reads. */
  body: string
  /** Badge copy on the transcript entry. */
  statusLabel: string
  readingState: CodevalancheDesktopRateLimitReadingState
  errorInfo?: ApplicationErrorInfo
}

/**
 * THE FRESHNESS GATE.
 *
 * Every user-facing rate-limit string in this module is built from the result
 * of this function, so there is exactly one place where "may I present this
 * reading as a fact about now?" is answered. Callers cannot reach the copy
 * builders with an unclassified reading.
 *
 * Fail-closed: an unclassifiable reading resolves to "undatable", never to
 * "current". Silence about a limit is a missing notification; a stale limit
 * presented as current is a wrong one, and the user pays for it either by
 * waiting for a reset that already happened or by trusting headroom they no
 * longer have.
 */
function presentCodevalancheDesktopRateLimitReading(input: {
  status: CodevalancheDesktopRateLimitStatus | null
  resetsAtUnixSeconds: number | null
  observedAtMs: number | null
  rateLimitType: string | null
  nowMs: number
}): CodevalancheDesktopRateLimitReadingPresentation {
  const window = formatCodevalancheDesktopRateLimitWindow(input.rateLimitType)
  const windowLabel = window === "unknown" ? "usage limit" : `${window} limit`
  const reset = describeCodevalancheDesktopRateLimitReset({
    resetsAtUnixSeconds: input.resetsAtUnixSeconds,
    nowMs: input.nowMs,
  })
  const resetText = reset.kind === "unknown" ? "" : reset.text

  if (input.status === null && input.resetsAtUnixSeconds === null) {
    return { state: "absent", windowLabel, ageText: "", resetText: "" }
  }

  const freshness = classifyCodevalancheDesktopRateLimitFreshness({
    resetsAtUnixSeconds: input.resetsAtUnixSeconds,
    observedAtMs: input.observedAtMs,
    nowMs: input.nowMs,
  })

  // The one line that stops a stale number being shown as current. Deleting it
  // lets "expired" and "unknown" readings fall through to the "current" return
  // below and be stated as present-tense fact.
  if (freshness !== "current") {
    return freshness === "expired"
      ? {
          state: "stale",
          windowLabel,
          ageText: "This reading is no longer current",
          resetText,
        }
      : {
          state: "undatable",
          windowLabel,
          ageText: "Codevalanche cannot tell how old this reading is",
          resetText,
        }
  }

  return { state: "current", windowLabel, ageText: "", resetText }
}

/**
 * Resolves the human name for a provider. Prefers the catalog row for the
 * driver id; falls back to classifying the qualified model id, which is how
 * the approaching path knows its provider. Returns null rather than leaking
 * an internal id into transcript copy.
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
  const reading = presentCodevalancheDesktopRateLimitReading({
    status: input.status,
    resetsAtUnixSeconds,
    observedAtMs: input.observedAtMs,
    rateLimitType: input.rateLimitType,
    nowMs: input.nowMs,
  })

  if (input.kind === "reached") {
    const name = resolveCodevalancheDesktopRateLimitWindowName({ windowName: input.rateLimitType })
    const limit = formatCodevalancheRunStatusCopy(name === "weekly" ? "studio.conversationAdvisory.weekly"
      : name === "five_hour" ? "studio.conversationAdvisory.session" : "studio.conversationAdvisory.limit")
    const resetAhead = resetsAtUnixSeconds !== null && resetsAtUnixSeconds * 1000 > input.nowMs
      && Number.isFinite(new Date(resetsAtUnixSeconds * 1000).getTime())
    const reset = resetAhead
      ? formatCodevalancheRunStatusCopy("studio.conversationAdvisory.reset", { time: new Date(resetsAtUnixSeconds * 1000).toISOString() })
      : formatCodevalancheRunStatusCopy(resetsAtUnixSeconds !== null && resetsAtUnixSeconds * 1000 <= input.nowMs ? "studio.conversationAdvisory.resetPassed" : "studio.conversationAdvisory.resetUnknown")
    return {
      kind: input.kind, providerLabel, readingState: reading.state, errorInfo: RATE_LIMIT_EXCEEDED_ERROR_INFO,
      body: [formatCodevalancheRunStatusCopy("studio.conversationAdvisory.stopped", { provider: providerLabel, limit }), reset,
        formatCodevalancheRunStatusCopy(resetAhead && input.resumesAutomatically === true
          ? "studio.conversationAdvisory.resumesAutomatically"
          : "studio.conversationAdvisory.wait")].join("\n"),
      statusLabel: readCodevalancheLimitErrorTranslator().t("studio.limits.reachedLabel"),
    }
  }

  // Stored in English, one sentence a line, so the transcript can read each in the reader's language.
  const name = resolveCodevalancheDesktopRateLimitWindowName({ windowName: input.rateLimitType })
  const sentences = [formatCodevalancheRunStatusCopy(name === "weekly" ? "studio.conversationAdvisory.closeToWeekly"
    : name === "five_hour" ? "studio.conversationAdvisory.closeToFiveHour" : "studio.conversationAdvisory.closeToLimit", { provider: providerLabel })]
  if (reading.ageText) sentences.push(`${reading.ageText}.`)
  if (resetsAtUnixSeconds !== null && reading.resetText) {
    sentences.push(formatCodevalancheRunStatusCopy(resetsAtUnixSeconds * 1000 > input.nowMs
      ? "studio.conversationAdvisory.reset" : "studio.conversationAdvisory.resetPassed", { time: new Date(resetsAtUnixSeconds * 1000).toISOString() }))
  }
  sentences.push(formatCodevalancheRunStatusCopy("studio.conversationAdvisory.keepWorking"))
  return {
    kind: input.kind, providerLabel, body: sentences.join("\n"), readingState: reading.state,
    statusLabel: readCodevalancheLimitErrorTranslator().t("studio.limits.approachingLabel"),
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
    // assistant turn, and one would suppress the other: on the approaching
    // path, where the run SUCCEEDS, the notice and the model's actual answer
    // both claim `run:<runId>:assistant`.
    //
    // A notice is an annotation about the conversation, not a turn of the run,
    // so it carries only its own stable id and can never collide.
    runId: null,
    status: input.notice.kind === "reached" ? "error" : "done",
    statusLabel: input.notice.statusLabel,
  }
}

/** Stable, collision-free id so a re-render never duplicates the notice. */
export function buildCodevalancheDesktopRateLimitConversationEntryId(input: {
  draftId: string
  kind: CodevalancheDesktopRateLimitConversationNoticeKind
}): string {
  return `desktop-rate-limit-${input.kind}-${input.draftId}`
}
