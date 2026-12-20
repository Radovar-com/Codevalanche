import {
  attachCodevalancheSubscriptionQuotaRequestSnapshot,
  unixSecondsToQuotaResetIso,
} from "../../ai/subscriptionQuota.ts"
import { createCodevalancheSubscriptionQuotaError } from "../../ai/subscriptionQuotaProviderPolicy.ts"
import {
  classifyCodevalancheDesktopRateLimitFreshness,
  isCodevalancheDesktopRejectionSupersededByWindows,
  describeCodevalancheDesktopRateLimitReset,
  formatCodevalancheDesktopRateLimitWindow,
  // Lot E — E4 (F12).
  resolveCodevalancheDesktopRateLimitWindowName,
} from "./codevalancheDesktopRateLimitFreshness.ts"
import {
  formatCodevalancheRunStatusCopy,
} from "../../localization/codevalancheRunStatusCopy.ts"
import type { CodevalancheTranslator } from "../../localization/codevalancheLocaleMessages.ts"
import {
  quotaResetIsoToUnixSeconds,
  writeCodevalancheDesktopProviderUsage,
  type CodevalancheDesktopProviderUsageWindow,
} from "../codevalancheDesktopUsageStore.ts"
import { writeCodevalancheDesktopCodexSubscriptionUsage, type CodevalancheCodexSubscriptionUsageScope } from "../codevalancheDesktopCodexSubscriptionUsage.ts"

/**
 * Reads the rolling windows out of an `account/rateLimits/updated` payload.
 *
 * The payload was already being captured for the exhaustion throw below and
 * then dropped, so a Codex user could only ever see last-turn tokens while
 * the provider was in fact reporting window names, percentages and resets on
 * every turn. This is the reader that keeps them.
 *
 * Rules, all of them the same rule: report what arrived, invent nothing.
 * - A field the payload omits is `null`. It is never defaulted to 0, because
 *   "not reported" and "measured as zero" are different claims.
 * - The window name is the provider's `limitName`, falling back to the slot
 *   key the provider itself used ("primary"/"secondary"). Both are provider
 *   words; neither is derived from `windowMinutes` by us.
 * - A relative `resetsInSeconds` is anchored to the observation moment, and
 *   the observation moment is recorded, so a later reader can age it.
 */
export function readCodevalancheDesktopCodexRateLimitWindows(
  update: unknown,
  nowMs: number,
): CodevalancheDesktopProviderUsageWindow[] {
  const container = findRateLimitsContainer(update)
  if (!container) return []
  const observedAt = Number.isFinite(nowMs) ? nowMs : null
  const windows: CodevalancheDesktopProviderUsageWindow[] = []
  for (const slot of ["primary", "secondary"] as const) {
    const raw = container[slot]
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const entry = raw as Record<string, unknown>
    const windowName = firstString(entry, ["limitName", "limit_name", "windowName", "window_name", "name"])
      ?? (slot.trim() ? slot.trim() : null)
    const window: CodevalancheDesktopProviderUsageWindow = {
      windowName,
      windowMinutes: firstNumber(entry, ["windowMinutes", "window_minutes", "windowDurationMins", "window_duration_mins"]),
      resetsAt: readWindowResetUnixSeconds(entry, observedAt),
      usedPercent: firstNumber(entry, ["usedPercent", "used_percent"]),
      observedAt,
    }
    if (
      window.windowName === null
      && window.windowMinutes === null
      && window.resetsAt === null
      && window.usedPercent === null
    ) continue
    windows.push(window)
  }
  return windows
}

function findRateLimitsContainer(update: unknown): Record<string, unknown> | null {
  if (!update || typeof update !== "object" || Array.isArray(update)) return null
  const direct = (update as Record<string, unknown>).rateLimits
    ?? (update as Record<string, unknown>).rate_limits
  if (direct && typeof direct === "object" && !Array.isArray(direct)) {
    return direct as Record<string, unknown>
  }
  for (const value of Object.values(update as Record<string, unknown>)) {
    const nested = findRateLimitsContainer(value)
    if (nested) return nested
  }
  return null
}

function readWindowResetUnixSeconds(
  entry: Record<string, unknown>,
  observedAtMs: number | null,
): number | null {
  const absolute = firstNumber(entry, ["resetsAt", "resets_at", "resetAt", "reset_at"])
  if (absolute !== null) {
    // Codex reports unix SECONDS here; a value large enough to be milliseconds
    // is converted rather than published as a year-58000 reset.
    return absolute > 10_000_000_000 ? Math.floor(absolute / 1_000) : absolute
  }
  const relative = firstNumber(entry, ["resetsInSeconds", "resets_in_seconds", "resetInSeconds"])
  if (relative === null || observedAtMs === null) return null
  return Math.floor(observedAtMs / 1_000) + relative
}

function firstNumber(entry: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = entry[key]
    if (typeof value === "number" && Number.isFinite(value)) return value
  }
  return null
}

function firstString(entry: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = entry[key]
    if (typeof value === "string" && value.trim().length > 0) return value.trim()
  }
  return null
}

export function throwIfCodevalancheDesktopCodexCliSubscriptionQuota(input: {
  update: unknown
  terminalTurn: Record<string, unknown>
  model: string
  prompt: string
  reasoningEffort: string
  partialOutput: boolean
  threadId: string
}): false {
  const quota = readCodexCliSubscriptionQuota(input.update, input.terminalTurn)
  if (!quota) return false
  // Record the rejection in the usage store BEFORE throwing, so the composer's
  // standing limit surfaces (banner, picker flags) describe the present between
  // turns — previously the store only learned about limits from turns that
  // completed. Telemetry only: a store failure must never affect the throw.
  //
  // GATED ON POSITIVE EVIDENCE, deliberately stricter than the throw above.
  // The throw's classifier word-matches the WHOLE payload, and Codex ships an
  // ambient `rateLimits` object on every turn — whose key alone matches
  // /rate[ _-]?limit/. So an ordinary failure ("sandbox denied") on a session
  // that has ever reported windows classifies as quota. As a run error that is
  // a pre-existing over-reach; written to the store it would become a STANDING
  // false claim ("you are out of quota") that outlives the run by hours.
  // Standing claims need proof: a window the provider itself reports as
  // exhausted, or a rejection the TERMINAL TURN itself names.
  //
  // `quota.rateLimitType` is a classification code, not a provider-named
  // window, so the store records "window unreported" and publishes the real
  // windows (when the payload carries them) for the surfaces to name.
  if (hasPositiveCodexQuotaEvidence(input.update, input.terminalTurn)) {
    try {
      const observedWindows = readCodevalancheDesktopCodexRateLimitWindows(input.update, Date.now())
      writeCodevalancheDesktopProviderUsage("codex", {
        fiveHourStatus: "rejected",
        fiveHourResetsAt: quotaResetIsoToUnixSeconds(quota.resetAt),
        rateLimitType: null,
        rateLimitObservedAt: Date.now(),
        ...(observedWindows.length > 0 ? { rateLimitWindows: observedWindows } : {}),
      })
    } catch {
      // Best-effort; the quota throw below is the load-bearing outcome.
    }
  }
  const modelId = `codex:${input.model}`
  const quotaError = createCodevalancheSubscriptionQuotaError({
    providerId: "codex",
    modelId,
    resetAt: quota.resetAt,
    rateLimitType: quota.rateLimitType,
    promptAccepted: true,
    partialOutput: input.partialOutput,
    continuity: { kind: "codex_thread", id: input.threadId },
  })
  attachCodevalancheSubscriptionQuotaRequestSnapshot(quotaError, {
    modelId,
    prompt: input.prompt,
    systemInstruction: null,
    responseFormat: "text",
    jsonSchema: null,
    reasoningEffort: input.reasoningEffort,
    temperature: null,
    maxOutputTokens: null,
  })
  throw quotaError
}

/**
 * F2 (lot E, lane E4): the PAUSE for a Codex subscription turn the app-server
 * ended on the account's usage limit — the same subscription-quota checkpoint a
 * Claude turn takes, which resumes the run at the reset.
 *
 * Before this, such a turn FAILED ("The run failed: You've hit your usage
 * limit. Try again later. (codex_cli_run_failed)") and had to be run again by
 * hand. The pinned Codex 0.156.1 types the refusal itself (lot E / E4 probe
 * P-F2: `account/rateLimits/updated` with the exhausted window and its reset,
 * then a terminal `error` and a failed turn, both `codexErrorInfo:
 * "usageLimitExceeded"`), so the caller decides on that typed fact and on a
 * known reset; nothing is word-matched here (unlike the thrower above, whose
 * classifier reads the whole payload).
 *
 * `promptAccepted` / `partialOutput` are the caller's truth about this turn:
 * a limit met before the model wrote or did anything leaves the request safe to
 * send again at the reset (the checkpoint's `redispatch_same_request`); after
 * partial work the checkpoint asks for review instead.
 */
export function throwCodevalancheDesktopCodexCliUsageLimitPause(input: {
  readonly resetsAtUnixSeconds: number
  /** The binding window's shown name (`five_hour`, `weekly`, …), or null when unknown. */
  readonly windowName: string | null
  /** The windows this turn saw, when it saw any: published with the rejection. */
  readonly observedWindows: readonly CodevalancheDesktopProviderUsageWindow[]
  readonly connectionId: string | null
  readonly usageEnv: Record<string, string | undefined>
  readonly signInScope: CodevalancheCodexSubscriptionUsageScope | null
  readonly model: string
  readonly prompt: string
  readonly reasoningEffort: string | null
  readonly promptAccepted: boolean
  readonly partialOutput: boolean
  readonly threadId: string | null
}): never {
  // The standing limit surfaces (banner, picker flags) describe the present
  // between turns. Positive evidence: the app-server's own typed refusal.
  try {
    writeCodevalancheDesktopCodexSubscriptionUsage({
      scope: input.signInScope,
      connectionId: input.connectionId,
      env: input.usageEnv,
      patch: {
        fiveHourStatus: "rejected",
        fiveHourResetsAt: input.resetsAtUnixSeconds,
        rateLimitType: input.windowName,
        rateLimitObservedAt: Date.now(),
        ...(input.observedWindows.length > 0 ? { rateLimitWindows: [...input.observedWindows] } : {}),
      },
    })
  } catch {
    // Telemetry only; the pause below is the load-bearing outcome.
  }
  const modelId = `codex:${input.model}`
  const quotaError = createCodevalancheSubscriptionQuotaError({
    providerId: "codex",
    modelId,
    resetAt: unixSecondsToQuotaResetIso(input.resetsAtUnixSeconds),
    rateLimitType: input.windowName,
    promptAccepted: input.promptAccepted,
    partialOutput: input.partialOutput,
    continuity: input.threadId ? { kind: "codex_thread", id: input.threadId } : null,
  })
  attachCodevalancheSubscriptionQuotaRequestSnapshot(quotaError, {
    modelId,
    prompt: input.prompt,
    systemInstruction: null,
    responseFormat: "text",
    jsonSchema: null,
    reasoningEffort: input.reasoningEffort,
    temperature: null,
    maxOutputTokens: null,
  })
  throw quotaError
}

/**
 * Evidence strong enough to publish a STANDING "out of quota" claim, as
 * opposed to the run-scoped throw's looser word match.
 *
 * Exported so the pin can drive it directly: the difference between these two
 * predicates is the whole defect, and a test that could only reach it through
 * the thrower would not be able to name which one it was checking.
 */
export function hasPositiveCodexQuotaEvidence(
  update: unknown,
  terminalTurn: Record<string, unknown>,
): boolean {
  // Structured proof from the provider's own windows (remaining 0, used >= 100,
  // limited/exhausted true) — the same reading the exhaustion check uses.
  if (containsExhaustedQuotaValue(update)) return true
  // …or the terminal turn ITSELF names the rejection. The turn is the failure
  // report; unlike the ambient windows payload, its words are about this run.
  return /(?:\b429\b|\bquota\b|rate[ _-]?limit(?:ed|s)?\b|too many requests)/iu
    .test(safeJson(terminalTurn))
}

function readCodexCliSubscriptionQuota(
  update: unknown,
  terminalTurn: Record<string, unknown>,
): { resetAt: string | null; rateLimitType: string } | null {
  const combined = `${safeJson(update)}\n${safeJson(terminalTurn)}`
  if (!/(?:\b429\b|quota|rate[ _-]?limit|too many requests)/iu.test(combined) &&
    !containsExhaustedQuotaValue(update)) return null
  return {
    resetAt: readQuotaResetAt(update),
    rateLimitType: readQuotaString(update, ["rateLimitType", "limitName", "name", "type"])
      ?? "codex_chatgpt_subscription_quota",
  }
}

function containsExhaustedQuotaValue(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  if (Array.isArray(value)) return value.some(containsExhaustedQuotaValue)
  for (const [key, candidate] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.replace(/[_-]/g, "").toLowerCase()
    if ((normalized.includes("remaining") && candidate === 0) ||
      (normalized.includes("usedpercent") && typeof candidate === "number" && candidate >= 100) ||
      ((normalized.includes("limited") || normalized.includes("exhausted")) && candidate === true)) return true
    if (containsExhaustedQuotaValue(candidate)) return true
  }
  return false
}

function readQuotaResetAt(value: unknown): string | null {
  const candidate = readQuotaValue(value, ["resetAt", "resetsAt", "reset_at", "resets_at"])
  if (typeof candidate === "string" && Number.isFinite(Date.parse(candidate))) {
    return new Date(candidate).toISOString()
  }
  if (typeof candidate === "number" && Number.isFinite(candidate)) {
    if (candidate > 10_000_000_000) {
      const date = new Date(candidate)
      return Number.isFinite(date.getTime()) ? date.toISOString() : null
    }
    return unixSecondsToQuotaResetIso(candidate)
  }
  return null
}

function readQuotaString(value: unknown, keys: readonly string[]): string | null {
  const candidate = readQuotaValue(value, keys)
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : null
}

function readQuotaValue(value: unknown, keys: readonly string[]): unknown {
  if (!value || typeof value !== "object") return undefined
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = readQuotaValue(entry, keys)
      if (found !== undefined) return found
    }
    return undefined
  }
  const record = value as Record<string, unknown>
  for (const key of keys) if (record[key] !== undefined) return record[key]
  for (const candidate of Object.values(record)) {
    const found = readQuotaValue(candidate, keys)
    if (found !== undefined) return found
  }
  return undefined
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) }
  catch { return "" }
}

/**
 * The standing "this Codex account is out of quota right now" reading, taken
 * BEFORE the app-server is spawned.
 *
 * Measured on 0.2.6483/0.2.6485, 2026-09-04 (report D35): the composer showed
 * "OpenAI Codex primary limit reached - Resets Mon 08:44" and a run submitted
 * under that banner still spawned the CLI, ran for five seconds and ended
 * "The run failed: You've hit your usage limit". The product already knew: the
 * banner is derived from the same `rateLimits/updated` windows this provider
 * writes to the usage store on every turn. Nothing consulted them on the way
 * in. (`throwIfCodevalancheDesktopCodexCliSubscriptionQuota` above had zero
 * production callers on 5c0ef1a4d, so the run-scoped seam did not close it
 * either.)
 *
 * Same honesty rules as every other rate-limit surface, and they are the whole
 * design:
 *
 *   - Only evidence classified "current" by
 *     `classifyCodevalancheDesktopRateLimitFreshness` may refuse a run. A stale
 *     reading is a wrong statement about now, and refusing on one would lock a
 *     user out of a window that has already reset.
 *   - Absent, malformed or unreadable evidence ALLOWS the run. This gate exists
 *     to replace a five-second failure with an instant, dated refusal; it must
 *     never invent a limit.
 *   - A row stamped with a different connection describes another account's
 *     quota and says nothing about this one.
 *
 * Verdicts are pinned against the composer banner's own derivation in
 * `tests/codevalanche-desktop-codex-quota-preflight.test.mts`, so the run gate
 * and the banner cannot drift into contradicting each other.
 */
export type CodevalancheDesktopCodexQuotaPreflight = Readonly<{
  exhausted: boolean
  /** Unix seconds the binding window resets, or null when unreported. */
  resetsAtUnixSeconds: number | null
  /**
   * The window's name as it is shown, or null when none can be told. Lot E —
   * E4 (F12): by its length when the provider reported one (300 minutes →
   * `five_hour`), never Codex's slot word "primary"/"secondary".
   */
  windowName: string | null
}>

const CODEX_QUOTA_PREFLIGHT_ALLOWED: CodevalancheDesktopCodexQuotaPreflight = Object.freeze({
  exhausted: false,
  resetsAtUnixSeconds: null,
  windowName: null,
})

export function readCodevalancheDesktopCodexQuotaPreflight(input: {
  /** The `codex` row of the desktop usage snapshot, verbatim. */
  usageEntry: unknown
  /** The provider instance this run is bound to, when the caller knows it. */
  connectionId?: string | null
  nowMs: number
}): CodevalancheDesktopCodexQuotaPreflight {
  const entry = input.usageEntry
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return CODEX_QUOTA_PREFLIGHT_ALLOWED
  if (!Number.isFinite(input.nowMs)) return CODEX_QUOTA_PREFLIGHT_ALLOWED
  const record = entry as Record<string, unknown>

  // Two known connection ids that disagree is positive proof this row is some
  // other account's quota. Either side unknown passes through: inventing a
  // mismatch would ignore a real reading, and inventing a match would refuse
  // on somebody else's. Same rule as the usage store's credential binding.
  const rowConnectionId = typeof record.connectionId === "string" ? record.connectionId.trim() : ""
  const runConnectionId = typeof input.connectionId === "string" ? input.connectionId.trim() : ""
  if (rowConnectionId && runConnectionId && rowConnectionId !== runConnectionId) {
    return CODEX_QUOTA_PREFLIGHT_ALLOWED
  }

  const window = readExhaustedCodexWindow(record.rateLimitWindows, input.nowMs)
  const rejection = readCodexStatusRejection(record, input.nowMs)
  // Prefer the telling that can name the window and its reset - the same
  // preference the composer banner makes, and for the same reason: the quota
  // seams record classification codes rather than provider window names, so an
  // unnamed rejection plus a named exhausted window is one fact told twice.
  if (rejection && !isCodevalancheDesktopRejectionSupersededByWindows(record)
    && (rejection.windowName !== null || !window)) return rejection
  return window ?? CODEX_QUOTA_PREFLIGHT_ALLOWED
}

/**
 * The refusal sentence, with the reset moment in it.
 *
 * Deliberately dynamic rather than static known copy: the reset instant is the
 * one fact that makes this refusal actionable, so it may not be flattened into
 * a fixed string by `formatKnownCodevalancheAgentError`. The failure code is
 * therefore listed in the generic allowlist of
 * `tests/codevalanche-failure-code-copy-coverage.test.mts` with that reason.
 *
 * The sentence itself is bundle copy, not a literal: `studio.runStatus.
 * codexQuotaRefusal` and its `{window}`-bearing sibling are authored in all
 * seventeen locales. The named and unnamed cases are two whole sentences
 * rather than one sentence plus an interpolated "${window} limit" fragment,
 * because a composed phrase cannot be inflected by a translator.
 *
 * No translator reaches this function on the server path that refuses a run -
 * a provider preflight runs on a request with no locale runtime - so it
 * resolves English from the static EN bundle, exactly as every other
 * persisted run-status sentence does. A mounted caller may pass one.
 */
export function describeCodevalancheDesktopCodexQuotaRefusal(
  preflight: CodevalancheDesktopCodexQuotaPreflight,
  nowMs: number,
  translator?: CodevalancheTranslator | null,
): string {
  const window = formatCodevalancheDesktopRateLimitWindow(preflight.windowName)
  const reset = describeCodevalancheDesktopRateLimitReset({
    resetsAtUnixSeconds: preflight.resetsAtUnixSeconds,
    nowMs,
  })
  return window === "unknown"
    ? formatCodevalancheRunStatusCopy(
      "studio.runStatus.codexQuotaRefusal",
      { reset: reset.text },
      translator,
    )
    : formatCodevalancheRunStatusCopy(
      "studio.runStatus.codexQuotaRefusalNamed",
      { window, reset: reset.text },
      translator,
    )
}

/**
 * The exhausted rolling window, when the provider reported one.
 *
 * `usedPercent >= 100` is not a threshold invented here - it is exactly the
 * arithmetic `containsExhaustedQuotaValue` above uses to declare a turn out of
 * quota. The LATEST reset among exhausted windows binds, because requests pass
 * again only when every window has headroom.
 */
function readExhaustedCodexWindow(
  rawWindows: unknown,
  nowMs: number,
): CodevalancheDesktopCodexQuotaPreflight | null {
  if (!Array.isArray(rawWindows)) return null
  let bound: CodevalancheDesktopCodexQuotaPreflight | null = null
  for (const raw of rawWindows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
    const window = raw as Record<string, unknown>
    const usedPercent = typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)
      ? window.usedPercent
      : null
    if (usedPercent === null || usedPercent < 100) continue
    const resetsAt = typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt)
      ? window.resetsAt
      : null
    const observedAt = typeof window.observedAt === "number" && Number.isFinite(window.observedAt)
      ? window.observedAt
      : null
    if (classifyCodevalancheDesktopRateLimitFreshness({
      resetsAtUnixSeconds: resetsAt,
      observedAtMs: observedAt,
      nowMs,
    }) !== "current") continue
    const candidate: CodevalancheDesktopCodexQuotaPreflight = Object.freeze({
      exhausted: true,
      resetsAtUnixSeconds: resetsAt,
      // Lot E — E4 (F12): named by its length, never by the slot word
      // ("primary") Codex files it under; the store keeps the provider's words.
      windowName: resolveCodevalancheDesktopRateLimitWindowName({
        windowName: typeof window.windowName === "string" ? window.windowName : null,
        windowMinutes: typeof window.windowMinutes === "number" ? window.windowMinutes : null,
      }),
    })
    if (
      !bound
      || (candidate.resetsAtUnixSeconds ?? Number.NEGATIVE_INFINITY)
        > (bound.resetsAtUnixSeconds ?? Number.NEGATIVE_INFINITY)
    ) bound = candidate
  }
  return bound
}

/** The provider's explicit `rejected` status, freshness gated. */
function readCodexStatusRejection(
  record: Record<string, unknown>,
  nowMs: number,
): CodevalancheDesktopCodexQuotaPreflight | null {
  if (record.fiveHourStatus !== "rejected") return null
  const resetsAt = typeof record.fiveHourResetsAt === "number" && Number.isFinite(record.fiveHourResetsAt)
    ? record.fiveHourResetsAt
    : null
  const observedAt = typeof record.rateLimitObservedAt === "number" && Number.isFinite(record.rateLimitObservedAt)
    ? record.rateLimitObservedAt
    : null
  if (classifyCodevalancheDesktopRateLimitFreshness({
    resetsAtUnixSeconds: resetsAt,
    observedAtMs: observedAt,
    nowMs,
  }) !== "current") return null
  return Object.freeze({
    exhausted: true,
    resetsAtUnixSeconds: resetsAt,
    // Lot E — E4 (F12): a slot word here names no window, so the exhausted
    // window (which carries its length) is preferred for the wording.
    windowName: resolveCodevalancheDesktopRateLimitWindowName({
      windowName: typeof record.rateLimitType === "string" ? record.rateLimitType : null,
    }),
  })
}
