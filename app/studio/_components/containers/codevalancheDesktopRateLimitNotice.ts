/**
 * codevalancheDesktopRateLimitNotice.ts
 *
 * Turns the usage store's already-parsed subscription rate-limit signal into
 * a conversation-facing notice. Rate limits are parsed by the provider
 * layer (see claudeCliStreamCollector.ts) and persisted by
 * codevalancheDesktopUsageStore.ts, but until this module nothing ever told the
 * user inside their conversation that a limit was approaching — only a hard
 * rejection produced any in-conversation text.
 *
 * Two properties this module is responsible for, both of them honesty
 * properties rather than features:
 *
 *   - It NEVER raises a notice from a signal that cannot be shown to describe
 *     the present. The store carries the last known status forward across
 *     turns that report nothing, so a warning persists indefinitely; a
 *     per-mount tracker plus that stickiness used to replay a days-old
 *     warning as a fresh one at the start of every session, complete with a
 *     bare time-of-day that read like "this evening". Freshness is now
 *     classified by codevalancheDesktopRateLimitFreshness.ts and anything not
 *     "current" is silent.
 *
 *   - It never claims a window or a reset moment the provider did not report.
 *     An unknown window produces no parenthetical; an unknown reset produces
 *     no reset sentence.
 *
 * The session entry point below owns its tracker at module scope on purpose.
 * The previous design handed a per-React-mount tracker in from the chat
 * container, which meant (a) every remount replayed the same notice and
 * (b) the only wiring that connected this feature to the app lived in a
 * 3800-line component where no test could exercise it. Owning the tracker
 * here makes the connection a plain import that the lifecycle test executes.
 *
 * A module-scoped tracker lives as long as the renderer process, so its memory
 * MUST expire with the limit window it came from. It used to remember only the
 * status string, which meant the first warning of the process suppressed every
 * later one: a brand-new weekly window carrying the same "allowed_warning"
 * value read as a repeat. The tracker now remembers what it announced PER
 * LIMIT WINDOW and re-classifies each memory against the present before
 * treating it as "already told", so a genuinely new window is announced while
 * a repeat inside one window is still silent.
 */

import { readCodevalancheLimitsUsageAnswer } from "../../../../lib/desktop/limits/index.ts"
import type { UsageFields, UsageRow } from "../../../../lib/generated/contracts/workspace-routes/usage-limits.ts"
import { classifyCodevalancheModelSelection } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import type { ApplicationErrorInfo } from "../../../../lib/errors/applicationError.ts"
import { RATE_LIMIT_EXCEEDED_ERROR_INFO } from "../../../../lib/security/rateLimitError.ts"
import { localizeCodevalancheLimitErrorReset, localizeCodevalancheLimitErrorWindow, presentCodevalancheLimitError, readCodevalancheLimitErrorTranslator } from "./codevalancheDesktopLimitErrorPresentation.ts"
import {
  getCodevalancheDesktopAiProviderDefinition,
  resolveCodevalancheDesktopAiProviderBillingMode,
} from "../../../../lib/desktop/codevalancheDesktopProviderCatalog.ts"
import { codevalancheProviderDisplayLabel } from "../../../../lib/ui/codevalancheProviderDisplayLabel.ts"
import {
  classifyCodevalancheDesktopRateLimitFreshness,
  describeCodevalancheDesktopRateLimitReset,
  formatCodevalancheDesktopRateLimitWindow,
  isCodevalancheDesktopRateLimitStatus,
  CODEVALANCHE_DESKTOP_RATE_LIMIT_NOTICE_STATUSES,
  type CodevalancheDesktopRateLimitFreshness,
  type CodevalancheDesktopRateLimitStatus,
} from "../../../../lib/desktop/limits/codevalancheDesktopRateLimitFreshness.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

export type CodevalancheDesktopRateLimitSignal = {
  providerId: string
  providerLabel: string
  status: CodevalancheDesktopRateLimitStatus | null
  resetsAtUnixSeconds: number | null
  rateLimitType: string | null
  /** Epoch ms of the turn that actually observed this status, or null. */
  observedAtMs: number | null
}

export type CodevalancheDesktopRateLimitNotice = {
  message: string
  errorInfo?: ApplicationErrorInfo
  /**
   * The signal the message was derived from. Carried so a caller that wants to
   * put this into the conversation transcript can build honest copy from the
   * same parsed fields, rather than re-reading the usage route (a second read
   * could observe a different window and describe a limit the toast did not).
   */
  signal?: CodevalancheDesktopRateLimitSignal
}

export type CodevalancheDesktopRateLimitNoticeOptions = {
  fetchImpl?: typeof fetch
  nowMs?: number
}

function isNoticeWorthy(status: CodevalancheDesktopRateLimitStatus | null): boolean {
  return status !== null && CODEVALANCHE_DESKTOP_RATE_LIMIT_NOTICE_STATUSES.includes(status)
}

/**
 * Pure decision: does this status transition deserve a conversation notice?
 *
 * Edge-triggered on purpose — fires only when nextStatus differs from
 * previousStatus, so a long stretch spent "approaching" the limit does not
 * put a toast on every message. Gated on freshness first: a signal that is
 * "expired" or "unknown" produces nothing at all, because a warning is a
 * claim about NOW and we have no right to make it from an undatable status.
 */
export function deriveCodevalancheDesktopRateLimitNotice(input: {
  providerLabel: string
  previousStatus: CodevalancheDesktopRateLimitStatus | null
  nextStatus: CodevalancheDesktopRateLimitStatus | null
  resetsAtUnixSeconds: number | null
  rateLimitType: string | null
  freshness: CodevalancheDesktopRateLimitFreshness
  nowMs: number
}): CodevalancheDesktopRateLimitNotice | null {
  const { providerLabel, previousStatus, nextStatus, resetsAtUnixSeconds, rateLimitType, freshness, nowMs } = input
  if (freshness !== "current") return null
  if (!isNoticeWorthy(nextStatus)) return null
  if (nextStatus === previousStatus) return null

  const window = formatCodevalancheDesktopRateLimitWindow(rateLimitType)
  // An unreported window must not be invented, and must not be silently
  // conflated with the 5-hour one: a weekly warning and a 5-hour warning used
  // to produce byte-identical text.
  const windowClause = window === "unknown" ? "" : ` (${localizeCodevalancheLimitErrorWindow(rateLimitType)})`
  const reset = describeCodevalancheDesktopRateLimitReset({ resetsAtUnixSeconds, nowMs })
  // A "current" signal can only carry an upcoming or unknown reset, so a
  // "passed" phrase can never reach user copy from here.
  const localizedReset = reset.kind === "unknown" || reset.kind === "passed" ? ""
    : localizeCodevalancheLimitErrorReset(resetsAtUnixSeconds, nowMs)
  const resetClause = localizedReset ? ` ${localizedReset}.` : ""

  if (nextStatus === "rejected") {
    return {
      errorInfo: RATE_LIMIT_EXCEEDED_ERROR_INFO,
      message: presentCodevalancheLimitError(RATE_LIMIT_EXCEEDED_ERROR_INFO, {
        key: "studio.limits.subscriptionReached",
        values: {
          provider: providerLabel,
          windowClause,
          resetClause,
        },
      }),
    }
  }
  return {
    message: readCodevalancheLimitErrorTranslator().t("studio.limits.subscriptionApproaching", {
      provider: providerLabel, windowClause, resetClause,
    }),
  }
}

type CodevalancheDesktopRateLimitNoticeTracker = {
  check(signal: CodevalancheDesktopRateLimitSignal, nowMs: number): CodevalancheDesktopRateLimitNotice | null
}

/** What the tracker remembers about one limit window it has already announced. */
type CodevalancheDesktopRateLimitObservation = {
  status: CodevalancheDesktopRateLimitStatus | null
  resetsAtUnixSeconds: number | null
  rateLimitType: string | null
  observedAtMs: number | null
}

/**
 * Identity of the limit window a signal describes: the window the provider
 * named plus the moment it resets. This is what "already told the user" is
 * scoped to. Deriving it from the signal's own fields rather than from a
 * counter means the tracker never has to guess how many windows exist.
 *
 * Serialised rather than concatenated with a separator: rateLimitType is
 * provider-supplied text, so any separator character it happens to contain
 * would let two different windows collide onto one key and silence the second.
 */
function limitWindowKey(signal: {
  rateLimitType: string | null
  resetsAtUnixSeconds: number | null
}): string {
  return JSON.stringify([signal.rateLimitType, signal.resetsAtUnixSeconds])
}

/**
 * Tracks, per provider, the status already announced for each limit window
 * that is still current. In-memory, own state per instance.
 *
 * Two separate reasons this is keyed by window rather than holding one
 * "previous status" per provider:
 *
 *   - A module-scoped tracker lives as long as the renderer process, so a
 *     single remembered status made the FIRST warning of the process suppress
 *     every later one: a brand-new weekly window carrying the same
 *     "allowed_warning" byte was indistinguishable from a repeat. Memory that
 *     expires with its own window cannot do that.
 *   - Holding only the newest window would make a provider that alternates
 *     between reporting its weekly and its 5-hour window re-announce both on
 *     every turn. Each window is announced once, on its own edge.
 *
 * Entries are dropped as soon as they stop describing the present, so the map
 * is bounded by the number of windows currently open, not by session length.
 */
export function createCodevalancheDesktopRateLimitNoticeTracker(): CodevalancheDesktopRateLimitNoticeTracker {
  const announcedWindowsByProvider = new Map<string, Map<string, CodevalancheDesktopRateLimitObservation>>()
  return {
    check(signal, nowMs) {
      const freshness = classifyCodevalancheDesktopRateLimitFreshness({
        resetsAtUnixSeconds: signal.resetsAtUnixSeconds,
        observedAtMs: signal.observedAtMs,
        nowMs,
      })
      let announcedWindows = announcedWindowsByProvider.get(signal.providerId)
      if (!announcedWindows) {
        announcedWindows = new Map<string, CodevalancheDesktopRateLimitObservation>()
        announcedWindowsByProvider.set(signal.providerId, announcedWindows)
      }
      // A remembered window stops being proof that the user was told as soon
      // as it stops describing now — its reset moment passed, or an unanchored
      // observation aged out. Re-classified against the present on every read,
      // so nothing is trusted merely because it was written once.
      for (const [key, remembered] of announcedWindows) {
        const rememberedFreshness = classifyCodevalancheDesktopRateLimitFreshness({
          resetsAtUnixSeconds: remembered.resetsAtUnixSeconds,
          observedAtMs: remembered.observedAtMs,
          nowMs,
        })
        if (rememberedFreshness !== "current") announcedWindows.delete(key)
      }
      const previousStatus = announcedWindows.get(limitWindowKey(signal))?.status ?? null
      // A stale signal must not become the new "previous" either: remembering
      // it would suppress the real transition once a fresh signal arrives.
      if (freshness === "current") {
        announcedWindows.set(limitWindowKey(signal), {
          status: signal.status,
          resetsAtUnixSeconds: signal.resetsAtUnixSeconds,
          rateLimitType: signal.rateLimitType,
          observedAtMs: signal.observedAtMs,
        })
      }
      const notice = deriveCodevalancheDesktopRateLimitNotice({
        providerLabel: signal.providerLabel,
        previousStatus,
        nextStatus: signal.status,
        resetsAtUnixSeconds: signal.resetsAtUnixSeconds,
        rateLimitType: signal.rateLimitType,
        freshness,
        nowMs,
      })
      // Only a notice that was actually raised carries its signal onward; a
      // suppressed one must not hand a caller the fields to raise it anyway.
      return notice ? { ...notice, signal } : null
    },
  }
}

const readCodevalancheDesktopUsageRoute = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)

/** Reads the local usage snapshot shared by the conversation's quota indicators. */
export async function readCodevalancheDesktopUsageProviders(input: {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
} = {}): Promise<Record<string, unknown> | null> {
  const { fetchImpl, signal } = input
  if ((!fetchImpl && typeof globalThis.fetch !== "function") || signal?.aborted) return null
  try {
    const response = await (fetchImpl ?? readCodevalancheDesktopUsageRoute)(codevalancheRoutePath("/api/codevalanche-desktop/usage"), { signal })
    if (!response.ok || signal?.aborted) return null
    const answer = readCodevalancheLimitsUsageAnswer(await response.json())
    return answer && !signal?.aborted ? answer.providers ?? {} : null
  } catch {
    return null
  }
}

/**
 * Orchestrates the real path: classify the model that was just used, skip
 * anything that is not a subscription-billed provider (metered-API providers
 * have no "limit window" the user is subscribed to), read the freshest
 * usage-store snapshot over the same route the usage panel already uses, and
 * hand the result to the tracker. Returns null on any failure to read or
 * parse — a read failure must never surface as a false notice, and must
 * never throw into the caller's run.
 */
export async function readCodevalancheDesktopRateLimitNotice(
  modelId: string,
  tracker: CodevalancheDesktopRateLimitNoticeTracker,
  options: CodevalancheDesktopRateLimitNoticeOptions = {},
): Promise<CodevalancheDesktopRateLimitNotice | null> {
  const nowMs = options.nowMs ?? Date.now()
  const selection = classifyCodevalancheModelSelection(modelId)
  if (selection.kind !== "qualified") return null
  if (resolveCodevalancheDesktopAiProviderBillingMode(selection.driverId) !== "subscription") return null
  try {
    const providers = await readCodevalancheDesktopUsageProviders(options)
    const signal = parseCodevalancheDesktopRateLimitSignalEntry(selection.driverId, providers?.[selection.driverId])
    if (!signal) return null
    return tracker.check(signal, nowMs)
  } catch {
    return null
  }
}

/**
 * The tracker for this studio session. Module scope, not per-mount: a React
 * remount is not a new rate-limit window, and a per-mount tracker replayed
 * the same notice on every remount.
 */
const sessionRateLimitNoticeTracker = createCodevalancheDesktopRateLimitNoticeTracker()

/**
 * The connected entry point. The run lifecycle calls this by default, so the
 * feature is wired by a plain import that a test can execute rather than by
 * a hand-written property inside a 3800-line React component.
 */
export function readCodevalancheDesktopRateLimitNoticeForSession(
  modelId: string,
  options: CodevalancheDesktopRateLimitNoticeOptions = {},
): Promise<CodevalancheDesktopRateLimitNotice | null> {
  return readCodevalancheDesktopRateLimitNotice(modelId, sessionRateLimitNoticeTracker, options)
}

/**
 * Exported for the composer usage-limit banner: one parser, one reading of the
 * usage route's entry shape. A second hand-written parse would be a second
 * chance to disagree about what counts as a reportable signal.
 */
export function parseCodevalancheDesktopRateLimitSignalEntry(
  providerId: string,
  value: unknown,
): CodevalancheDesktopRateLimitSignal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const record: UsageFields<UsageRow> = value
  const rawStatus = record.fiveHourStatus
  const resetsAt = record.fiveHourResetsAt
  const rateLimitType = record.rateLimitType
  const observedAt = record.rateLimitObservedAt
  // An unrecognised status is not silently forwarded as if it were known.
  if (rawStatus !== null && rawStatus !== undefined && !isCodevalancheDesktopRateLimitStatus(rawStatus)) return null
  if (resetsAt !== null && resetsAt !== undefined && typeof resetsAt !== "number") return null
  if (rateLimitType !== null && rateLimitType !== undefined && typeof rateLimitType !== "string") return null
  if (observedAt !== null && observedAt !== undefined && typeof observedAt !== "number") return null
  // Fail closed on an unknown provider rather than leaking an internal id
  // into user-facing toast copy as a "label".
  const definition = getCodevalancheDesktopAiProviderDefinition(providerId)
  if (!definition) return null
  return {
    providerId,
    providerLabel: codevalancheProviderDisplayLabel(providerId, definition.label),
    status: isCodevalancheDesktopRateLimitStatus(rawStatus) ? rawStatus : null,
    resetsAtUnixSeconds: typeof resetsAt === "number" && Number.isFinite(resetsAt) ? resetsAt : null,
    rateLimitType: typeof rateLimitType === "string" ? rateLimitType : null,
    observedAtMs: typeof observedAt === "number" && Number.isFinite(observedAt) ? observedAt : null,
  }
}
